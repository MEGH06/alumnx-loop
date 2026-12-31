/** Plays the agent of another company: finds our public card, then asks through the A2A protocol.
 *  npm run a2a-demo -- https://alumnx-loop.vercel.app */
import { randomUUID } from "node:crypto";
import { Role, type Message } from "@a2a-js/sdk";
import { ClientFactory } from "@a2a-js/sdk/client";

const url = process.argv[2] ?? "http://127.0.0.1:8090", questions = process.argv.slice(3);
const client = await new ClientFactory().createFromUrl(url), card = await client.getAgentCard();
console.log(`Found agent: ${card.name}\nSkills: ${card.skills.map((s) => s.name).join(", ")}\n`);
let contextId = "";
for (const text of questions.length ? questions : ["What does the AI FDE Accelerator cost?", "How long is it?", "Find AI Engineer jobs in Hyderabad"]) {
  const t = performance.now();
  const r = (await client.sendMessage({ tenant: "", configuration: undefined, metadata: undefined, message: { messageId: randomUUID(), contextId, taskId: "", role: Role.ROLE_USER, parts: [{ content: { $case: "text", value: text }, mediaType: "text/plain", filename: "", metadata: undefined }], metadata: undefined, extensions: [], referenceTaskIds: [] } })) as Message;
  contextId = r.contextId; // same context, so a follow-up question is understood
  console.log(`Placement agent: ${text}`);
  for (const p of r.parts) console.log(p.content?.$case === "text" ? `Alumnx agent: ${p.content.value}` : `Data: ${JSON.stringify(p.content?.value).slice(0, 700)}`);
  console.log(`(${((performance.now() - t) / 1000).toFixed(1)} s)\n`);
}
