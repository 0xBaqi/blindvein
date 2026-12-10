import { LATE_MARGIN_S, type Player, ensureFunded } from "./chain";
import { playMove } from "./moves";
import { type Brain, choose } from "./botBrain";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * One move in flight at a time. The bot encrypts in the same browser as the player, so it must
 * never compete for the device: its encryptions run at lower priority than the player's, with a
 * fair share (every third proof) so it still plays a real match (see chain.ts).
 */
const LANES = 1;
/** Average pause before each move, in ms. The difficulty knob: lower is stronger. */
const THINK_MS = 4000;
/** Encryption-lane priority: the player's moves (0) go first, up to the fair-share limit. */
const BOT_PRIO = 1;
/** Don't start a move this close to the end: it takes 10-20 s to land and would revert. */
const CUTOFF_S = 20;

/**
 * A practice opponent that runs in your browser with its own session wallet.
 * It plays by the same rules as you: it only knows what its own samples tell it.
 * Strategy lives in botBrain.ts (pure, simulated offline).
 */
export class Bot {
  private running = false;
  private brain: Brain = { known: new Map(), claimed: new Set(), pending: new Set() };
  /** Measured seconds per move (queue + proof + block), starting from a phone-like guess. */
  private secsPerMove = 35;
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
    for (let lane = 0; lane < LANES; lane++) this.lane(lane);
  }

  stop() {
    this.running = false;
  }

  private timeLeft() {
    return this.endsAt - Date.now() / 1000;
  }

  private async lane(lane: number) {
    await sleep(2500 + lane * 4000 + Math.random() * 2500);
    while (this.running && this.timeLeft() > CUTOFF_S) {
      await sleep(THINK_MS * (0.6 + Math.random() * 0.8));
      if (!this.running || this.timeLeft() <= CUTOFF_S) break;
      const movesLeft = Math.max(1, Math.floor((this.timeLeft() - LATE_MARGIN_S) / this.secsPerMove));
      const pick = choose(this.brain, Math.random, movesLeft);
      if (!pick) {
        await sleep(3000);
        continue;
      }
      const { cell, claim } = pick;
      this.brain.pending.add(cell);
      // Mark claims up front and keep them marked even on error: a timed-out claim may
      // still land, and claiming the same cell twice would bust the bot's own claim.
      if (claim) this.brain.claimed.add(cell);
      const t0 = Date.now();
      try {
        const { grade } = await playMove(this.p, this.matchId, this.seat, cell, claim, undefined, {
          prio: BOT_PRIO,
          endsAt: this.endsAt,
        });
        if (grade !== null) this.brain.known.set(cell, grade);
        this.secsPerMove = (this.secsPerMove + (Date.now() - t0) / 1000) / 2;
        this.moves += 1;
        this.onMove();
        if (this.moves % 4 === 0) ensureFunded(this.p.address).catch(() => undefined);
      } catch {
        await sleep(4000);
      } finally {
        this.brain.pending.delete(cell);
      }
    }
  }
}
