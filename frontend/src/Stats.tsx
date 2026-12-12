import { useEffect, useState } from "react";
import { MATCH_ADDRESS, publicDecrypt, readGame } from "./chain";

type Row = {
  id: number;
  status: "Lobby" | "Live" | "Awaiting scoring" | "Done";
  players: string[];
  moves: number[];
  endsAt: number;
  scores?: number[] | "loading" | "error";
};

const PHASES = ["Lobby", "Live", "Done"] as const;
const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;
const when = (t: number) =>
  t ? new Date(t * 1000).toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" }) : "—";

/** Every match on the contract, read straight from Sepolia. Revealed scores are decrypted here, in the browser. */
export default function Stats() {
  const [rows, setRows] = useState<Row[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    fetch("/api/settle", { method: "POST" }).catch(() => undefined);
    let cancelled = false;
    (async () => {
      try {
        const n = Number(await readGame.matchCount());
        const now = Date.now() / 1000;
        const ids = Array.from({ length: n }, (_, i) => n - i);
        const list: Row[] = await Promise.all(
          ids.map(async (id) => {
            const m = await readGame.getMatch(id);
            const count = Number(m[2]);
            const phase = PHASES[Number(m[1])];
            const endsAt = Number(m[4]);
            return {
              id,
              status: phase === "Live" && endsAt <= now ? "Awaiting scoring" : phase,
              players: (m[5] as string[]).slice(0, count),
              moves: (m[6] as bigint[]).slice(0, count).map(Number),
              endsAt,
            };
          }),
        );
        if (cancelled) return;
        setRows(list);
        // Decrypt revealed scores one match at a time (newest first) so the relayer isn't flooded.
        for (const r of list) {
          if (cancelled || r.status !== "Done") continue;
          setRows((prev) => prev && prev.map((x) => (x.id === r.id ? { ...x, scores: "loading" } : x)));
          try {
            const seats = await Promise.all(r.players.map((_, s) => readGame.getSeat(r.id, s)));
            const handles = seats.map((x) => x[2] as string);
            const vals = await publicDecrypt(handles);
            const scores = handles.map((h) => Number(vals.get(h.toLowerCase()) ?? 0n));
            setRows((prev) => prev && prev.map((x) => (x.id === r.id ? { ...x, scores } : x)));
          } catch {
            setRows((prev) => prev && prev.map((x) => (x.id === r.id ? { ...x, scores: "error" } : x)));
          }
        }
      } catch (e) {
        setError(String((e as Error)?.message || e));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  const finished = rows?.filter((r) => r.status === "Done").length ?? 0;
  const sealed = rows?.reduce((a, r) => a + r.moves.reduce((x, y) => x + y, 0), 0) ?? 0;
  const players = rows ? new Set(rows.flatMap((r) => r.players.map((p) => p.toLowerCase()))).size : 0;

  return (
    <main className="stats">
      <section className="stats-head">
        <div>
          <p className="kicker">evidence</p>
          <h2>Every match, read from Sepolia</h2>
          <p className="lede">
            No server keeps score. Each row below is read from the contract now; revealed scores are decrypted from public ciphertexts in your
            browser. Open any finished match to check every score against the revealed field.
          </p>
          <div className="stats-links">
            <a href={`https://sepolia.etherscan.io/address/${MATCH_ADDRESS}#code`} target="_blank" rel="noreferrer">
              Verified contract ↗
            </a>
            <a href="/api/stats" target="_blank" rel="noreferrer">
              JSON ↗
            </a>
            <a href="https://github.com/0xBaqi/blindvein" target="_blank" rel="noreferrer">
              Source ↗
            </a>
            <a href="/">Play ↗</a>
          </div>
        </div>
        <div className="tiles">
          <div>
            <b>{rows ? rows.length : "…"}</b>
            <span>matches</span>
          </div>
          <div>
            <b>{rows ? finished : "…"}</b>
            <span>finished &amp; revealed</span>
          </div>
          <div>
            <b>{rows ? sealed : "…"}</b>
            <span>sealed moves</span>
          </div>
          <div>
            <b>{rows ? players : "…"}</b>
            <span>wallets played</span>
          </div>
        </div>
      </section>

      {error && <div className="note warn">{error}</div>}
      {!rows && !error && <p className="muted">Reading the contract…</p>}

      {rows && (
        <div className="match-list">
          {rows.map((r) => {
            const best = Array.isArray(r.scores) ? Math.max(...r.scores) : null;
            return (
              <a key={r.id} className={`match-row s-${r.status.split(" ")[0].toLowerCase()}`} href={`/?match=${r.id}`}>
                <div className="mr-top">
                  <b>#{r.id}</b>
                  <span className="pill">{r.status === "Lobby" ? "Lobby · not started" : r.status}</span>
                  <small>{r.endsAt ? `ended ${when(r.endsAt)}` : ""}</small>
                </div>
                <ul>
                  {r.players.map((p, s) => (
                    <li key={p}>
                      <span>{short(p)}</span>
                      <span>
                        {r.moves[s]} move{r.moves[s] === 1 ? "" : "s"}
                      </span>
                      <b>
                        {r.scores === "loading"
                          ? "decrypting…"
                          : r.scores === "error"
                            ? "—"
                            : Array.isArray(r.scores)
                              ? `${r.scores[s]} g${(best ?? 0) > 0 && r.scores[s] === best ? " 👑" : ""}`
                              : r.status === "Done"
                                ? "…"
                                : "sealed"}
                      </b>
                    </li>
                  ))}
                </ul>
              </a>
            );
          })}
        </div>
      )}
    </main>
  );
}
