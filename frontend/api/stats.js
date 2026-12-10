// Public, machine-readable list of every match on the contract, straight from Sepolia.
// Scores stay encrypted onchain until a match is revealed; the /stats page decrypts the revealed ones in the browser.
import { MATCH, PHASES, errorText, getProvider, readMatchContract } from "./_sponsor.js";

const SCAN = 500;
let cache = { at: 0, body: null };

export default async function handler(req, res) {
  res.setHeader("cache-control", "public, max-age=0, s-maxage=20");
  res.setHeader("access-control-allow-origin", "*");
  if (Date.now() - cache.at < 20_000 && cache.body) return res.status(200).json(cache.body);
  try {
    const provider = getProvider();
    const game = readMatchContract(provider);
    const [count, block] = await Promise.all([game.matchCount(), provider.getBlock("latest")]);
    const n = Number(count);
    const ids = [];
    for (let id = n; id >= 1 && id > n - SCAN; id--) ids.push(id);
    const matches = await Promise.all(
      ids.map(async (id) => {
        const m = await game.getMatch(id);
        const players = Number(m.playerCount);
        const phase = PHASES[Number(m.phase)];
        const endsAt = Number(m.endsAt);
        return {
          id,
          status: phase === "Live" && endsAt <= block.timestamp ? "Awaiting scoring" : phase,
          host: m.host,
          players: [...m.players].slice(0, players),
          sealedMoves: [...m.moveCount].slice(0, players).map(Number),
          endsAt: endsAt || null,
          verify: `https://blindvein.baronal.xyz/?match=${id}`,
        };
      }),
    );
    const body = {
      contract: MATCH,
      network: "sepolia",
      etherscan: `https://sepolia.etherscan.io/address/${MATCH}#code`,
      blockTimestamp: block.timestamp,
      totals: {
        matches: n,
        finished: matches.filter((m) => m.status === "Done").length,
        sealedMoves: matches.reduce((a, m) => a + m.sealedMoves.reduce((x, y) => x + y, 0), 0),
        players: new Set(matches.flatMap((m) => m.players.map((p) => p.toLowerCase()))).size,
      },
      matches,
    };
    cache = { at: Date.now(), body };
    return res.status(200).json(body);
  } catch (e) {
    return res.status(500).json({ error: errorText(e) });
  }
}
