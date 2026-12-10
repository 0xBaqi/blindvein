// Sponsor scoring: once a match's clock has run out, score every unscored seat from the sponsor wallet
// (the contract lets anyone do this), so the end of a match never depends on a player's device.
// The last seat scored makes the contract reveal the field. Any viewer of the match page can ask. Testnet only.
import { errorText, fees, getProvider, getSponsor, parseBody, readMatchContract, scoreMatch } from "./_sponsor.js";

const LIVE = 1;
const recent = new Map(); // matchId -> time it was last handled (per warm instance), to avoid double sends

export default async function handler(req, res) {
  res.setHeader("cache-control", "no-store");
  if (req.method !== "POST") return res.status(405).json({ error: "POST only" });

  const provider = getProvider();
  const sponsor = getSponsor(provider);
  if (!sponsor) return res.status(503).json({ error: "Sponsor not configured" });

  const raw = parseBody(req).matchId;
  if (typeof raw !== "string" || !/^\d{1,12}$/.test(raw)) return res.status(400).json({ error: "Bad matchId" });
  const matchId = BigInt(raw);

  const now = Date.now();
  if (now - (recent.get(raw) || 0) < 60_000) return res.status(200).json({ sent: 0, note: "already handling" });

  try {
    const m = await readMatchContract(provider).getMatch(matchId);
    if (Number(m.phase) !== LIVE) return res.status(409).json({ error: "Match isn't waiting to be scored" });
    const { block, fees: feeOpts } = await fees(provider);
    if (BigInt(block.timestamp) < m.endsAt) return res.status(409).json({ error: "Match is still running" });

    recent.set(raw, now);
    const hashes = await scoreMatch(sponsor, matchId, m, feeOpts);
    return res.status(200).json({ sent: hashes.length, hashes });
  } catch (e) {
    recent.delete(raw);
    return res.status(500).json({ error: errorText(e) });
  }
}
