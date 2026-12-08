import { HardhatEthersSigner } from "@nomicfoundation/hardhat-ethers/signers";
import { ethers, fhevm, deployments } from "hardhat";
import { expect } from "chai";
import { FhevmType } from "@fhevm/hardhat-plugin";
import { Blindvein } from "../types";

/** End-to-end round on Sepolia: open a practice field, sample twice, stake, verify against the revealed map. */
describe("BlindveinSepolia", function () {
  let player: HardhatEthersSigner;
  let game: Blindvein;
  let addr: string;

  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  async function retry<T>(fn: () => Promise<T>, tries = 15): Promise<T> {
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
    const d = await deployments.get("Blindvein");
    addr = d.address;
    game = (await ethers.getContractAt("Blindvein", addr)) as unknown as Blindvein;
    [player] = await ethers.getSigners();
  });

  it("plays and verifies a full practice round", async function () {
    this.timeout(15 * 60 * 1000);

    const rc = await (await game.connect(player).openSolo()).wait();
    const ev = rc!.logs.map((l) => game.interface.parseLog(l)).find((p) => p?.name === "FieldOpened");
    const fieldId = ev!.args[0] as bigint;
    console.log("practice field", fieldId.toString());

    const cells = [7, 20];
    for (const c of cells) {
      const input = await fhevm.createEncryptedInput(addr, player.address).add8(c).encrypt();
      await (await game.connect(player).drill(fieldId, input.handles[0], input.inputProof)).wait();
      console.log("sampled", c);
    }

    const ZERO = "0x" + "0".repeat(64);
    const mine: number[] = [];
    for (let i = 0; i < cells.length; i++) {
      const v = await retry(async () => {
        const play = await game.getPlay(fieldId, player.address);
        if (play.drillResults[i] === ZERO) throw new Error("state not yet visible");
        return fhevm.userDecryptEuint(FhevmType.euint8, play.drillResults[i], addr, player);
      });
      mine.push(Number(v));
    }
    console.log("my samples", mine);

    const best = mine[0] >= mine[1] ? cells[0] : cells[1];
    const input = await fhevm.createEncryptedInput(addr, player.address).add8(best).encrypt();
    await (await game.connect(player).stake(fieldId, input.handles[0], input.inputProof)).wait();
    console.log("staked", best);

    const score = Number(
      await retry(async () => {
        const after = await game.getPlay(fieldId, player.address);
        if (after.score === ZERO) throw new Error("state not yet visible");
        return fhevm.publicDecryptEuint(FhevmType.euint8, after.score);
      }),
    );
    const handles = await game.getCells(fieldId);
    const map: number[] = [];
    for (const h of handles) map.push(Number(await retry(() => fhevm.publicDecryptEuint(FhevmType.euint8, h))));
    console.log("map", map.join(","), "score", score);

    expect(map[cells[0]]).to.eq(mine[0]);
    expect(map[cells[1]]).to.eq(mine[1]);
    expect(score).to.eq(map[best] * 10 + 2 * 6);
  });
});
