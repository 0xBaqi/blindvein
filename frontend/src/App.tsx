import { useCallback, useEffect, useMemo, useState } from "react";
import type { Contract, JsonRpcSigner } from "ethers";
import Rush from "./Rush";
import {
  send,
  CONTRACT_ADDRESS,
  getEthereum,
  connectWallet,
  encryptCell,
  friendlyError,
  getFhe,
  isSet,
  publicDecrypt,
  userDecrypt,
} from "./chain";

const SIZE = 6;
const CELLS = 36;
const MAX_SAMPLES = 4;
const BONUS = 6;
const MAX_GRADE = 17;

type Mode = "rush" | "today" | "yesterday" | "practice";

type Play = { drills: number; staked: boolean; drillResults: string[]; site: string; score: string };

type FieldView = {
  id: bigint;
  exists: boolean;
  revealed: boolean;
  solo: string;
  closesAt: number;
  playerCount: number;
  play: Play | null;
  map: number[] | null;
  board: { address: string; score: number }[];
  myGrades: (number | null)[];
  myClaim: number | null;
  myScore: number | null;
};

type Wallet = { signer: JsonRpcSigner; address: string; contract: Contract; rush: Contract };

const ZERO_ADDR = "0x0000000000000000000000000000000000000000";

// Positions of a player's samples are only known to their own browser (they were sent encrypted).
function storeKey(id: bigint, addr: string) {
  return `blindvein:samples:${id}:${addr.toLowerCase()}`;
}
function loadSamples(id: bigint, addr: string): number[] {
  try {
    return JSON.parse(localStorage.getItem(storeKey(id, addr)) || "[]");
  } catch {
    return [];
  }
}
function saveSamples(id: bigint, addr: string, cells: number[]) {
  try {
    localStorage.setItem(storeKey(id, addr), JSON.stringify(cells));
  } catch {
    /* storage unavailable: positions just won't persist */
  }
}
function loadPractice(addr: string): bigint | null {
  try {
    const v = localStorage.getItem(`blindvein:practice:${addr.toLowerCase()}`);
    return v ? BigInt(v) : null;
  } catch {
    return null;
  }
}
function clearPractice(addr: string) {
  try {
    localStorage.removeItem(`blindvein:practice:${addr.toLowerCase()}`);
  } catch {
    /* ignore */
  }
}
function savePractice(addr: string, id: bigint) {
  try {
    localStorage.setItem(`blindvein:practice:${addr.toLowerCase()}`, id.toString());
  } catch {
    /* ignore */
  }
}

/** Public RPCs can lag a block behind; poll until the new state is visible. */
async function waitFor(check: () => Promise<boolean>, timeoutMs = 45000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    try {
      if (await check()) return;
    } catch {
      /* keep polling */
    }
    await new Promise((r) => setTimeout(r, 1500));
  }
}

const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;
const cellName = (i: number) => `${"ABCDEF"[i % SIZE]}${Math.floor(i / SIZE) + 1}`;

function useCountdown(target: number) {
  const [now, setNow] = useState(() => Date.now() / 1000);
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now() / 1000), 1000);
    return () => clearInterval(t);
  }, []);
  const left = Math.max(0, Math.floor(target - now));
  const h = Math.floor(left / 3600);
  const m = Math.floor((left % 3600) / 60);
  const s = left % 60;
  return { left, label: `${h}h ${String(m).padStart(2, "0")}m ${String(s).padStart(2, "0")}s` };
}

export default function App() {
  const [wallet, setWallet] = useState<Wallet | null>(null);
  const [mode, setMode] = useState<Mode>("rush");
  const [field, setField] = useState<FieldView | null>(null);
  const [samples, setSamples] = useState<number[]>([]);
  const [selected, setSelected] = useState<number | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [hasWallet, setHasWallet] = useState(() => !!getEthereum());

  useEffect(() => {
    if (hasWallet) return;
    const check = () => setHasWallet(!!getEthereum());
    window.addEventListener("ethereum#initialized", check, { once: true });
    const t = setTimeout(check, 1000);
    return () => {
      window.removeEventListener("ethereum#initialized", check);
      clearTimeout(t);
    };
  }, [hasWallet]);

  const connect = async () => {
    setError(null);
    try {
      setBusy("Connecting wallet…");
      const w = await connectWallet();
      setWallet(w);
      setBusy("Loading encryption keys…");
      await getFhe();
    } catch (e) {
      setError(friendlyError(e));
    } finally {
      setBusy(null);
    }
  };

  const load = useCallback(async () => {
    if (!wallet || mode === "rush") return;
    setLoading(true);
    setError(null);
    try {
      const { contract, address, signer } = wallet;
      let id: bigint | null;
      if (mode === "practice") id = loadPractice(address);
      else {
        const today: bigint = await contract.todayId();
        id = mode === "today" ? today : today - 1n;
      }
      if (id === null) {
        setField(null);
        setSamples([]);
        return;
      }
      const f = await contract.getField(id);
      const view: FieldView = {
        id,
        exists: f[0],
        revealed: f[1],
        solo: f[2],
        closesAt: Number(f[3]),
        playerCount: Number(f[4]),
        play: null,
        map: null,
        board: [],
        myGrades: [],
        myClaim: null,
        myScore: null,
      };
      setSamples(loadSamples(id, address));
      if (!view.exists) {
        setField(view);
        return;
      }
      const p = await contract.getPlay(id, address);
      const play: Play = {
        drills: Number(p[0]),
        staked: p[1],
        drillResults: (p[2] as string[]).slice(0, Number(p[0])),
        site: p[3],
        score: p[4],
      };
      view.play = play;

      // Public data: scores (and the full map once revealed)
      const publicHandles: string[] = [];
      const cells: string[] = view.revealed ? [...((await contract.getCells(id)) as string[])] : [];
      publicHandles.push(...cells);
      const boardRows: { address: string; score: string }[] = [];
      if (view.solo === ZERO_ADDR) {
        const players: string[] = await contract.getPlayers(id);
        const plays = await Promise.all(players.map((a) => contract.getPlay(id, a)));
        plays.forEach((pl, i) => {
          if (pl[1] && isSet(pl[4])) boardRows.push({ address: players[i], score: pl[4] });
        });
      } else if (play.staked) {
        boardRows.push({ address, score: play.score });
      }
      publicHandles.push(...boardRows.map((r) => r.score));
      const pub = await publicDecrypt(publicHandles);
      if (view.revealed) {
        view.map = cells.map((h) => pub.get(h.toLowerCase()) ?? 0);
      }
      view.board = boardRows
        .map((r) => ({ address: r.address, score: pub.get(r.score.toLowerCase()) ?? 0 }))
        .sort((a, b) => b.score - a.score);
      if (play.staked) view.myScore = pub.get(play.score.toLowerCase()) ?? null;

      // Private data: my own samples and my claim
      const mine = [...play.drillResults, ...(play.staked ? [play.site] : [])];
      if (mine.some(isSet)) {
        setBusy("Reading your core samples (sign once to decrypt)…");
        const priv = await userDecrypt(signer, address, mine);
        view.myGrades = play.drillResults.map((h) => priv.get(h.toLowerCase()) ?? null);
        if (play.staked) view.myClaim = priv.get(play.site.toLowerCase()) ?? null;
      }
      setField(view);
    } catch (e) {
      setError(friendlyError(e));
    } finally {
      setBusy(null);
      setLoading(false);
    }
  }, [wallet, mode]);

  useEffect(() => {
    setSelected(null);
    load();
  }, [load]);

  const run = async (label: string, fn: () => Promise<void>) => {
    setError(null);
    setBusy(label);
    try {
      await fn();
      await load();
    } catch (e) {
      setError(friendlyError(e));
    } finally {
      setBusy(null);
    }
  };

  const openField = () =>
    run(mode === "practice" ? "Generating a hidden goldfield…" : "Opening today's goldfield…", async () => {
      const { contract, address } = wallet!;
      if (mode === "practice") {
        const tx = await send(contract, "openSolo");
        const rc = await tx.wait();
        for (const log of rc.logs) {
          try {
            const parsed = contract.interface.parseLog(log);
            if (parsed?.name === "FieldOpened") {
              const id = parsed.args[0] as bigint;
              savePractice(address, id);
              await waitFor(async () => (await contract.getField(id))[0]);
            }
          } catch {
            /* other logs */
          }
        }
      } else {
        await (await send(contract, "openDaily")).wait();
        await waitFor(async () => (await contract.getField(await contract.todayId()))[0]);
      }
    });

  const takeSample = (cell: number) =>
    run(`Encrypting and drilling ${cellName(cell)}…`, async () => {
      const { contract, address } = wallet!;
      const enc = await encryptCell(address, cell);
      const before = field!.play?.drills ?? 0;
      await (await send(contract, "drill", field!.id, enc.handles[0], enc.inputProof)).wait();
      const next = [...samples, cell];
      saveSamples(field!.id, address, next);
      setSamples(next);
      await waitFor(async () => Number((await contract.getPlay(field!.id, address))[0]) > before);
    });

  const stakeClaim = (cell: number) =>
    run(`Encrypting and staking your claim on ${cellName(cell)}…`, async () => {
      const { contract, address } = wallet!;
      const enc = await encryptCell(address, cell);
      await (await send(contract, "stake", field!.id, enc.handles[0], enc.inputProof)).wait();
      await waitFor(async () => (await contract.getPlay(field!.id, address))[1]);
    });

  const reveal = () =>
    run("Revealing the full map…", async () => {
      await (await send(wallet!.contract, "revealField", field!.id)).wait();
      await waitFor(async () => (await wallet!.contract.getField(field!.id))[1]);
    });

  // Per-cell knowledge for rendering
  const cellInfo = useMemo(() => {
    const info: { grade: number | null; sampled: boolean; claim: boolean }[] = Array.from({ length: CELLS }, () => ({
      grade: null,
      sampled: false,
      claim: false,
    }));
    if (!field) return info;
    samples.forEach((c, i) => {
      if (c >= 0 && c < CELLS) {
        info[c].sampled = true;
        if (field.myGrades[i] != null) info[c].grade = field.myGrades[i];
      }
    });
    if (field.myClaim != null && field.myClaim < CELLS) info[field.myClaim].claim = true;
    if (field.map) field.map.forEach((g, i) => (info[i].grade = g));
    return info;
  }, [field, samples]);

  const play = field?.play;
  const samplesLeft = MAX_SAMPLES - (play?.drills ?? 0);
  const canAct = !!field?.exists && !field.revealed && !play?.staked && mode !== "yesterday" && !busy;
  const countdown = useCountdown(field?.closesAt ?? 0);
  const dailyClosed = field && field.solo === ZERO_ADDR && field.exists && countdown.left === 0;

  const verify = useMemo(() => {
    if (!field?.map || field.myClaim == null || field.myScore == null || !play) return null;
    const grade = field.myClaim < CELLS ? field.map[field.myClaim] : 0;
    const expected = grade * 10 + (MAX_SAMPLES - play.drills) * BONUS;
    const sampleChecks = samples.map((c, i) => ({ c, mine: field.myGrades[i], map: field.map![c] }));
    return { grade, expected, ok: expected === field.myScore, sampleChecks };
  }, [field, play, samples]);

  return (
    <div className="page">
      <header className="top">
        <div className="brand">
          <img src="/favicon.svg" alt="" />
          <div>
            <h1>Blindvein</h1>
            <p>the gold is onchain. nobody can see it.</p>
          </div>
        </div>
        {wallet && (
          <nav className="tabs">
            {(["rush", "today", "practice", "yesterday"] as Mode[]).map((m) => (
              <button key={m} className={mode === m ? "tab on" : "tab"} onClick={() => setMode(m)} disabled={!!busy}>
                {m === "rush" ? "Match" : m === "today" ? "Daily" : m === "yesterday" ? "Yesterday" : "Practice"}
              </button>
            ))}
          </nav>
        )}
        {wallet ? <span className="addr">{short(wallet.address)}</span> : <span className="addr ghost">Sepolia</span>}
      </header>

      {!CONTRACT_ADDRESS && <div className="note warn">Contract address not configured (VITE_CONTRACT_ADDRESS).</div>}
      {!wallet && (busy || error) && <div className={`note toast ${error ? "warn" : ""}`}>{error || busy}</div>}

      {!wallet ? (
        <Intro onConnect={connect} busy={!!busy} hasWallet={hasWallet} />
      ) : mode === "rush" ? (
        <Rush wallet={wallet} />
      ) : (
        <>
          <main className="game">
            <section className="board-wrap">
              <div className="axis-top">
                {"ABCDEF".split("").map((l) => (
                  <span key={l}>{l}</span>
                ))}
              </div>
              <div className="board-row">
                <div className="axis-left">
                  {[1, 2, 3, 4, 5, 6].map((n) => (
                    <span key={n}>{n}</span>
                  ))}
                </div>
                <div className={`board ${field?.revealed ? "revealed" : ""}`}>
                  {cellInfo.map((c, i) => {
                    const glow = c.grade != null ? c.grade / MAX_GRADE : 0;
                    return (
                      <button
                        key={i}
                        className={`cell ${c.sampled ? "sampled" : ""} ${c.claim ? "claim" : ""} ${selected === i ? "sel" : ""} ${c.grade != null ? "known strike" : ""}`}
                        style={{ ["--g" as string]: glow }}
                        onClick={() => setSelected(i)}
                        disabled={!field?.exists}
                        aria-label={`Cell ${cellName(i)}`}
                      >
                        {c.grade != null ? <b>{c.grade}</b> : c.sampled ? <i>…</i> : <span>?</span>}
                        {c.claim && <em>◆</em>}
                      </button>
                    );
                  })}
                </div>
              </div>
              <p className="legend">
                Numbers are gold grade in g/t (0–17). Gold runs in 2×2 patches, so a sample hints at its neighbours.
              </p>
            </section>

            <aside className="panel">
              {loading && !field ? (
                <p className="muted">Loading…</p>
              ) : mode === "practice" && !field ? (
                <Card title="Practice field">
                  <p>A private goldfield just for you. It reveals the moment you stake, so you can verify a full round in minutes.</p>
                  <button className="btn gold" onClick={openField} disabled={!!busy}>
                    Start a practice field
                  </button>
                </Card>
              ) : field && !field.exists ? (
                <Card title={mode === "yesterday" ? "Yesterday" : mode === "today" ? "Today's goldfield" : "Practice"}>
                  {mode === "yesterday" ? (
                    <p>No goldfield was opened yesterday.</p>
                  ) : (
                    <>
                      <p>Nobody has opened today's goldfield yet. Opening it generates a hidden 6×6 map with encrypted randomness. You'll be first in.</p>
                      <button className="btn gold" onClick={openField} disabled={!!busy}>
                        Open today's goldfield
                      </button>
                    </>
                  )}
                </Card>
              ) : field ? (
                <>
                  <Card title={mode === "practice" ? "Practice field" : mode === "today" ? "Today's goldfield" : "Yesterday's goldfield"}>
                    <div className="stats">
                      <Stat k="Samples left" v={play?.staked ? "—" : String(samplesLeft)} />
                      <Stat k="Prospectors" v={field.solo === ZERO_ADDR ? String(field.playerCount) : "just you"} />
                      <Stat
                        k={field.revealed ? "Map" : field.solo === ZERO_ADDR ? "Closes in" : "Map"}
                        v={field.revealed ? "revealed" : field.solo === ZERO_ADDR ? (dailyClosed ? "closed" : countdown.label) : "hidden"}
                      />
                    </div>

                    {canAct && !dailyClosed && (
                      <div className="actions">
                        {selected == null ? (
                          <p className="muted">Pick a cell on the map.</p>
                        ) : (
                          <>
                            <p>
                              Cell <b>{cellName(selected)}</b>
                              {cellInfo[selected].sampled && cellInfo[selected].grade != null && <> · your sample: {cellInfo[selected].grade} g/t</>}
                            </p>
                            <button
                              className="btn"
                              onClick={() => takeSample(selected)}
                              disabled={!!busy || samplesLeft === 0 || cellInfo[selected].sampled}
                            >
                              Take core sample <small>(−{BONUS} pts)</small>
                            </button>
                            <button className="btn gold" onClick={() => stakeClaim(selected)} disabled={!!busy}>
                              Stake claim here
                            </button>
                          </>
                        )}
                        <p className="fine">
                          Score = grade × 10 + {BONUS} for every unused sample. Your cell choice is encrypted before it leaves your browser.
                        </p>
                      </div>
                    )}

                    {field.myGrades.length > 0 && (
                      <ul className="samples">
                        {field.myGrades.map((g, i) => (
                          <li key={i}>
                            <span>Sample {i + 1}</span>
                            <span>{samples[i] != null ? cellName(samples[i]) : "?"}</span>
                            <b>{g == null ? "…" : `${g} g/t`}</b>
                          </li>
                        ))}
                      </ul>
                    )}

                    {play?.staked && (
                      <div className="result">
                        <p>
                          Claim staked{field.myClaim != null && <> on <b>{cellName(field.myClaim)}</b></>}. Score:{" "}
                          <b className="big">{field.myScore ?? "…"}</b>
                        </p>
                        {!field.revealed && <p className="muted">Your score is public. Where you staked is not. The map reveals when the day ends.</p>}
                      </div>
                    )}

                    {dailyClosed && !field.revealed && (
                      <button className="btn gold" onClick={reveal} disabled={!!busy}>
                        Reveal the full map
                      </button>
                    )}

                    {mode === "practice" && field.revealed && (
                      <button className="btn" onClick={() => { clearPractice(wallet.address); setField(null); setSamples([]); }} disabled={!!busy}>
                        New practice field
                      </button>
                    )}
                  </Card>

                  {verify && (
                    <Card title="Verify">
                      <p className={verify.ok ? "ok" : "bad"}>
                        {verify.ok ? "✓" : "✗"} {field.myClaim != null && cellName(field.myClaim)} has {verify.grade} g/t → {verify.grade} × 10 +{" "}
                        {(MAX_SAMPLES - (play?.drills ?? 0)) * BONUS} bonus = {verify.expected}. Public score: {field.myScore}.
                      </p>
                      {verify.sampleChecks.map((s, i) => (
                        <p key={i} className={s.mine === s.map ? "ok" : "bad"}>
                          {s.mine === s.map ? "✓" : "✗"} Sample {cellName(s.c)}: you saw {s.mine ?? "?"}, map says {s.map}
                        </p>
                      ))}
                      <p className="fine">Everything above was decrypted from public ciphertexts on Sepolia. Nothing came from a server.</p>
                    </Card>
                  )}

                  {field.solo === ZERO_ADDR && (
                    <Card title="Leaderboard">
                      {field.board.length === 0 ? (
                        <p className="muted">No claims staked yet.</p>
                      ) : (
                        <ol className="lb">
                          {field.board.slice(0, 10).map((r, i) => (
                            <li key={r.address} className={r.address.toLowerCase() === wallet.address.toLowerCase() ? "me" : ""}>
                              <span>{i + 1}</span>
                              <span>{short(r.address)}</span>
                              <b>{r.score}</b>
                            </li>
                          ))}
                        </ol>
                      )}
                    </Card>
                  )}
                </>
              ) : null}

              {busy && <div className="note">{busy}</div>}
              {error && <div className="note warn">{error}</div>}

              <Card title="How it scores">
                <div className="howto">
                  <p><b>Sample</b> a cell to read its gold grade (0–17 g/t). Only you see it.</p>
                  <p><b>Gold runs in 2×2 patches</b>, so one sample hints at its neighbours.</p>
                  <p><b>Stake</b> one claim: score = grade × 10, plus {BONUS} for every sample you didn't use.</p>
                  <p><b>Reveal:</b> the map goes public and every score can be checked.</p>
                </div>
              </Card>
            </aside>
          </main>
        </>
      )}

      <footer>
        <span>Built on Zama FHEVM · Sepolia</span>
        {CONTRACT_ADDRESS && (
          <a href={`https://sepolia.etherscan.io/address/${CONTRACT_ADDRESS}`} target="_blank" rel="noreferrer">
            Contract
          </a>
        )}
        <a href="https://github.com/0xBaqi/blindvein" target="_blank" rel="noreferrer">
          GitHub
        </a>
      </footer>
    </div>
  );
}

const DEMO_MAP = [3, 4, 9, 8, 2, 1, 2, 5, 9, 10, 1, 3, 12, 13, 6, 7, 0, 2, 13, 12, 7, 6, 15, 14, 4, 5, 2, 3, 17, 16, 5, 4, 3, 2, 16, 15];

function DemoBoard() {
  const [shown, setShown] = useState<number[]>([]);
  useEffect(() => {
    const t = setInterval(() => {
      setShown((prev) => {
        const next = Math.floor(Math.random() * CELLS);
        return [...prev.filter((c) => c !== next), next].slice(-7);
      });
    }, 900);
    return () => clearInterval(t);
  }, []);
  return (
    <div className="board demo" aria-hidden>
      {DEMO_MAP.map((g, i) => {
        const on = shown.includes(i);
        return (
          <div key={i} className={`cell ${on ? "known strike" : ""}`} style={{ ["--g" as string]: on ? g / MAX_GRADE : 0 }}>
            {on ? <b>{g}</b> : <span>?</span>}
          </div>
        );
      })}
    </div>
  );
}

function Intro({ onConnect, busy, hasWallet }: { onConnect: () => void; busy: boolean; hasWallet: boolean }) {
  const host = typeof window !== "undefined" ? window.location.host + window.location.pathname : "";
  return (
    <section className="title">
      <div className="title-copy">
        <p className="kicker">a sealed-move prospecting game on zama fhe</p>
        <h2>
          The gold is onchain.
          <br />
          <span>Nobody can see it.</span>
        </h2>
        <p className="lede">
          A hidden 6×6 goldfield is generated onchain with encrypted randomness. Nobody knows where the gold is, not even the deployer.
          2–4 prospectors, 4 rounds, one sealed move each round. Read the ground, read your rivals, claim before they do.
        </p>
        <div className="steps">
          <div>
            <b>1 · Sample</b>
            <span>Only you see the grade. Rivals only see that you moved.</span>
          </div>
          <div>
            <b>2 · Claim</b>
            <span>Two sealed claims. Nobody knows where.</span>
          </div>
          <div>
            <b>3 · Bust</b>
            <span>Same cell claimed twice pays nobody. Then it all goes public.</span>
          </div>
        </div>
        {hasWallet ? (
          <button className="btn gold play" onClick={onConnect} disabled={busy}>
            Play
          </button>
        ) : (
          <div className="nowallet">
            <p>No wallet in this browser. On a phone, open Blindvein in your wallet app:</p>
            <div className="row">
              <a className="btn gold" href={`https://metamask.app.link/dapp/${host}`}>
                MetaMask app
              </a>
              <a className="btn" href={`https://link.trustwallet.com/open_url?coin_id=60&url=${encodeURIComponent(window.location.href)}`}>
                Trust Wallet
              </a>
            </div>
            <p className="fine">On desktop, install MetaMask or Rabby and reload. You need a little Sepolia test ETH.</p>
          </div>
        )}
      </div>
      <div className="title-board">
        <DemoBoard />
      </div>
    </section>
  );
}

function Card({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div className="card">
      <h3>{title}</h3>
      {children}
    </div>
  );
}

function Stat({ k, v }: { k: string; v: string }) {
  return (
    <div className="stat">
      <span>{k}</span>
      <b>{v}</b>
    </div>
  );
}
