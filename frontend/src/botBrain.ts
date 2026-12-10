/**
 * The bot's decision logic, kept free of chain code so it can be simulated offline.
 *
 * It uses only what the rules make public: each 2x2 patch has a base grade 2*r (r in 0..7),
 * and each cell is base + n (n in 0..3). So one sample pins a patch's base to two or three
 * values, and every cell in the patch is within 3 of it. The bot never sees the field or
 * anyone else's moves; it only knows its own samples.
 */
export const SIZE = 6;
export const CELLS = 36;
export const CLAIM_FEE = 6;

export const patchOf = (i: number) => Math.floor(Math.floor(i / SIZE) / 2) * 3 + Math.floor((i % SIZE) / 2);
export const patchCells = (p: number) => {
  const r0 = Math.floor(p / 3) * 2;
  const c0 = (p % 3) * 2;
  return [r0 * SIZE + c0, r0 * SIZE + c0 + 1, (r0 + 1) * SIZE + c0, (r0 + 1) * SIZE + c0 + 1];
};

/** Possible base grades of a patch given the samples taken in it. */
export function baseCandidates(samples: number[]): number[] {
  const out: number[] = [];
  for (let b = 0; b <= 14; b += 2) if (samples.every((s) => s >= b && s <= b + 3)) out.push(b);
  return out.length ? out : [0];
}

/** Expected and worst-case grade of an unsampled cell in a patch. */
export function estimate(samples: number[]): { mean: number; min: number } {
  if (!samples.length) return { mean: 8.5, min: 0 };
  const c = baseCandidates(samples);
  return { mean: c.reduce((a, b) => a + b, 0) / c.length + 1.5, min: Math.min(...c) };
}

export type Brain = {
  known: Map<number, number>; // cell -> grade, from own samples
  claimed: Set<number>; // cells it has claimed (never claim twice: that busts yourself)
  pending: Set<number>; // cells with a move in flight
};

export type Choice = { cell: number; claim: boolean } | null;

const shuffle = <T>(a: T[], rnd: () => number) => {
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rnd() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
};

/**
 * Pick the next move. `movesLeft` is how many more moves (this one included) can still land before
 * the clock. On a phone a move takes ~30 s, so a match may only allow 4-5: when the budget is that
 * small, exploring is wasted, and an unsampled cell (expected 8.5 vs a fee of 6) is still a profit.
 */
export function choose(b: Brain, rnd: () => number = Math.random, movesLeft = Infinity): Choice {
  const busy = (c: number) => b.claimed.has(c) || b.pending.has(c);
  const samplesIn = (p: number) => patchCells(p).filter((c) => b.known.has(c)).map((c) => b.known.get(c)!);

  // 1. Claims worth making, best first: sampled cells at 9+, and unsampled cells whose
  //    patch makes them a likely profit (worst case 8+, or expected 9.5+).
  const claims: { cell: number; value: number }[] = [];
  for (let c = 0; c < CELLS; c++) {
    if (busy(c)) continue;
    if (b.known.has(c)) {
      const g = b.known.get(c)!;
      if (g >= CLAIM_FEE + 3) claims.push({ cell: c, value: g });
      continue;
    }
    const s = samplesIn(patchOf(c));
    if (!s.length) continue;
    const e = estimate(s);
    if (e.min >= CLAIM_FEE + 2 || e.mean >= CLAIM_FEE + 3.5) claims.push({ cell: c, value: e.mean - 0.5 });
  }
  claims.sort((x, y) => y.value - x.value || x.cell - y.cell);
  if (claims.length) return { cell: claims[0].cell, claim: true };

  // 1b. Out of time to explore: claim the best expected cell left, sampled patch or not.
  if (movesLeft <= 2) {
    const blind: { cell: number; value: number }[] = [];
    for (let c = 0; c < CELLS; c++) {
      if (busy(c) || b.known.has(c)) continue;
      const value = estimate(samplesIn(patchOf(c))).mean;
      if (value >= CLAIM_FEE + 2) blind.push({ cell: c, value: value + rnd() * 0.01 });
    }
    blind.sort((x, y) => y.value - x.value);
    if (blind.length) return { cell: blind[0].cell, claim: true };
    return null;
  }

  // 2. Explore: sample one cell in each patch nobody (of ours) has looked at yet.
  const pendingPatches = new Set([...b.pending].map(patchOf));
  const unexplored = shuffle(
    Array.from({ length: 9 }, (_, p) => p).filter((p) => !samplesIn(p).length && !pendingPatches.has(p)),
    rnd,
  );
  for (const p of unexplored) {
    const free = patchCells(p).filter((c) => !busy(c));
    if (free.length) return { cell: free[Math.floor(rnd() * free.length)], claim: false };
  }

  // 3. Resolve borderline patches (expected 7..9): one more sample can turn them into claims.
  const borderline = Array.from({ length: 9 }, (_, p) => p)
    .map((p) => ({ p, s: samplesIn(p) }))
    .filter(({ p, s }) => s.length && !pendingPatches.has(p) && estimate(s).mean >= CLAIM_FEE + 1)
    .sort((x, y) => estimate(y.s).mean - estimate(x.s).mean);
  for (const { p } of borderline) {
    const free = patchCells(p).filter((c) => !busy(c) && !b.known.has(c));
    if (free.length) return { cell: free[0], claim: false };
  }

  // Nothing worth a fee or a sample left.
  return null;
}
