// The whole app against real virtax machines, with an AI whose answers are written here. It says how long each step took.
//   SANDBAR_URL=... SANDBAR_API_KEY=... node --experimental-strip-types scripts/real.ts
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import type { Ask } from "../src/ai.ts";
import { createApp } from "../src/app.ts";
import { loadConfig } from "../src/config.ts";
import { sandbar } from "../src/machines.ts";

const config = { ...loadConfig(), dataDir: ":memory:", hostAi: { provider: "written", model: "written" }, accessCode: undefined };
assert.ok(config.sandbar, "set SANDBAR_URL and SANDBAR_API_KEY");
const page = (mark: string, rest = "") => `<!doctype html><html><head><title>${mark}</title></head><body><h1>${mark}</h1><ul id="list"></ul><button id="add">Add</button><script>
let all; const draw = () => list.replaceChildren(...all.items.map((item) => Object.assign(document.createElement("li"), { textContent: item })));
add.onclick = () => { ${rest} all.items.push("one more"); store.save(all); draw(); };
store.load().then((found) => { all = found; draw(); });
</script></body></html>`;
const ai = async ({ system, prompt }: Ask) => {
  if (system.startsWith("You plan")) return JSON.stringify({ title: "List", emoji: "🧪", data_json: '{"items":["first"]}', ways: ["Plain", "Faulty", "Other"].map((name) => ({ name, idea: name })) });
  if (prompt.startsWith("The change:")) return page("Changed");
  // Only a page that is run, and whose button is pressed, shows this fault.
  if (prompt.startsWith("Problems:")) return assert.match(prompt, /nowhere is not defined/), page("Mended");
  return prompt.includes("This version: Faulty") ? page("Faulty", "nowhere();") : page("Built");
};

const machines = sandbar(config.sandbar);
const app = createApp(config, { machines, connect: () => ai });
await new Promise<void>((resolve) => app.server.listen(0, "127.0.0.1", resolve));
const at = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
const cookie = (await fetch(`${at}/api/me`)).headers.getSetCookie()[0].split(";")[0];
const call = async (method: string, path: string, body?: unknown) => {
  const answer = await fetch(at + path, { method, headers: { cookie, "content-type": "application/json" }, body: method === "GET" ? undefined : JSON.stringify(body ?? {}) });
  const text = await answer.text();
  assert.ok(answer.ok, `${method} ${path}: ${answer.status} ${text}`);
  return answer.headers.get("content-type")?.includes("json") ? JSON.parse(text) : text;
};
const timed = async <T>(what: string, job: Promise<T>) => {
  const began = performance.now();
  const got = await job;
  console.log(`${what.padEnd(46)}${Math.round(performance.now() - began)} ms`);
  return got;
};
const steps = (wish: any) => wish.steps.forEach((step: any) => console.log(`${step.text.slice(0, 45).padEnd(46)}${step.ms} ms`));

let id = "";
try {
  ({ id } = await call("POST", "/api/wishes", { text: "a list" }));
  await app.wishes.settled();
  let wish = await call("GET", `/api/wishes/${id}`);
  steps(wish);
  assert.equal(wish.status, "choose", wish.error);
  assert.deepEqual(wish.variants.map((one: any) => one.status), ["ready", "ready", "ready"], JSON.stringify(wish.variants));
  assert.match(wish.variants[1].note, /mended/);
  const [first, second] = wish.variants;
  assert.match(await call("GET", first.url), /Built/);
  await call("PUT", `${first.url}api/data`, { items: ["mine"] });
  assert.deepEqual(await call("GET", `${second.url}api/data`), { items: ["first"] });

  await call("POST", `/api/wishes/${id}/pick`, { variant: first.id });
  await app.wishes.settled();
  const { machine } = app.db.variant(first.id)!;
  await timed("Put to sleep", machines.sleep(machine));
  assert.deepEqual(await timed("Woken by a visitor", call("GET", `${first.url}api/data`)), { items: ["mine"] });

  await call("POST", `/api/wishes/${id}/change`, { text: "another heading" });
  await app.wishes.settled();
  wish = await call("GET", `/api/wishes/${id}`);
  steps(wish);
  assert.equal(wish.error, "");
  const [changed] = wish.variants;
  assert.match(await call("GET", changed.url), /Changed/);
  assert.deepEqual(await call("GET", `${changed.url}api/data`), { items: ["mine"] });
  await call("PUT", `${changed.url}api/data`, { items: [] });
  await call("POST", `/api/wishes/${id}/undo`);
  assert.deepEqual(await timed("Undone", call("GET", `${first.url}api/data`)), { items: ["mine"] });
  console.log("All of it works on real machines.");
} finally {
  await app.wishes.settled();
  if (id) await call("DELETE", `/api/wishes/${id}`);
  app.server.closeAllConnections();
  app.server.close();
}
