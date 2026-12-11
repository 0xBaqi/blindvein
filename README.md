# Blindvein

**The gold is onchain. Nobody can see it.**

Blindvein is a prospecting game built on [Zama's FHEVM](https://docs.zama.org/protocol). Every goldfield is a 6×6 map of hidden gold grades, generated onchain with encrypted randomness. No player, no deployer and no contract owner can read it. You take core samples that only you can read, stake a claim that nobody can copy, and when the field closes the whole map is decrypted publicly so anyone can check every score.

Built for the Zama Developer Program Mainnet Season 5: Confidential Gaming.

- **Play:** https://blindvein.baronal.xyz (no wallet needed, works on phone)
- **Every match, verifiable:** https://blindvein.baronal.xyz/stats · raw JSON at [`/api/stats`](https://blindvein.baronal.xyz/api/stats)
- **Game contract (Sepolia, verified):** [`0x00bAD854a36aD5779D6FBF3c226a657482408A59`](https://sepolia.etherscan.io/address/0x00bAD854a36aD5779D6FBF3c226a657482408A59#code) on Etherscan · [Blockscout](https://eth-sepolia.blockscout.com/address/0x00bAD854a36aD5779D6FBF3c226a657482408A59?tab=contract) · [Sourcify](https://repo.sourcify.dev/11155111/0x00bAD854a36aD5779D6FBF3c226a657482408A59)

## For judges: check a round in two minutes

1. Open the site and press **Play vs bot**. The site funds two throwaway wallets (yours and the bot's), creates a match, seats the bot and starts a 4-minute clock. Nothing to install or sign.
2. Sample and claim cells. Only you see your sample results; the bot only sees its own.
3. When the clock runs out, the match is scored onchain and the full map is made publicly decryptable. You don't have to keep the tab open: the sponsor scores expired matches (see [Finishing a match](#finishing-a-match-without-an-open-tab)).
4. Open **Verify** in the match (or open any finished match from [/stats](https://blindvein.baronal.xyz/stats)). The app decrypts the public map, every player's claims and the busted cells, recomputes every score from them and marks each one ✓ if it matches the onchain result.

Match #19 was played this way on 10 Dec with two brand-new wallets against the live site: funded in about 3 s, created, joined, started, scored by the sponsor while only a spectator was watching, and finished as Done.

## How a match works

A hidden 6×6 goldfield, 2–4 prospectors, **4 minutes on the clock**. Everyone plays at their own pace, with no turns:

- **Sample** a cell: you, and only you, learn its gold grade (0–17 g/t). Gold runs in 2×2 patches, so a rich sample hints at its neighbours.
- **Claim** a cell: costs **6 gold**. At the end it pays the cell's grade, unless anyone else (or you, twice) claimed the same cell. Then it's **busted** and pays nobody, but the fee still counts.
- **Score** = grades of cells only you claimed − 6 per claim (min 0).

Every move is sealed: the cell and *whether it's a sample or a claim* are encrypted in your browser. Opponents only see your move count. Claiming blind loses money, claiming after sampling pays, and every claim is a bet on what your rivals found.

### No wallet needed

- The site gives your browser a throwaway **session wallet**. Moves are signed instantly, with no pop-ups, and several can be in flight at once.
- A small **sponsor** endpoint (`frontend/api/fund.js`) tops up session wallets with Sepolia ETH. One request funds both wallets of a vs-bot match, and the sponsor's transactions are sent with ordered nonces so two new players at once don't collide.
- **Play vs bot** spins up a second session wallet in your browser that plays by the same rules. It only knows what its own samples tell it (see [The bot](#the-bot)).
- **Play with friends**: share the invite link (`?match=<id>`), and the host starts when 2–4 players are in.

### Why this needs FHE

- **A field nobody can see.** The map comes from `FHE.randEuint8` and stays encrypted. No player, deployer or server holds it.
- **Private reads of shared state.** A sample selects from the encrypted map with an *encrypted* index (`FHE.eq` + `FHE.select` over 36 cells). Only the sampler gets ACL access to the result.
- **Sealed claims, busted under encryption.** Each claim is an encrypted bit (`FHE.shl(1, cell)`, masked by the encrypted claim flag). The contract keeps encrypted `claimedOnce`/`claimedTwice` masks and updates them as claims arrive (`twice |= once & bit`). It finds collisions without ever decrypting a move.
- **Encrypted scoring, public verification.** After the clock, `scoreSeat` computes each score under encryption. The last one makes the map, the busted mask, every player's claims and every score publicly decryptable, and the app recomputes every score from that public data (✓).

On a public chain, the same game would need commit-reveal: players would have to come back to reveal, a losing player could just refuse, and collisions couldn't be computed without revealing everyone's claims.

### Finishing a match without an open tab

Scoring a match costs gas (`scoreSeat` for each seat; the last one runs the reveal). Players shouldn't lose their result because they closed the tab, so scoring doesn't depend on them:

- **Any viewer can trigger scoring.** When anyone opens an expired match, even a spectator, the app asks `/api/score` and the sponsor wallet sends the `scoreSeat` calls. If the browser has a funded session wallet it can score as a fallback.
- **Settle sweep.** `/api/settle` finds every expired live match and scores it (up to 8 per call, with a 30 s cooldown per instance). It runs when someone visits the home page or `/stats`, and once a day from a Vercel cron (04:17 UTC). Every expired match on chain has been settled this way.
- `scoreSeat` is permissionless in the contract, so none of this is trusted: the sponsor only pays gas, and the result is the same whoever calls it.

### Match stats

[/stats](https://blindvein.baronal.xyz/stats) lists every match on the contract: players, sealed move counts, phase and, for finished matches, the scores decrypted in the browser from the public reveal. Each row opens the match, whose Verify panel checks every score against the revealed field. `/api/stats` serves the match data as JSON; scores stay encrypted onchain until a match is revealed, so the JSON lists matches and the page does the decrypting. Lobbies that never started (#8, #11, #12, #14, #18) show as "Lobby · not started": the contract has no cancel, so they stay that way. Match index #0 is unused.

### The bot

The bot is a second session wallet in your browser. It has no special access: it samples, reads only its own results and claims like any player (`frontend/src/botBrain.ts`).

- **Fair encryption lane.** Every move needs a zero-knowledge proof built on the player's device, which is the slow part. The bot shares that device, so your moves go first, but after two of yours in a row the bot gets the next slot (`FAIR_STREAK = 2` in `chain.ts`). Without this the bot was starved to a handful of moves. It still makes about half as many moves as an active player, which is its handicap.
- **Endgame.** With two or fewer moves left before the clock, it claims the best cell it expects to pay.
- **Limit.** After a page reload the bot starts with no memory of its own earlier claims and can, rarely, claim the same cell twice and bust it.

### Reliability on Sepolia

Two network conditions on public Sepolia caused failed first clicks during testing. The app now retries through both:

- **The FHE compute cap per block.** FHEVM v0.13 limits FHE compute (HCU) per block across every app on the network. In a busy week, a transaction that passes simulation can still revert onchain because the block's budget ran out. `createMatch`, `joinMatch` and `startMatch` are resent up to 8 times and moves up to 3 times. A sponsor scoring call that reverts is retried by the next viewer or sweep.
- **Lagging public RPC nodes.** The public RPC can answer from a node a block behind. Setup calls retry on stale reads (`NoMatch`, `NotEnoughPlayers`), and the first transaction after a top-up retries if a node still sees a zero balance ("gas required exceeds allowance (0)").
- **The clock.** Moves stop being sent one Sepolia block (14 s) before the deadline, new moves lock at 20 s left, and a move that still lands after the deadline shows as "missed the clock" instead of a raw error. Contract errors are decoded from revert data into readable messages.

### Sponsor and site security

The sponsor key lives only in a Vercel environment variable; no key is in the repo.

- **Faucet limits.** 0.0008 Sepolia ETH, only to wallets below 0.0003, at most 2 wallets per request, 8 wallets per IP per hour and 120 per hour in total, and only for requests from the game's own origin. The limits are kept per server instance and the origin header can be forged outside a browser, so this stops casual draining, not a determined attacker. It's testnet ETH, and the balance is watched.
- **Headers.** `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Content-Security-Policy: frame-ancestors 'none'`, `Referrer-Policy`, `Permissions-Policy`, and the COOP/COEP headers the FHE SDK needs.
- **No script CSP, on purpose.** Zama's relayer SDK runs WebAssembly and web workers. A script `Content-Security-Policy` that is slightly wrong breaks encryption and the game with it, so the site sets only the framing rule above rather than ship a policy that can't be fully tested against the SDK.

### Contract (`contracts/BlindveinMatch.sol`)

| Function | What it does |
| --- | --- |
| `createMatch()` | Generates a hidden goldfield (encrypted randomness) and seats the host. |
| `joinMatch(id)` / `startMatch(id)` | Lobby: up to 4 players; host starts with ≥2; the 4-minute clock begins. |
| `move(id, encCell, encIsClaim, proof)` | A sealed move. Unlimited while the clock runs. |
| `scoreSeat(id, seat)` | After the clock, anyone can score a seat. The last seat triggers the full public reveal. |

Gas on Sepolia: about 3M to create, 1.5M per move, 3.8M to score a seat (8.6M for the last seat, which includes the reveal).

First verified end to end on Sepolia through the live UI in match #6, vs the bot. I sampled E2 = 17 and B2 = 15 and claimed both: 32 − 12 = **20**. The bot claimed D3: 13 − 6 = **7**. The app's verify panel recomputed both scores from the public reveal.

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
npx hardhat test                      # mock FHEVM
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

Players need no wallet; the sponsor key funds session wallets. Server routes live in `frontend/api/`: `fund.js`, `score.js`, `settle.js` and `stats.js`, with the shared sponsor logic (nonce ordering, retries, scoring) in `_sponsor.js`.

## Tests

- `test/BlindveinMatch.ts` (the live game) covers free play with unlimited moves, private samples, collisions busting, the fee per claim, claiming your own cell twice, the zero floor on scores, a 4-player match with many claims where every `scoreSeat` fits Zama's limits, and the time, lobby and seat rules.
- `test/Blindvein.ts` covers private samples, the public map after a solo stake, score verification, 2×2 patch correlation, the sample limit, single stake, solo field ownership, out-of-range claims, and the daily field lifecycle (hidden map, public scores, close, reveal).
- `test/BlindveinRush.ts` covers collisions busting, hidden move kinds, the claim cap, self-collision, a 4-player finalize within Zama's limits, lobby and turn rules, and round timeouts.
- `test/BlindveinSepolia.ts` and `test/BlindveinRushSepolia.ts` play full games on Sepolia against the real coprocessor and relayer.

## License

MIT
