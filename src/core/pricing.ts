/** USD per 1M tokens, paid standard tier. Output includes thinking tokens.
 *  Source: aistudio.google.com/docs/pricing, read 30 Dec 2026. 3.8 and 3.6 Flash change price on 1 Jan 2027. */
type Rate = { from: string; input: number; cached: number; output: number };
const doubled: Rate[] = [
  { from: "2027-01-01", input: 1.5, cached: 0.15, output: 7.5 },
  { from: "2000-01-01", input: 0.75, cached: 0.075, output: 3.75 },
];
const RATES: Record<string, Rate[]> = {
  "gemini-3.8-flash": doubled,
  "gemini-3.6-flash": doubled,
  "gemini-3.5-flash-lite": [{ from: "2000-01-01", input: 0.3, cached: 0.03, output: 2.5 }],
  "gemini-3.1-flash-lite": [{ from: "2000-01-01", input: 0.25, cached: 0.025, output: 1.5 }],
};
/** null means the price is unknown; the dashboard must not show it as zero. */
export function costUsd(model: string, input: number, cached: number, output: number, at = new Date()): number | null {
  const day = at.toISOString().slice(0, 10);
  const r = RATES[model]?.find((x) => day >= x.from);
  return r ? ((input - cached) * r.input + cached * r.cached + output * r.output) / 1e6 : null;
}
