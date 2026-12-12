import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { FAUCET_URL, balanceOf, ensureFunded, friendlyError, getFhe, getPlayer, isLate, publicDecrypt, readGame, sendTx, sendWhenSynced, waitTx } from "./chain";
import { Bot } from "./bot";
import { CELLS, CLAIM_FEE, MAX_GRADE, cellName, playMove } from "./moves";

const PHASES = ["Lobby", "Live", "Done"] as const;
/** Moves a player can have on their way at once. Each one needs its own encryption proof. */
const MAX_IN_FLIGHT = 3;
/** No new moves in the last seconds: a move takes 10–30 s to seal and land, so it would miss the clock. */
const LOCK_S = 20;
/** From here on, warn that a new move may not make it. */
const WARN_S = 45;
const SEAT_COLORS = ["#f0bd45", "#5ec8e5", "#ee7fa3", "#8fd36a"];
const ZERO_ADDR = "0x0000000000000000000000000000000000000000";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;

type MatchState = {
  id: bigint;
  host: string;
  phase: (typeof PHASES)[number];
  playerCount: number;
  scoredMask: number;
  endsAt: number;
  players: string[];
  moveCount: number[];
};

type LocalMove = {
  key: string;
  cell: number;
  claim: boolean;
  stage: "queued" | "encrypting" | "sending" | "confirming" | "decrypting" | "done" | "failed" | "late";
  grade: number | null;
  error?: string;
};

type Final = {
  map: number[];
  busted: bigint;
  claims: bigint[];
  claimCounts: number[];
  scores: number[];
};

function urlParams() {
  try {
    const u = new URLSearchParams(window.location.search);
    const m = u.get("match");
    return { match: m && /^\d+$/.test(m) ? BigInt(m) : null, bot: u.get("bot") === "1" };
  } catch {
    return { match: null, bot: false };
  }
}
function setUrl(match: bigint | null, bot: boolean) {
  try {
    const u = new URL(window.location.href);
    u.search = "";
    if (match !== null) u.searchParams.set("match", match.toString());
    if (match !== null && bot) u.searchParams.set("bot", "1");
    window.history.replaceState(null, "", u.toString());
  } catch {
    /* ignore */
  }
}
const movesKey = (id: bigint, a: string) => `blindvein:moves:${import.meta.env.VITE_MATCH_ADDRESS}:${id}:${a.toLowerCase()}`;
function loadMoves(id: bigint, a: string): LocalMove[] {
  try {
    const list = JSON.parse(localStorage.getItem(movesKey(id, a)) || "[]") as LocalMove[];
    return list.map((m) => (isFinished(m) ? m : { ...m, stage: "failed" as const, error: "Interrupted by reload" }));
  } catch {
    return [];
  }
}
const isFinished = (m: LocalMove) => m.stage === "done" || m.stage === "failed" || m.stage === "late";
function saveMoves(id: bigint, a: string, moves: LocalMove[]) {
  try {
    localStorage.setItem(movesKey(id, a), JSON.stringify(moves));
  } catch {
    /* ignore */
  }
}

function useNow() {
  const [now, setNow] = useState(() => Date.now() / 1000);
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now() / 1000), 500);
    return () => clearInterval(t);
  }, []);
  return now;
}

async function readMatch(id: bigint): Promise<MatchState | null> {
  const m = await readGame.getMatch(id);
  if (m[0] === ZERO_ADDR) return null;
  const n = Number(m[2]);
  return {
    id,
    host: m[0],
    phase: PHASES[Number(m[1])],
    playerCount: n,
    scoredMask: Number(m[3]),
    endsAt: Number(m[4]),
    players: (m[5] as string[]).slice(0, n),
    moveCount: (m[6] as bigint[]).slice(0, n).map(Number),
  };
}

async function waitUntil(check: () => Promise<boolean>, timeoutMs = 60000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    try {
      if (await check()) return;
    } catch {
      /* keep polling */
    }
    await sleep(1500);
  }
  throw new Error("The network is slow right now. Try again.");
}

export default function Game() {
  const me = useMemo(() => getPlayer("me"), []);
  const botPlayer = useMemo(() => getPlayer("bot"), []);
  const init = useMemo(urlParams, []);
  const [matchId, setMatchId] = useState<bigint | null>(init.match);
  const [botMode, setBotMode] = useState(init.bot);
  const [state, setState] = useState<MatchState | null>(null);
  const [moves, setMoves] = useState<LocalMove[]>([]);
  const [final, setFinal] = useState<Final | null>(null);
  const [selected, setSelected] = useState<number | null>(null);
  const [setup, setSetup] = useState<{ steps: string[]; active: number } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [joinInput, setJoinInput] = useState("");
  const [copied, setCopied] = useState(false);
  const [balance, setBalance] = useState<string | null>(null);
  const [scoring, setScoring] = useState(false);
  const bot = useRef<Bot | null>(null);
  const now = useNow();

  const mySeat = state ? state.players.findIndex((p) => p.toLowerCase() === me.address.toLowerCase()) : -1;
  const botSeat = state ? state.players.findIndex((p) => p.toLowerCase() === botPlayer.address.toLowerCase()) : -1;

  // Warm up the FHE SDK while the player reads the title screen, and have the sponsor settle any
  // match whose players left before it was scored.
  useEffect(() => {
    getFhe().catch(() => undefined);
    fetch("/api/settle", { method: "POST" }).catch(() => undefined);
    balanceOf(me.address)
      .then(setBalance)
      .catch(() => undefined);
  }, [me.address]);

  const refresh = useCallback(async () => {
    if (matchId === null) return;
    try {
      const s = await readMatch(matchId);
      if (!s) {
        setError("That match doesn't exist.");
        return;
      }
      setState(s);
    } catch {
      /* transient RPC error */
    }
  }, [matchId]);

  useEffect(() => {
    setState(null);
    setFinal(null);
    setSelected(null);
    setMoves(matchId !== null ? loadMoves(matchId, me.address) : []);
    refresh();
    const t = setInterval(refresh, 3000);
    return () => clearInterval(t);
  }, [matchId, me.address, refresh]);

  // Run the practice bot (also resumes after a reload).
  useEffect(() => {
    if (!state || !botMode || state.phase !== "Live" || botSeat < 0 || bot.current) return;
    if (Date.now() / 1000 >= state.endsAt - 12) return;
    bot.current = new Bot(botPlayer, state.id, botSeat, state.endsAt, () => refresh());
    bot.current.start();
  }, [state, botMode, botSeat, botPlayer, refresh]);
  useEffect(() => () => bot.current?.stop(), []);

  // When the clock runs out: score every seat (anyone can), then the contract reveals the field.
  // Any viewer asks the sponsor, so a match whose players have left still finishes when someone looks.
  useEffect(() => {
    if (!state || state.phase !== "Live" || now < state.endsAt + 2 || scoring) return;
    setScoring(true);
    (async () => {
      try {
        // Ask the sponsor to score every seat first, so the end of the match doesn't depend on this
        // device. If it's unavailable or slow, score from this browser as before.
        const sponsored = await fetch("/api/score", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ matchId: state.id.toString() }),
        })
          .then((r) => r.ok)
          .catch(() => false);
        if (sponsored) await waitUntil(async () => (await readMatch(state.id))?.phase === "Done", 75000).catch(() => undefined);
        if (mySeat < 0) {
          // Spectators can't send transactions; the sponsor (or the settlement sweep) finishes it.
          await waitUntil(async () => (await readMatch(state.id))?.phase === "Done", 120000);
          await refresh();
          return;
        }
        // Score every unscored seat. Reads can lag a block behind, so retry a few passes and skip errors
        // (e.g. a seat someone else just scored); the last seat scored triggers the reveal.
        for (let pass = 0; pass < 6; pass++) {
          const fresh = await readMatch(state.id);
          if (!fresh || fresh.phase === "Done") break;
          for (let s = 0; s < fresh.playerCount; s++) {
            if ((fresh.scoredMask & (1 << s)) !== 0) continue;
            try {
              await waitTx(await sendTx(me, "scoreSeat", state.id, s));
            } catch {
              /* already scored or transient: re-check on the next pass */
            }
          }
          await sleep(3000);
        }
        await waitUntil(async () => (await readMatch(state.id))?.phase === "Done", 120000);
        await refresh();
      } catch (e) {
        setError(friendlyError(e));
        // Try again in 30 s rather than on every tick.
        setTimeout(() => setScoring(false), 30000);
      }
    })();
  }, [state, now, scoring, mySeat, me, refresh]);

  // Final reveal: decrypt everything public and verify.
  useEffect(() => {
    if (!state || state.phase !== "Done" || final) return;
    (async () => {
      try {
        const cells = (await readGame.getCells(state.id)) as string[];
        const busted = (await readGame.getBusted(state.id)) as string;
        const seats = await Promise.all(Array.from({ length: state.playerCount }, (_, s) => readGame.getSeat(state.id, s)));
        const pub = await publicDecrypt([...cells, busted, ...seats.flatMap((x) => [x[0], x[1], x[2]] as string[])]);
        const g = (h: string) => pub.get(h.toLowerCase()) ?? 0n;
        setFinal({
          map: cells.map((h) => Number(g(h))),
          busted: g(busted),
          claims: seats.map((x) => g(x[0])),
          claimCounts: seats.map((x) => Number(g(x[1]))),
          scores: seats.map((x) => Number(g(x[2]))),
        });
      } catch (e) {
        setError(friendlyError(e));
      }
    })();
  }, [state, final]);

  // ───── actions ─────

  const runSetup = async (steps: string[], fn: (step: (i: number) => void) => Promise<void>) => {
    setError(null);
    setSetup({ steps, active: 0 });
    try {
      await fn((i) => setSetup({ steps, active: i }));
      setSetup(null);
    } catch (e) {
      setSetup(null);
      setError(friendlyError(e));
    }
  };

  const createMatchTx = async (): Promise<bigint> => {
    const rc = await sendWhenSynced(me, "createMatch", [], { tries: 4 });
    for (const log of rc.logs) {
      try {
        const p = me.game.interface.parseLog(log);
        if (p?.name === "MatchCreated") return p.args[0] as bigint;
      } catch {
        /* other logs */
      }
    }
    throw new Error("Couldn't read the new match id.");
  };

  const playVsBot = () =>
    runSetup(
      ["Funding your session wallets", "Generating a hidden goldfield", "Bot is joining", "Starting the 4-minute clock"],
      async (step) => {
        step(0);
        await ensureFunded(me.address, botPlayer.address);
        step(1);
        const id = await createMatchTx();
        await waitUntil(async () => (await readMatch(id)) !== null);
        step(2);
        await sendWhenSynced(botPlayer, "joinMatch", [id], { stale: ["NoMatch"], done: ["AlreadyJoined"] });
        await waitUntil(async () => (await readMatch(id))?.playerCount === 2);
        step(3);
        await sendWhenSynced(me, "startMatch", [id], { stale: ["NotEnoughPlayers"], done: ["WrongPhase"] });
        await waitUntil(async () => (await readMatch(id))?.phase === "Live");
        bot.current?.stop();
        bot.current = null;
        setBotMode(true);
        setUrl(id, true);
        setMatchId(id);
      },
    );

  const createLobby = () =>
    runSetup(["Funding your session wallet", "Generating a hidden goldfield"], async (step) => {
      step(0);
      await ensureFunded(me.address);
      step(1);
      const id = await createMatchTx();
      await waitUntil(async () => (await readMatch(id)) !== null);
      setBotMode(false);
      setUrl(id, false);
      setMatchId(id);
    });

  const join = () =>
    runSetup(["Funding your session wallet", "Joining the match"], async (step) => {
      step(0);
      await ensureFunded(me.address);
      step(1);
      await sendWhenSynced(me, "joinMatch", [state!.id], { stale: ["NoMatch"], done: ["AlreadyJoined"] });
      await waitUntil(async () => (await readMatch(state!.id))?.players.some((p) => p.toLowerCase() === me.address.toLowerCase()) ?? false);
      await refresh();
    });

  const start = () =>
    runSetup(["Starting the 4-minute clock"], async () => {
      await sendWhenSynced(me, "startMatch", [state!.id], { stale: ["NotEnoughPlayers"], done: ["WrongPhase"] });
      await waitUntil(async () => (await readMatch(state!.id))?.phase === "Live");
      await refresh();
    });

  const act = (claim: boolean) => {
    if (selected === null || !state || mySeat < 0 || atCap || locked) return;
    const cell = selected;
    const key = `${Date.now()}-${Math.random()}`;
    const entry: LocalMove = { key, cell, claim, stage: "encrypting", grade: null };
    setSelected(null);
    setMoves((prev) => {
      const next = [...prev, entry];
      saveMoves(state.id, me.address, next);
      return next;
    });
    const update = (patch: Partial<LocalMove>) =>
      setMoves((prev) => {
        const next = prev.map((m) => (m.key === key ? { ...m, ...patch } : m));
        saveMoves(state.id, me.address, next);
        return next;
      });
    playMove(me, state.id, mySeat, cell, claim, (stage) => update({ stage }), { endsAt: state.endsAt })
      .then(({ grade }) => {
        update({ stage: "done", grade });
        refresh();
      })
      .catch((e) => update({ stage: isLate(e) ? "late" : "failed", error: friendlyError(e) }));
  };

  const leave = () => {
    bot.current?.stop();
    bot.current = null;
    setUrl(null, false);
    setMatchId(null);
    setState(null);
    setBotMode(false);
  };

  // ───── derived ─────

  const known = new Map<number, number>();
  moves.forEach((m) => {
    if (!m.claim && m.grade !== null) known.set(m.cell, m.grade);
  });
  const myClaims = moves.filter((m) => m.claim && m.stage !== "failed" && m.stage !== "late");
  const pendingCells = new Set(moves.filter((m) => !isFinished(m)).map((m) => m.cell));
  const inFlight = moves.filter((m) => !isFinished(m)).length;
  const atCap = inFlight >= MAX_IN_FLIGHT;
  const claimedCells = new Set(myClaims.map((m) => m.cell));

  const view = Array.from({ length: CELLS }, (_, i) => {
    const owners: number[] = [];
    if (final) final.claims.forEach((mask, s) => (mask >> BigInt(i)) & 1n && owners.push(s));
    return {
      grade: final ? final.map[i] : (known.get(i) ?? null),
      claim: claimedCells.has(i),
      pending: pendingCells.has(i),
      owners,
      busted: final ? ((final.busted >> BigInt(i)) & 1n) === 1n : false,
    };
  });

  const live = state?.phase === "Live" && now < state.endsAt;
  const left = state ? Math.max(0, Math.ceil(state.endsAt - now)) : 0;
  const locked = live && left <= LOCK_S;
  const timer = `${Math.floor(left / 60)}:${String(left % 60).padStart(2, "0")}`;
  const inviteLink = state ? `${window.location.origin}${window.location.pathname}?match=${state.id}` : "";
  const label = (s: number) => (s === mySeat ? "You" : s === botSeat && botMode ? "Bot" : short(state!.players[s]));

  // ───── home ─────
  if (matchId === null) {
    return (
      <section className="title">
        <div className="title-copy">
          <p className="kicker">a sealed-claim gold rush on zama fhe</p>
          <h2>
            The gold is onchain.
            <br />
            <span>Nobody can see it.</span>
          </h2>
          <p className="lede">
            A hidden 6×6 goldfield, generated with encrypted randomness. Nobody knows where the gold is, not even the deployer. You have 4
            minutes to find it and claim it before your rivals do.
          </p>
          <div className="steps">
            <div>
              <b>Sample</b>
              <span>Reveals a cell's gold grade to you only. Gold runs in 2×2 patches.</span>
            </div>
            <div>
              <b>Claim · −{CLAIM_FEE}</b>
              <span>Pays the cell's grade at the end, unless someone else claims it too.</span>
            </div>
            <div>
              <b>Bust</b>
              <span>Cells claimed twice pay nobody. Every move is sealed, so you never know.</span>
            </div>
          </div>
          {setup ? (
            <Setup steps={setup.steps} active={setup.active} />
          ) : (
            <>
              <div className="cta">
                <button className="btn gold play" onClick={playVsBot}>
                  Play vs bot
                </button>
                <button className="btn play ghost" onClick={createLobby}>
                  Play with friends
                </button>
              </div>
              <p className="fine">No wallet needed: we give your browser a free Sepolia session wallet.</p>
              <div className="join">
                <input
                  inputMode="numeric"
                  placeholder="Have a match #? Enter it"
                  value={joinInput}
                  onChange={(e) => setJoinInput(e.target.value.replace(/\D/g, ""))}
                />
                <button
                  className="btn"
                  disabled={!joinInput}
                  onClick={() => {
                    const id = BigInt(joinInput);
                    setUrl(id, false);
                    setMatchId(id);
                  }}
                >
                  Open
                </button>
              </div>
            </>
          )}
          {error && <div className="note warn">{error}</div>}
        </div>
        <div className="title-board">
          <DemoBoard />
        </div>
      </section>
    );
  }

  // ───── match ─────
  // Nobody wins a match where every score is 0: no crowns, no "shared win".
  const topScore = final ? Math.max(...final.scores) : 0;
  const winners = final && topScore > 0 ? final.scores.map((s, i) => (s === topScore ? i : -1)).filter((i) => i >= 0) : [];
  return (
    <main className="game">
      <section className="board-wrap">
        {state?.phase === "Live" && (
          <div className={`clock ${left <= 30 ? "hurry" : ""}`}>
            <span>{live ? "Time left" : "Time!"}</span>
            <b>{live ? timer : "0:00"}</b>
          </div>
        )}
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
            {view.map((c, i) => (
              <button
                key={i}
                className={`cell ${c.grade != null ? "known strike" : ""} ${c.claim ? "claim" : ""} ${selected === i ? "sel" : ""} ${c.pending ? "pending" : ""} ${c.busted ? "busted" : ""}`}
                style={{ ["--g" as string]: c.grade != null ? c.grade / MAX_GRADE : 0 }}
                onClick={() => setSelected(i)}
                disabled={!live || mySeat < 0}
                aria-label={`Cell ${cellName(i)}`}
              >
                {c.grade != null ? <b>{c.grade}</b> : c.pending ? <i>⛏</i> : <span>?</span>}
                {!final && c.claim && <em>◆</em>}
                {final && c.owners.length > 0 && (
                  <div className="owners">
                    {c.owners.map((s) => (
                      <i key={s} style={{ background: SEAT_COLORS[s] }} />
                    ))}
                  </div>
                )}
                {c.busted && <strong className="bust">✕</strong>}
              </button>
            ))}
          </div>
        </div>
        {live && mySeat >= 0 && (
          <div className="actionbar">
            {locked ? (
              <p>Last seconds: new moves can't land in time. Your sealed moves are finishing.</p>
            ) : selected === null ? (
              <p>
                {left <= WARN_S
                  ? `Under ${WARN_S} s left: moves take 10–30 s to land, so a new one may not make it.`
                  : atCap
                  ? `${MAX_IN_FLIGHT} moves on their way. Pick your next cell while they land.`
                  : `Tap a cell. Sample to look underground; claim (−${CLAIM_FEE}) to stake it.`}
              </p>
            ) : (
              <>
                <span className="cellname">
                  {cellName(selected)}
                  {known.has(selected) && <small> · {known.get(selected)} g/t</small>}
                </span>
                <button className="btn" onClick={() => act(false)} disabled={atCap || known.has(selected) || pendingCells.has(selected)}>
                  Sample
                </button>
                <button className="btn gold" onClick={() => act(true)} disabled={atCap || claimedCells.has(selected)}>
                  Claim −{CLAIM_FEE}
                </button>
              </>
            )}
          </div>
        )}
      </section>

      <aside className="panel">
        <div className="card">
          <div className="match-head">
            <h3>
              Match #{matchId.toString()}
              {botMode ? " · vs bot" : ""}
            </h3>
            <button className="link" onClick={leave}>
              Leave
            </button>
          </div>
          {!state ? (
            <p className="muted">Loading match…</p>
          ) : (
            <>
              <ul className="seats">
                {state.players.map((p, s) => (
                  <li key={p} className={s === mySeat ? "me" : ""}>
                    <i style={{ background: SEAT_COLORS[s] }} />
                    <span>
                      {label(s)}
                      {p.toLowerCase() === state.host.toLowerCase() && <small> · host</small>}
                    </span>
                    <b>
                      {final
                        ? `${final.scores[s]} g${winners.includes(s) ? " 👑" : ""}`
                        : state.phase === "Lobby"
                          ? "ready"
                          : `${state.moveCount[s]} sealed move${state.moveCount[s] === 1 ? "" : "s"}`}
                    </b>
                  </li>
                ))}
              </ul>

              {state.phase === "Lobby" && (
                <>
                  <div className="invite">
                    <input readOnly value={inviteLink} onFocus={(e) => e.currentTarget.select()} />
                    <button
                      className="btn"
                      onClick={async () => {
                        try {
                          await navigator.clipboard.writeText(inviteLink);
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
                  {setup ? (
                    <Setup steps={setup.steps} active={setup.active} />
                  ) : mySeat < 0 ? (
                    <button className="btn gold" onClick={join} disabled={state.playerCount >= 4}>
                      {state.playerCount >= 4 ? "Match full" : "Join match"}
                    </button>
                  ) : state.host.toLowerCase() === me.address.toLowerCase() ? (
                    <button className="btn gold" onClick={start} disabled={state.playerCount < 2}>
                      {state.playerCount < 2 ? "Waiting for players…" : `Start with ${state.playerCount} players`}
                    </button>
                  ) : (
                    <p className="muted">Waiting for the host to start.</p>
                  )}
                </>
              )}

              {state.phase === "Live" && !live && !final && <p className="muted">⏱ Time! Scoring every claim under encryption, then revealing the field…</p>}

              {final && mySeat >= 0 && (
                <p className="result">
                  {winners.length === 0 ? "Nobody struck gold." : winners.includes(mySeat) ? (winners.length > 1 ? "Shared win! 👑" : "You win! 👑") : "Not this time."} Your gold:{" "}
                  <b className="big">{final.scores[mySeat]}</b>
                </p>
              )}
              {final && (
                <div className="again">
                  <button className="btn gold" onClick={playVsBot} disabled={!!setup}>
                    Rematch vs bot
                  </button>
                  <button className="btn" onClick={leave}>
                    Home
                  </button>
                </div>
              )}
              {setup && final && <Setup steps={setup.steps} active={setup.active} />}
            </>
          )}
        </div>

        {final && state && <Verify final={final} label={label} count={state.playerCount} />}

        {moves.length > 0 && (
          <div className="card">
            <h3>Your moves</h3>
            <ul className="samples">
              {[...moves].reverse().map((m) => (
                <li key={m.key} className={m.stage === "failed" ? "failed" : m.stage === "late" ? "late" : ""}>
                  <span>
                    {m.claim ? "Claim" : "Sample"}
                    {m.stage === "failed" && m.error && <small className="why">{m.error}</small>}
                  </span>
                  <span>{cellName(m.cell)}</span>
                  <b title={m.error}>
                    {m.stage === "done"
                      ? m.claim
                        ? `◆ −${CLAIM_FEE}`
                        : `${m.grade} g/t`
                      : m.stage === "failed"
                        ? "failed"
                        : m.stage === "late"
                          ? "missed the clock"
                        : m.stage === "queued"
                          ? "queued…"
                          : m.stage === "encrypting"
                          ? "encrypting…"
                          : m.stage === "sending"
                            ? "sending…"
                            : m.stage === "confirming"
                              ? "on Sepolia…"
                              : "decrypting…"}
                  </b>
                </li>
              ))}
            </ul>
            <p className="fine">
              Claims: {myClaims.length} (−{myClaims.length * CLAIM_FEE} gold in fees). Up to {MAX_IN_FLIGHT} moves at a time; each takes 10–30 s to seal and land.
            </p>
          </div>
        )}

        {!final && (
          <div className="card">
            <h3>How it scores</h3>
            <div className="howto">
              <p>
                <b>Score</b> = grades of cells only you claimed − {CLAIM_FEE} per claim (min 0).
              </p>
              <p>
                <b>Sealed:</b> rivals only see your move count. Where you went, and whether you sampled or claimed, stay encrypted until the end.
              </p>
              <p>
                <b>Busted</b> cells (claimed twice, by anyone) pay nobody, but the fee still counts.
              </p>
            </div>
          </div>
        )}

        <div className="wallet fine">
          Session wallet {short(me.address)}
          {balance && <> · {Number(balance).toFixed(4)} ETH</>} ·{" "}
          <a href={FAUCET_URL} target="_blank" rel="noreferrer">
            faucet
          </a>
        </div>
        {error && <div className="note warn">{error}</div>}
      </aside>
    </main>
  );
}

function Setup({ steps, active }: { steps: string[]; active: number }) {
  return (
    <ol className="setup">
      {steps.map((s, i) => (
        <li key={s} className={i < active ? "done" : i === active ? "on" : ""}>
          <span>{i < active ? "✓" : i === active ? <i className="spin" /> : "·"}</span>
          {s}
        </li>
      ))}
    </ol>
  );
}

function Verify({ final, label, count }: { final: Final; label: (s: number) => string; count: number }) {
  const rows = Array.from({ length: count }, (_, s) => {
    const cells: number[] = [];
    for (let i = 0; i < CELLS; i++) if ((final.claims[s] >> BigInt(i)) & 1n) cells.push(i);
    const gain = cells.filter((i) => !((final.busted >> BigInt(i)) & 1n)).reduce((a, i) => a + final.map[i], 0);
    const fee = final.claimCounts[s] * CLAIM_FEE;
    const expected = Math.max(0, gain - fee);
    return { s, cells, gain, fee, expected, ok: expected === final.scores[s] };
  });
  const allOk = rows.every((r) => r.ok);
  return (
    <div className="card">
      <h3>Verify</h3>
      <p className={allOk ? "ok" : "bad"}>{allOk ? "✓ Every score matches the revealed field." : "✗ A score doesn't match."}</p>
      {rows.map((r) => (
        <p key={r.s} className="fine">
          <i className="dot" style={{ background: SEAT_COLORS[r.s] }} /> {label(r.s)}:{" "}
          {r.cells.length === 0
            ? "no claims"
            : r.cells.map((i) => `${cellName(i)}${(final.busted >> BigInt(i)) & 1n ? "✕" : ` ${final.map[i]}`}`).join(", ")}{" "}
          → {r.gain} − {r.fee} = {r.expected}
        </p>
      ))}
      <p className="fine">Decrypted from public ciphertexts on Sepolia. No server involved.</p>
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
