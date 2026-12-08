# Blindvein

**The gold is onchain. Nobody can see it.**

Blindvein is a prospecting game built on [Zama's FHEVM](https://docs.zama.org/protocol). Every goldfield is a 6×6 map of hidden gold grades, generated onchain with encrypted randomness. No player, no deployer and no contract owner can read it. You take core samples that only you can read, stake a claim that nobody can copy, and when the field closes the whole map is decrypted publicly so anyone can check every score.

Built for the Zama Developer Program Mainnet Season 5: Confidential Gaming.

- **Play:** https://blindvein.baronal.xyz
- **Rush (matches), Sepolia:** [`0xFA2a4692A224821e85bC8C360b23d228B577A532`](https://sepolia.etherscan.io/address/0xFA2a4692A224821e85bC8C360b23d228B577A532)
- **Daily + Practice, Sepolia:** [`0x008c072258f2Eb7115b79A69CA9bB945DC5da171`](https://sepolia.etherscan.io/address/0x008c072258f2Eb7115b79A69CA9bB945DC5da171)

## Rush: 2–4 player matches

The main mode. One hidden goldfield, 2–4 prospectors, 4 rounds.

- Every round, **every player makes one sealed move at the same time**: **Sample** a cell (only you learn its grade) or **Claim** a cell (max 2 per match).
- Both *where* you moved and *what kind* of move it was are encrypted. Opponents only see "sealed ✓".
- **A cell claimed more than once is busted** and pays nobody, including if you claim it twice yourself. Do you claim the patch you found, or is your rival sampling the same area?
- After round 4, anyone calls `finalize()`. The contract compares **every claim with every other claim under encryption** (`FHE.eq` on two players' ciphertexts), zeroes collisions, totals scores, then makes the map, every claim and every score publicly decryptable. The app recomputes all scores from the public data and shows ✓.
- Invite friends with a link (`?match=<id>`). Stalled rounds can be closed after 10 minutes (`closeRound`), and players who didn't move pass.

Why FHE: simultaneous sealed moves on a public chain need commit-reveal, where players must come back to reveal and a losing player can just refuse. Collision busting would also require revealing everyone's claims to compute it. Here the contract resolves collisions without any move ever being decrypted, and nobody (not the host, not the deployer) ever knows the map until the end.

Verified on Sepolia (match #2): both players claimed C3 (15 g/t), which busted for both. Remaining scores were 16 and 9, matching the revealed map.

## Daily and Practice (solo)

1. **Sample.** Pick a cell and take a core sample. Your cell choice is encrypted in your browser, and the result is readable only by you. You get up to 4.
2. **Stake.** Pick one cell to claim. Your claim is encrypted too, so nobody can copy a strong player.
3. **Score.** `score = grade × 10 + 6 × unused samples`. Every sample costs points, so each one is a trade-off between information and score. Gold runs in 2×2 patches, so a sample tells you about its neighbours.
4. **Reveal.** When the field closes, the full map becomes publicly decryptable. The app checks your score and every sample against it.

There are two ways to play:

- **Today's goldfield.** One shared map per UTC day with a live public leaderboard. Scores are public as soon as they're staked; positions and the map stay hidden until the day ends.
- **Practice.** A private map that reveals the moment you stake, so a full round can be played and verified in a few minutes.

## Why this needs FHE

On a public chain, any hidden state is either readable from storage or held by someone. Commit-reveal hides a player's own choice, but it can't hide a map that *nobody* is allowed to know. Someone would have to generate it, and that person could cheat. Blindvein needs three things at once:

- **A secret nobody holds.** The map comes from `FHE.randEuint8` and stays encrypted. The contract can compute on it, but no party can read it.
- **Private reads of shared state.** A sample is a new ciphertext that the contract selects from the encrypted map using an *encrypted* index (`FHE.eq` + `FHE.select` over all 36 cells). Only the sampler is granted ACL access to it, so other players learn neither where you looked nor what you found.
- **Hidden choices scored against hidden state.** Your claim is scored onchain without decrypting either the claim or the map. Only the score is made public.

After the field closes, `FHE.makePubliclyDecryptable` opens the map, and anyone can call `revealSite` for any player. Every score becomes independently verifiable with no trusted server.

## Fairness

- **Randomness:** generated onchain by the FHEVM coprocessor, encrypted from birth. Nobody sees it at generation time, including whoever triggers it.
- **Equal information:** sample and claim positions are encrypted inputs, so watching the mempool or storage reveals nothing useful.
- **Verifiable:** after reveal, the full map, every score and (on request) every claim position are public plaintext, backed by Zama's KMS decryption proofs.

## Contract overview

`contracts/Blindvein.sol`

| Function | What it does |
| --- | --- |
| `openDaily()` | Generates today's shared field (UTC day id). Anyone can call it once per day. |
| `openSolo()` | Generates a private practice field for the caller. |
| `drill(fieldId, encIndex, proof)` | Takes a core sample at an encrypted cell index. The result is readable only by the caller. Max 4. |
| `stake(fieldId, encIndex, proof)` | Stakes a claim at an encrypted cell index. The score becomes publicly decryptable. Practice fields reveal immediately. |
| `revealField(fieldId)` | After a daily field closes, makes the whole map publicly decryptable. |
| `revealSite(fieldId, player)` | After reveal, makes a player's claim position public. |

`contracts/BlindveinRush.sol`

| Function | What it does |
| --- | --- |
| `createMatch()` | Generates a hidden goldfield and seats the host. |
| `joinMatch(id)` / `startMatch(id)` | Lobby: up to 4 players; host starts with ≥2. |
| `move(id, encCell, encIsClaim, proof)` | One sealed move per round. A claim past the 2-claim limit silently becomes a sample. |
| `closeRound(id)` | After 10 minutes, closes a stalled round; missing players pass. |
| `finalize(id)` | Encrypted pairwise collision check, scoring, and full public reveal. About 6.9M gas with 4 players. |

Map generation: 9 hidden ore blocks (`randEuint8(8) × 2`), each covering a 2×2 patch, plus per-cell noise (`randEuint8(4)`), giving a grade of 0–17. Gas on Sepolia: opening a field costs about 2.7M, a sample about 1.2M and a stake about 2.3M.

## Run it

```bash
npm install
npx hardhat test                      # mock FHEVM: 12 tests
# Sepolia end-to-end (opens a field, samples, stakes, verifies against the revealed map)
DEPLOYER_PRIVATE_KEY=0x... SEPOLIA_RPC_URL=https://ethereum-sepolia-rpc.publicnode.com \
  npx hardhat test test/BlindveinSepolia.ts --network sepolia
```

Frontend (`frontend/`, React + Vite + `@zama-fhe/relayer-sdk`):

```bash
cd frontend
npm install
VITE_CONTRACT_ADDRESS=0x008c072258f2Eb7115b79A69CA9bB945DC5da171 npm run dev
```

You need a wallet on Sepolia with a little test ETH.

## Tests

- `test/Blindvein.ts` covers private samples, the public map after a solo stake, score verification, 2×2 patch correlation, the sample limit, single stake, solo field ownership, out-of-range claims, and the daily field lifecycle (hidden map, public scores, close, reveal).
- `test/BlindveinRush.ts` covers collisions busting, hidden move kinds, the claim cap, self-collision, a 4-player finalize within Zama's limits, lobby and turn rules, and round timeouts.
- `test/BlindveinSepolia.ts` and `test/BlindveinRushSepolia.ts` play full games on Sepolia against the real coprocessor and relayer.

## License

MIT
