import { HardhatEthersSigner } from "@nomicfoundation/hardhat-ethers/signers";
import { ethers, fhevm } from "hardhat";
import { time } from "@nomicfoundation/hardhat-network-helpers";
import { expect } from "chai";
import { FhevmType } from "@fhevm/hardhat-plugin";
import { BlindveinRush, BlindveinRush__factory } from "../types";

const CLAIM = true;
const SAMPLE = false;

describe("BlindveinRush", function () {
  let signers: HardhatEthersSigner[];
  let game: BlindveinRush;
  let addr: string;

  before(async function () {
    signers = await ethers.getSigners();
  });

  beforeEach(async function () {
    if (!fhevm.isMock) this.skip();
    const factory = (await ethers.getContractFactory("BlindveinRush")) as BlindveinRush__factory;
    game = (await factory.deploy()) as BlindveinRush;
    addr = await game.getAddress();
  });

  async function newMatch(players: HardhatEthersSigner[]): Promise<bigint> {
    await (await game.connect(players[0]).createMatch()).wait();
    const id = await game.matchCount();
    for (const p of players.slice(1)) await (await game.connect(p).joinMatch(id)).wait();
    await (await game.connect(players[0]).startMatch(id)).wait();
    return id;
  }

  async function play(id: bigint, p: HardhatEthersSigner, cell: number, claim: boolean) {
    const input = await fhevm.createEncryptedInput(addr, p.address).add8(cell).addBool(claim).encrypt();
    await (await game.connect(p).move(id, input.handles[0], input.handles[1], input.inputProof)).wait();
  }

  async function map(id: bigint) {
    const cells = await game.getCells(id);
    const out: number[] = [];
    for (const h of cells) out.push(Number(await fhevm.publicDecryptEuint(FhevmType.euint8, h)));
    return out;
  }

  async function scores(id: bigint, n: number) {
    const s = await game.getScores(id);
    const out: number[] = [];
    for (let i = 0; i < n; i++) out.push(Number(await fhevm.publicDecryptEuint(FhevmType.euint8, s[i])));
    return out;
  }

  it("2 players: contested claims bust, clean claims score, everything verifiable at the end", async function () {
    const [a, b] = signers;
    const id = await newMatch([a, b]);

    // round 0: both claim cell 5 -> collision
    await play(id, a, 5, CLAIM);
    await play(id, b, 5, CLAIM);
    // round 1: a samples 20, b claims 30
    await play(id, a, 20, SAMPLE);
    await play(id, b, 30, CLAIM);
    // round 2: a claims 20, b samples 0
    await play(id, a, 20, CLAIM);
    await play(id, b, 0, SAMPLE);
    // round 3: both sample
    await play(id, a, 1, SAMPLE);
    await play(id, b, 2, SAMPLE);

    const m = await game.getMatch(id);
    expect(m.phase).to.eq(2n); // Scoring

    // During the match: a can read her own sample, b cannot read a's moves
    const aMoves = await game.getMoves(id, 0);
    const aSample = Number(await fhevm.userDecryptEuint(FhevmType.euint8, aMoves.results[1], addr, a));
    const aClaimMark = Number(await fhevm.userDecryptEuint(FhevmType.euint8, aMoves.results[0], addr, a));
    expect(aClaimMark).to.eq(255);
    await expect(fhevm.userDecryptEuint(FhevmType.euint8, aMoves.results[1], addr, b)).to.be.rejected;
    await expect(fhevm.publicDecryptEuint(FhevmType.euint8, aMoves.targets[0])).to.be.rejected;

    await (await game.connect(b).finalize(id)).wait();
    const field = await map(id);
    expect(aSample).to.eq(field[20]);

    const [sa, sb] = await scores(id, 2);
    expect(sa).to.eq(field[20]); // cell 5 busted
    expect(sb).to.eq(field[30]);

    // Claims are public after scoring
    const t = Number(await fhevm.publicDecryptEuint(FhevmType.euint8, aMoves.targets[0]));
    expect(t).to.eq(5);
    const tSample = Number(await fhevm.publicDecryptEuint(FhevmType.euint8, aMoves.targets[1]));
    expect(tSample).to.be.gte(100); // sentinel: not a claim
  });

  it("a third claim silently becomes a sample", async function () {
    const [a, b] = signers;
    const id = await newMatch([a, b]);
    const cells = [3, 9, 15, 21];
    for (const c of cells) {
      await play(id, a, c, CLAIM);
      await play(id, b, 35 - c, SAMPLE);
    }
    const moves = await game.getMoves(id, 0);
    const r = [];
    for (let i = 0; i < 4; i++) r.push(Number(await fhevm.userDecryptEuint(FhevmType.euint8, moves.results[i], addr, a)));
    expect(r[0]).to.eq(255);
    expect(r[1]).to.eq(255);
    expect(r[2]).to.be.lte(17); // became samples
    expect(r[3]).to.be.lte(17);
    await (await game.finalize(id)).wait();
    const field = await map(id);
    expect(r[2]).to.eq(field[15]);
    expect((await scores(id, 2))[0]).to.eq(field[3] + field[9]);
  });

  it("claiming the same cell twice yourself busts it", async function () {
    const [a, b] = signers;
    const id = await newMatch([a, b]);
    await play(id, a, 7, CLAIM);
    await play(id, b, 1, SAMPLE);
    await play(id, a, 7, CLAIM);
    await play(id, b, 2, SAMPLE);
    for (let r = 0; r < 2; r++) {
      await play(id, a, 10 + r, SAMPLE);
      await play(id, b, 20 + r, SAMPLE);
    }
    await (await game.finalize(id)).wait();
    expect((await scores(id, 2))[0]).to.eq(0);
  });

  it("4 players with 8 claims fits in one finalize", async function () {
    const ps = signers.slice(0, 4);
    const id = await newMatch(ps);
    for (let r = 0; r < 4; r++) {
      for (let s = 0; s < 4; s++) {
        // everyone claims in rounds 0 and 1; seats 0 and 1 collide on cell 12 in round 0
        const cell = r === 0 && s < 2 ? 12 : s * 9 + r;
        await play(id, ps[s], cell, r < 2);
      }
    }
    const rc = await (await game.finalize(id)).wait();
    console.log("      finalize gas (4 players):", rc!.gasUsed.toString());
    const field = await map(id);
    const sc = await scores(id, 4);
    expect(sc[0]).to.eq(field[0 * 9 + 1]);
    expect(sc[1]).to.eq(field[1 * 9 + 1]);
    expect(sc[2]).to.eq(field[18] + field[19]);
    expect(sc[3]).to.eq(field[27] + field[28]);
  });

  it("lobby and turn rules", async function () {
    const [a, b, c] = signers;
    await (await game.connect(a).createMatch()).wait();
    const id = await game.matchCount();
    await expect(game.connect(a).startMatch(id)).to.be.revertedWithCustomError(game, "NotEnoughPlayers");
    await expect(game.connect(a).joinMatch(id)).to.be.revertedWithCustomError(game, "AlreadyJoined");
    await (await game.connect(b).joinMatch(id)).wait();
    await expect(game.connect(b).startMatch(id)).to.be.revertedWithCustomError(game, "NotHost");
    await (await game.connect(a).startMatch(id)).wait();
    await expect(game.connect(c).joinMatch(id)).to.be.revertedWithCustomError(game, "WrongPhase");

    await play(id, a, 1, SAMPLE);
    const again = await fhevm.createEncryptedInput(addr, a.address).add8(2).addBool(false).encrypt();
    await expect(game.connect(a).move(id, again.handles[0], again.handles[1], again.inputProof)).to.be.revertedWithCustomError(
      game,
      "AlreadyMoved",
    );
    const outsider = await fhevm.createEncryptedInput(addr, c.address).add8(2).addBool(false).encrypt();
    await expect(
      game.connect(c).move(id, outsider.handles[0], outsider.handles[1], outsider.inputProof),
    ).to.be.revertedWithCustomError(game, "NotPlayer");
    await expect(game.finalize(id)).to.be.revertedWithCustomError(game, "WrongPhase");
  });

  it("a stalled round can be closed after the timeout", async function () {
    const [a, b] = signers;
    const id = await newMatch([a, b]);
    await play(id, a, 4, CLAIM);
    await expect(game.closeRound(id)).to.be.revertedWithCustomError(game, "RoundStillOpen");
    await time.increase(11 * 60);
    await (await game.closeRound(id)).wait();
    expect((await game.getMatch(id)).round).to.eq(1n);
    for (let r = 1; r < 4; r++) {
      await play(id, a, 30 + r, SAMPLE);
      await play(id, b, 20 + r, SAMPLE);
    }
    await (await game.finalize(id)).wait();
    const field = await map(id);
    expect(await scores(id, 2)).to.deep.eq([field[4], 0]);
  });
});
