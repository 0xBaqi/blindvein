import { type Player } from "./chain";
import { CELLS, CLAIM_FEE, patchCells, patchOf, playMove } from "./moves";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * A practice opponent that runs in your browser with its own session wallet.
 * It plays by the same rules as you: it only knows what its own samples tell it.
 */
export class Bot {
  private running = false;
  private known = new Map<number, number>(); // cell -> grade (from its own samples)
  private claimed = new Set<number>();
  moves = 0;

  constructor(
    private p: Player,
    private matchId: bigint,
    private seat: number,
    private endsAt: number,
    private onMove: () => void,
  ) {}

  start() {
    if (this.running) return;
    this.running = true;
    this.loop();
  }

  stop() {
    this.running = false;
  }

  private choose(): { cell: number; claim: boolean } {
    // 1. Claim the best cell it has sampled, if it's clearly worth the fee.
    const best = [...this.known.entries()]
      .filter(([c, g]) => !this.claimed.has(c) && g >= CLAIM_FEE + 5)
      .sort((a, b) => b[1] - a[1])[0];
    if (best) return { cell: best[0], claim: true };

    // 2. A rich sample suggests a rich patch: sometimes gamble on a neighbour.
    for (const [c, g] of this.known) {
      if (g >= 13) {
        const n = patchCells(patchOf(c)).find((x) => !this.known.has(x) && !this.claimed.has(x));
        if (n !== undefined && Math.random() < 0.5) return { cell: n, claim: true };
      }
    }

    // 3. Otherwise explore: sample an untouched patch, else any unsampled cell.
    const explored = new Set([...this.known.keys()].map(patchOf));
    const fresh = Array.from({ length: CELLS }, (_, i) => i).filter((i) => !explored.has(patchOf(i)));
    const pool = fresh.length ? fresh : Array.from({ length: CELLS }, (_, i) => i).filter((i) => !this.known.has(i));
    const cell = pool[Math.floor(Math.random() * pool.length)] ?? Math.floor(Math.random() * CELLS);
    return { cell, claim: false };
  }

  private async loop() {
    await sleep(2500 + Math.random() * 2500);
    while (this.running && Date.now() / 1000 < this.endsAt - 12) {
      const { cell, claim } = this.choose();
      try {
        if (claim) this.claimed.add(cell);
        const { grade } = await playMove(this.p, this.matchId, this.seat, cell, claim);
        if (grade !== null) this.known.set(cell, grade);
        this.moves += 1;
        this.onMove();
      } catch {
        await sleep(4000);
      }
      await sleep(1500 + Math.random() * 3000);
    }
    this.running = false;
  }
}
