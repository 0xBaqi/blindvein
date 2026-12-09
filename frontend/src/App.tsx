import Game from "./Game";
import { MATCH_ADDRESS } from "./chain";

export default function App() {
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
      <Game />
      <footer>
        <span>Built on Zama FHEVM · Sepolia</span>
        {MATCH_ADDRESS && (
          <a href={`https://eth-sepolia.blockscout.com/address/${MATCH_ADDRESS}?tab=contract`} target="_blank" rel="noreferrer">
            Verified contract
          </a>
        )}
        <a href="https://github.com/0xBaqi/blindvein" target="_blank" rel="noreferrer">
          GitHub
        </a>
      </footer>
    </div>
  );
}
