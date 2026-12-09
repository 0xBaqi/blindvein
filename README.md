# Blindvein

**The gold is onchain. Nobody can see it.**

Blindvein is a prospecting game built on [Zama's FHEVM](https://docs.zama.org/protocol). Every goldfield is a 6×6 map of hidden gold grades, generated onchain with encrypted randomness. No player, no deployer and no contract owner can read it. You take core samples that only you can read, stake a claim that nobody can copy, and when the field closes the whole map is decrypted publicly so anyone can check every score.

Built for the Zama Developer Program Mainnet Season 5: Confidential Gaming.

- **Play:** https://blindvein.baronal.xyz (no wallet needed)
- **Game contract (Sepolia, verified):** [`0x00bAD854a36aD5779D6FBF3c226a657482408A59`](https://eth-sepolia.blockscout.com/address/0x00bAD854a36aD5779D6FBF3c226a657482408A59?tab=contract) · [Sourcify](https://repo.sourcify.dev/11155111/0x00bAD854a36aD5779D6FBF3c226a657482408A59)

## How a match works

A hidden 6×6 goldfield, 2–4 prospectors, **4 minutes on the clock**. Everyone plays at their own pace, with no turns:

- **Sample** a cell: you, and only you, learn its gold grade (0–17 g/t). Gold runs in 2×2 patches, so a rich sample hints at its neighbours.
- **Claim** a cell: costs **6 gold**. At the end it pays the cell's grade, unless anyone else (or you, twice) claimed the same cell. Then it's **busted** and pays nobody, but the fee still counts.
- **Score** = grades of cells only you claimed − 6 per claim (min 0).

Every move is sealed: the cell and *whether it's a sample or a claim* are encrypted in your browser. Opponents only see your move count. Claiming blind loses money, claiming after sampling pays, and every claim is a bet on what your rivals found.

### No wallet needed

- The site gives your browser a throwaway **session wallet**. Moves are signed instantly, with no pop-ups, and several can be in flight at once.
- A small **sponsor** endpoint (`frontend/api/fund.js`) tops up session wallets with Sepolia ETH.
- **Play vs bot** spins up a second session wallet in your browser that plays by the same rules. It only knows what its own samples tell it.
- **Play with friends**: share the invite link (`?match=<id>`), and the host starts when 2–4 players are in.

### Why this needs FHE

- **A field nobody can see.** The map comes from `FHE.randEuint8` and stays encrypted. No player, deployer or server holds it.
- **Private reads of shared state.** A sample selects from the encrypted map with an *encrypted* index (`FHE.eq` + `FHE.select` over 36 cells). Only the sampler gets ACL access to the result.
- **Sealed claims, busted under encryption.** Each claim is an encrypted bit (`FHE.shl(1, cell)`, masked by the encrypted claim flag). The contract keeps encrypted `claimedOnce`/`claimedTwice` masks and updates them as claims arrive (`twice |= once & bit`). It finds collisions without ever decrypting a move.
- **Encrypted scoring, public verification.** After the clock, `scoreSeat` computes each score under encryption. The last one makes the map, the busted mask, every player's claims and every score publicly decryptable, and the app recomputes every score from that public data (✓).

On a public chain, the same game would need commit-reveal: players would have to come back to reveal, a losing player could just refuse, and collisions couldn't be computed without revealing everyone's claims.

### Contract (`contracts/BlindveinMatch.sol`)

| Function | What it does |
| --- | --- |
| `createMatch()` | Generates a hidden goldfield (encrypted randomness) and seats the host. |
| `joinMatch(id)` / `startMatch(id)` | Lobby: up to 4 players; host starts with ≥2; the 4-minute clock begins. |
| `move(id, encCell, encIsClaim, proof)` | A sealed move. Unlimited while the clock runs. |
| `scoreSeat(id, seat)` | After the clock, anyone can score a seat. The last seat triggers the full public reveal. |

Gas on Sepolia: about 3M to create, 1.5M per move, 3.8M to score a seat (8.6M for the last seat, which includes the reveal).

Verified end to end on Sepolia through the live UI: a match vs the bot (match #6). I sampled E2 = 17 and B2 = 15 and claimed both: 32 − 12 = **20**. The bot claimed D3: 13 − 6 = **7**. The app's verify panel recomputed both scores from the public reveal.

## Earlier modes (still in the repo)

`contracts/Blindvein.sol` (daily shared field + solo practice) and `contracts/BlindveinRush.sol` (round-based matches) were the first two iterations. Playtesting showed rounds were too slow, so the live game is `BlindveinMatch`.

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
npx hardhat test                      # mock FHEVM: 17 tests
# Sepolia end-to-end (opens a field, samples, stakes, verifies against the revealed map)
DEPLOYER_PRIVATE_KEY=0x... SEPOLIA_RPC_URL=https://ethereum-sepolia-rpc.publicnode.com \
  npx hardhat test test/BlindveinSepolia.ts --network sepolia
```

Frontend (`frontend/`, React + Vite + `@zama-fhe/relayer-sdk`):

```bash
cd frontend
npm install
VITE_MATCH_ADDRESS=0x00bAD854a36aD5779D6FBF3c226a657482408A59 npm run dev   # /api/fund needs SPONSOR_KEY (Vercel)
```

Players need no wallet; the sponsor key funds session wallets.

## Tests

- `test/Blindvein.ts` covers private samples, the public map after a solo stake, score verification, 2×2 patch correlation, the sample limit, single stake, solo field ownership, out-of-range claims, and the daily field lifecycle (hidden map, public scores, close, reveal).
- `test/BlindveinRush.ts` covers collisions busting, hidden move kinds, the claim cap, self-collision, a 4-player finalize within Zama's limits, lobby and turn rules, and round timeouts.
- `test/BlindveinSepolia.ts` and `test/BlindveinRushSepolia.ts` play full games on Sepolia against the real coprocessor and relayer.

## License

MIT
