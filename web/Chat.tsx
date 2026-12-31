import { useEffect, useRef, useState } from "react";
import { Mission, MissionForm } from "./Mission.tsx";
import { api, MOOD, STAGE, stream, usd, wake } from "./api.ts";

type Msg = { id: string; role: "user" | "assistant"; content: string; meta?: any; feedback?: string | null; live?: boolean; created_at?: string };
const STARTERS = ["What does the AI FDE Accelerator cost?", "When will the Talent Hunt interns be announced?", "Find AI Engineer jobs in Hyderabad"];
const STEPS: Record<string, string> = { queued: "Waiting to start", reading: "Reading the file", understanding: "Finding your skills" };

export function Chat() {
  const [me, setMe] = useState<any>(null), [id, setId] = useState<string | null>(null), [msgs, setMsgs] = useState<Msg[]>([]), [usage, setUsage] = useState<any[]>([]);
  const [text, setText] = useState(""), [status, setStatus] = useState(""), [busy, setBusy] = useState(false), [error, setError] = useState(""), [side, setSide] = useState(false), [cost, setCost] = useState(false);
  const [resume, setResume] = useState<any>(null), [missions, setMissions] = useState<any[]>([]), [form, setForm] = useState(false);
  const end = useRef<HTMLDivElement>(null), file = useRef<HTMLInputElement>(null), box = useRef<HTMLTextAreaElement>(null), current = useRef<string | null>(null);
  current.current = id;
  const refresh = () => api("/api/me").then(setMe);
  useEffect(() => {
    const slow = setTimeout(() => setStatus("Starting the server. This can take up to a minute"), 2500);
    wake().then(refresh).catch((e) => setError(e.message)).finally(() => { clearTimeout(slow); setStatus((s) => (s.startsWith("Starting") ? "" : s)); });
  }, []);
  useEffect(() => { end.current?.scrollIntoView({ block: "end" }); }, [msgs, status, resume, form, missions.length]);

  async function open(cid: string | null) {
    setId(cid); setSide(false); setError(""); setMsgs([]); setUsage([]); setResume(null); setCost(false); setMissions([]); setForm(false);
    if (cid) try { const d = await api(`/api/conversations/${cid}`); if (current.current !== cid) return; setMsgs(d.messages); setUsage(d.usage); setMissions(d.missions); refresh().catch(() => {}); } catch (e: any) { setError(e.message); }
  }
  async function ensure() { if (id) return id; const c = await api("/api/conversations", "POST", {}); setId(c.id); current.current = c.id; return c.id as string; }
  async function send(t = text) {
    t = t.trim();
    if (!t || busy) return;
    setBusy(true); setError(""); setText(""); setStatus("Thinking");
    let cid = "";
    const tmp = crypto.randomUUID(), here = () => current.current === cid;
    try {
      await wake(); cid = await ensure();
      setMsgs((m) => [...m, { id: tmp + "u", role: "user", content: t }]);
      await stream({ conversationId: cid, text: t }, (ev, d) => {
        if (!here()) return;
        const upd = (f: (m: Msg) => Msg) => setMsgs((all) => (all.some((x) => x.id === tmp) ? all.map((x) => (x.id === tmp ? f(x) : x)) : [...all, f({ id: tmp, role: "assistant", content: "", live: true })]));
        if (ev === "status") setStatus(d);
        if (ev === "reset") setMsgs((all) => all.filter((x) => x.id !== tmp));
        if (ev === "text") { setStatus(""); upd((m) => ({ ...m, content: m.content + d })); }
        if (ev === "done") { upd(() => ({ id: d.id, role: "assistant", content: d.content, meta: d.meta })); setUsage(d.usage); }
        if (ev === "error") { setMsgs((all) => all.filter((x) => x.id !== tmp)); setError(d); setText(t); }
      });
    } catch (e: any) { if (here() || !cid) { setError(e.message); setText(t); } }
    setBusy(false); setStatus(""); refresh().catch(() => {}); box.current?.focus();
  }
  async function upload(f: File) {
    setError("");
    if (f.size > 5 * 1024 * 1024) return setError("This file is over 5 MB. Please upload a smaller one.");
    try {
      await wake(); const cid = await ensure(), body = new FormData();
      body.append("file", f);
      setResume({ filename: f.name, status: "queued" });
      const { id: rid } = await api(`/api/resumes?conversationId=${cid}`, "POST", body);
      for (let i = 0; i < 90 && current.current === cid; i++) {
        const r = await api(`/api/resumes/${rid}`);
        setResume(r);
        if (r.status === "ready" || r.status === "failed") break;
        await new Promise((ok) => setTimeout(ok, 1000));
        if (i === 89) { setResume(null); setError("This is taking longer than usual. Please upload the file again."); }
      }
      refresh().catch(() => {});
    } catch (e: any) { setResume(null); setError(e.message); }
  }
  const running = missions.find((m) => m.status === "queued" || m.status === "working");
  useEffect(() => {
    if (!running) return;
    const cid = id, t = setInterval(async () => {
      const m = await api(`/api/missions/${running.id}`).catch(() => null);
      if (!m || current.current !== cid) return;
      if (m.status !== "ready") return setMissions((all) => all.map((x) => (x.id === m.id ? m : x)));
      const d = await api(`/api/conversations/${cid}`).catch(() => null);
      if (d && current.current === cid) { setMsgs(d.messages); setUsage(d.usage); setMissions(d.missions); }
    }, 1000);
    return () => clearInterval(t);
  }, [running?.id, id]);
  async function mission(goal: string, weeks: number) {
    setError("");
    try {
      await wake(); const cid = await ensure(), { id: mid } = await api("/api/missions", "POST", { conversationId: cid, goal, weeks });
      const d = await api(`/api/conversations/${cid}`);
      if (current.current === cid) { setForm(false); setResume(null); setMsgs(d.messages); setMissions(d.missions); }
      refresh().catch(() => {}); return mid;
    } catch (e: any) { setError(e.message); }
  }
  async function watch(m: any, on: boolean) { try { await api(`/api/missions/${m.id}/watch`, "POST", { on }); setMissions((all) => all.map((x) => ({ ...x, watching: x.id === m.id ? on : on ? false : x.watching }))); } catch (e: any) { setError(e.message); } }
  const rate = async (m: Msg, value: string) => { try { await api("/api/feedback", "POST", { messageId: m.id, value }); setMsgs((all) => all.map((x) => (x.id === m.id ? { ...x, feedback: value } : x))); } catch (e: any) { setError(e.message); } };
  const forget = async (what: string) => { await api(`/api/my-data?what=${what}`, "DELETE").catch((e) => setError(e.message)); if (what === "resume") { setResume(null); if (id) open(id); } refresh(); };
  const total = usage.reduce((a, u) => ({ t: a.t + u.input + u.output, c: a.c + (u.cost ?? 0) }), { t: 0, c: 0 });

  return (
    <div className={`app ${side ? "side-open" : ""}`}>
      <aside>
        <header><Logo /><b>Chats</b><button className="icon" aria-label="New chat" title="New chat" onClick={() => open(null)}>＋</button></header>
        <nav>{me?.conversations.map((c: any) => (
          <div key={c.id} className={`row ${c.id === id ? "on" : ""}`}><button onClick={() => open(c.id)}>{c.title}</button>{c.new_jobs > 0 && <span className="badge">{c.new_jobs} new {c.new_jobs === 1 ? "job" : "jobs"}</span>}
            <button className="icon del" aria-label={`Delete chat: ${c.title}`} title="Delete chat" onClick={async () => { await api(`/api/conversations/${c.id}`, "DELETE").catch((e) => setError(e.message)); if (c.id === id) open(null); refresh(); }}>×</button></div>))}
          {me && !me.conversations.length && <p className="muted pad">Your chats will appear here.</p>}</nav>
        <footer>
          {me?.resume && <p><span>Resume: {me.resume.filename}</span><button className="link" onClick={() => forget("resume")}>Delete resume and missions</button></p>}
          {!!me?.memories.length && <details><summary>What I remember ({me.memories.length})</summary><ul>{me.memories.map((m: any) => <li key={m.id}>{m.fact}</li>)}</ul><button className="link" onClick={() => forget("memory")}>Forget all</button></details>}
          <a href="#team">Team dashboard</a>
        </footer>
      </aside>
      <main>
        <header><button className="icon menu" aria-label="Show chats" onClick={() => setSide(!side)}>☰</button><Logo /><div><b>Alumnx Assistant</b><small>{status || (me ? (me.ai ? "Online" : "Online, showing exact document passages") : "Connecting")}</small></div>
          {total.t > 0 && <button className="cost" aria-expanded={cost} onClick={() => setCost(!cost)}>{total.t.toLocaleString("en-IN")} tokens · {usd(total.c)}</button>}</header>
        {cost && <Usage rows={usage} />}
        <section className="msgs" aria-live="polite">
          {!msgs.length && !resume && !form && <div className="hello"><h1>Ask about Alumnx, or find a job that fits</h1><p>Answers come from approved Alumnx documents, with the source shown.</p>
            {STARTERS.map((s) => <button key={s} onClick={() => send(s)}>{s}</button>)}<button onClick={() => file.current?.click()}>Upload my resume</button><button className="mission-start" onClick={() => setForm(true)}><b>Start a Career Mission</b><small>Give a goal. A team of agents finds jobs, missing skills and a weekly plan.</small></button></div>}
          {msgs.map((m) => { const x = m.meta?.mission && missions.find((y) => y.id === m.meta.mission); return x ? <Mission key={m.id} m={x} watch={watch} /> : <Bubble key={m.id} m={m} rate={rate} cost={usage.filter((u) => u.message_id === m.id)} />; })}
          {missions.filter((x) => x.status !== "ready").slice(-1).map((x) => <Mission key={x.id} m={x} watch={watch} />)}
          {resume && <Resume r={resume} go={() => { setResume(null); send("My resume details are right. Find jobs that fit me."); }} fix={() => { setText("Please correct my resume details: "); box.current?.focus(); }} busy={busy} mission={() => setForm(true)} />}
          {form && <MissionForm hasResume={!!me?.resume && me.resume.status === "ready" || resume?.status === "ready"} reading={!!resume && !["ready", "failed"].includes(resume.status)} upload={() => file.current?.click()} start={mission} close={() => setForm(false)} />}
          {status && <div className="bubble bot typing"><i /><i /><i /> {status}</div>}
          <div ref={end} />
        </section>
        {error && <p className="error" role="alert">{error}<button className="icon" aria-label="Close" onClick={() => setError("")}>×</button></p>}
        <form onSubmit={(e) => { e.preventDefault(); send(); }}>
          <input ref={file} type="file" hidden accept=".pdf,.docx" onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ""; if (f) upload(f); }} />
          <button type="button" className="icon" aria-label="Upload resume" title="Upload resume (PDF or Word)" onClick={() => file.current?.click()}>📎</button>
          <textarea ref={box} rows={1} value={text} maxLength={2000} placeholder="Type a message" aria-label="Message" onChange={(e) => setText(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); send(); } }} />
          <button className="send" aria-label="Send" disabled={busy || !text.trim()}>➤</button>
        </form>
      </main>
    </div>);
}
const Logo = () => <span className="logo" aria-hidden>A</span>;
function Bubble({ m, rate, cost }: { m: Msg; rate: (m: Msg, v: string) => void; cost: any[] }) {
  const [src, setSrc] = useState<string | null>(null), meta = m.meta ?? {}, sum = cost.reduce((a, u) => a + (u.cost ?? 0), 0), tok = cost.reduce((a, u) => a + u.input + u.output, 0);
  if (m.role === "user") return <div className="bubble me">{m.content}</div>;
  const s = meta.sources?.find((x: any) => x.key === src);
  return <>
    <div className="bubble bot">
      <div className="text">{m.content}</div>
      {!!meta.sources?.length && <div className="srcs">{meta.sources.map((x: any) => <button key={x.key} aria-expanded={src === x.key} onClick={() => setSrc(src === x.key ? null : x.key)}>{x.origin}: {x.title.split(" > ").pop()}</button>)}</div>}
      {s && <blockquote>{s.quote}</blockquote>}
      {meta.cutShort && <p className="note">I stopped here to keep the reply quick. Ask again if you want more.</p>}
      {meta.gap && <p className="note">I told the team about this so they can fix it.</p>}
      {!m.live && <div className="foot"><span className="rate" role="group" aria-label="Rate this reply">{Object.entries(MOOD).map(([k, [e, l]]) => <button key={k} title={l} aria-label={l} aria-pressed={m.feedback === k} onClick={() => rate(m, k)}>{e}</button>)}</span>
        <small>{[meta.cached ? (meta.similar ? `Saved answer to: "${meta.similar}"` : "Saved answer, no AI cost") : tok ? `${tok.toLocaleString("en-IN")} tokens, ${usd(sum)}` : "", meta.totalMs >= 100 ? `${(meta.totalMs / 1000).toFixed(1)} s` : ""].filter(Boolean).join(" · ")}</small></div>}
    </div>
    {!!meta.jobs?.length && <div className="jobs">{meta.jobs.map((j: any) => <Job key={j.id} j={j} />)}{meta.removed > 0 && <p className="muted">{meta.removed} job(s) hidden because they need far more experience.</p>}</div>}
  </>;
}
export function Job({ j }: { j: any }) {
  return <article className="job"><h3>{j.title}</h3><p>{[j.company, j.location.split(" | ").slice(0, 3).join(", ")].filter(Boolean).join(" · ")}</p>
    {!!j.matched.length && <><b>Fits: {j.matched.length} of {j.matched.length + j.missing.length} skills found in the listing</b><ul>{j.matched.slice(0, 4).map((s: any) => <li key={s.skill}><b>{s.skill}</b> <q>{s.quote}</q></li>)}</ul></>}
    {!!j.missing.length && <p>Not in your resume: {j.missing.join(", ")}</p>}
    {!!j.notes.length && <p className="muted">{j.notes.join(". ")}.</p>}
    {j.url ? <a href={j.url} target="_blank" rel="noopener noreferrer">View job</a> : <p className="muted">The portal gave no link for this job.</p>}</article>;
}
function Resume({ r, go, fix, busy, mission }: { r: any; go: () => void; fix: () => void; busy: boolean; mission: () => void }) {
  if (r.status === "failed") return <div className="bubble bot">{r.error}</div>;
  if (r.status !== "ready") return <div className="bubble bot typing"><i /><i /><i /> {STEPS[r.status]}: {r.filename}</div>;
  const p = r.profile;
  return <div className="bubble bot"><b>Here is what I read. Is it right?</b><p>{p.skills.length ? p.skills.map((s: any) => s.skill).join(", ") : "I found no clear skills."}</p>
    <p>Experience: {p.years === null ? "not clear" : `${p.years} years`}. City: {p.location || "not found"}.</p><p className="muted">Your original file has been deleted. You can delete this text at any time from the side menu.</p>
    <div className="actions"><button className="primary" disabled={busy} onClick={go}>Yes, find jobs</button><button onClick={mission}>Start a Career Mission</button><button onClick={fix}>Correct something</button></div></div>;
}
const Usage = ({ rows }: { rows: any[] }) => <div className="usage"><table><thead><tr><th>Step</th><th>Model</th><th>Input</th><th>Output</th><th>Cost</th></tr></thead><tbody>{rows.map((u, i) => <tr key={i}><td>{STAGE[u.stage] ?? u.stage}</td><td>{u.model}</td><td>{u.input.toLocaleString("en-IN")}</td><td>{u.output.toLocaleString("en-IN")}</td><td>{u.unknown_price ? "Unknown price" : usd(u.cost ?? 0)}</td></tr>)}</tbody></table><small>Costs are estimates from Gemini's paid price list.</small></div>;
