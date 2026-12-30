// The whole workspace against real virtax machines, with an AI whose answers are written here. It says how long each step took.
//   SANDBAR_URL=... SANDBAR_API_KEY=... node --experimental-strip-types scripts/real.ts
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import type { Ai, Call } from "../src/ai.ts";
import { createApp } from "../src/app.ts";
import { loadConfig } from "../src/config.ts";
import { sandbar } from "../src/machines.ts";

const config = { ...loadConfig(), dataDir: ":memory:", hostAi: { provider: "written", model: "written" }, accessCode: undefined };
assert.ok(config.sandbar, "set SANDBAR_URL and SANDBAR_API_KEY");

// A server that counts in its memory alone: what is still counted after a fork or a nap was never started again.
const COUNTER = `let count = 0; require("http").createServer((req, res) => { if (req.method === "POST") count++; res.end(JSON.stringify({ count, pid: process.pid })); }).listen(3000)`;
const scripts: Record<string, [string, Record<string, unknown>][]> = {
  first: [
    ["write_file", { path: "counter.cjs", content: COUNTER }],
    ["run", { command: "nohup node counter.cjs >/tmp/counter.log 2>&1 & sleep 1; curl -s localhost:3000", about: "Start it" }],
    ["show", { title: "The counter", port: 3000 }],
    ["run", { command: "curl -s -o /dev/null -w '%{http_code}' https://example.com", about: "Reach the internet" }],
    ["run", { command: "browse https://example.com --shot shot.png | head -3; test -s shot.png", about: "Open a page in the browser" }],
    ["run", { command: "for at in $INSIDE; do curl -s -m 3 -o /dev/null http://$at && echo \"$at answers\"; done; true", about: "Try the server's own network" }],
  ],
  second: [["run", { command: "curl -s -X POST localhost:3000; echo second > second.txt", about: "Count" }]],
};
const ai: Ai = {
  ask: async () => JSON.stringify({ ways: ["A", "B", "C"].map((name) => ({ name, idea: name })) }),
  talk: ({ said, system }) => {
    let step = 0;
    const ask = said.findLast((one) => one.kind === "user")!.text;
    const calls: Call[] = (scripts[ask] ?? [["run", { command: `curl -s -X POST localhost:3000; echo ${/your way is "(\w)"/.exec(system)?.[1]} > way.txt`, about: "Count" }]]).map(([name, input], index) => ({ id: `${ask}-${index}`, name, input }));
    return async () => (step++ ? { text: "Done.", calls: [], searches: [] } : { text: "", calls, searches: [] });
  },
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
  return JSON.parse(text);
};
const timed = async <T>(what: string, job: () => Promise<T>) => {
  const began = performance.now();
  const got = await job();
  console.log(`${what.padEnd(44)}${String(Math.round(performance.now() - began)).padStart(7)} ms`);
  return got;
};
const see = async (id: string) => {
  const task = await call("GET", `/api/tasks/${id}`);
  assert.equal(task.error, "");
  for (const lane of task.lanes) for (const entry of lane.log) if (entry.kind === "tool") assert.ok(entry.ok, `${entry.name}: ${entry.output}`);
  return task;
};

let id = "";
try {
  scripts.first[5][1].command = `INSIDE="${process.env.INSIDE ?? ""}"; ${scripts.first[5][1].command}`;
  ({ id } = await call("POST", "/api/tasks", { text: "first" }));
  await timed("A machine, and six steps in it", () => app.tasks.settled());
  let task = await see(id);
  let [lane] = task.lanes;
  for (const entry of lane.log.filter((one: any) => one.kind === "tool")) console.log(`  ${(entry.input.about ?? entry.name).padEnd(42)}${String(entry.ms).padStart(7)} ms`);
  const outputs = lane.log.filter((one: any) => one.name === "run").map((one: any) => one.output);
  assert.equal(outputs[1], "200");
  assert.match(outputs[2], /Example Domain/);
  assert.doesNotMatch(outputs[3], /answers/);
  const { pid } = await call("GET", lane.url);
  await call("POST", lane.url);

  const { machine } = app.db.lane(lane.id)!;
  await timed("Put to sleep", () => machines.sleep(machine));
  assert.deepEqual(await timed("Woken by a visitor", () => call("GET", lane.url)), { count: 1, pid });

  await call("POST", `/api/tasks/${id}/say`, { text: "second" });
  await timed("Saved to go back to, and one step", () => app.tasks.settled());
  assert.deepEqual(await call("GET", lane.url), { count: 2, pid });

  await call("POST", `/api/tasks/${id}/say`, { text: "again", three: true });
  await timed("Forked into three, and one step in each", () => app.tasks.settled());
  task = await see(id);
  console.log(`  ${task.lanes[0].log.findLast((one: any) => one.kind === "note").text}`);
  // Each goes on from the same memory, and from then on by itself.
  for (const one of task.lanes) assert.deepEqual(await call("GET", one.url), { count: 3, pid });
  await call("POST", task.lanes[0].url);
  assert.equal((await call("GET", task.lanes[1].url)).count, 3);

  await timed("One is kept", () => call("POST", `/api/tasks/${id}/keep`, { lane: task.lanes[0].id }));
  task = await see(id);
  assert.deepEqual(await call("GET", task.lanes[0].url), { count: 4, pid });
  const files = await call("GET", `/api/tasks/${id}/files/${task.lanes[0].id}`);
  assert.ok(files.some((file: any) => file.path === "way.txt"));

  await timed("Back to before the second message", () => call("POST", `/api/tasks/${id}/back`, { to: task.saved[0].id }));
  [lane] = (await see(id)).lanes;
  assert.deepEqual(await timed("Which wakes", () => call("GET", lane.url)), { count: 1, pid });
  assert.ok(!(await call("GET", `/api/tasks/${id}/files/${lane.id}`)).some((file: any) => file.path === "second.txt"));
  console.log("All of it works on real machines.");
} finally {
  await app.tasks.settled();
  if (id) await call("DELETE", `/api/tasks/${id}`);
  app.server.closeAllConnections();
  app.server.close();
}
