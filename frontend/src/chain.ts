import { Contract, JsonRpcProvider, Wallet, formatEther, parseEther, parseUnits, type TransactionResponse } from "ethers";
import { initSDK, createInstance, SepoliaConfig, type FhevmInstance } from "@zama-fhe/relayer-sdk/web";
import abi from "./matchAbi.json";

export const MATCH_ADDRESS = (import.meta.env.VITE_MATCH_ADDRESS as string) || "";
export const RPC_URL = "https://ethereum-sepolia-rpc.publicnode.com";
export const FAUCET_URL = "https://cloud.google.com/application/web3/faucet/ethereum/sepolia";
export const provider = new JsonRpcProvider(RPC_URL, 11155111, { staticNetwork: true });
export const readGame = new Contract(MATCH_ADDRESS, abi, provider);

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ───────────── session wallets ─────────────
// Each browser gets a throwaway Sepolia wallet that signs moves instantly (no pop-ups).
// "me" is the player; "bot" is the practice opponent. Testnet only.

export type Player = { address: string; wallet: Wallet; game: Contract; queue: Promise<unknown>; nonce: number | null };

const players = new Map<string, Player>();

export function getPlayer(slot: "me" | "bot"): Player {
  const cached = players.get(slot);
  if (cached) return cached;
  const key = `blindvein:session:${slot}`;
  let pk: string | null = null;
  try {
    pk = localStorage.getItem(key);
  } catch {
    /* storage unavailable */
  }
  const wallet = pk ? new Wallet(pk, provider) : new Wallet(Wallet.createRandom().privateKey, provider);
  if (!pk) {
    try {
      localStorage.setItem(key, wallet.privateKey);
    } catch {
      /* the session just won't persist across reloads */
    }
  }
  const p: Player = { address: wallet.address, wallet, game: new Contract(MATCH_ADDRESS, abi, wallet), queue: Promise.resolve(), nonce: null };
  players.set(slot, p);
  return p;
}

export async function balanceOf(address: string): Promise<string> {
  return formatEther(await provider.getBalance(address));
}

const MIN_BALANCE = parseEther("0.0005");

/** Ask the sponsor to top up a session wallet if it's low, then wait until the ETH lands. */
export async function ensureFunded(address: string): Promise<void> {
  if ((await provider.getBalance(address)) >= MIN_BALANCE) return;
  const r = await fetch("/api/fund", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ address }),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || `Sponsor error (${r.status})`);
  for (let i = 0; i < 30; i++) {
    if ((await provider.getBalance(address)) >= MIN_BALANCE) return;
    await sleep(2000);
  }
  throw new Error("Funding is taking longer than usual. Try again in a minute.");
}

/**
 * Send a contract call from a session wallet. Sends are queued per wallet with an explicit,
 * locally tracked nonce, so moves fired in parallel can never leave a nonce gap.
 * 40% gas buffer; low tip (Sepolia is cheap).
 */
export function sendTx(p: Player, method: string, ...args: unknown[]): Promise<TransactionResponse> {
  const run = async (): Promise<TransactionResponse> => {
    const fn = p.game.getFunction(method);
    const est: bigint = await fn.estimateGas(...args);
    const block = await provider.getBlock("latest");
    const base = block?.baseFeePerGas ?? parseUnits("1", "gwei");
    const tip = parseUnits("0.003", "gwei");
    const fees = { gasLimit: (est * 14n) / 10n, maxPriorityFeePerGas: tip, maxFeePerGas: base * 2n + tip };
    for (let attempt = 0; attempt < 2; attempt++) {
      if (p.nonce === null) p.nonce = await provider.getTransactionCount(p.address, "pending");
      try {
        const tx: TransactionResponse = await fn(...args, { ...fees, nonce: p.nonce });
        p.nonce += 1;
        return tx;
      } catch (e) {
        const msg = String((e as { shortMessage?: string; message?: string })?.shortMessage || (e as Error)?.message || e);
        if (attempt === 0 && /nonce|replacement|already known/i.test(msg)) {
          p.nonce = null; // resync from the chain and retry once
          continue;
        }
        throw e;
      }
    }
    throw new Error("Couldn't send the transaction.");
  };
  const result = p.queue.then(run, run);
  p.queue = result.catch(() => undefined);
  return result;
}

/** Wait for a transaction, but never forever. */
export async function waitTx(tx: TransactionResponse, timeoutMs = 120000) {
  const rc = await Promise.race([
    tx.wait(),
    new Promise<null>((_, rej) => setTimeout(() => rej(new Error("Sepolia is slow: transaction not confirmed yet.")), timeoutMs)),
  ]);
  if (!rc || rc.status !== 1) throw new Error("Transaction failed.");
  return rc;
}

// ───────────── FHE ─────────────

let instancePromise: Promise<FhevmInstance> | null = null;

export function getFhe(): Promise<FhevmInstance> {
  if (!instancePromise) {
    instancePromise = (async () => {
      // Multi-threaded proof generation when the page is cross-origin isolated: faster, and the UI doesn't freeze.
      const threads = typeof self !== "undefined" && self.crossOriginIsolated ? Math.max(2, Math.min(navigator.hardwareConcurrency || 4, 8)) : undefined;
      await initSDK(threads ? { thread: threads } : undefined);
      return createInstance({ ...SepoliaConfig, network: RPC_URL });
    })();
    instancePromise.catch(() => (instancePromise = null));
  }
  return instancePromise;
}

function withTimeout<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
  return Promise.race([p, new Promise<T>((_, rej) => setTimeout(() => rej(new Error(`${label} timed out`)), ms))]);
}

// One encryption at a time for the whole page. Each encryption builds a proof that uses every core
// it can get; running several at once (yours plus the bot's) starved the device and froze the page.
// Lower priority runs first, so a player's moves always go ahead of the bot's.
type EncJob = { prio: number; seq: number; run: () => Promise<void> };
const encJobs: EncJob[] = [];
let encBusy = false;
let encSeq = 0;

function pumpEncryption() {
  if (encBusy || !encJobs.length) return;
  encJobs.sort((a, b) => a.prio - b.prio || a.seq - b.seq);
  const job = encJobs.shift()!;
  encBusy = true;
  job.run().finally(() => {
    encBusy = false;
    pumpEncryption();
  });
}

function inEncryptionLane<T>(prio: number, fn: () => Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    encJobs.push({ prio, seq: encSeq++, run: () => fn().then(resolve, reject) });
    pumpEncryption();
  });
}

/**
 * Encrypt (cell, isClaim) for the match contract, in the page's single encryption lane.
 * `onStart` fires when this move's turn in the lane comes up. One retry: the relayer occasionally hangs.
 */
export function encryptMove(user: string, cell: number, claim: boolean, prio = 0, onStart?: () => void) {
  return inEncryptionLane(prio, async () => {
    onStart?.();
    const fhe = await getFhe();
    let last: unknown;
    for (let i = 0; i < 2; i++) {
      try {
        const input = fhe.createEncryptedInput(MATCH_ADDRESS, user);
        input.add8(cell);
        input.addBool(claim);
        return await withTimeout(input.encrypt(), 60000, "Encryption");
      } catch (e) {
        last = e;
      }
    }
    throw last;
  });
}

const ZERO = "0x" + "0".repeat(64);
export const isSet = (h: string | undefined | null): h is string => !!h && h !== ZERO;

function pick(values: Record<string, unknown>, handle: string): unknown {
  const want = handle.toLowerCase();
  for (const [k, v] of Object.entries(values)) if (k.toLowerCase() === want) return v;
  return undefined;
}

async function withRetry<T>(fn: () => Promise<T>, tries = 12): Promise<T> {
  let last: unknown;
  for (let i = 0; i < tries; i++) {
    try {
      return await fn();
    } catch (e) {
      last = e;
      await sleep(Math.min(1500 + i * 1500, 8000));
    }
  }
  throw last;
}

/** Decrypt public handles. Values come back as bigint (claim masks are 64-bit). */
export async function publicDecrypt(handles: string[]): Promise<Map<string, bigint>> {
  const out = new Map<string, bigint>();
  const todo = [...new Set(handles.filter(isSet))];
  if (todo.length === 0) return out;
  const fhe = await getFhe();
  const res = await withRetry(() => fhe.publicDecrypt(todo));
  for (const h of todo) {
    const v = pick(res.clearValues as Record<string, unknown>, h);
    if (v !== undefined) out.set(h.toLowerCase(), BigInt(v as never));
  }
  return out;
}

type Session = { privateKey: string; publicKey: string; signature: string; start: number; days: number };
const sessions = new Map<string, Promise<Session>>();

function getSession(p: Player): Promise<Session> {
  let s = sessions.get(p.address);
  if (!s) {
    s = (async () => {
      const fhe = await getFhe();
      const kp = fhe.generateKeypair();
      const start = Math.floor(Date.now() / 1000);
      const days = 1;
      const eip712 = fhe.createEIP712(kp.publicKey, [MATCH_ADDRESS], start, days);
      const signature = await p.wallet.signTypedData(
        eip712.domain as never,
        { UserDecryptRequestVerification: eip712.types.UserDecryptRequestVerification } as never,
        eip712.message as never,
      );
      return { privateKey: kp.privateKey, publicKey: kp.publicKey, signature, start, days };
    })();
    s.catch(() => sessions.delete(p.address));
    sessions.set(p.address, s);
  }
  return s;
}

/** Decrypt handles only this player may read (their own samples). */
export async function userDecrypt(p: Player, handles: string[]): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  const todo = handles.filter(isSet);
  if (todo.length === 0) return out;
  const fhe = await getFhe();
  const s = await getSession(p);
  const res = await withRetry(() =>
    fhe.userDecrypt(
      todo.map((handle) => ({ handle, contractAddress: MATCH_ADDRESS })),
      s.privateKey,
      s.publicKey,
      s.signature.replace(/^0x/, ""),
      [MATCH_ADDRESS],
      p.address,
      s.start,
      s.days,
    ),
  );
  for (const h of todo) {
    const v = pick(res as Record<string, unknown>, h);
    if (v !== undefined) out.set(h.toLowerCase(), Number(v));
  }
  return out;
}

export function friendlyError(e: unknown): string {
  const err = e as { shortMessage?: string; message?: string; revert?: { name?: string } };
  const name = err?.revert?.name;
  const known: Record<string, string> = {
    NoMatch: "That match doesn't exist.",
    WrongPhase: "The match isn't at that stage.",
    Full: "This match is full (4 players).",
    AlreadyJoined: "You're already in this match.",
    NotHost: "Only the host can start the match.",
    NotEnoughPlayers: "You need at least 2 players to start.",
    NotPlayer: "You're not in this match.",
    TimeUp: "Time's up! That move didn't make it.",
    StillRunning: "The match is still running.",
    AlreadyScored: "Already scored.",
  };
  if (name && known[name]) return known[name];
  const msg = err?.shortMessage || err?.message || String(e);
  if (/insufficient funds/i.test(msg)) return "Your session wallet is out of test ETH. Tap “Top up” or use a faucet.";
  return msg.length > 200 ? msg.slice(0, 200) + "…" : msg;
}
