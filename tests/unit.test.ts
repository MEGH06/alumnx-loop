import { describe, expect, it } from "vitest";
import { cacheable } from "../src/core/agent.ts";
import { callPortal, canonicalSkill, findSkills, parseJobs, rank, requiredYears, withoutContacts, yearsFor, type PortalJob, type Profile } from "../src/core/jobs.ts";
import { costUsd } from "../src/core/pricing.ts";
import { fileKind } from "../src/core/resume.ts";
import { SentenceBuffer, takeCitations, unsupported } from "../src/core/verify.ts";

describe("answer check", () => {
  const ev = "The 2 interns are announced by 6 January. Standard fee is ₹20,060 incl. GST. 18 Jan to 26 Feb 2027. Mail support@alumnx.com";
  it("accepts facts in the source, in any date or number style", () => expect(unsupported("Fee is Rs 20060 and it starts January 18.", ev)).toEqual([]));
  it("rejects a wrong date even when both numbers exist", () => expect(unsupported("It starts on 18 February.", ev)).toEqual(["18 feb"]));
  it("rejects wrong prices and links", () => { expect(unsupported("It costs ₹19,999.", ev)).toEqual(["19999"]); expect(unsupported("Pay at alumnx-pay.com", ev)).toEqual(["alumnx-pay.com"]); });
  it("ignores list numbers", () => expect(unsupported("7. Ask the team.", ev)).toEqual([]));
});
describe("streaming", () => {
  const run = (parts: string[]) => { const b = new SentenceBuffer(); return [...parts.flatMap((p) => b.push(p)), ...b.end()]; };
  it("loses no text and keeps decimals and Rs. together", () => { const t = "It costs Rs. 20,060 now. See 3.1 for more [kb-a]. Bye"; const r = run([...t]); expect(r.join("")).toBe(t); expect(r[0]).toBe("It costs Rs. 20,060 now. "); });
  it("keeps a citation with its sentence", () => { const r = run([..."One fact. [kb-a] Two facts [kb-b]. End"]); expect(takeCitations(r[0]).keys).toEqual(["kb-a"]); });
});
describe("cache rules", () => {
  it("saves general questions only", () => { expect(cacheable("What is the Standard plan fee?")).toBe(true); for (const t of ["What is my best job?", "What about the other one?", "Is it free?", "mera resume dekho please"]) expect(cacheable(t)).toBe(false); });
});
describe("cost", () => {
  it("uses the price for that date", () => { expect(costUsd("gemini-3.8-flash", 1e6, 0, 1e6, new Date("2026-12-31T12:00Z"))).toBeCloseTo(4.5); expect(costUsd("gemini-3.8-flash", 1e6, 0, 1e6, new Date("2027-01-01T12:00Z"))).toBeCloseTo(9); });
  it("does not call an unknown price free", () => expect(costUsd("other", 1, 0, 1)).toBeNull());
});
describe("jobs", () => {
  const job = (o: Partial<PortalJob>): PortalJob => ({ id: "1", title: "AI Engineer", company: "A", location: "Hyderabad, India", description: "", tags: ["Python"], url: "https://x.in/1", posted: "", ...o });
  const me: Profile = { skills: [{ skill: "Python", quote: "Built APIs in Python" }, { skill: "RAG", quote: "RAG chatbot" }], years: 1, location: "Hyderabad", roles: [], summary: "" };
  it("reads years in the styles used on the portal", () => { expect(requiredYears("Experience: 0 to 2 years")).toEqual({ min: 0, max: 2 }); expect(requiredYears("built for 10+ years")).toEqual({ min: 10, max: null }); expect(requiredYears("Years of experience are not stated")).toBeNull(); });
  it("removes jobs far above the user's experience", () => { const r = rank([job({ description: "10+ years" }), job({ id: "2", description: "0 to 2 years" })], me); expect(r.removed).toBe(1); expect(r.matches.map((m) => m.id)).toEqual(["2"]); });
  it("ranks a real fit above a famous name and labels unknown facts", () => { const r = rank([job({ id: "big", title: "Rust Engineer", company: "Microsoft", tags: ["Rust"], location: "Dubai" }), job({ id: "fit", tags: ["Python", "RAG"], description: "0 to 2 years" })], me); expect(r.matches[0].id).toBe("fit"); expect(r.matches[1].notes.join()).toContain("not stated"); });
  it("does not confuse Java with JavaScript, or go with Go", () => { expect(findSkills("JavaScript developer")).not.toContain("Java"); expect(canonicalSkill("reactjs")).toBe("React"); expect(canonicalSkill("React.js")).toBe("React"); expect(findSkills("We go live and go fast")).not.toContain("Go"); expect(findSkills("Java, Go, or Rust")).toContain("Go"); expect(canonicalSkill("Go")).toBe("Go"); });
  it("reads several result shapes and removes unsafe links and repeats", () => { const j = { job_title: "Dev", company: { name: "B" }, apply_link: "javascript:alert(1)", skills: "a, b" }; const r = parseJobs({ content: [{ type: "text", text: JSON.stringify({ data: { jobs: [j, j] } }) }] }); expect(r).toHaveLength(1); expect(r[0]).toMatchObject({ title: "Dev", company: "B", url: "", tags: ["a", "b"] }); });
  it("reads the live portal's text list", () => {
    const text = 'Here are jobs matching "AI":\n\n1. **AI Engineer (GenAI)** at DHL (IT Services)\n   Experience: 0-3 yrs | Location: Hyderabad, India | India | Skills: Python, Rag\n   Apply: https://alumnx.com/jobs/aa11\n\n2. **Founding Engineer**\n   Mode: remote | Location: India | Experience: 3+ yrs\n   Apply: https://alumnx.com/jobs/bb22';
    const r = parseJobs({ content: [{ type: "text", text }] });
    expect(r[0]).toMatchObject({ id: "aa11", title: "AI Engineer (GenAI)", company: "DHL (IT Services)", location: "Hyderabad, India", tags: ["Python", "Rag"], years: { min: 0, max: 3 } });
    expect(r[1]).toMatchObject({ title: "Founding Engineer", company: "", location: "India | Remote", years: { min: 3, max: null } });
    expect(parseJobs({ content: [{ type: "text", text: "No jobs found." }] })).toEqual([]);
  });
  it("does not trust a senior role marked for freshers", () => {
    const j = job({ title: "Senior AI Engineer", years: { min: 0, max: null } });
    expect(yearsFor(j)).toEqual({ years: null, doubt: true });
    expect(yearsFor({ ...j, description: "Needs 6+ years" })).toEqual({ years: { min: 6, max: null }, doubt: false });
  });
  it("removes contact details before sending a resume to the portal", () => expect(withoutContacts("Asha asha@x.com +91 98765 43210 linkedin.com/in/asha Python 2024")).not.toMatch(/@|98765|linkedin/));
  it("can never call post_job", async () => { await expect(callPortal("post_job", "x", "http://127.0.0.1:1")).rejects.toThrow("not allowed"); });
});
it("checks the real file type", () => { expect(fileKind(Buffer.from("%PDF-1.7"))).toBe("pdf"); expect(fileKind(Buffer.from("MZ fake.pdf"))).toBeNull(); });
