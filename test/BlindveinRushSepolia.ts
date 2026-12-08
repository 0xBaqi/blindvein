import { ethers, fhevm, deployments } from "hardhat";
import { expect } from "chai";
import { FhevmType } from "@fhevm/hardhat-plugin";
import { BlindveinRush } from "../types";

/** A real 2-player match on Sepolia: sealed moves, a deliberate collision, encrypted scoring, public verification. */
describe("BlindveinRushSepolia", function () {
  const ZERO = "0x" + "0".repeat(64);
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  async function retry<T>(fn: () => Promise<T>, tries = 20): Promise<T> {
    let last: unknown;
    for (let i = 0; i < tries; i++) {
      try {
        return await fn();
      } catch (e) {
        last = e;
        await sleep(4000);
      }
    }
    throw last;
  }

  before(async function () {
    if (fhevm.isMock) this.skip();
  });

  it("plays and verifies a full 2-player match", async function () {
    this.timeout(30 * 60 * 1000);
    const d = await deployments.get("BlindveinRush");
    const addr = d.address;
    const game = (await ethers.getContractAt("BlindveinRush", addr)) as unknown as BlindveinRush;
    const [a, b] = await ethers.getSigners();

    const rc = await (await game.connect(a).createMatch()).wait();
    const id = rc!.logs.map((l) => game.interface.parseLog(l)).find((p) => p?.name === "MatchCreated")!.args[0] as bigint;
    console.log("match", id.toString());
    await (await game.connect(b).joinMatch(id)).wait();
    await retry(async () => {
      if (Number((await game.getMatch(id)).playerCount) !== 2) throw new Error("join not visible");
    });
    await (await game.connect(a).startMatch(id)).wait();
    await retry(async () => {
      if (Number((await game.getMatch(id)).phase) !== 1) throw new Error("start not visible");
    });

    // [cell, claim] per round for each player. Both claim cell 14 in round 0 -> busted.
    const plan: Record<string, [number, boolean][]> = {
      a: [
        [14, true],
        [3, false],
        [3, true],
        [30, false],
      ],
      b: [
        [14, true],
        [27, true],
        [8, false],
        [9, false],
      ],
    };
    for (let r = 0; r < 4; r++) {
      for (const [name, p] of [
        ["a", a],
        ["b", b],
      ] as const) {
        const [cell, claim] = plan[name][r];
        const input = await fhevm.createEncryptedInput(addr, p.address).add8(cell).addBool(claim).encrypt();
        await (await game.connect(p).move(id, input.handles[0], input.handles[1], input.inputProof)).wait();
      }
      await retry(async () => {
        const m = await game.getMatch(id);
        if (Number(m.round) !== Math.min(r + 1, 3) || (r === 3 && Number(m.phase) !== 2)) throw new Error("round not visible");
      });
      console.log("round", r + 1, "done");
    }

    // a reads her own sample from round 1 (cell 3)
    const aSample = Number(
      await retry(async () => {
        const mv = await game.getMoves(id, 0);
        if (mv.results[1] === ZERO) throw new Error("not visible");
        return fhevm.userDecryptEuint(FhevmType.euint8, mv.results[1], addr, a);
      }),
    );

    await (await game.connect(b).finalize(id)).wait();
    await retry(async () => {
      if (Number((await game.getMatch(id)).phase) !== 3) throw new Error("finalize not visible");
    });

    const cells = await game.getCells(id);
    const map: number[] = [];
    for (const h of cells) map.push(Number(await retry(() => fhevm.publicDecryptEuint(FhevmType.euint8, h))));
    const sc = await game.getScores(id);
    const sa = Number(await retry(() => fhevm.publicDecryptEuint(FhevmType.euint8, sc[0])));
    const sb = Number(await retry(() => fhevm.publicDecryptEuint(FhevmType.euint8, sc[1])));
    console.log("map", map.join(","), "scores", sa, sb, "a sampled cell 3:", aSample);

    expect(aSample).to.eq(map[3]);
    expect(sa).to.eq(map[3]); // cell 14 busted
    expect(sb).to.eq(map[27]);
  });
});
