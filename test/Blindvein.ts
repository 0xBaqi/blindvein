import { HardhatEthersSigner } from "@nomicfoundation/hardhat-ethers/signers";
import { ethers, fhevm } from "hardhat";
import { time } from "@nomicfoundation/hardhat-network-helpers";
import { expect } from "chai";
import { FhevmType } from "@fhevm/hardhat-plugin";
import { Blindvein, Blindvein__factory } from "../types";

const SOLO_OFFSET = 1n << 128n;

describe("Blindvein", function () {
  let deployer: HardhatEthersSigner;
  let alice: HardhatEthersSigner;
  let bob: HardhatEthersSigner;
  let game: Blindvein;
  let addr: string;

  before(async function () {
    [deployer, alice, bob] = await ethers.getSigners();
  });

  beforeEach(async function () {
    if (!fhevm.isMock) this.skip();
    const factory = (await ethers.getContractFactory("Blindvein")) as Blindvein__factory;
    game = (await factory.deploy()) as Blindvein;
    addr = await game.getAddress();
  });

  async function enc(player: HardhatEthersSigner, cell: number) {
    return fhevm.createEncryptedInput(addr, player.address).add8(cell).encrypt();
  }

  async function drill(player: HardhatEthersSigner, fieldId: bigint, cell: number) {
    const input = await enc(player, cell);
    await (await game.connect(player).drill(fieldId, input.handles[0], input.inputProof)).wait();
  }

  async function stake(player: HardhatEthersSigner, fieldId: bigint, cell: number) {
    const input = await enc(player, cell);
    await (await game.connect(player).stake(fieldId, input.handles[0], input.inputProof)).wait();
  }

  async function publicMap(fieldId: bigint): Promise<number[]> {
    const cells = await game.getCells(fieldId);
    const out: number[] = [];
    for (const h of cells) out.push(Number(await fhevm.publicDecryptEuint(FhevmType.euint8, h)));
    return out;
  }

  async function openSolo(player: HardhatEthersSigner): Promise<bigint> {
    await (await game.connect(player).openSolo()).wait();
    return SOLO_OFFSET + (await game.soloCount());
  }

  it("solo round: drill results are private, map and score verify after staking", async function () {
    const fieldId = await openSolo(alice);

    await drill(alice, fieldId, 0);
    await drill(alice, fieldId, 14);
    const play = await game.getPlay(fieldId, alice.address);
    expect(play.drills).to.eq(2);

    // Alice can read her own core samples
    const r0 = Number(await fhevm.userDecryptEuint(FhevmType.euint8, play.drillResults[0], addr, alice));
    const r1 = Number(await fhevm.userDecryptEuint(FhevmType.euint8, play.drillResults[1], addr, alice));

    // Bob cannot read Alice's sample
    await expect(fhevm.userDecryptEuint(FhevmType.euint8, play.drillResults[0], addr, bob)).to.be.rejected;

    // Nobody can publicly decrypt the map before the field closes
    const cellsBefore = await game.getCells(fieldId);
    await expect(fhevm.publicDecryptEuint(FhevmType.euint8, cellsBefore[0])).to.be.rejected;

    await stake(alice, fieldId, 14);
    const [, revealed] = await game.getField(fieldId);
    expect(revealed).to.eq(true);

    const map = await publicMap(fieldId);
    expect(map[0]).to.eq(r0);
    expect(map[14]).to.eq(r1);
    for (const v of map) expect(v).to.be.within(0, 17);

    const after = await game.getPlay(fieldId, alice.address);
    const score = Number(await fhevm.publicDecryptEuint(FhevmType.euint8, after.score));
    expect(score).to.eq(map[14] * 10 + 2 * 6);

    // Anyone can reveal where she staked and check it
    await (await game.connect(bob).revealSite(fieldId, alice.address)).wait();
    const site = Number(await fhevm.publicDecryptEuint(FhevmType.euint8, after.site));
    expect(site).to.eq(14);
  });

  it("gold is correlated in 2x2 blocks", async function () {
    const fieldId = await openSolo(alice);
    await stake(alice, fieldId, 0);
    const map = await publicMap(fieldId);
    for (let br = 0; br < 3; br++) {
      for (let bc = 0; bc < 3; bc++) {
        const vals = [0, 1].flatMap((dr) => [0, 1].map((dc) => map[(br * 2 + dr) * 6 + bc * 2 + dc]));
        // same block: values share 2*block and differ only by noise 0..3
        expect(Math.max(...vals) - Math.min(...vals)).to.be.at.most(3);
      }
    }
  });

  it("enforces drill limit, single claim, and no play after staking", async function () {
    const fieldId = await openSolo(alice);
    for (let i = 0; i < 4; i++) await drill(alice, fieldId, i);
    const input = await enc(alice, 5);
    await expect(game.connect(alice).drill(fieldId, input.handles[0], input.inputProof)).to.be.revertedWithCustomError(
      game,
      "NoDrillsLeft",
    );
    await stake(alice, fieldId, 3);
    const again = await enc(alice, 4);
    await expect(game.connect(alice).stake(fieldId, again.handles[0], again.inputProof)).to.be.revertedWithCustomError(
      game,
      "FieldClosed",
    );
    const play = await game.getPlay(fieldId, alice.address);
    const map = await publicMap(fieldId);
    expect(Number(await fhevm.publicDecryptEuint(FhevmType.euint8, play.score))).to.eq(map[3] * 10);
  });

  it("solo fields belong to their opener", async function () {
    const fieldId = await openSolo(alice);
    const input = await enc(bob, 0);
    await expect(game.connect(bob).drill(fieldId, input.handles[0], input.inputProof)).to.be.revertedWithCustomError(
      game,
      "NotYourField",
    );
  });

  it("out-of-range index scores zero grade", async function () {
    const fieldId = await openSolo(alice);
    await stake(alice, fieldId, 200);
    const play = await game.getPlay(fieldId, alice.address);
    expect(Number(await fhevm.publicDecryptEuint(FhevmType.euint8, play.score))).to.eq(4 * 6);
  });

  it("daily field: shared, scores public, map hidden until the day ends", async function () {
    await (await game.openDaily()).wait();
    const fieldId = await game.todayId();
    await expect(game.openDaily()).to.be.revertedWithCustomError(game, "AlreadyOpen");

    await drill(alice, fieldId, 7);
    await stake(alice, fieldId, 7);
    await stake(bob, fieldId, 30);
    expect(await game.getPlayers(fieldId)).to.deep.eq([alice.address, bob.address]);

    // Scores are public right away; sites and the map are not
    const a = await game.getPlay(fieldId, alice.address);
    const aliceScore = Number(await fhevm.publicDecryptEuint(FhevmType.euint8, a.score));
    const cells = await game.getCells(fieldId);
    await expect(fhevm.publicDecryptEuint(FhevmType.euint8, cells[7])).to.be.rejected;
    await expect(game.revealField(fieldId)).to.be.revertedWithCustomError(game, "FieldStillOpen");
    await expect(game.revealSite(fieldId, alice.address)).to.be.revertedWithCustomError(game, "NotRevealed");

    await time.increase(24 * 60 * 60);
    const late = await enc(alice, 1);
    await expect(game.connect(deployer).stake(fieldId, late.handles[0], late.inputProof)).to.be.revertedWithCustomError(
      game,
      "FieldClosed",
    );

    await (await game.connect(deployer).revealField(fieldId)).wait();
    const map = await publicMap(fieldId);
    expect(aliceScore).to.eq(map[7] * 10 + 3 * 6);
  });
});
