import { BrowserProvider, Contract, JsonRpcSigner } from "ethers";
import { initSDK, createInstance, SepoliaConfig, type FhevmInstance } from "@zama-fhe/relayer-sdk/web";
import abi from "./abi.json";

export const CONTRACT_ADDRESS = (import.meta.env.VITE_CONTRACT_ADDRESS as string) || "";
export const SEPOLIA_CHAIN_ID = 11155111;
const SEPOLIA_HEX = "0xaa36a7";

type Eip1193 = {
  request: (args: { method: string; params?: unknown[] }) => Promise<unknown>;
  on?: (event: string, cb: (...args: unknown[]) => void) => void;
};

export function getEthereum(): Eip1193 | null {
  return ((window as unknown as { ethereum?: Eip1193 }).ethereum ?? null) as Eip1193 | null;
}

export async function connectWallet(): Promise<{ signer: JsonRpcSigner; address: string; contract: Contract }> {
  const eth = getEthereum();
  if (!eth) throw new Error("No wallet found. Install MetaMask or Rabby, then reload.");
  await eth.request({ method: "eth_requestAccounts" });
  try {
    await eth.request({ method: "wallet_switchEthereumChain", params: [{ chainId: SEPOLIA_HEX }] });
  } catch (e) {
    if ((e as { code?: number }).code === 4902) {
      await eth.request({
        method: "wallet_addEthereumChain",
        params: [
          {
            chainId: SEPOLIA_HEX,
            chainName: "Sepolia",
            nativeCurrency: { name: "Sepolia ETH", symbol: "ETH", decimals: 18 },
            rpcUrls: ["https://ethereum-sepolia-rpc.publicnode.com"],
            blockExplorerUrls: ["https://sepolia.etherscan.io"],
          },
        ],
      });
    } else {
      throw e;
    }
  }
  const provider = new BrowserProvider(eth as never);
  const signer = await provider.getSigner();
  const address = await signer.getAddress();
  const contract = new Contract(CONTRACT_ADDRESS, abi, signer);
  return { signer, address, contract };
}

// ───────────── FHE ─────────────

let instancePromise: Promise<FhevmInstance> | null = null;

export function getFhe(): Promise<FhevmInstance> {
  if (!instancePromise) {
    instancePromise = (async () => {
      await initSDK();
      return createInstance({ ...SepoliaConfig, network: getEthereum() as never });
    })();
    instancePromise.catch(() => (instancePromise = null));
  }
  return instancePromise;
}

export async function encryptCell(user: string, cell: number) {
  const fhe = await getFhe();
  const input = fhe.createEncryptedInput(CONTRACT_ADDRESS, user);
  input.add8(cell);
  return input.encrypt();
}

const ZERO = "0x" + "0".repeat(64);
export const isSet = (h: string | undefined | null): h is string => !!h && h !== ZERO;

function pick(values: Record<string, unknown>, handle: string): unknown {
  const want = handle.toLowerCase();
  for (const [k, v] of Object.entries(values)) if (k.toLowerCase() === want) return v;
  return undefined;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Ciphertexts are computed by the coprocessor a few seconds after a tx; retry until ready. */
async function withRetry<T>(fn: () => Promise<T>, tries = 12): Promise<T> {
  let last: unknown;
  for (let i = 0; i < tries; i++) {
    try {
      return await fn();
    } catch (e) {
      last = e;
      await sleep(Math.min(2000 + i * 1500, 8000));
    }
  }
  throw last;
}

export async function publicDecrypt(handles: string[]): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  const todo = handles.filter(isSet);
  if (todo.length === 0) return out;
  const fhe = await getFhe();
  const res = await withRetry(() => fhe.publicDecrypt(todo));
  for (const h of todo) {
    const v = pick(res.clearValues as Record<string, unknown>, h);
    if (v !== undefined) out.set(h.toLowerCase(), Number(v));
  }
  return out;
}

type Session = { address: string; privateKey: string; publicKey: string; signature: string; start: number; days: number };
let session: Session | null = null;

/** One wallet signature per session lets the player read their own samples. */
async function getSession(signer: JsonRpcSigner, address: string): Promise<Session> {
  if (session && session.address === address) return session;
  const fhe = await getFhe();
  const kp = fhe.generateKeypair();
  const start = Math.floor(Date.now() / 1000);
  const days = 1;
  const eip712 = fhe.createEIP712(kp.publicKey, [CONTRACT_ADDRESS], start, days);
  const signature = await signer.signTypedData(
    eip712.domain as never,
    { UserDecryptRequestVerification: eip712.types.UserDecryptRequestVerification } as never,
    eip712.message as never,
  );
  session = { address, privateKey: kp.privateKey, publicKey: kp.publicKey, signature, start, days };
  return session;
}

export async function userDecrypt(signer: JsonRpcSigner, address: string, handles: string[]): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  const todo = handles.filter(isSet);
  if (todo.length === 0) return out;
  const fhe = await getFhe();
  const s = await getSession(signer, address);
  const res = await withRetry(() =>
    fhe.userDecrypt(
      todo.map((handle) => ({ handle, contractAddress: CONTRACT_ADDRESS })),
      s.privateKey,
      s.publicKey,
      s.signature.replace(/^0x/, ""),
      [CONTRACT_ADDRESS],
      address,
      s.start,
      s.days,
    ),
  );
  for (const h of todo) {
    const v = pick(res as Record<string, unknown>, h);
    if (v !== undefined) out.set(h.toLowerCase(), Number(v));
  }
  return out;
}

export function friendlyError(e: unknown): string {
  const err = e as { shortMessage?: string; message?: string; revert?: { name?: string }; code?: string | number };
  if (err?.code === "ACTION_REJECTED" || err?.code === 4001) return "You rejected the request in your wallet.";
  const name = err?.revert?.name;
  const known: Record<string, string> = {
    FieldMissing: "This goldfield hasn't been opened yet.",
    FieldClosed: "This goldfield is closed.",
    FieldStillOpen: "This goldfield is still open. It can be revealed after it closes.",
    NotYourField: "This practice field belongs to someone else.",
    AlreadyStaked: "You've already staked your claim on this field.",
    NoDrillsLeft: "You've used all 4 core samples.",
    AlreadyOpen: "Today's goldfield is already open.",
    NotRevealed: "The map isn't revealed yet.",
  };
  if (name && known[name]) return known[name];
  const msg = err?.shortMessage || err?.message || String(e);
  if (/insufficient funds/i.test(msg)) return "Not enough Sepolia ETH for gas. Grab some free test ETH from a Sepolia faucet, then try again.";
  return msg.length > 220 ? msg.slice(0, 220) + "…" : msg;
}
