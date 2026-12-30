import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { after, test } from "node:test";
import { AiProblem, type Ai, type Reply, type TalkWith } from "../src/ai.ts";
import { createApp, type Parts } from "../src/app.ts";
import { loadConfig, type Config } from "../src/config.ts";
import { MachineGone, sandbar, type Machines } from "../src/machines.ts";

type State = { files: Map<string, string>; show?: string };

/** Machines that are kept in memory. A command here is "say TEXT", "fail" or "hang". */
function pretend() {
  const all = new Map<string, State>();
  let count = 0;
  const start = (state: State) => (all.set(`m${++count}`, structuredClone(state)), `m${count}`);
  const hanging = new Map<string, (answer: unknown) => void>();
  const machines: Machines = {
    real: true,
    create: async () => start({ files: new Map() }),
    fork: async (id, forks) => Array.from({ length: forks }, () => start(all.get(id)!)),
    sleep: async () => {},
    remove: async (id) => void all.delete(id),
    async request(id, method, path, { body } = {}) {
      const state = all.get(id);
      if (!state) throw new MachineGone(id);
      const url = new URL(path, "http://m");
      const name = url.searchParams.get("path") ?? "";
      const answer = (value: unknown, status = 200) => ({ status, type: "application/json", body: Buffer.from(JSON.stringify(value)) });
      const [, what, job] = /^\/-agent-\/(\w+)\/?(.*)/.exec(url.pathname) ?? [];
      if (!what) return { status: 200, type: "text/html", body: Buffer.from(`${method} ${url.pathname}${url.search} of ${state.show} ${state.files.get(state.show ?? "") ?? ""} ${body ?? ""}`) };
      if (what === "files") return answer([...state.files.keys()].map((path) => ({ path, size: 1, changed: 1 })));
      if (what === "file" && method === "PUT") return state.files.set(name, String(body)), answer({ ok: true });
      if (what === "file") return state.files.has(name) ? { status: 200, type: "text/plain", body: Buffer.from(state.files.get(name)!) } : answer({ error: `There is no file ${name}` }, 404);
      if (what === "show") return (state.show = JSON.parse(String(body)).path), answer({ ok: true });
      if (method === "DELETE") return hanging.get(job)?.({ done: true, code: null, output: "" }), answer({});
      const { command, id: run } = JSON.parse(String(body));
      if (command === "hang") return answer(await new Promise((resolve) => hanging.set(run, resolve)));
      return answer({ done: true, code: command === "fail" ? 3 : 0, output: command.replace(/^say /, "") });
    },
  };
  return { machines, all };
}

type Step = Partial<Omit<Reply, "calls">> & { calls?: [string, Record<string, unknown>?][] };
type Script = (about: TalkWith, step: number, results: { ok: boolean; output: string }[]) => Step | Promise<Step>;
const lastAsk = (about: TalkWith) => about.said.findLast((one) => one.kind === "user")!.text;
const good: Script = (about, step) => {
  if (step) return { text: "Done." };
  const way = /your way is "(\w+)"/.exec(about.system)?.[1] ?? "one";
  return { text: "I will write it.", calls: [["write_file", { path: "index.html", content: `${way}: ${lastAsk(about)}` }], ["show", { title: "The page", path: "index.html" }]] };
};
const ways = JSON.stringify({ ways: ["A", "B", "C"].map((name) => ({ name, idea: `As ${name}` })) });

const open: (() => void)[] = [];
after(() => open.forEach((close) => close()));

async function start(script: Script = good, changes: Partial<Config> = {}, parts: Partial<Parts> = {}) {
  const { machines, all } = pretend();
  const talks: TalkWith[] = [];
  const ai: Ai = {
    ask: async () => ways,
    talk: (about) => {
      talks.push(about);
      let step = 0;
      return async (results) => {
        const { calls = [], ...rest } = await script(about, step++, results);
        return { text: "", searches: [], ...rest, calls: calls.map(([name, input], index) => ({ id: `c${step}-${index}`, name, input })) };
      };
    },
  };
  const config = { ...loadConfig({}), dataDir: ":memory:", hostAi: { provider: "test", model: "test" }, perVisitor: 100, perDay: 100, ...changes };
  const app = createApp(config, { machines, connect: () => ai, ...parts });
  await new Promise<void>((resolve) => app.server.listen(0, "127.0.0.1", resolve));
  open.push(() => (app.server.closeAllConnections(), app.server.close()));
  const at = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
  const visitor = () => {
    const jar = new Map<string, string>();
    const call = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
      const answer = await fetch(at + path, {
        method,
        redirect: "manual",
        headers: { ...(method === "GET" ? {} : { "content-type": "application/json" }), cookie: [...jar].map(([name, value]) => `${name}=${value}`).join("; "), ...headers },
        body: ["GET", "OPTIONS"].includes(method) ? undefined : typeof body === "string" ? body : JSON.stringify(body ?? {}),
      });
      for (const line of answer.headers.getSetCookie()) {
        const [, name, value] = /^(\w+)=([^;]*)/.exec(line)!;
        jar.set(name, value);
      }
      const text = await answer.text();
      return { status: answer.status, headers: answer.headers, text, json: answer.headers.get("content-type")?.includes("json") ? JSON.parse(text) : undefined };
    };
    return { call, jar };
  };
  const one = visitor();
  await one.call("GET", "/api/me");
  const see = async (id: string) => (await one.call("GET", `/api/tasks/${id}`)).json;
  const make = async (body: object = {}) => {
    const made = await one.call("POST", "/api/tasks", { text: "Make a page", ...body });
    assert.equal(made.status, 200, made.text);
    return made.json.id as string;
  };
  const done = async (body?: object) => {
    const id = await make(body);
    await app.tasks.settled();
    return id;
  };
  const say = async (id: string, text: string, more: object = {}) => {
    const said = await one.call("POST", `/api/tasks/${id}/say`, { text, ...more });
    assert.equal(said.status, 200, said.text);
    await app.tasks.settled();
  };
  return { app, visitor, make, done, say, see, all, talks, call: one.call, jar: one.jar };
}
const until = async <T>(look: () => Promise<T | undefined | false>): Promise<T> => {
  for (let tries = 0; tries < 200; tries++) {
    const found = await look();
    if (found) return found;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("it did not come to that");
};

test("a task is worked on with tools, and its result is shown", async () => {
  const { call, done, see } = await start();
  const id = await done();
  const task = await see(id);
  assert.equal(task.status, "idle");
  const [lane] = task.lanes;
  assert.deepEqual(lane.log.map((entry: any) => entry.text ?? entry.name), ["Make a page", "I will write it.", "write_file", "show", "Done."]);
  assert.match((await call("GET", lane.url)).text, /GET \/ of index\.html one: Make a page/);
  assert.deepEqual((await call("GET", `/api/tasks/${id}/files/${lane.id}`)).json.map((file: any) => file.path), ["index.html"]);
  const file = await call("GET", `/api/tasks/${id}/file/${lane.id}?path=index.html`);
  assert.match(file.headers.get("content-disposition")!, /^attachment/);
  assert.equal(file.text, "one: Make a page");
});

test("the agent hears how a command ended, what a wrong tool or input does, and what was said before", async () => {
  const heard: { ok: boolean; output: string }[][] = [];
  const { done, say, talks } = await start((_, step, results) => {
    heard.push(results);
    if (step === 0) return { calls: [["run", { command: "say hello", about: "Greet" }], ["run", { command: "fail", about: "Try" }], ["fly", {}], ["run", undefined], ["read_file", { path: "nothing" }]] };
    return { text: "Done." };
  });
  const id = await done();
  assert.deepEqual(heard[1].map(({ ok, output }) => [ok, output]), [[true, "hello"], [false, "fail\nExit code 3"], [false, "There is no tool fly"], [false, "The input is not JSON"], [false, "There is no file nothing"]]);
  await say(id, "And now?");
  assert.deepEqual(talks[1].said.map((one) => one.kind), ["user", "tool", "tool", "tool", "tool", "tool", "say", "user"]);
});

test("an agent that finds no end is told in time, and a turn ends", async () => {
  const told: number[] = [];
  const { done, see } = await start((_, step, results) => {
    if (results.some((one) => one.output.includes("steps are left in this turn"))) told.push(step);
    if (step === 38) return { calls: [["write_file", { path: "result.md", content: "What I know" }], ["show", { title: "The result", path: "result.md" }]] };
    return { calls: [["run", { command: "say more", about: "More" }]] };
  });
  const [lane] = (await see(await done())).lanes;
  assert.deepEqual(told, [28, 35]);
  assert.equal(lane.shown, "The result");
  assert.deepEqual(lane.log.filter((entry: any) => entry.name === "run" && !entry.ok).length, 4);
  assert.match(lane.log.at(-1).text, /paused after 40 steps/);
  assert.ok(lane.log.every((entry: any) => !String(entry.output).includes("steps are left in this turn")));
});

test("a file is changed in one place only", async () => {
  const outputs: string[] = [];
  const { done } = await start((_, step, results) => {
    outputs.push(...results.map((one) => one.output));
    if (step === 0) return { calls: [["write_file", { path: "a", content: "x y y $&" }], ["edit_file", { path: "a", find: "y", put: "z" }], ["edit_file", { path: "a", find: "q", put: "z" }], ["edit_file", { path: "/work/a", find: "x", put: "$& $1" }], ["read_file", { path: "a" }]] };
    return { text: "Done." };
  });
  await done();
  assert.match(outputs[1], /more than once/);
  assert.match(outputs[2], /not in the file/);
  assert.equal(outputs[4], "$& $1 y y $&");
});

test("a task is tried three ways, and one is kept while another still runs", async () => {
  let hold = true;
  const { app, call, make, see, say, all } = await start(async (about, step, results) => {
    while (hold && about.system.includes('"C"') && !about.signal.aborted) await new Promise((resolve) => setTimeout(resolve, 3));
    about.signal.throwIfAborted();
    return good(about, step, results);
  });
  const id = await make({ three: true });
  const task = await until(async () => {
    const now = await see(id);
    return now.status === "choose" && now.lanes.filter((lane: any) => lane.state === "ready").length === 2 && now;
  });
  assert.deepEqual(task.lanes.map((lane: any) => [lane.name, lane.state]), [["A", "ready"], ["B", "ready"], ["C", "working"]]);
  assert.match((await call("GET", task.lanes[1].url)).text, /B: Make a page/);
  assert.equal((await call("POST", `/api/tasks/${id}/keep`, { lane: task.lanes[2].id })).status, 409);
  assert.equal((await call("POST", `/api/tasks/${id}/say`, { text: "more" })).status, 409);
  assert.equal((await call("POST", `/api/tasks/${id}/keep`, { lane: task.lanes[1].id })).status, 200);
  await app.tasks.settled();
  hold = false;
  assert.equal(all.size, 1);
  const kept = await see(id);
  assert.deepEqual([kept.status, kept.lanes.length, kept.lanes[0].id], ["idle", 1, task.lanes[1].id]);
  await say(id, "Go on");
  assert.equal((await see(id)).lanes[0].log.at(-1).text, "Done.");
});

test("every message can be gone back from, with the files of then", async () => {
  const { call, done, say, see, all } = await start();
  const id = await done();
  await say(id, "Second");
  await say(id, "Third");
  let task = await see(id);
  assert.deepEqual(task.saved.map((one: any) => one.messages), [1, 2]);
  assert.equal(all.size, 3);
  assert.equal((await call("POST", `/api/tasks/${id}/back`, { to: task.saved[0].id })).status, 200);
  task = await see(id);
  assert.deepEqual([task.saved.length, all.size], [0, 1]);
  assert.match((await call("GET", task.lanes[0].url)).text, /one: Make a page/);
  assert.equal(task.lanes[0].log.filter((entry: any) => entry.kind === "user").length, 1);
  // Also from a choice of three, before one is kept
  await say(id, "Three", { three: true });
  task = await see(id);
  assert.deepEqual([task.status, task.saved.length, all.size], ["choose", 1, 4]);
  await call("POST", `/api/tasks/${id}/back`, { to: task.saved[0].id });
  task = await see(id);
  assert.deepEqual([task.status, task.lanes.length, all.size], ["idle", 1, 1]);
  // What was the task itself until it was tried three ways comes after the points from before
  await say(id, "Fourth");
  await say(id, "Three again", { three: true });
  await call("POST", `/api/tasks/${id}/keep`, { lane: (await see(id)).lanes[0].id });
  task = await see(id);
  assert.deepEqual(task.saved.map((one: any) => one.messages), [1, 2]);
  await call("POST", `/api/tasks/${id}/back`, { to: task.saved[0].id });
  task = await see(id);
  assert.deepEqual([task.saved.length, task.lanes[0].log.filter((entry: any) => entry.kind === "user").length, all.size], [0, 1, 1]);
  for (const text of ["1", "2", "3", "4", "5", "6"]) await say(id, `Message ${text}`);
  assert.equal(all.size, 5);
});

test("a command that hangs is stopped at once, and the task goes on after", async () => {
  let first = true;
  const { app, call, make, see, say } = await start((_, step) => (first && !step ? { calls: [["run", { command: "hang", about: "Wait" }]] } : { text: "Done." }));
  const id = await make();
  await until(async () => (await see(id)).lanes[0]?.log.some((entry: any) => entry.name === "run"));
  assert.equal((await call("POST", `/api/tasks/${id}/say`, { text: "more" })).status, 409);
  await call("POST", `/api/tasks/${id}/stop`);
  await app.tasks.settled();
  const task = await see(id);
  assert.deepEqual([task.status, task.working, task.lanes[0].log.at(-1).text], ["idle", false, "Stopped"]);
  first = false;
  await say(id, "Go on");
  assert.equal((await see(id)).lanes[0].log.at(-1).text, "Done.");
});

test("an AI that fails is told in its own words, and what was done stays", async () => {
  const { done, see } = await start((about, step, results) => (step ? Promise.reject(new AiProblem("No credit left")) : good(about, step, results)));
  const [lane] = (await see(await done())).lanes;
  assert.deepEqual([lane.state, lane.log.at(-1).text, lane.shown], ["failed", "No credit left", "The page"]);
});

test("files come along with a message, under names that lead nowhere", async () => {
  const { call, done, see } = await start(() => ({ text: "Done." }));
  const base64 = Buffer.from("a,b").toString("base64");
  const id = await done({ files: [{ name: "../../etc/pass wd.csv", base64 }, { name: ".env", base64 }] });
  const [lane] = (await see(id)).lanes;
  const names = (await call("GET", `/api/tasks/${id}/files/${lane.id}`)).json.map((file: any) => file.path);
  assert.deepEqual(names, ["_.._etc_pass wd.csv", "env"]);
  assert.match(lane.log[0].text, /Files put into \/work/);
});

test("a task that is removed leaves no machine", async () => {
  const { app, call, done, say, all } = await start();
  const id = await done();
  await say(id, "More", { three: true });
  assert.equal(all.size, 4);
  await call("DELETE", `/api/tasks/${id}`);
  await app.tasks.settled();
  assert.equal(all.size, 0);
});

test("another visitor sees none of it", async () => {
  const { done, see, visitor } = await start();
  const id = await done();
  const [lane] = (await see(id)).lanes;
  const other = visitor();
  assert.deepEqual((await other.call("GET", "/api/me")).json.tasks, []);
  for (const [method, path] of [["GET", ""], ["DELETE", ""], ["POST", "/stop"], ["GET", `/files/${lane.id}`], ["GET", `/file/${lane.id}?path=index.html`]]) {
    assert.equal((await other.call(method, `/api/tasks/${id}${path}`)).status, 404, path);
  }
  // Nor through a task of their own
  const own = (await other.call("POST", "/api/tasks", { text: "mine" })).json.id;
  assert.equal((await other.call("GET", `/api/tasks/${own}/files/${lane.id}`)).status, 404);
});

test("another site and a page that an agent made cannot act for a visitor", async () => {
  const { call } = await start();
  for (const origin of ["https://evil.example", "null"]) assert.equal((await call("POST", "/api/tasks", { text: "a task" }, { origin })).status, 403);
  assert.equal((await call("POST", "/api/tasks", "text=a", { "content-type": "text/plain" })).status, 415);
});

test("what is shown is shut in, reaches its own server, and never the agent's paths", async () => {
  const { call, done, see } = await start();
  const [lane] = (await see(await done())).lanes;
  const answer = await call("POST", `${lane.url}api/items?a=1`, "new", { origin: "null", "content-type": "text/plain" });
  assert.match(answer.text, /POST \/api\/items\?a=1 .* new/);
  const policy = answer.headers.get("content-security-policy")!;
  assert.match(policy, /^sandbox allow-scripts/);
  assert.doesNotMatch(policy, /allow-same-origin/);
  assert.match(policy, new RegExp(`connect-src data: blob: http://127\\.0\\.0\\.1:8080/a/${lane.id}/;`));
  assert.equal((await call("OPTIONS", `${lane.url}api/items`)).status, 204);
  for (const path of ["-agent-/run", "/-agent-/run", "%2Dagent-/run", "%2dagent%2d/run", "x/../-agent-/run", "x/%2e%2e/-agent-/run"]) {
    assert.equal((await call("POST", lane.url + path, { command: "say hi" })).status, 404, path);
  }
});

test("a key is kept sealed in the visitor's browser, and used from there", async () => {
  const used: unknown[] = [];
  const { call, jar, done } = await start(good, { hostAi: undefined }, {
    models: async () => ["claude-haiku-5-5", "claude-opus-5-6"],
    connect: (choice) => (used.push(choice), { ask: async () => ways, talk: () => async () => ({ text: "Done.", calls: [], searches: [] }) }),
  });
  assert.equal((await call("POST", "/api/tasks", { text: "a task" })).status, 402);
  const choice = { provider: "anthropic", key: "sk-ant-secret-value" };
  assert.equal((await call("POST", "/api/ai", choice)).json.suggested, "claude-opus-5-6");
  assert.equal(jar.has("ai"), false);
  const saved = await call("POST", "/api/ai", { ...choice, model: "claude-opus-5-6" });
  assert.match(saved.headers.getSetCookie()[0], /HttpOnly; SameSite=Strict/);
  assert.ok(!Buffer.from(jar.get("ai")!, "base64url").includes("secret"));
  assert.ok(!(await call("GET", "/api/me")).text.includes("sk-ant"));
  await done();
  assert.deepEqual(used, [{ ...choice, model: "claude-opus-5-6" }]);
  // What a visitor sends along beside it is not taken on.
  await call("POST", "/api/ai", { provider: "custom", key: "k", baseUrl: "http://sprite.internal/v1", model: "m", trusted: true });
  await done();
  assert.equal((used.at(-1) as { trusted?: boolean }).trusted, undefined);
  jar.set("ai", jar.get("ai")!.replace(/^../, "xx"));
  assert.equal((await call("GET", "/api/me")).json.ai, null);
});

test("nobody gets a machine without the code, also with a key of their own", async () => {
  const { call } = await start(good, { accessCode: "open sesame" });
  await call("POST", "/api/ai", { provider: "anthropic", key: "sk-ant-secret-value", model: "m" });
  assert.equal((await call("POST", "/api/tasks", { text: "a task" })).status, 403);
  assert.equal((await call("POST", "/api/code", { code: "nope" })).status, 403);
  assert.equal((await call("POST", "/api/code", { code: "open sesame" })).status, 200);
  assert.equal((await call("POST", "/api/tasks", { text: "a task" })).status, 200);
});

test("messages are counted, and three ways count as three", async () => {
  const { call, done, visitor } = await start(good, { perVisitor: 3 });
  await done();
  assert.equal((await call("POST", "/api/tasks", { text: "a task", three: true })).status, 429);
  await done();
  // The same address with its cookies thrown away
  const again = visitor();
  await again.call("GET", "/api/me");
  assert.equal((await again.call("POST", "/api/tasks", { text: "one" })).status, 200);
  assert.equal((await again.call("POST", "/api/tasks", { text: "two" })).status, 429);
});

test("what a restart cut off is told, and nothing is lost", async () => {
  const { app, done, see } = await start();
  const id = await done();
  const [{ id: lane }] = (await see(id)).lanes;
  app.db.setTask(id, { status: "working" });
  app.db.setLane({ state: "working" }, lane);
  app.tasks.recover();
  const task = await see(id);
  assert.deepEqual([task.status, task.lanes[0].state], ["idle", "ready"]);
  assert.match(task.lanes[0].log.at(-1).text, /restarted/);
});

test("sandbar is spoken to as E2B's API is, with the machine named in a header", async () => {
  const seen: { method: string; url: string; headers: http.IncomingHttpHeaders; body: string }[] = [];
  const server = http.createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    seen.push({ method: req.method!, url: req.url!, headers: req.headers, body });
    const answer = (value: unknown, status = 200) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(value));
    if (req.headers["e2b-sandbox-id"] === "gone") return answer({ message: "The sandbox was not found" }, 502);
    if (req.headers["e2b-sandbox-id"]) return answer({ here: req.url });
    if (req.url!.endsWith("/v2/sandboxes")) return answer({ sandboxID: "one" }, 201);
    if (req.url!.endsWith("/fork")) return answer([{ sandbox: { sandboxID: "a" } }, { error: { message: "full" } }], 201);
    if (req.method === "DELETE") return res.writeHead(req.url!.endsWith("/gone") ? 404 : 204).end();
    answer({});
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  open.push(() => (server.closeAllConnections(), server.close()));
  const machines = sandbar({ url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/gateway/custom_api/c1`, key: "the key", template: "three-wishes" });

  assert.equal(await machines.create(), "one");
  const made = JSON.parse(seen[0].body);
  assert.deepEqual([made.templateID, made.autoPause, made.autoResume], ["three-wishes", true, { enabled: true }]);
  assert.ok(made.network.denyOut.includes("10.0.0.0/8"));
  assert.equal(seen[0].headers["x-api-key"], "the key");
  assert.equal((await machines.request("one", "GET", "/api/data")).body.toString(), '{"here":"/v1/gateway/custom_api/c1/api/data"}');
  assert.equal(seen[1].headers["e2b-sandbox-port"], "8000");
  assert.equal(seen[1].headers["x-api-key"], undefined, "a machine is not told the key");
  await assert.rejects(machines.request("gone", "GET", "/"), { constructor: MachineGone });
  // A fork that started beside one that did not is not left behind.
  await assert.rejects(machines.fork("one", 2), /1 of 2/);
  assert.equal(seen.at(-1)!.method + seen.at(-1)!.url.split("/c1")[1], "DELETE/sandboxes/a");
  await machines.remove("gone");
});
