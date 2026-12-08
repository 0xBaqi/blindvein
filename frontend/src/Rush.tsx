import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Contract, JsonRpcSigner } from "ethers";
import { send, RUSH_ADDRESS, encryptMove, friendlyError, isSet, publicDecrypt, userDecrypt } from "./chain";

const SIZE = 6;
const CELLS = 36;
const ROUNDS = 4;
const MAX_CLAIMS = 2;
const MAX_GRADE = 17;
const CLAIM_MARK = 255;
const SEAT_COLORS = ["#f0bd45", "#5ec8e5", "#ee7fa3", "#8fd36a"];
const PHASES = ["Lobby", "Playing", "Scoring", "Done"] as const;

type Wallet = { signer: JsonRpcSigner; address: string; rush: Contract };

type MatchState = {
  id: bigint;
  host: string;
  phase: (typeof PHASES)[number];
  playerCount: number;
  round: number;
  moved: number;
  deadline: number;
  players: string[];
};

type MyMove = { round: number; cell: number; claim: boolean };
type Final = { map: number[]; claims: { seat: number; cell: number }[]; scores: number[] };

const cellName = (i: number) => `${"ABCDEF"[i % SIZE]}${Math.floor(i / SIZE) + 1}`;
const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function movesKey(id: bigint, addr: string) {
  return `blindvein:rush:${RUSH_ADDRESS}:${id}:${addr.toLowerCase()}`;
}
function loadMoves(id: bigint, addr: string): MyMove[] {
  try {
    return JSON.parse(localStorage.getItem(movesKey(id, addr)) || "[]");
  } catch {
    return [];
  }
}
function saveMoves(id: bigint, addr: string, moves: MyMove[]) {
  try {
    localStorage.setItem(movesKey(id, addr), JSON.stringify(moves));
  } catch {
    /* ignore */
  }
}

function matchFromUrl(): bigint | null {
  try {
    const v = new URLSearchParams(window.location.search).get("match");
    return v && /^\d+$/.test(v) ? BigInt(v) : null;
  } catch {
    return null;
  }
}
function setUrlMatch(id: bigint | null) {
  try {
    const u = new URL(window.location.href);
    if (id === null) u.searchParams.delete("match");
    else u.searchParams.set("match", id.toString());
    window.history.replaceState(null, "", u.toString());
  } catch {
    /* ignore */
  }
}

async function waitFor(check: () => Promise<boolean>, timeoutMs = 45000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    try {
      if (await check()) return;
    } catch {
      /* keep polling */
    }
    await sleep(1500);
  }
}

function useNow() {
  const [now, setNow] = useState(() => Date.now() / 1000);
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now() / 1000), 1000);
    return () => clearInterval(t);
  }, []);
  return now;
}

export default function Rush({ wallet }: { wallet: Wallet }) {
  const [matchId, setMatchId] = useState<bigint | null>(() => matchFromUrl());
  const [state, setState] = useState<MatchState | null>(null);
  const [myMoves, setMyMoves] = useState<MyMove[]>([]);
  const [grades, setGrades] = useState<Record<number, number>>({}); // round -> sampled grade
  const [final, setFinal] = useState<Final | null>(null);
  const [selected, setSelected] = useState<number | null>(null);
  const [step, setStep] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [joinInput, setJoinInput] = useState("");
  const [copied, setCopied] = useState(false);
  const decrypting = useRef(false);
  const now = useNow();

  const { rush, address, signer } = wallet;
  const mySeat = state ? state.players.findIndex((p) => p.toLowerCase() === address.toLowerCase()) : -1;

  const refresh = useCallback(async () => {
    if (matchId === null) return;
    try {
      const m = await rush.getMatch(matchId);
      if (m[0] === "0x0000000000000000000000000000000000000000") {
        setError("That match doesn't exist.");
        setState(null);
        return;
      }
      const st: MatchState = {
        id: matchId,
        host: m[0],
        phase: PHASES[Number(m[1])],
        playerCount: Number(m[2]),
        round: Number(m[3]),
        moved: Number(m[4]),
        deadline: Number(m[5]),
        players: (m[6] as string[]).slice(0, Number(m[2])),
      };
      setState(st);
    } catch (e) {
      setError(friendlyError(e));
    }
  }, [matchId, rush]);

  useEffect(() => {
    setState(null);
    setFinal(null);
    setGrades({});
    setSelected(null);
    if (matchId !== null) setMyMoves(loadMoves(matchId, address));
    refresh();
    const t = setInterval(refresh, 6000);
    return () => clearInterval(t);
  }, [matchId, address, refresh]);

  // Decrypt my own sample results as rounds complete
  useEffect(() => {
    if (!state || mySeat < 0 || decrypting.current) return;
    const pending = myMoves.filter((m) => !m.claim && grades[m.round] === undefined);
    if (pending.length === 0) return;
    decrypting.current = true;
    (async () => {
      try {
        const mv = await rush.getMoves(state.id, mySeat);
        const handles = pending.map((m) => mv[1][m.round] as string).filter(isSet);
        if (handles.length === 0) return;
        const res = await userDecrypt(signer, address, handles, RUSH_ADDRESS);
        const next: Record<number, number> = { ...grades };
        for (const m of pending) {
          const h = (mv[1][m.round] as string).toLowerCase();
          const v = res.get(h);
          if (v !== undefined && v !== CLAIM_MARK) next[m.round] = v;
        }
        setGrades(next);
      } catch {
        /* retry on next refresh */
      } finally {
        decrypting.current = false;
      }
    })();
  }, [state, myMoves, grades, mySeat, rush, signer, address]);

  // Final reveal
  useEffect(() => {
    if (!state || state.phase !== "Done" || final) return;
    (async () => {
      try {
        const cells = (await rush.getCells(state.id)) as string[];
        const scoreHandles = ((await rush.getScores(state.id)) as string[]).slice(0, state.playerCount);
        const targetHandles: { seat: number; h: string }[] = [];
        for (let s = 0; s < state.playerCount; s++) {
          const mv = await rush.getMoves(state.id, s);
          for (let r = 0; r < ROUNDS; r++) targetHandles.push({ seat: s, h: mv[2][r] });
        }
        const pub = await publicDecrypt([...cells, ...scoreHandles, ...targetHandles.map((t) => t.h)]);
        const get = (h: string) => pub.get(h.toLowerCase()) ?? 0;
        setFinal({
          map: cells.map(get),
          scores: scoreHandles.map(get),
          claims: targetHandles.map((t) => ({ seat: t.seat, cell: get(t.h) })).filter((c) => c.cell < 100),
        });
      } catch (e) {
        setError(friendlyError(e));
      }
    })();
  }, [state, final, rush]);

  const run = async (fn: () => Promise<void>) => {
    setError(null);
    try {
      await fn();
      await refresh();
    } catch (e) {
      setError(friendlyError(e));
    } finally {
      setStep(null);
    }
  };

  const create = () =>
    run(async () => {
      setStep("Generating a hidden goldfield onchain…");
      const tx = await send(rush, "createMatch");
      setStep("Waiting for the block…");
      const rc = await tx.wait();
      for (const log of rc.logs) {
        try {
          const p = rush.interface.parseLog(log);
          if (p?.name === "MatchCreated") {
            const id = p.args[0] as bigint;
            await waitFor(async () => (await rush.getMatch(id))[0] !== "0x0000000000000000000000000000000000000000");
            setUrlMatch(id);
            setMatchId(id);
          }
        } catch {
          /* other logs */
        }
      }
    });

  const join = (id: bigint) =>
    run(async () => {
      setStep("Joining…");
      await (await send(rush, "joinMatch", id)).wait();
      await waitFor(async () => Number(await rush.seatOf(id, address)) > 0);
    });

  const start = () =>
    run(async () => {
      setStep("Starting the match…");
      await (await send(rush, "startMatch", state!.id)).wait();
      await waitFor(async () => Number((await rush.getMatch(state!.id))[1]) === 1);
    });

  const makeMove = (claim: boolean) =>
    run(async () => {
      if (selected === null || !state) return;
      const round = state.round;
      setStep("1/3 · Encrypting your move in the browser…");
      const enc = await encryptMove(address, selected, claim);
      setStep("2/3 · Sending sealed move… (confirm in wallet)");
      const tx = await send(rush, "move", state.id, enc.handles[0], enc.handles[1], enc.inputProof);
      setStep("3/3 · Waiting for Sepolia + Zama coprocessor…");
      await tx.wait();
      const next = [...myMoves, { round, cell: selected, claim }];
      saveMoves(state.id, address, next);
      setMyMoves(next);
      setSelected(null);
      await waitFor(async () => {
        const m = await rush.getMatch(state.id);
        return Number(m[3]) !== round || Number(m[1]) !== 1 || (Number(m[4]) & (1 << mySeat)) !== 0;
      });
    });

  const closeRound = () =>
    run(async () => {
      setStep("Closing the round…");
      await (await send(rush, "closeRound", state!.id)).wait();
    });

  const finalize = () =>
    run(async () => {
      setStep("Comparing every sealed claim under encryption…");
      await (await send(rush, "finalize", state!.id)).wait();
      await waitFor(async () => Number((await rush.getMatch(state!.id))[1]) === 3);
    });

  const leave = () => {
    setUrlMatch(null);
    setMatchId(null);
    setState(null);
  };

  const shareLink = state ? `${window.location.origin}${window.location.pathname}?match=${state.id}` : "";

  // ───── derived board state ─────
  const myMovedThisRound = state && mySeat >= 0 ? (state.moved & (1 << mySeat)) !== 0 : false;
  const claimsUsed = myMoves.filter((m) => m.claim).length;
  const claimedCells = new Set(myMoves.filter((m) => m.claim).map((m) => m.cell));

  const cellView = useMemo(() => {
    const v = Array.from({ length: CELLS }, () => ({
      grade: null as number | null,
      mine: false,
      sampled: false,
      owners: [] as number[],
      busted: false,
    }));
    myMoves.forEach((m) => {
      if (m.cell < 0 || m.cell >= CELLS) return;
      if (m.claim) v[m.cell].mine = true;
      else {
        v[m.cell].sampled = true;
        if (grades[m.round] !== undefined) v[m.cell].grade = grades[m.round];
      }
    });
    if (final) {
      final.map.forEach((g, i) => (v[i].grade = g));
      final.claims.forEach((c) => {
        if (c.cell < CELLS) v[c.cell].owners.push(c.seat);
      });
      v.forEach((c) => (c.busted = c.owners.length > 1));
    }
    return v;
  }, [myMoves, grades, final]);

  // ───── no match selected ─────
  if (matchId === null) {
    return (
      <main className="game rush-home">
        <section className="board-wrap">
          <div className="board demo-static">
            {Array.from({ length: CELLS }, (_, i) => (
              <div key={i} className="cell">
                <span>?</span>
              </div>
            ))}
          </div>
        </section>
        <aside className="panel">
          <div className="card">
            <h3>Rush · 2–4 players</h3>
            <p>One hidden goldfield. 4 rounds. Every round, everyone makes one sealed move at the same time:</p>
            <ul className="rules">
              <li>
                <b>Sample</b> a cell: only you learn its grade.
              </li>
              <li>
                <b>Claim</b> a cell (max 2): it scores its grade at the end.
              </li>
              <li>
                <b>Claimed twice = busted.</b> If anyone else claims the same cell, nobody gets it.
              </li>
            </ul>
            <p className="fine">Opponents only see that you moved, not where or whether you sampled or claimed.</p>
            <button className="btn gold" onClick={create} disabled={!!step}>
              Create a match
            </button>
          </div>
          <div className="card">
            <h3>Join a match</h3>
            <div className="join">
              <input
                inputMode="numeric"
                placeholder="Match #"
                value={joinInput}
                onChange={(e) => setJoinInput(e.target.value.replace(/\D/g, ""))}
              />
              <button
                className="btn"
                disabled={!joinInput || !!step}
                onClick={() => {
                  const id = BigInt(joinInput);
                  setUrlMatch(id);
                  setMatchId(id);
                }}
              >
                Open
              </button>
            </div>
            <p className="fine">Or open an invite link a friend sent you.</p>
          </div>
          {step && <div className="note">{step}</div>}
          {error && <div className="note warn">{error}</div>}
        </aside>
      </main>
    );
  }

  const left = state ? Math.max(0, Math.floor(state.deadline - now)) : 0;
  const timer = `${Math.floor(left / 60)}:${String(left % 60).padStart(2, "0")}`;
  const winners =
    final && final.scores.length ? final.scores.map((s, i) => (s === Math.max(...final.scores) ? i : -1)).filter((i) => i >= 0) : [];

  return (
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
          <div className="board">
            {cellView.map((c, i) => {
              const glow = c.grade != null ? c.grade / MAX_GRADE : 0;
              return (
                <button
                  key={i}
                  className={`cell ${c.sampled ? "sampled" : ""} ${c.mine ? "claim" : ""} ${selected === i ? "sel" : ""} ${c.grade != null ? "known strike" : ""} ${c.busted ? "busted" : ""}`}
                  style={{ ["--g" as string]: glow }}
                  onClick={() => setSelected(i)}
                  disabled={!state || state.phase !== "Playing" || myMovedThisRound || mySeat < 0}
                  aria-label={`Cell ${cellName(i)}`}
                >
                  {c.grade != null ? <b>{c.grade}</b> : c.sampled ? <i>…</i> : <span>?</span>}
                  {!final && c.mine && <em>◆</em>}
                  {final && c.owners.length > 0 && (
                    <div className="owners">
                      {c.owners.map((s, k) => (
                        <i key={k} style={{ background: SEAT_COLORS[s] }} />
                      ))}
                    </div>
                  )}
                  {c.busted && <strong className="bust">✕</strong>}
                </button>
              );
            })}
          </div>
        </div>
        <p className="legend">
          Grades are g/t (0–17), and gold runs in 2×2 patches. ◆ = your claim. After the reveal, dots show who claimed what and ✕ marks busted
          cells.
        </p>
      </section>

      <aside className="panel">
        <div className="card">
          <div className="match-head">
            <h3>Match #{matchId.toString()}</h3>
            <button className="link" onClick={leave}>
              Leave
            </button>
          </div>
          {!state ? (
            <p className="muted">Loading match…</p>
          ) : (
            <>
              <div className="stats">
                <div className="stat">
                  <span>{state.phase === "Playing" ? "Round" : "Status"}</span>
                  <b>{state.phase === "Playing" ? `${state.round + 1} / ${ROUNDS}` : state.phase === "Done" ? "Final" : state.phase}</b>
                </div>
                <div className="stat">
                  <span>Claims left</span>
                  <b>{mySeat >= 0 && state.phase !== "Done" ? Math.max(0, MAX_CLAIMS - claimsUsed) : "—"}</b>
                </div>
                <div className="stat">
                  <span>Timer</span>
                  <b>{state.phase === "Playing" ? timer : "—"}</b>
                </div>
              </div>

              <ul className="seats">
                {state.players.map((p, s) => {
                  const moved = (state.moved & (1 << s)) !== 0;
                  return (
                    <li key={p} className={s === mySeat ? "me" : ""}>
                      <i style={{ background: SEAT_COLORS[s] }} />
                      <span>
                        {s === mySeat ? "You" : short(p)}
                        {p.toLowerCase() === state.host.toLowerCase() && <small> · host</small>}
                      </span>
                      <b>
                        {final
                          ? `${final.scores[s]} g${winners.includes(s) ? " 👑" : ""}`
                          : state.phase === "Playing"
                            ? moved
                              ? "sealed ✓"
                              : "thinking…"
                            : ""}
                      </b>
                    </li>
                  );
                })}
              </ul>

              {state.phase === "Lobby" && (
                <>
                  <div className="invite">
                    <input readOnly value={shareLink} onFocus={(e) => e.currentTarget.select()} />
                    <button
                      className="btn"
                      onClick={async () => {
                        try {
                          await navigator.clipboard.writeText(shareLink);
                          setCopied(true);
                          setTimeout(() => setCopied(false), 1500);
                        } catch {
                          /* ignore */
                        }
                      }}
                    >
                      {copied ? "Copied" : "Copy invite"}
                    </button>
                  </div>
                  {mySeat < 0 ? (
                    <button className="btn gold" onClick={() => join(state.id)} disabled={!!step || state.playerCount >= 4}>
                      Join match
                    </button>
                  ) : state.host.toLowerCase() === address.toLowerCase() ? (
                    <button className="btn gold" onClick={start} disabled={!!step || state.playerCount < 2}>
                      {state.playerCount < 2 ? "Waiting for players…" : `Start with ${state.playerCount} players`}
                    </button>
                  ) : (
                    <p className="muted">Waiting for the host to start.</p>
                  )}
                </>
              )}

              {state.phase === "Playing" && mySeat >= 0 && (
                <div className="actions">
                  {myMovedThisRound ? (
                    <p className="muted">Your move is sealed. Waiting for the others…</p>
                  ) : selected === null ? (
                    <p className="muted">Pick a cell, then sample it or claim it.</p>
                  ) : (
                    <>
                      <p>
                        Cell <b>{cellName(selected)}</b>
                        {cellView[selected].grade != null && <> · you sampled {cellView[selected].grade} g/t</>}
                      </p>
                      <div className="row">
                        <button className="btn" onClick={() => makeMove(false)} disabled={!!step}>
                          Sample
                        </button>
                        <button
                          className="btn gold"
                          onClick={() => makeMove(true)}
                          disabled={!!step || claimsUsed >= MAX_CLAIMS || claimedCells.has(selected)}
                        >
                          Claim
                        </button>
                      </div>
                    </>
                  )}
                  {left === 0 && (
                    <button className="btn" onClick={closeRound} disabled={!!step}>
                      Time's up: close the round
                    </button>
                  )}
                </div>
              )}

              {state.phase === "Scoring" && (
                <button className="btn gold" onClick={finalize} disabled={!!step}>
                  Reveal the field and score
                </button>
              )}

              {final && mySeat >= 0 && (
                <div className="result">
                  <p>
                    {winners.includes(mySeat) ? (winners.length > 1 ? "Shared win! 👑" : "You win! 👑") : "Not this time."} Your gold:{" "}
                    <b className="big">{final.scores[mySeat]}</b>
                  </p>
                </div>
              )}
            </>
          )}
        </div>

        {final && <Verify final={final} players={state?.players ?? []} mySeat={mySeat} />}

        {myMoves.length > 0 && (
          <div className="card">
            <h3>Your moves</h3>
            <ul className="samples">
              {myMoves.map((m) => (
                <li key={m.round}>
                  <span>Round {m.round + 1}</span>
                  <span>
                    {m.claim ? "Claim" : "Sample"} {cellName(m.cell)}
                  </span>
                  <b>{m.claim ? "◆" : grades[m.round] !== undefined ? `${grades[m.round]} g/t` : "…"}</b>
                </li>
              ))}
            </ul>
          </div>
        )}

        {step && <div className="note">{step}</div>}
        {error && <div className="note warn">{error}</div>}
      </aside>
    </main>
  );
}

function Verify({ final, players, mySeat }: { final: Final; players: string[]; mySeat: number }) {
  const counts = new Map<number, number>();
  final.claims.forEach((c) => counts.set(c.cell, (counts.get(c.cell) ?? 0) + 1));
  const expected = players.map((_, s) =>
    final.claims
      .filter((c) => c.seat === s)
      .reduce((sum, c) => sum + (c.cell < CELLS && counts.get(c.cell) === 1 ? final.map[c.cell] : 0), 0),
  );
  const allOk = expected.every((e, s) => e === final.scores[s]);
  return (
    <div className="card">
      <h3>Verify</h3>
      <p className={allOk ? "ok" : "bad"}>
        {allOk ? "✓" : "✗"} Every score matches the revealed map and claims.
      </p>
      {players.map((p, s) => {
        const mine = final.claims.filter((c) => c.seat === s);
        return (
          <p key={p} className="fine">
            <i className="dot" style={{ background: SEAT_COLORS[s] }} /> {s === mySeat ? "You" : short(p)}:{" "}
            {mine.length === 0
              ? "no claims"
              : mine
                  .map((c) => (c.cell >= CELLS ? "off-map" : `${cellName(c.cell)} ${counts.get(c.cell)! > 1 ? "✕ busted" : `${final.map[c.cell]} g`}`))
                  .join(", ")}{" "}
            = {expected[s]}
          </p>
        );
      })}
      <p className="fine">Decrypted from public ciphertexts on Sepolia. No server involved.</p>
    </div>
  );
}
