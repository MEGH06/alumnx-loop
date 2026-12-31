import { useState } from "react";
import { Job } from "./Chat.tsx";

const MARK: Record<string, string> = { waiting: "", working: "", done: "✓", skipped: "–" };
export function MissionForm({ hasResume, reading, upload, start, close }: { hasResume: boolean; reading: boolean; upload: () => void; start: (goal: string, weeks: number) => Promise<unknown>; close: () => void }) {
  const [goal, setGoal] = useState(""), [weeks, setWeeks] = useState(12), [busy, setBusy] = useState(false);
  return <div className="bubble bot mission"><h2>Career Mission</h2><p className="muted">A team of agents compares your resume with real job listings and writes a plan. It takes about half a minute.</p>
    {!hasResume ? <><p>{reading ? "Reading your resume. You can start as soon as it is ready." : "Upload your resume first, so the plan fits you."}</p><div className="actions"><button className="primary" disabled={reading} onClick={upload}>Upload resume</button><button onClick={close}>Cancel</button></div></>
      : <div role="form" aria-label="Career Mission">
        <label>Your goal<input autoFocus value={goal} maxLength={300} placeholder="Become an AI engineer in Hyderabad" onChange={(e) => setGoal(e.target.value)} /></label>
        <div className="weeks" role="group" aria-label="Weeks">{[4, 8, 12].map((w) => <button type="button" key={w} aria-pressed={weeks === w} onClick={() => setWeeks(w)}>{w} weeks</button>)}</div>
        <div className="actions"><button className="primary" disabled={busy || goal.trim().length < 5} onClick={async () => { setBusy(true); await start(goal.trim(), weeks); setBusy(false); }}>Start mission</button><button onClick={close}>Cancel</button></div></div>}
  </div>;
}
export function Mission({ m, watch }: { m: any; watch: (m: any, on: boolean) => void }) {
  const [all, setAll] = useState(false), r = m.result;
  const steps = <ol className="steps">{m.steps.map((s: any) => <li key={s.key} className={s.status}><i aria-hidden>{MARK[s.status]}</i><span><b>{s.name}</b> {s.note}</span>{s.ms > 0 && <small>{(s.ms / 1000).toFixed(1)} s</small>}</li>)}</ol>;
  if (m.status === "failed") return <div className="bubble bot mission"><h2>Mission stopped</h2><p>{m.error}</p></div>;
  if (m.status !== "ready") return <div className="bubble bot mission" aria-busy="true"><h2>Working on your mission</h2><p className="muted">{m.goal}</p>{steps}</div>;
  const weeks = all ? r.weeks : r.weeks.slice(0, 4);
  return <>
    <div className="bubble bot mission"><h2>Your plan: {m.goal}</h2>
      <p className="muted">Target roles: {r.roles.join(", ")}{r.location ? ` in ${r.location}` : ""}</p>
      <h3>Skills to add</h3>
      {r.gaps.length ? <ul className="need">{r.gaps.map((g: any) => <li key={g.skill}><b>{g.skill}</b><span>asked in {g.jobs} of {r.listings} listings</span></li>)}</ul> : <p>Your resume already shows the skills these listings ask for most.</p>}
      <h3>{r.program?.needed ? `Optional program: ${r.program.name}` : "Do you need an Alumnx program?"}</h3>
      <p>{r.program?.why}</p>
      {r.program?.teaches.map((t: any) => <p key={t.skill} className="note">{t.skill}: <q>{t.quote}</q> (Knowledge Base, {t.title})</p>)}
      <h3>{r.weeks.length} week plan</h3>
      <ol className="plan">{weeks.map((w: any) => <li key={w.week}><b>Week {w.week}: {w.focus}</b><ul>{w.tasks.map((t: string) => <li key={t}>{t}</li>)}</ul><p className="note">Show: {w.proof}</p></li>)}</ol>
      {r.weeks.length > 4 && <button onClick={() => setAll(!all)}>{all ? "Show fewer weeks" : `Show all ${r.weeks.length} weeks`}</button>}
      {r.simple && <p className="note">The AI writer was busy, so rules made this plan. Start the mission again for a more detailed one.</p>}
      <details><summary>How the agents worked</summary>{steps}</details>
    </div>
    {!!m.new_jobs.length && <div className="jobs"><h3>New since your plan</h3>{m.new_jobs.map((j: any) => <Job key={j.url} j={j} />)}</div>}
    {r.jobs.length ? <div className="jobs"><h3>Best jobs now</h3>{r.jobs.map((j: any) => <Job key={j.id} j={j} />)}</div> : <div className="bubble bot">No current job fits well. That is why the plan comes first.</div>}
    <div className="bubble bot mission"><b>{m.watching ? "Daily job check is on" : "Check for new jobs every day?"}</b><p className="muted">{m.watching ? "New matching jobs will appear here for 30 days. I never apply for you." : "I will search once a day for 30 days and show only new jobs here. I never apply for you."}</p>
      <button className={m.watching ? "" : "primary"} onClick={() => watch(m, !m.watching)}>{m.watching ? "Stop checking" : "Yes, check daily"}</button></div>
  </>;
}
