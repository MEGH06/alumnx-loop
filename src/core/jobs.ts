import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { config } from "./config.ts";
import { cacheGet, cacheKey, cacheSet } from "./redis.ts";

/** The portal also offers post_job, which creates a real listing. Only these two names can ever be called. */
const ALLOWED = ["search_jobs_by_keyword", "search_jobs_by_resume"] as const;
type ToolName = (typeof ALLOWED)[number];
export class JobsUnavailable extends Error {}
export type PortalJob = { id: string; title: string; company: string; location: string; description: string; tags: string[]; url: string; posted: string; years?: Years | null };
type Years = { min: number; max: number | null };
export type Evidence = { skill: string; quote: string };
export type Profile = { skills: Evidence[]; years: number | null; location: string; roles: string[]; summary: string };
export type Match = PortalJob & { score: number; matched: Evidence[]; missing: string[]; notes: string[] };

export async function callPortal(name: string, text: string, url = config.mcpUrl): Promise<PortalJob[]> {
  if (!ALLOWED.includes(name as ToolName)) throw new Error(`Tool not allowed: ${name}`);
  if (!url) throw new JobsUnavailable("not connected");
  for (let n = 0; ; n++) {
    const client = new Client({ name: "alumnx-loop", version: "1.0.0" });
    try {
      await client.connect(new StreamableHTTPClientTransport(new URL(url)) as any, { timeout: 8000 });
      const tool = (await client.listTools(undefined, { timeout: 8000 })).tools.find((t) => t.name === name);
      if (!tool) throw new Error("search tool not offered");
      const props = Object.entries((tool.inputSchema.properties ?? {}) as Record<string, { type?: string }>).filter(([, v]) => v.type === "string" || !v.type);
      const want = name.endsWith("resume") ? /resume|cv|text|content/i : /keyword|query|search|term/i;
      const arg = (props.find(([k]) => want.test(k)) ?? props[0])?.[0];
      if (!arg) throw new Error("search tool has no text input");
      const r: any = await client.callTool({ name, arguments: { [arg]: text, ...(tool.inputSchema.properties && "topN" in tool.inputSchema.properties ? { topN: 20 } : {}) } }, undefined, { timeout: 12_000 });
      if (r.isError) throw new Error("portal returned an error");
      return parseJobs(r);
    } catch (e: any) {
      // The error text can contain the private link, so it is never logged or passed on.
      if (n >= 1) { console.error("jobs portal failed:", e?.name ?? "error"); throw new JobsUnavailable("portal did not respond"); }
    } finally {
      await client.close().catch(() => {});
    }
  }
}
export function parseJobs(r: { structuredContent?: any; content?: { type: string; text?: string }[] }): PortalJob[] {
  const blobs = [r.structuredContent, ...(r.content ?? []).filter((c) => c.type === "text").map((c) => { try { return JSON.parse(c.text ?? ""); } catch { return null; } })];
  const list: any[] = [];
  const walk = (v: any, depth = 0) => {
    if (!v || depth > 4) return;
    if (Array.isArray(v)) return v.forEach((x) => walk(x, depth + 1));
    if (typeof v !== "object") return;
    if (pick(v, "title", "job_title", "jobTitle", "role", "position")) list.push(v); else Object.values(v).forEach((x) => walk(x, depth + 1));
  };
  blobs.forEach((b) => walk(b));
  if (!list.length) list.push(...(r.content ?? []).flatMap((c) => (c.type === "text" ? parseListing(c.text ?? "") : [])));
  const seen = new Set<string>();
  return list.map((o) => (o.parsed ? (o.parsed as PortalJob) : toJob(o))).filter((j) => { const k = j.url || `${j.title}|${j.company}`.toLowerCase(); return seen.has(k) ? false : (seen.add(k), true); });
}
/** The live portal answers with a numbered text list, not JSON. */
export function parseListing(text: string): { parsed: PortalJob }[] {
  return text.split(/\n(?=\d+\. \*\*)/).flatMap((b) => {
    const h = /^\s*(?:[^\n]*\n+)?\d+\. \*\*(.+?)\*\*(?: at (.+))?$/m.exec(b), url = /Apply:\s*(https?:\/\/\S+)/.exec(b)?.[1] ?? "";
    if (!h) return [];
    const f: Record<string, string> = {};
    for (const line of b.split("\n")) for (const m of line.matchAll(/(Mode|Experience|Location|Skills): (.*?)(?= \| (?:Mode|Experience|Location|Skills):|$)/g)) f[m[1]] = m[2].trim();
    const places = [...new Set((f.Location ?? "").split(" | ").map((x) => x.trim()).filter(Boolean))], exp = f.Experience ?? "";
    return [{ parsed: { id: url.split("/").pop() || h[1], title: h[1].trim(), company: (h[2] ?? "").trim(), location: (places.length > 1 ? places.filter((p) => p !== "India") : places).join(" | ") + (/remote/i.test(f.Mode ?? "") ? " | Remote" : ""),
      description: "", tags: (f.Skills ?? "").split(",").map((s) => s.trim()).filter(Boolean), url, posted: "", years: /fresher/i.test(exp) ? { min: 0, max: null } : requiredYears(exp) } }];
  });
}
/** Listings are short, so the public job page fills in the company and description. Only alumnx.com job pages are opened. */
export function readJobPage(html: string): Partial<PortalJob> | null {
  for (const m of html.matchAll(/<script[^>]*application\/ld\+json[^>]*>([\s\S]*?)<\/script>/g)) {
    try { const d = JSON.parse(m[1]); if (d["@type"] === "JobPosting") return { company: pick(d, "hiringOrganization"), description: String(d.description ?? "").replace(/<[^>]+>/g, " ").slice(0, 6000), posted: pick(d, "datePosted") }; } catch { /* try the next block */ }
  }
  return null;
}
async function withDetails(j: PortalJob): Promise<PortalJob> {
  if (j.description || !/^https:\/\/(?:www\.)?alumnx\.com\/jobs\/[\w-]+$/.test(j.url)) return j;
  const key = cacheKey("job-page", j.url);
  let d = await cacheGet<Partial<PortalJob>>(key);
  if (!d) {
    d = await fetch(j.url, { redirect: "error", signal: AbortSignal.timeout(3500) }).then((r) => (r.ok ? r.text() : "")).then(readJobPage).catch(() => null);
    if (d) await cacheSet(key, d, 3600);
  }
  return d ? { ...j, company: j.company || d.company || "", description: d.description ?? "", posted: d.posted ?? "" } : j;
}
/** The portal marks some senior roles as "Fresher". The description wins; otherwise the doubt is shown. */
export function yearsFor(j: PortalJob): { years: Years | null; doubt: boolean } {
  const said = requiredYears(`${j.title}. ${j.description}`), listed = j.years ?? null;
  if (said && said.min > 0) return { years: said, doubt: false };
  const senior = /\b(senior|sr\.?|lead|principal|staff|manager|architect|head|director)\b/i.test(j.title);
  if (senior && (!listed || listed.min === 0)) return { years: null, doubt: !!listed };
  return { years: listed ?? said, doubt: false };
}
const city = (s: string) => s.toLowerCase().replace(/bangalore/g, "bengaluru").replace(/gurgaon/g, "gurugram");
const pick = (o: any, ...ks: string[]) => { for (const k of ks) { const v = o[k]; if (typeof v === "string" && v.trim()) return v.trim(); if (typeof v === "number") return String(v); if (v && typeof v === "object" && typeof v.name === "string") return v.name; } return ""; };
function toJob(o: any): PortalJob {
  const tags = o.tags ?? o.skills ?? o.required_skills ?? o.requiredSkills ?? [];
  const url = pick(o, "url", "link", "job_link", "jobLink", "job_url", "jobUrl", "apply_link", "applyLink", "application_link");
  const title = pick(o, "title", "job_title", "jobTitle", "role", "position"), company = pick(o, "company", "company_name", "companyName", "organization");
  return { id: pick(o, "id", "_id", "job_id", "jobId") || `${title}|${company}`, title, company, location: pick(o, "location", "city", "job_location") || [o.city, o.country].filter(Boolean).join(", "),
    description: pick(o, "description", "job_description", "jobDescription", "details", "summary"), tags: Array.isArray(tags) ? tags.map(String) : String(tags).split(/[,;]/).map((s) => s.trim()).filter(Boolean),
    url: /^https?:\/\//.test(url) ? url : "", posted: pick(o, "posted", "posted_at", "postedAt", "created_at", "createdAt", "date") };
}

export const SKILLS: Record<string, string[]> = Object.fromEntries(
  `Python;JavaScript:js,ecmascript;TypeScript;Java;Go:golang;Rust;C++:cpp;C#:.net;SQL;React:react.js,reactjs,react native;Next.js:nextjs;Node.js:nodejs,node,express;FastAPI;Django;Flask;HTML;CSS;Tailwind;PostgreSQL:postgres;MySQL;MongoDB:mongo;Redis;Supabase;Firebase;AWS:amazon web services;Azure;GCP:google cloud;Docker;Kubernetes:k8s;CI/CD:github actions,jenkins;Git:github;Linux;REST APIs:rest api,restful,apis,backend apis;GraphQL;LLM APIs:llm,llms,openai,gemini,claude,genai,generative ai,gpt;RAG:retrieval augmented generation,retrieval-augmented generation,agentic rag;Vector databases:pinecone,weaviate,qdrant,faiss,pgvector,chroma,vector database;AI agents:ai agent,agentic,agentic ai,multi-agent,multi agent,multi-agent systems,tool calling;LangChain;LangGraph;CrewAI;MCP:model context protocol;Prompt engineering:prompting,prompt design;Context engineering;Evals:evaluation,llm evaluation,ragas,llm-as-judge;Guardrails:prompt injection;Fine-tuning:fine tuning,finetuning,lora,llm fine-tuning;PyTorch;TensorFlow;scikit-learn:sklearn;Machine learning:ml,ai/ml;Deep learning;NLP:natural language processing;Computer vision:opencv,yolo;Data science;Pandas;Spark:pyspark;Airflow;Data pipelines:etl;Kafka;System design;Distributed systems;Microservices;Voice AI:livekit,pipecat,speech recognition,text-to-speech;WhatsApp API;Product management;UX design:figma,ui/ux;Forward deployed engineering:forward deployed,fde;Testing:pytest,jest,unit testing`
    .split(";").map((s) => { const i = s.indexOf(":"); const name = i < 0 ? s : s.slice(0, i); return [name, [name, ...(i < 0 ? [] : s.slice(i + 1).split(","))]]; }));
// "Go" is also a common English word, so it counts only as "Golang" or inside a list such as "Java, Go, Rust".
const RX = Object.entries(SKILLS).map(([name, al]) => [name, name === "Go" ? /\b[Gg]olang\b|(?<=[,(/]\s?)Go(?=\s?[,)/])/ : new RegExp(`(?<![a-z0-9+#.])(?:${[...al].sort((a, b) => b.length - a.length).map((a) => a.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})(?![a-z0-9+#])`, "i")] as const);
export const findSkills = (t: string) => RX.filter(([, r]) => r.test(t)).map(([n]) => n);
export const canonicalSkill = (s: string) => Object.keys(SKILLS).find((n) => n.toLowerCase() === s.trim().toLowerCase()) ?? RX.find(([, r]) => r.exec(s)?.[0].length === s.trim().length)?.[0] ?? s.trim();

export function requiredYears(t: string): { min: number; max: number | null } | null {
  const r = /(\d{1,2})\s*(?:to|-|–)\s*(\d{1,2})\s*(?:\+\s*)?(?:years|yrs)/i.exec(t);
  if (r) return { min: +r[1], max: +r[2] };
  const m = /(\d{1,2})\s*\+\s*(?:years|yrs)|(?:minimum|at least|min\.?)\s*(\d{1,2})\s*(?:years|yrs)|experience:?\s*(\d{1,2})\s*(?:years|yrs)/i.exec(t);
  if (m) return { min: +(m[1] ?? m[2] ?? m[3]), max: null };
  return /experience is no bar|freshers? (?:can|welcome|may)|\bintern(?:ship)?\b/i.test(t) ? { min: 0, max: null } : null;
}
const IMPLIES: Record<string, string> = { PostgreSQL: "SQL", MySQL: "SQL", FastAPI: "Python", Django: "Python", Flask: "Python", "Next.js": "React", LangChain: "LLM APIs", RAG: "LLM APIs" };
/** Skills the resume shows. Using PostgreSQL shows SQL, using FastAPI shows Python: the same resume quote is the proof. */
export function shownSkills(p: Profile): Map<string, Evidence> {
  const have = new Map(p.skills.map((s) => [canonicalSkill(s.skill).toLowerCase(), s]));
  for (const [skill, shows] of Object.entries(IMPLIES)) { const s = have.get(skill.toLowerCase()); if (s && !have.has(shows.toLowerCase())) have.set(shows.toLowerCase(), { skill: shows, quote: s.quote }); }
  return have;
}
const skillsOf = (j: PortalJob) => [...new Set([...j.tags.map(canonicalSkill), ...findSkills(`${j.title}. ${j.tags.join(", ")}. ${j.description}`)])];
/** Rules, not AI, decide the order. Skills 60, experience 25, location 15. Unknown facts get half marks and are labelled. */
export function rank(jobs: PortalJob[], p: Profile): { matches: Match[]; removed: number } {
  const have = shownSkills(p);
  let removed = 0;
  const matches: Match[] = [];
  for (const j of jobs) {
    const text = `${j.title}. ${j.tags.join(", ")}. ${j.description}`, need = skillsOf(j), notes: string[] = [];
    const { years: yrs, doubt } = yearsFor(j);
    if (doubt) notes.push("The portal lists this for freshers, but the title is senior. Check before applying");
    if (yrs && p.years !== null && yrs.min > p.years + 2) { removed++; continue; }
    const matched = need.flatMap((n) => have.get(n.toLowerCase()) ?? []), missing = need.filter((n) => !have.has(n.toLowerCase()));
    let score = need.length ? 60 * (matched.length / need.length) : 0;
    if (!yrs) { score += doubt ? 5 : 12.5; if (!doubt) notes.push("Experience needed is not stated"); }
    else if (p.years === null) { score += 12.5; notes.push(`Asks for ${yrs.min}${yrs.max ? ` to ${yrs.max}` : "+"} years; your resume does not show a total`); }
    else if (p.years >= yrs.min) { score += 25; if (yrs.max !== null && p.years > yrs.max) { score -= 10; notes.push(`Meant for up to ${yrs.max} years; you have more`); } }
    else { score += 10; notes.push(`Asks for ${yrs.min}${yrs.max ? ` to ${yrs.max}` : "+"} years; you have about ${p.years}`); }
    const loc = city(j.location), mine = city(p.location).split(",")[0].trim();
    if (/\bfully remote\b|\bremote\b/i.test(`${j.location} ${j.description}`) || (mine && loc.includes(mine))) score += 15;
    else if (!mine || !loc || /^india$/i.test(loc.trim())) { score += 7.5; notes.push(!mine ? "Your city is not known" : "City is not stated"); }
    else notes.push(`Based in ${j.location.split(" | ").slice(0, 3).join(", ")}`);
    if (/\bunpaid\b/i.test(text)) { score -= 15; notes.push("This role is unpaid"); }
    if (!/₹|\$|lpa|stipend of|per month/i.test(j.description) || /pay is not stated|pay are not stated/i.test(j.description)) notes.push("Pay is not stated");
    matches.push({ ...j, score: Math.round(score), matched, missing: missing.slice(0, 6), notes });
  }
  return { matches: matches.sort((a, b) => b.score - a.score || b.matched.length - a.matched.length), removed };
}
/** The portal needs skills and experience, not the person's email, phone or profile links. */
export const withoutContacts = (t: string) => t.replace(/[\w.+-]+@[\w-]+\.[\w.]+/g, "").replace(/\+?\d[\d\s()-]{8,}\d/g, "").replace(/(?:https?:\/\/)?(?:www\.)?(?:linkedin|github)\.com\/\S+/gi, "");
const asking = new Map<string, Promise<PortalJob[]>>(); // two agents asking the same thing share one portal call
function one(tool: ToolName, text: string): Promise<PortalJob[]> {
  const key = `${tool} ${text}`, p = asking.get(key) ?? search(tool, text).finally(() => asking.delete(key));
  asking.set(key, p);
  return p;
}
async function search(tool: ToolName, text: string) {
  const key = cacheKey("jobs", tool, text), hit = tool === "search_jobs_by_keyword" ? await cacheGet<PortalJob[]>(key) : null;
  if (hit) return hit;
  const r = await callPortal(tool, text);
  if (tool === "search_jobs_by_keyword") await cacheSet(key, r, 600); // resumes are personal and never cached
  return r;
}
const linkOf = (j: PortalJob) => j.url || `${j.title}|${j.company}`.toLowerCase();
const unique = (jobs: PortalJob[]) => { const seen = new Set<string>(); return jobs.filter((j) => { const k = linkOf(j); return seen.has(k) ? false : (seen.add(k), true); }); };
export type Demand = { skill: string; jobs: number; have: boolean };
/** Counts which skills real listings for these roles ask for. No AI: each number can be checked against the portal. */
export async function skillDemand(roles: string[], profile: Profile): Promise<{ total: number; skills: Demand[] }> {
  const runs = await Promise.allSettled(roles.map((r) => one("search_jobs_by_keyword", r)));
  if (!runs.some((r) => r.status === "fulfilled")) throw new JobsUnavailable("portal did not respond");
  const all = unique(runs.flatMap((r) => (r.status === "fulfilled" ? r.value : []))).slice(0, 24);
  const jobs = await Promise.all(all.map(withDetails)), have = shownSkills(profile), n = new Map<string, { skill: string; jobs: number }>();
  for (const j of jobs) for (const s of skillsOf(j)) { const k = s.toLowerCase(), c = n.get(k) ?? { skill: s, jobs: 0 }; c.jobs++; n.set(k, c); }
  return { total: jobs.length, skills: [...n.values()].filter((s) => s.skill.length < 40).sort((a, b) => b.jobs - a.jobs || a.skill.localeCompare(b.skill)).map((s) => ({ ...s, have: have.has(s.skill.toLowerCase()) })) };
}
export type JobResult = { matches: Match[]; removed: number; found: number; weak: boolean; links: string[] };
export async function findJobs(o: { keywords: string[]; location?: string; profile?: Profile | null; resumeText?: string; limit?: number }): Promise<JobResult> {
  const profile: Profile = { ...(o.profile ?? { skills: [], years: null, location: "", roles: [], summary: "" }) };
  if (o.location) profile.location = o.location;
  const words = [...new Set(o.keywords.map((k) => k.trim()).filter(Boolean))].slice(0, 4);
  const runs = await Promise.allSettled([...(o.resumeText ? [one("search_jobs_by_resume", withoutContacts(o.resumeText).slice(0, 12_000))] : []), ...words.map((w) => one("search_jobs_by_keyword", w))]);
  const ok = runs.flatMap((r) => (r.status === "fulfilled" ? [r.value] : []));
  if (!ok.length) throw new JobsUnavailable("portal did not respond");
  const all = unique(ok.flat());
  // Rank once on the short listings, open the best 12 pages, then rank again with full details.
  const first = rank(all, profile);
  const { matches, removed: later } = rank(await Promise.all(first.matches.slice(0, 12).map(withDetails)), profile), removed = first.removed + later;
  return { matches: matches.slice(0, o.limit ?? 5), removed, found: all.length, links: all.map(linkOf), weak: !!o.profile && (matches[0]?.score ?? 0) < 45 };
}
