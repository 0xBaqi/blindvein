import { Contract, JsonRpcProvider, Wallet, formatEther, parseEther, parseUnits, type TransactionReceipt, type TransactionResponse } from "ethers";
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

const MIN_BALANCE = parseEther("0.0003"); // keep in step with api/fund.js

/**
 * Ask the sponsor to top up any of these session wallets that are low (one request for all of them, so
 * the sponsor sends them in order), then wait until the ETH lands.
 */
export async function ensureFunded(...addresses: string[]): Promise<void> {
  const low = async () => {
    const bals = await Promise.all(addresses.map((a) => provider.getBalance(a)));
    return addresses.filter((_, i) => bals[i] < MIN_BALANCE);
  };
  const need = await low();
  if (need.length === 0) return;
  const r = await fetch("/api/fund", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ addresses: need }),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || `Sponsor error (${r.status})`);
  for (let i = 0; i < 40; i++) {
    if ((await low()).length === 0) return;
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

/**
 * A transaction that was mined but reverted. On Sepolia this happens to calls that pass in simulation when
 * other apps' FHE work fills the block: FHEVM v0.13 caps FHE compute (HCU) per block across the whole
 * network. Nothing changed onchain, so the same call can simply be sent again in a later block.
 */
export function revertedError() {
  const e = new Error("Sepolia was busy and the transaction didn't go through.");
  e.name = "Reverted";
  return e;
}
export const isReverted = (e: unknown) => (e as Error)?.name === "Reverted";

/** Wait for a transaction, but never forever. */
export async function waitTx(tx: TransactionResponse, timeoutMs = 120000) {
  const rc = await Promise.race([
    tx.wait(),
    new Promise<null>((_, rej) => setTimeout(() => rej(new Error("Sepolia is slow: transaction not confirmed yet.")), timeoutMs)),
  ]);
  if (!rc || rc.status !== 1) throw revertedError();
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
// Lower priority runs first, but not forever: after FAIR_STREAK higher-priority proofs in a row, a
// waiting lower-priority job (the bot) gets the next slot. Strict priority starved the bot to 1 claim
// a match, because a player who keeps 3 moves queued never leaves the lane empty.
const FAIR_STREAK = 2;
type EncJob = { prio: number; seq: number; run: () => Promise<void> };
const encJobs: EncJob[] = [];
let encBusy = false;
let encSeq = 0;
let encStreak = 0; // top-priority proofs run since a lower-priority one last ran

function pumpEncryption() {
  if (encBusy || !encJobs.length) return;
  encJobs.sort((a, b) => a.prio - b.prio || a.seq - b.seq);
  const lowIdx = encJobs.findIndex((j) => j.prio > encJobs[0].prio);
  const idx = lowIdx >= 0 && encStreak >= FAIR_STREAK ? lowIdx : 0;
  const [job] = encJobs.splice(idx, 1);
  encStreak = idx === 0 && job.prio === 0 ? encStreak + 1 : 0;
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
export function encryptMove(user: string, cell: number, claim: boolean, prio = 0, onStart?: () => void, endsAt?: number) {
  return inEncryptionLane(prio, async () => {
    // Its turn came too late to land before the clock: skip it and free the lane.
    if (endsAt && Date.now() / 1000 > endsAt - LATE_MARGIN_S) throw lateError();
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

/**
 * Seconds before the end after which a sealed move would land too late. A Sepolia block is ~12 s and
 * the contract rejects a move mined in a block stamped at or after the end, so one block plus slack.
 */
export const LATE_MARGIN_S = 14;
export function lateError() {
  const e = new Error("Missed the clock: this move couldn't land before time ran out.");
  e.name = "Late";
  return e;
}
export const isLate = (e: unknown) => (e as Error)?.name === "Late" || revertName(e) === "TimeUp";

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

/**
 * The contract error name behind a failed call. ethers only decodes errors it sees on a sent call;
 * on gas estimation it reports "unknown custom error" even for our own errors, so decode the raw data.
 */
export function revertName(e: unknown): string | undefined {
  const err = e as { revert?: { name?: string }; data?: unknown; info?: { error?: { data?: unknown } }; error?: { data?: unknown } };
  if (err?.revert?.name) return err.revert.name;
  for (const d of [err?.data, err?.info?.error?.data, err?.error?.data]) {
    const hex = typeof d === "string" ? d : typeof (d as { data?: unknown })?.data === "string" ? (d as { data: string }).data : null;
    if (!hex || !/^0x[0-9a-f]{8}/i.test(hex)) continue;
    try {
      const parsed = readGame.interface.parseError(hex);
      if (parsed) return parsed.name;
    } catch {
      /* not one of ours */
    }
  }
  return undefined;
}

/**
 * Send a setup call and retry the failures that aren't the player's fault:
 * - the public RPC answers from several nodes, some a block behind, so the gas estimate can run against
 *   old state and revert with NoMatch / NotEnoughPlayers (`stale`);
 * - the transaction is mined but reverts because the block's FHE budget was used up (see revertedError);
 * - right after a top-up, a lagging node still sees a zero balance and refuses to estimate gas.
 * `done` lists errors that mean an earlier attempt already went through (e.g. AlreadyJoined).
 */
export async function sendWhenSynced(
  p: Player,
  method: string,
  args: unknown[],
  opts: { stale?: string[]; done?: string[]; tries?: number } = {},
): Promise<TransactionReceipt> {
  const tries = opts.tries ?? 8;
  for (let i = 0; ; i++) {
    try {
      return await waitTx(await sendTx(p, method, ...args));
    } catch (e) {
      const name = revertName(e);
      if (name && opts.done?.includes(name)) return null as unknown as TransactionReceipt;
      // A node that hasn't seen the sponsor's top-up yet estimates gas against a zero balance.
      const msg = String((e as { info?: { error?: { message?: string } }; message?: string })?.info?.error?.message || (e as Error)?.message || "");
      const staleBalance = !name && i < 4 && /exceeds allowance|insufficient funds/i.test(msg);
      const retryable = isReverted(e) || staleBalance || (!!name && !!opts.stale?.includes(name));
      if (!retryable || i >= tries - 1) throw e;
      await sleep(isReverted(e) ? 1500 : 2500);
    }
  }
}

export function friendlyError(e: unknown): string {
  const err = e as { shortMessage?: string; message?: string };
  if ((e as Error)?.name === "Late") return (e as Error).message;
  const name = revertName(e);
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
