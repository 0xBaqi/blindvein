// Settlement sweep: scores every match whose clock has run out but that is still marked live, from the
// sponsor wallet. Runs from a daily cron, and on every visit to the home page or the stats page, so a match
// abandoned mid-game (tab closed, phone locked) still gets scored and revealed. Testnet only.
import { errorText, fees, getProvider, getSponsor, readMatchContract, scoreMatch } from "./_sponsor.js";

const LIVE = 1;
const MAX_PER_CALL = 8; // keep one call short; the next visit picks up the rest
const SCAN = 300; // newest matches to look at
let lastRun = 0;
const sentAt = new Map(); // matchId -> when we last sent its scoring (scoring takes a block or two to show)

export default async function handler(req, res) {
  res.setHeader("cache-control", "no-store");
  if (req.method !== "POST" && req.method !== "GET") return res.status(405).json({ error: "GET or POST" });
  const now = Date.now();
  if (now - lastRun < 30_000) return res.status(200).json({ settled: [], note: "ran recently" });
  lastRun = now;

  const provider = getProvider();
  const sponsor = getSponsor(provider);
  if (!sponsor) return res.status(503).json({ error: "Sponsor not configured" });

  try {
    const game = readMatchContract(provider);
    const count = Number(await game.matchCount());
    const { block, fees: feeOpts } = await fees(provider);
    const ids = [];
    for (let id = count; id >= 1 && id > count - SCAN; id--) ids.push(id);
    const matches = await Promise.all(ids.map((id) => game.getMatch(id).then((m) => ({ id, m }))));
    const expired = matches
      .filter(({ id, m }) => Number(m.phase) === LIVE && BigInt(block.timestamp) >= m.endsAt && now - (sentAt.get(id) || 0) > 120_000)
      .slice(0, MAX_PER_CALL);

    const settled = [];
    for (const { id, m } of expired) {
      sentAt.set(id, now);
      const hashes = await scoreMatch(sponsor, BigInt(id), m, feeOpts);
      settled.push({ matchId: id, hashes });
    }
    return res.status(200).json({ settled });
  } catch (e) {
    lastRun = 0;
    return res.status(500).json({ error: errorText(e) });
  }
}
