import Game from "./Game";
import Stats from "./Stats";
import { MATCH_ADDRESS } from "./chain";

export default function App() {
  const isStats = typeof window !== "undefined" && window.location.pathname.replace(/\/+$/, "") === "/stats";
  return (
    <div className="page">
      <header className="top">
        <a className="brand" href="/">
          <img src="/favicon.svg" alt="" />
          <div>
            <h1>Blindvein</h1>
            <p>the gold is onchain. nobody can see it.</p>
          </div>
        </a>
        <span className="addr ghost">Sepolia · Zama FHEVM</span>
      </header>
      {!MATCH_ADDRESS && <div className="note warn">Contract address not configured (VITE_MATCH_ADDRESS).</div>}
      {isStats ? <Stats /> : <Game />}
      <footer>
        <span>Built on Zama FHEVM · Sepolia</span>
        {MATCH_ADDRESS && (
          <a href={`https://sepolia.etherscan.io/address/${MATCH_ADDRESS}#code`} target="_blank" rel="noreferrer">
            Verified contract
          </a>
        )}
        <a href="https://github.com/0xBaqi/blindvein" target="_blank" rel="noreferrer">
          GitHub
        </a>
        <a href="/stats">Match stats</a>
      </footer>
    </div>
  );
}
