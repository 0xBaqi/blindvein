import { LATE_MARGIN_S, provider, type Player, encryptMove, isReverted, isSet, lateError, readGame, sendTx, userDecrypt, waitTx } from "./chain";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
export const CELLS = 36;
export const SIZE = 6;
export const CLAIM_MARK = 255;
export const CLAIM_FEE = 6;
export const MAX_GRADE = 17;

export const cellName = (i: number) => `${"ABCDEF"[i % SIZE]}${Math.floor(i / SIZE) + 1}`;
export const patchOf = (i: number) => Math.floor(Math.floor(i / SIZE) / 2) * 3 + Math.floor((i % SIZE) / 2);
export const patchCells = (p: number) => {
  const r0 = Math.floor(p / 3) * 2;
  const c0 = (p % 3) * 2;
  return [r0 * SIZE + c0, r0 * SIZE + c0 + 1, (r0 + 1) * SIZE + c0, (r0 + 1) * SIZE + c0 + 1];
};

/**
 * Encrypt and send one sealed move, wait for it to land, and (for samples) decrypt the private result.
 * `onStage` reports progress for the UI. Encryption runs one move at a time for the whole page (see chain.ts).
 */
export async function playMove(
  p: Player,
  matchId: bigint,
  seat: number,
  cell: number,
  claim: boolean,
  onStage?: (s: "queued" | "encrypting" | "sending" | "confirming" | "decrypting") => void,
  opts: { prio?: number; endsAt?: number } = {},
): Promise<{ grade: number | null }> {
  onStage?.("queued");
  const enc = await encryptMove(p.address, cell, claim, opts.prio ?? 0, () => onStage?.("encrypting"), opts.endsAt);
  // A move sealed too close to the end would land after the clock and revert: don't send it.
  if (opts.endsAt && Date.now() / 1000 > opts.endsAt - LATE_MARGIN_S) throw lateError();
  let rc;
  for (let attempt = 0; ; attempt++) {
    onStage?.("sending");
    const tx = await sendTx(p, "move", matchId, enc.handles[0], enc.handles[1], enc.inputProof);
    onStage?.("confirming");
    try {
      rc = await waitTx(tx);
      break;
    } catch (e) {
      // Mined in the block at the deadline: the contract said TimeUp. Report it as late, not broken.
      // Check the chain's clock too: a phone clock running behind would call a TimeUp revert "failed".
      if (opts.endsAt && (Date.now() / 1000 > opts.endsAt - LATE_MARGIN_S || (await chainPastDeadline(opts.endsAt)))) throw lateError();
      // Reverted because the block's FHE budget ran out (other apps on Sepolia): send it again.
      if (!isReverted(e) || attempt >= 2) throw e;
    }
  }
  let idx = -1;
  for (const log of rc.logs) {
    try {
      const parsed = p.game.interface.parseLog(log);
      if (parsed?.name === "Moved") idx = Number(parsed.args[2]);
    } catch {
      /* other logs */
    }
  }
  if (claim) return { grade: null };
  onStage?.("decrypting");
  let handle = "";
  for (let i = 0; i < 20 && !isSet(handle); i++) {
    const results = (await readGame.getResults(matchId, seat)) as string[];
    if (idx >= 0 && idx < results.length) handle = results[idx];
    if (!isSet(handle)) await sleep(1500);
  }
  const res = await userDecrypt(p, [handle]);
  const v = res.get(handle.toLowerCase());
  return { grade: v === undefined || v === CLAIM_MARK ? null : v };
}

/** True when the latest Sepolia block is at or past the match's end (moves mined then revert TimeUp). */
async function chainPastDeadline(endsAt: number): Promise<boolean> {
  try {
    const b = await provider.getBlock("latest");
    return !!b && b.timestamp >= endsAt;
  } catch {
    return false;
  }
}
