// Sponsor: tops up a player's in-browser session wallet with a little Sepolia ETH,
// so anyone can play without a wallet. Testnet only.
import { JsonRpcProvider, Wallet, parseEther, parseUnits, isAddress } from "ethers";

const RPC = process.env.SEPOLIA_RPC_URL || "https://ethereum-sepolia-rpc.publicnode.com";
const TOP_UP = parseEther("0.002");
const MIN_BALANCE = parseEther("0.0005");
const PER_IP_PER_HOUR = 8;

const hits = new Map(); // ip -> timestamps (per warm instance; good enough for a testnet faucet)

export default async function handler(req, res) {
  res.setHeader("cache-control", "no-store");
  if (req.method !== "POST") return res.status(405).json({ error: "POST only" });
  const key = process.env.SPONSOR_KEY;
  if (!key) return res.status(503).json({ error: "Sponsor not configured" });

  let body = req.body;
  if (typeof body === "string") {
    try {
      body = JSON.parse(body);
    } catch {
      body = {};
    }
  }
  const address = body && body.address;
  if (!address || !isAddress(address)) return res.status(400).json({ error: "Bad address" });

  const ip = String(req.headers["x-forwarded-for"] || "").split(",")[0].trim() || "unknown";
  const now = Date.now();
  const recent = (hits.get(ip) || []).filter((t) => now - t < 3600_000);
  if (recent.length >= PER_IP_PER_HOUR) return res.status(429).json({ error: "Too many top-ups from this network. Try again later." });

  try {
    const provider = new JsonRpcProvider(RPC);
    const balance = await provider.getBalance(address);
    if (balance >= MIN_BALANCE) return res.status(200).json({ funded: false, balance: balance.toString() });

    const sponsor = new Wallet(key, provider);
    const block = await provider.getBlock("latest");
    const base = block?.baseFeePerGas ?? parseUnits("1", "gwei");
    const tip = parseUnits("0.003", "gwei");
    const tx = await sponsor.sendTransaction({
      to: address,
      value: TOP_UP,
      maxPriorityFeePerGas: tip,
      maxFeePerGas: base * 2n + tip,
    });
    recent.push(now);
    hits.set(ip, recent);
    await tx.wait();
    return res.status(200).json({ funded: true, hash: tx.hash });
  } catch (e) {
    const msg = String((e && (e.shortMessage || e.message)) || e);
    if (/insufficient funds/i.test(msg)) return res.status(503).json({ error: "The sponsor is out of test ETH. Fund your session wallet from a faucet instead." });
    return res.status(500).json({ error: msg.slice(0, 200) });
  }
}
