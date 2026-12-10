// Sponsor scoring: once a match's clock has run out, score every unscored seat from the sponsor
// wallet (the contract lets anyone do this), so the end of a match never depends on a player's device.
// The last seat scored makes the contract reveal the field. Testnet only.
import { Contract, JsonRpcProvider, Wallet, parseUnits } from "ethers";

const RPC = process.env.SEPOLIA_RPC_URL || "https://ethereum-sepolia-rpc.publicnode.com";
const MATCH = process.env.VITE_MATCH_ADDRESS || "0x00bAD854a36aD5779D6FBF3c226a657482408A59";
const ABI = [
  "function getMatch(uint256) view returns (address host, uint8 phase, uint8 playerCount, uint8 scoredMask, uint64 endsAt, address[4] players, uint16[4] moveCount)",
  "function scoreSeat(uint256 matchId, uint8 seat)",
];
// scoreSeat costs ~3.8M gas, and ~8.6M for the seat that triggers the reveal. Every seat gets a fixed
// limit big enough for the reveal (under the 16.77M per-transaction cap), because the seats are sent
// back to back without waiting, and any one of them may land last. Unused gas isn't charged.
const GAS_LIMIT = 16_000_000n;
const LIVE = 1;

const recent = new Map(); // matchId -> time it was last handled (per warm instance), to avoid double sends

export default async function handler(req, res) {
  res.setHeader("cache-control", "no-store");
  if (req.method !== "POST") return res.status(405).json({ error: "POST only" });
  const key = process.env.SPONSOR_KEY;
  if (!key) return res.status(503).json({ error: "Sponsor not configured" });

  let body = req.body;
  if (typeof body === "string") {
    try {
      body = JSON.parse(body);
    } catch {
      body = {};
    }
  }
  const raw = body && body.matchId;
  if (typeof raw !== "string" || !/^\d{1,12}$/.test(raw)) return res.status(400).json({ error: "Bad matchId" });
  const matchId = BigInt(raw);

  const now = Date.now();
  if (now - (recent.get(raw) || 0) < 60_000) return res.status(200).json({ sent: 0, note: "already handling" });

  try {
    const provider = new JsonRpcProvider(RPC, 11155111, { staticNetwork: true });
    const sponsor = new Wallet(key, provider);
    const game = new Contract(MATCH, ABI, sponsor);
    const m = await game.getMatch(matchId);
    if (Number(m.phase) !== LIVE) return res.status(409).json({ error: "Match isn't waiting to be scored" });
    const block = await provider.getBlock("latest");
    if (BigInt(block.timestamp) < m.endsAt) return res.status(409).json({ error: "Match is still running" });

    recent.set(raw, now);
    const base = block.baseFeePerGas ?? parseUnits("1", "gwei");
    const tip = parseUnits("0.003", "gwei");
    let nonce = await provider.getTransactionCount(sponsor.address, "pending");
    const hashes = [];
    for (let s = 0; s < Number(m.playerCount); s++) {
      if (Number(m.scoredMask) & (1 << s)) continue;
      const tx = await game.scoreSeat(matchId, s, {
        gasLimit: GAS_LIMIT,
        maxPriorityFeePerGas: tip,
        maxFeePerGas: base * 2n + tip,
        nonce: nonce++,
      });
      hashes.push(tx.hash);
    }
    return res.status(200).json({ sent: hashes.length, hashes });
  } catch (e) {
    recent.delete(raw);
    const msg = String((e && (e.shortMessage || e.message)) || e);
    return res.status(500).json({ error: msg.slice(0, 200) });
  }
}
