import { HardhatEthersSigner } from "@nomicfoundation/hardhat-ethers/signers";
import { ethers, fhevm } from "hardhat";
import { time } from "@nomicfoundation/hardhat-network-helpers";
import { expect } from "chai";
import { FhevmType } from "@fhevm/hardhat-plugin";
import { BlindveinMatch, BlindveinMatch__factory } from "../types";

const CLAIM = true;
const SAMPLE = false;
const FEE = 6;

describe("BlindveinMatch", function () {
  let signers: HardhatEthersSigner[];
  let game: BlindveinMatch;
  let addr: string;

  before(async function () {
    signers = await ethers.getSigners();
  });

  beforeEach(async function () {
    if (!fhevm.isMock) this.skip();
    const factory = (await ethers.getContractFactory("BlindveinMatch")) as BlindveinMatch__factory;
    game = (await factory.deploy()) as BlindveinMatch;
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
    return (await game.connect(p).move(id, input.handles[0], input.handles[1], input.inputProof)).wait();
  }

  async function finish(id: bigint, n: number) {
    await time.increase(4 * 60 + 1);
    for (let s = 0; s < n; s++) await (await game.scoreSeat(id, s)).wait();
  }

  async function pub(h: string, t = FhevmType.euint8) {
    return Number(await fhevm.publicDecryptEuint(t, h));
  }

  async function map(id: bigint) {
    const out: number[] = [];
    for (const h of await game.getCells(id)) out.push(await pub(h));
    return out;
  }

  async function score(id: bigint, seat: number) {
    return pub((await game.getSeat(id, seat)).score, FhevmType.euint16);
  }

  const expected = (gains: number[], claims: number) => Math.max(0, gains.reduce((a, b) => a + b, 0) - FEE * claims);

  it("free play: unlimited moves, private samples, collisions bust, fee per claim", async function () {
    const [a, b] = signers;
    const id = await newMatch([a, b]);

    await play(id, a, 10, SAMPLE);
    await play(id, a, 10, CLAIM);
    await play(id, a, 11, CLAIM);
    await play(id, a, 30, CLAIM);
    await play(id, b, 30, CLAIM); // collides with a on 30
    await play(id, b, 0, CLAIM);
    await play(id, b, 1, SAMPLE);

    const m = await game.getMatch(id);
    expect(m.moveCount[0]).to.eq(4n);
    expect(m.moveCount[1]).to.eq(3n);

    const aRes = await game.getResults(id, 0);
    const aSample = Number(await fhevm.userDecryptEuint(FhevmType.euint8, aRes[0], addr, a));
    expect(Number(await fhevm.userDecryptEuint(FhevmType.euint8, aRes[1], addr, a))).to.eq(255);
    await expect(fhevm.userDecryptEuint(FhevmType.euint8, aRes[0], addr, b)).to.be.rejected;

    // Nothing is public before the end, and scoring can't start early
    await expect(pub((await game.getCells(id))[0])).to.be.rejected;
    await expect(game.scoreSeat(id, 0)).to.be.revertedWithCustomError(game, "StillRunning");

    await finish(id, 2);
    expect((await game.getMatch(id)).phase).to.eq(2n);
    const f = await map(id);
    expect(aSample).to.eq(f[10]);
    expect(await score(id, 0)).to.eq(expected([f[10], f[11]], 3));
    expect(await score(id, 1)).to.eq(expected([f[0]], 2));

    // public verification data
    const busted = BigInt(await fhevm.publicDecryptEuint(FhevmType.euint64, await game.getBusted(id)));
    expect(busted).to.eq(1n << 30n);
    const aSeat = await game.getSeat(id, 0);
    expect(BigInt(await fhevm.publicDecryptEuint(FhevmType.euint64, aSeat.claims))).to.eq((1n << 10n) | (1n << 11n) | (1n << 30n));
    expect(await pub(aSeat.claimCount)).to.eq(3);
  });

  it("claiming your own cell twice busts it", async function () {
    const [a, b] = signers;
    const id = await newMatch([a, b]);
    await play(id, a, 5, CLAIM);
    await play(id, a, 5, CLAIM);
    await play(id, b, 6, SAMPLE);
    await finish(id, 2);
    expect(await score(id, 0)).to.eq(0);
  });

  it("score floors at zero", async function () {
    const [a, b] = signers;
    const id = await newMatch([a, b]);
    for (let i = 0; i < 4; i++) {
      await play(id, a, 20, CLAIM); // all busted
    }
    await finish(id, 2);
    expect(await score(id, 0)).to.eq(0);
    expect(await score(id, 1)).to.eq(0);
  });

  it("4 players, many claims: every scoreSeat fits Zama's limits", async function () {
    const ps = signers.slice(0, 4);
    const id = await newMatch(ps);
    for (let s = 0; s < 4; s++) {
      for (let k = 0; k < 4; k++) await play(id, ps[s], s * 9 + k, CLAIM);
    }
    await play(id, ps[3], 0, CLAIM); // bust seat 0's cell 0
    await time.increase(4 * 60 + 1);
    let maxGas = 0n;
    for (let s = 0; s < 4; s++) {
      const rc = await (await game.scoreSeat(id, s)).wait();
      if (rc!.gasUsed > maxGas) maxGas = rc!.gasUsed;
    }
    console.log("      max scoreSeat gas:", maxGas.toString());
    const f = await map(id);
    expect(await score(id, 0)).to.eq(expected([f[1], f[2], f[3]], 4));
    expect(await score(id, 3)).to.eq(expected([f[27], f[28], f[29], f[30]], 5));
  });

  it("rules: time limit, lobby, seats", async function () {
    const [a, b, c] = signers;
    await (await game.connect(a).createMatch()).wait();
    const id = await game.matchCount();
    await expect(game.connect(a).startMatch(id)).to.be.revertedWithCustomError(game, "NotEnoughPlayers");
    await (await game.connect(b).joinMatch(id)).wait();
    await expect(game.connect(b).startMatch(id)).to.be.revertedWithCustomError(game, "NotHost");
    const early = await fhevm.createEncryptedInput(addr, a.address).add8(1).addBool(false).encrypt();
    await expect(game.connect(a).move(id, early.handles[0], early.handles[1], early.inputProof)).to.be.revertedWithCustomError(
      game,
      "WrongPhase",
    );
    await (await game.connect(a).startMatch(id)).wait();
    await expect(game.connect(c).joinMatch(id)).to.be.revertedWithCustomError(game, "WrongPhase");
    const outsider = await fhevm.createEncryptedInput(addr, c.address).add8(1).addBool(false).encrypt();
    await expect(
      game.connect(c).move(id, outsider.handles[0], outsider.handles[1], outsider.inputProof),
    ).to.be.revertedWithCustomError(game, "NotPlayer");
    await time.increase(4 * 60 + 1);
    const late = await fhevm.createEncryptedInput(addr, a.address).add8(1).addBool(false).encrypt();
    await expect(game.connect(a).move(id, late.handles[0], late.handles[1], late.inputProof)).to.be.revertedWithCustomError(
      game,
      "TimeUp",
    );
    await (await game.scoreSeat(id, 0)).wait();
    await expect(game.scoreSeat(id, 0)).to.be.revertedWithCustomError(game, "AlreadyScored");
    await expect(game.scoreSeat(id, 2)).to.be.revertedWithCustomError(game, "BadSeat");
  });
});
