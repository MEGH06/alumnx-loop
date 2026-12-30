import { useEffect, useState } from "react";
import { api, MOOD, STAGE, usd } from "./api.ts";

const num = (n: number) => n.toLocaleString("en-IN"), sec = (ms: number | null) => (ms == null ? "–" : ms < 1000 ? `${Math.round(ms)} ms` : `${(ms / 1000).toFixed(1)} s`);
export function Team() {
  const [d, setD] = useState<any>(null), [login, setLogin] = useState(false), [error, setError] = useState(""), [pw, setPw] = useState(""), [chat, setChat] = useState<any>(null);
  const load = () => api("/api/team/overview").then((x) => { setD(x); setLogin(false); setError(""); }, (e) => (e.status === 401 ? (setD(null), setLogin(true)) : setError(e.message)));
  const testing = d?.gaps.some((g: any) => g.status === "testing");
  useEffect(() => { load(); }, []);
  useEffect(() => { if (login) return; const t = setInterval(load, testing ? 1200 : 15000); return () => clearInterval(t); }, [testing, login]);
  if (login) return <form className="login" onSubmit={async (e) => { e.preventDefault(); try { await api("/api/team/login", "POST", { password: pw }); setPw(""); load(); } catch (x: any) { setError(x.message); } }}>
    <h1>Team dashboard</h1><label>Password<input type="password" autoFocus autoComplete="current-password" value={pw} onChange={(e) => setPw(e.target.value)} /></label>{error && <p className="error" role="alert">{error}</p>}<button className="primary">Sign in</button><a href="#">Back to chat</a></form>;
  if (!d) return <p className="login">{error || "Loading"}</p>;
  const t = d.totals, open = d.gaps.filter((g: any) => ["open", "failed", "testing"].includes(g.status)), closed = d.gaps.filter((g: any) => !open.includes(g));
  return <div className="team"><header><h1>Team dashboard</h1><a href="#">Back to chat</a></header>
    {error && <p className="error" role="alert">{error}</p>}
    {!d.ai && <p className="banner">No Gemini key is set. Chat shows exact document passages, and tests check search only.</p>}
    <div className="tiles">
      <Tile n={num(t.questions)} l="Questions" s={`${num(t.conversations)} chats`} /><Tile n={num(t.unknown)} l="Not answered" s="Missing from the documents" />
      <Tile n={usd(t.cost)} l="Estimated AI cost" s={`${num(t.input)} in, ${num(t.output)} out tokens${t.unpriced ? `. ${t.unpriced} calls have no known price` : ""}`} />
      <Tile n={sec(d.speed.first50)} l="First words, typical" s={`95% finish within ${sec(d.speed.total95)}`} /><Tile n={t.questions ? `${Math.round((100 * t.cached) / t.questions)}%` : "–"} l="Answered from saved replies" s={d.speed.cached50 != null ? `Typical time ${sec(d.speed.cached50)}` : "None yet"} />
    </div>
    <h2>Fixes waiting for you ({open.length})</h2>
    {!open.length && <p className="muted">Nothing to review. Missing or conflicting facts will appear here.</p>}
    {open.map((g: any) => <Gap key={`${g.id}-${g.status}`} g={g} reload={load} />)}
    {!!closed.length && <details><summary>Finished fixes ({closed.length})</summary><table><thead><tr><th>Topic</th><th>Result</th><th>Note</th></tr></thead><tbody>{closed.map((g: any) => <tr key={g.id}><td>{g.topic}</td><td>{g.status === "published" ? "Live" : "Rejected"}</td><td>{g.note}</td></tr>)}</tbody></table></details>}
    <h2>People to contact ({d.handoffs.filter((h: any) => h.status === "open").length})</h2>
    {!d.handoffs.length && <p className="muted">No requests yet.</p>}
    {d.handoffs.map((h: any) => <article className="card" key={h.id}><b>{h.reason}</b><p>{h.summary ?? "No summary yet."}</p><p>Contact: {h.contact ?? "not given"}</p><div className="actions">{h.status === "open" ? <button onClick={async () => { await api(`/api/team/handoffs/${h.id}/close`, "POST", {}).catch((e) => setError(e.message)); load(); }}>Mark as done</button> : <span className="muted">Done</span>}<button onClick={() => api(`/api/team/conversations/${h.conversation_id}`).then(setChat, (e) => setError(e.message))}>Open chat</button></div></article>)}
    <div className="grid">
      <Card title="What people ask"><Bars rows={d.categories.map((c: any) => ({ label: c.name, v: c.n, text: num(c.n), tip: `${c.name}: ${num(c.n)} questions` }))} /></Card>
      <Card title="How people feel"><Moods rows={d.moods} /></Card>
      <Card title="Cost by step"><Bars rows={d.stages.map((s: any) => ({ label: STAGE[s.name] ?? s.name, v: s.cost, text: usd(s.cost), tip: `${num(s.calls)} calls, ${num(s.input)} in, ${num(s.output)} out tokens, ${sec(s.ms)} average` }))} /></Card>
      <Card title="Cost by day, last 14 days"><Bars rows={d.days.map((s: any) => ({ label: s.day, v: s.cost, text: usd(s.cost), tip: `${num(s.tokens)} tokens` }))} /></Card>
    </div>
    <h2>Chats</h2>
    <div className="scroll"><table><thead><tr><th>Chat</th><th>Questions</th><th>Cost</th><th>Human Provided</th><th>AI Evaluated</th></tr></thead><tbody>{d.conversations.map((c: any) => <tr key={c.id}><td><button className="link" onClick={() => api(`/api/team/conversations/${c.id}`).then(setChat, (e) => setError(e.message))}>{c.title}</button></td><td>{c.questions}</td><td>{usd(c.cost)}</td><td><Mood v={c.human} /></td><td><Mood v={c.ai} /></td></tr>)}</tbody></table></div>
    <h2>Knowledge Base versions</h2>
    <div className="scroll"><table><thead><tr><th>Version</th><th>Change</th><th>Status</th></tr></thead><tbody>{d.versions.map((v: any) => <tr key={v.id}><td>{v.id}</td><td>{v.note}</td><td>{({ live: "Live", archived: "Replaced", rejected: "Not published", candidate: "Being tested" } as any)[v.status]}</td></tr>)}</tbody></table></div>
    {chat && <div className="modal" role="dialog" aria-modal="true" aria-label="Chat" onClick={(e) => e.target === e.currentTarget && setChat(null)}><div><header><b>Chat</b><button className="icon" aria-label="Close" autoFocus onClick={() => setChat(null)}>×</button></header>
      {chat.messages.map((m: any) => <div key={m.id} className={`bubble ${m.role === "user" ? "me" : "bot"}`}><div className="text">{m.content}</div>{m.role === "assistant" && <small className="muted">{[m.category, m.ms && sec(+m.ms), ...(m.moods ?? []).map((x: any) => `${x.source === "human" ? "Human Provided" : "AI Evaluated"}: ${MOOD[x.value][1]}${x.reason ? ` (${x.reason})` : ""}`)].filter(Boolean).join(" · ")}</small>}</div>)}
      <p className="muted">Total: {num(chat.usage.reduce((a: number, u: any) => a + u.input + u.output, 0))} tokens, {usd(chat.usage.reduce((a: number, u: any) => a + (u.cost ?? 0), 0))}</p></div></div>}
  </div>;
}
const Tile = ({ n, l, s }: { n: string; l: string; s: string }) => <div className="tile"><span>{l}</span><strong>{n}</strong><small>{s}</small></div>;
const Card = ({ title, children }: any) => <section className="card"><h3>{title}</h3>{children}</section>;
const Mood = ({ v }: { v: string | null }) => (v ? <>{MOOD[v][0]} {MOOD[v][1]}</> : <span className="muted">None</span>);
function Bars({ rows }: { rows: { label: string; v: number; text: string; tip: string }[] }) {
  const max = Math.max(...rows.map((r) => r.v), 0) || 1;
  if (!rows.length) return <p className="muted">No data yet.</p>;
  return <div className="bars">{rows.map((r) => <div key={r.label} className="bar" tabIndex={0} data-tip={r.tip}><span>{r.label}</span><div><i style={{ width: `${(82 * r.v) / max}%` }} /><b>{r.text}</b></div></div>)}</div>;
}
/** Two separate rows, so a person's own rating is never mixed with the AI's estimate. */
function Moods({ rows }: { rows: { source: string; value: string; n: number }[] }) {
  return <><div className="legend">{Object.entries(MOOD).map(([k, [, l]]) => <span key={k}><i className={k} />{l}</span>)}</div>
    {[["human", "Human Provided", "Rated by the user"], ["ai", "AI Evaluated", "Estimated from the chat"]].map(([s, l, sub]) => {
      const r = Object.keys(MOOD).map((k) => ({ k, n: rows.find((x) => x.source === s && x.value === k)?.n ?? 0 })), total = r.reduce((a, x) => a + x.n, 0);
      return <div className="mood" key={s}><div><b>{l}</b> <small className="muted">{sub}, {num(total)} replies</small></div>{total ? <div className="stack">{r.filter((x) => x.n).map((x) => <i key={x.k} className={x.k} tabIndex={0} style={{ flexGrow: x.n }} data-tip={`${MOOD[x.k][1]}: ${x.n} of ${total}`}>{x.n / total > 0.12 ? x.n : ""}</i>)}</div> : <p className="muted">None yet.</p>}</div>;
    })}</>;
}
function Gap({ g, reload }: { g: any; reload: () => void }) {
  const [old, setOld] = useState<string[]>(g.outdated ?? []), [text, setText] = useState(g.new_text ?? ""), [reason, setReason] = useState<string | null>(null), [err, setErr] = useState("");
  const act = async (b: unknown) => { try { await api(`/api/team/gaps/${g.id}`, "POST", b); setErr(""); reload(); } catch (e: any) { setErr(e.message); } };
  const failed = g.status === "failed" ? g.run?.results?.filter((r: any) => !r.pass) ?? [] : [];
  return <article className="card gap"><header><b>{g.kind === "conflict" ? "Two documents disagree" : "Missing fact"}: {g.topic}</b><small className="muted">Asked {g.times} {g.times === 1 ? "time" : "times"}</small></header>
    <p>User asked: <q>{g.question}</q></p>
    {g.old_text && <dl><dt>Knowledge Base says now</dt><dd className="old">{g.old_text}</dd><dt>Participant guide says</dt><dd>{g.evidence.split("|").map((x: string) => x.trim()).filter(Boolean).join(": ")}</dd><dt>Will change in</dt><dd>{g.affected.length} place(s): {g.affected.map((a: string) => a.replace(/^kb-/, "").replaceAll("-", " ")).join(", ")}</dd></dl>}
    {g.status === "testing" ? <p role="status">Testing the new version: {g.run ? `${g.run.passed} of ${g.run.total} passed` : "starting"}. Users still see the old version.</p> : <>
      {g.note && <p className="error">Not published. {g.note}</p>}{!!failed.length && <fieldset><legend>Failed tests. Tick one only if the test itself is out of date.</legend>{failed.map((f: any) => <label key={f.id} className="tick"><input type="checkbox" disabled={/^fix-/.test(f.id)} checked={old.includes(f.id)} onChange={(e) => setOld(e.target.checked ? [...old, f.id] : old.filter((x) => x !== f.id))} /><span>{f.q} <small className="muted">{f.why}</small></span></label>)}</fieldset>}
      <label>{g.old_text ? "Corrected sentence" : "Write the approved answer"}<textarea rows={3} value={text} maxLength={2000} onChange={(e) => setText(e.target.value)} /></label>
      {err && <p className="error" role="alert">{err}</p>}
      {reason === null ? <div className="actions"><button className="primary" disabled={text.trim().length < 5} onClick={() => act({ action: "approve", text, outdated: old })}>Approve and test</button><button onClick={() => setReason("")}>Reject</button></div>
        : <div className="actions"><input aria-label="Reason" placeholder="Reason (optional)" autoFocus value={reason} onChange={(e) => setReason(e.target.value)} /><button onClick={() => act({ action: "reject", reason })}>Confirm reject</button><button onClick={() => setReason(null)}>Cancel</button></div>}
    </>}</article>;
}
