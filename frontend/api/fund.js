// Sponsor: tops up in-browser session wallets with a little Sepolia ETH, so anyone can play without a
// wallet. One request can fund both of a player's wallets (theirs and the practice bot's); they are sent
// one after another with ordered nonces. Testnet only.
//
// Limits: only wallets below MIN_BALANCE get funds, at most 2 per request, PER_IP_PER_HOUR wallets per
// network and GLOBAL_PER_HOUR in all (both per warm instance), and requests must come from the game's
// own pages. None of this stops a determined abuser (headers can be forged), but it keeps casual
// scripting from draining the sponsor before judges can play.
import { isAddress, parseEther } from "ethers";
import { clientIp, errorText, fees, getProvider, getSponsor, parseBody, sendSponsored } from "./_sponsor.js";

const TOP_UP = parseEther("0.0008");
const MIN_BALANCE = parseEther("0.0003");
const PER_IP_PER_HOUR = 8;
const GLOBAL_PER_HOUR = 120;
const ALLOWED_ORIGIN = /^https:\/\/(blindvein\.baronal\.xyz|blindvein[a-z0-9-]*\.vercel\.app)$|^http:\/\/localhost(:\d+)?$/;

const hits = new Map(); // ip -> timestamps of funded wallets
let globalHits = [];

function originOk(req) {
  const o = req.headers.origin || "";
  if (o) return ALLOWED_ORIGIN.test(o);
  const ref = String(req.headers.referer || "");
  try {
    return ALLOWED_ORIGIN.test(new URL(ref).origin);
  } catch {
    return false;
  }
}

export default async function handler(req, res) {
  res.setHeader("cache-control", "no-store");
  if (req.method !== "POST") return res.status(405).json({ error: "POST only" });
  if (!originOk(req)) return res.status(403).json({ error: "Top-ups are only for players on blindvein.baronal.xyz." });

  const provider = getProvider();
  const sponsor = getSponsor(provider);
  if (!sponsor) return res.status(503).json({ error: "Sponsor not configured" });

  const body = parseBody(req);
  const raw = Array.isArray(body.addresses) ? body.addresses : body.address ? [body.address] : [];
  const addresses = [...new Set(raw.map((a) => String(a).toLowerCase()))];
  if (addresses.length === 0 || addresses.length > 2 || !addresses.every((a) => isAddress(a)))
    return res.status(400).json({ error: "Send one or two wallet addresses." });

  try {
    const balances = await Promise.all(addresses.map((a) => provider.getBalance(a)));
    const needy = addresses.filter((_, i) => balances[i] < MIN_BALANCE);
    if (needy.length === 0) return res.status(200).json({ funded: [] });

    const ip = clientIp(req);
    const now = Date.now();
    const recent = (hits.get(ip) || []).filter((t) => now - t < 3600_000);
    globalHits = globalHits.filter((t) => now - t < 3600_000);
    if (recent.length + needy.length > PER_IP_PER_HOUR)
      return res.status(429).json({ error: "Too many top-ups from this network. Try again in an hour." });
    if (globalHits.length + needy.length > GLOBAL_PER_HOUR)
      return res.status(429).json({ error: "The sponsor is busy. Try again in a few minutes." });

    const { fees: feeOpts } = await fees(provider);
    const funded = [];
    for (const to of needy) {
      const tx = await sendSponsored(sponsor, (nonce) => sponsor.sendTransaction({ to, value: TOP_UP, ...feeOpts, nonce }));
      funded.push({ address: to, hash: tx.hash });
      recent.push(now);
      globalHits.push(now);
    }
    hits.set(ip, recent);
    // Don't wait for the blocks: the page polls the balances.
    return res.status(200).json({ funded });
  } catch (e) {
    const msg = errorText(e);
    if (/insufficient funds/i.test(msg))
      return res.status(503).json({ error: "The sponsor is out of test ETH. Fund your session wallet from a faucet instead." });
    return res.status(500).json({ error: msg });
  }
}
