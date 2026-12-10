// Shared sponsor plumbing for /api/fund, /api/score and /api/settle (files starting with "_" are not routes).
// Every sponsor transaction goes through sendSponsored, which hands out nonces in order and recovers when
// two sends collide ("replacement fee too low", "nonce too low"): that collision is what broke the first
// "Play vs bot" click, when the two session wallets were topped up by two parallel requests.
import { Contract, JsonRpcProvider, Wallet, parseUnits } from "ethers";

export const RPC = process.env.SEPOLIA_RPC_URL || "https://ethereum-sepolia-rpc.publicnode.com";
export const MATCH = process.env.VITE_MATCH_ADDRESS || "0x00bAD854a36aD5779D6FBF3c226a657482408A59";
export const MATCH_ABI = [
  "function matchCount() view returns (uint256)",
  "function getMatch(uint256) view returns (address host, uint8 phase, uint8 playerCount, uint8 scoredMask, uint64 endsAt, address[4] players, uint16[4] moveCount)",
  "function scoreSeat(uint256 matchId, uint8 seat)",
];
export const PHASES = ["Lobby", "Live", "Done"];
// scoreSeat costs ~3.8M gas, and ~8.6M for the seat that triggers the reveal. Seats are sent back to back
// without waiting, and any one may land last, so each gets a limit big enough for the reveal (under the
// 16.77M per-transaction cap). Unused gas isn't charged.
export const SCORE_GAS = 16_000_000n;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function getProvider() {
  return new JsonRpcProvider(RPC, 11155111, { staticNetwork: true });
}

export function getSponsor(provider) {
  const key = process.env.SPONSOR_KEY;
  if (!key) return null;
  return new Wallet(key, provider);
}

export function readMatchContract(provider) {
  return new Contract(MATCH, MATCH_ABI, provider);
}

export async function fees(provider) {
  const block = await provider.getBlock("latest");
  const base = block?.baseFeePerGas ?? parseUnits("1", "gwei");
  const tip = parseUnits("0.003", "gwei");
  return { block, fees: { maxPriorityFeePerGas: tip, maxFeePerGas: base * 2n + tip } };
}

// Highest nonce this warm instance has used. The public RPC can answer from a node a block behind, so its
// "pending" count can be stale right after our own send; never go below what we already used.
let lastNonce = -1;
const COLLISION = /nonce|replacement|underpriced|already known|could not replace/i;

/**
 * Send one sponsor transaction. `build(nonce)` returns a promise of the sent tx.
 * Sends are serialised within an instance; collisions with another instance are retried with a fresh nonce.
 */
let chain = Promise.resolve();
export function sendSponsored(sponsor, build) {
  const run = async () => {
    let last;
    for (let attempt = 0; attempt < 5; attempt++) {
      const pending = await sponsor.provider.getTransactionCount(sponsor.address, "pending");
      const nonce = Math.max(pending, lastNonce + 1);
      try {
        const tx = await build(nonce);
        lastNonce = nonce;
        return tx;
      } catch (e) {
        last = e;
        const msg = String((e && (e.shortMessage || e.message)) || e);
        if (!COLLISION.test(msg)) throw e;
        lastNonce = Math.max(lastNonce, nonce); // that nonce is taken by someone; move past it
        await sleep(800 + Math.random() * 1200);
      }
    }
    throw last;
  };
  const result = chain.then(run, run);
  chain = result.catch(() => undefined);
  return result;
}

/** Send scoreSeat for every unscored seat of an expired live match. Returns the tx hashes sent. */
export async function scoreMatch(sponsor, matchId, m, feeOpts) {
  const game = new Contract(MATCH, MATCH_ABI, sponsor);
  const hashes = [];
  for (let s = 0; s < Number(m.playerCount); s++) {
    if (Number(m.scoredMask) & (1 << s)) continue;
    const tx = await sendSponsored(sponsor, (nonce) => game.scoreSeat(matchId, s, { gasLimit: SCORE_GAS, ...feeOpts, nonce }));
    hashes.push(tx.hash);
  }
  return hashes;
}

export function parseBody(req) {
  let body = req.body;
  if (typeof body === "string") {
    try {
      body = JSON.parse(body);
    } catch {
      body = {};
    }
  }
  return body || {};
}

export function clientIp(req) {
  return String(req.headers["x-forwarded-for"] || "").split(",")[0].trim() || "unknown";
}

export function errorText(e) {
  return String((e && (e.shortMessage || e.message)) || e).slice(0, 200);
}
