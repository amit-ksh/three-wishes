import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { after, test } from "node:test";
import { AiProblem, type Ask } from "../src/ai.ts";
import { createApp, type Parts } from "../src/app.ts";
import { loadConfig, type Config } from "../src/config.ts";
import { sandbar, standIn } from "../src/machines.ts";

const plan = (ways = 3) => JSON.stringify({ title: "Bills", emoji: "💸", data_json: '{"items":["rent"]}', ways: ["List", "Board", "Chat"].slice(0, ways).map((name) => ({ name, idea: `As a ${name}` })) });
const page = (mark: string, script = "1") => `<!doctype html><html><head><title>${mark}</title></head><body>${mark}<script>${script}</script></body></html>`;

type Answer = (ask: Ask) => string | Promise<string>;
const good: Answer = ({ system, prompt }) => {
  if (system.startsWith("You plan")) return plan();
  if (prompt.startsWith("The change:")) return "<<<<<<< FIND\n<title>List</title>\n=======\n<title>changed</title>\n>>>>>>> END".replace("List", /<title>(\w+)/.exec(prompt)![1]);
  if (prompt.startsWith("Problems:")) return page("mended");
  return "```html\n" + page(/This version: (\w+)/.exec(prompt)![1]) + "\n```";
};

const open: (() => void)[] = [];
after(() => open.forEach((close) => close()));

async function start(answer: Answer = good, changes: Partial<Config> = {}, parts: Partial<Parts> = {}) {
  const config = { ...loadConfig({}), dataDir: ":memory:", hostAi: { provider: "test", model: "test" }, ...changes };
  const asked: Ask[] = [];
  const machines = parts.machines ?? standIn();
  const app = createApp(config, { machines, connect: () => async (ask) => (asked.push(ask), answer(ask)), ...parts });
  await new Promise<void>((resolve) => app.server.listen(0, "127.0.0.1", resolve));
  open.push(() => (app.server.closeAllConnections(), app.server.close()));
  const at = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
  const visitor = () => {
    const jar = new Map<string, string>();
    const call = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
      const answer = await fetch(at + path, {
        method,
        headers: { ...(method === "GET" ? {} : { "content-type": "application/json" }), cookie: [...jar].map(([name, value]) => `${name}=${value}`).join("; "), ...headers },
        body: method === "GET" || method === "OPTIONS" ? undefined : typeof body === "string" ? body : JSON.stringify(body ?? {}),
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
  const wish = async (text = "Split my bills") => {
    const made = await one.call("POST", "/api/wishes", { text });
    assert.equal(made.status, 200, made.text);
    await app.wishes.settled();
    return made.json.id as string;
  };
  const see = async (id: string) => (await one.call("GET", `/api/wishes/${id}`)).json;
  return { app, at, asked, visitor, wish, see, machines, call: one.call, jar: one.jar };
}

test("a wish becomes three apps that start from the same data, and one is kept", async () => {
  const { app, call, wish, see } = await start();
  const id = await wish();
  let now = await see(id);
  assert.equal(now.status, "choose");
  assert.equal(now.title, "Bills");
  assert.deepEqual(now.variants.map((one: any) => [one.name, one.status]), [["List", "ready"], ["Board", "ready"], ["Chat", "ready"]]);
  const [first, second] = now.variants;
  assert.match((await call("GET", first.url)).text, /List/);

  // Each has a copy of its own.
  assert.equal((await call("PUT", `${first.url}api/data`, { items: ["rent", "power"] }, { origin: "null" })).status, 200);
  assert.deepEqual((await call("GET", `${first.url}api/data`)).json, { items: ["rent", "power"] });
  assert.deepEqual((await call("GET", `${second.url}api/data`)).json, { items: ["rent"] });

  assert.equal((await call("POST", `/api/wishes/${id}/pick`, { variant: first.id })).status, 200);
  await app.wishes.settled();
  now = await see(id);
  assert.equal(now.status, "kept");
  assert.deepEqual(now.variants.map((one: any) => one.id), [first.id]);
  assert.equal((await call("GET", second.url)).status, 404);
});

test("a change takes the data along, and undo goes back to the data from before", async () => {
  const { app, call, wish, see } = await start();
  const id = await wish();
  const [first] = (await see(id)).variants;
  await call("POST", `/api/wishes/${id}/pick`, { variant: first.id });
  await app.wishes.settled();
  await call("PUT", `${first.url}api/data`, { items: ["mine"] });
  assert.equal((await call("POST", `/api/wishes/${id}/change`, { text: "Add a chart" })).status, 200);
  await app.wishes.settled();
  let now = await see(id);
  assert.equal(now.canUndo, true);
  const [changed] = now.variants;
  assert.notEqual(changed.id, first.id);
  assert.match((await call("GET", changed.url)).text, /changed/);
  assert.deepEqual((await call("GET", `${changed.url}api/data`)).json, { items: ["mine"] });
  await call("PUT", `${changed.url}api/data`, { items: [] });

  assert.equal((await call("POST", `/api/wishes/${id}/undo`)).status, 200);
  now = await see(id);
  assert.equal(now.variants[0].id, first.id);
  assert.equal(now.canUndo, false);
  assert.deepEqual((await call("GET", `${first.url}api/data`)).json, { items: ["mine"] });
});

test("a change that fails leaves the app as it was", async () => {
  const { app, call, wish, see } = await start((ask) => (ask.prompt.startsWith("The change:") ? Promise.reject(new AiProblem("No credit left")) : good(ask)));
  const id = await wish();
  const [first] = (await see(id)).variants;
  await call("POST", `/api/wishes/${id}/pick`, { variant: first.id });
  await app.wishes.settled();
  await call("POST", `/api/wishes/${id}/change`, { text: "Add a chart" });
  await app.wishes.settled();
  const now = await see(id);
  assert.deepEqual([now.status, now.error, now.variants[0].id], ["kept", "No credit left", first.id]);
});

test("a fault that the machine's test finds is mended, and one that stays is told", async () => {
  const mended = await start((ask) => (ask.prompt.includes("This version: Board") ? page("Board", "let = ;") : good(ask)));
  const board = (await mended.see(await mended.wish())).variants[1];
  assert.equal(board.status, "ready");
  assert.match(board.note, /mended/);
  assert.match((await mended.call("GET", board.url)).text, /mended/);

  const stays = await start((ask) => (ask.system.startsWith("You plan") ? plan() : page("x", "let = ;")));
  const variants = (await stays.see(await stays.wish())).variants;
  assert.ok(variants.every((one: any) => /still has a fault/.test(one.note)));
});

test("a fault told by the browser is mended once", async () => {
  const { app, call, wish, see } = await start();
  const id = await wish();
  const [first] = (await see(id)).variants;
  const tell = () => call("POST", `/api/wishes/${id}/broken`, { variant: first.id, message: "x is not defined" });
  assert.deepEqual((await tell()).json, { fixing: true });
  await app.wishes.settled();
  assert.match((await call("GET", first.url)).text, /mended/);
  assert.deepEqual((await tell()).json, { fixing: false });
});

test("one version that fails leaves the other two, and an AI that fails is told in its own words", async () => {
  const two = await start((ask) => (ask.prompt.includes("This version: Chat") ? "Sorry, no." : good(ask)));
  const now = await two.see(await two.wish());
  assert.equal(now.status, "choose");
  assert.deepEqual(now.variants.map((one: any) => one.status), ["ready", "ready", "failed"]);
  assert.equal(now.variants[2].url, null);

  const none = await start(() => Promise.reject(new AiProblem("Claude did not accept this key")));
  const failed = await none.see(await none.wish());
  assert.deepEqual([failed.status, failed.error], ["failed", "Claude did not accept this key"]);
});

test("one is chosen while another is still being built", async () => {
  let release!: (page: string) => void;
  const slow = new Promise<string>((resolve) => (release = resolve));
  const removed: string[] = [];
  const inner = standIn();
  const machines = { ...inner, remove: async (id: string) => { removed.push(id); await inner.remove(id); } };
  const { app, call, see } = await start((ask) => (ask.prompt.includes("This version: Chat") ? slow : good(ask)), {}, { machines });
  const { id } = (await call("POST", "/api/wishes", { text: "a wish" })).json;
  let now;
  do now = await see(id); while (now.variants.filter((one: any) => one.status === "ready").length < 2);
  assert.deepEqual([now.status, now.variants[2].status], ["choose", "building"]);
  assert.equal((await call("POST", `/api/wishes/${id}/pick`, { variant: now.variants[2].id })).status, 409);
  assert.equal((await call("POST", `/api/wishes/${id}/pick`, { variant: now.variants[0].id })).status, 200);
  await app.wishes.settled();
  assert.equal((await call("POST", `/api/wishes/${id}/change`, { text: "Add a chart" })).status, 200);
  await app.wishes.settled();
  release(page("late"));
  await new Promise((resolve) => setTimeout(resolve, 20));
  now = await see(id);
  assert.deepEqual([now.status, now.error, now.variants.length], ["kept", "", 1]);
  assert.equal(removed.length, 3);
});

test("machines that are not needed are removed", async () => {
  const inner = standIn();
  const alive = new Set<string>();
  const machines = {
    ...inner,
    create: async () => { const id = await inner.create(); alive.add(id); return id; },
    fork: async (id: string, count: number) => { const ids = await inner.fork(id, count); ids.forEach((one) => alive.add(one)); return ids; },
    remove: async (id: string) => { alive.delete(id); await inner.remove(id); },
  };
  const { app, call, wish, see } = await start(good, {}, { machines });
  const id = await wish();
  assert.equal(alive.size, 3);
  await call("POST", `/api/wishes/${id}/pick`, { variant: (await see(id)).variants[2].id });
  await app.wishes.settled();
  assert.equal(alive.size, 1);
  await call("DELETE", `/api/wishes/${id}`);
  assert.equal(alive.size, 0);

  const bad = await start((ask) => (ask.system.startsWith("You plan") ? plan(2) : good(ask)), {}, { machines });
  assert.equal((await bad.see(await bad.wish())).status, "failed");
  assert.equal(alive.size, 0);
});

test("another visitor sees none of it", async () => {
  const { wish, visitor } = await start();
  const id = await wish();
  const other = visitor();
  assert.deepEqual((await other.call("GET", "/api/me")).json.wishes, []);
  assert.equal((await other.call("GET", `/api/wishes/${id}`)).status, 404);
  assert.equal((await other.call("DELETE", `/api/wishes/${id}`)).status, 404);
});

test("another site and a small app cannot act for a visitor", async () => {
  const { call } = await start();
  for (const origin of ["https://evil.example", "null"]) assert.equal((await call("POST", "/api/wishes", { text: "a wish" }, { origin })).status, 403);
  assert.equal((await call("POST", "/api/wishes", "text=a", { "content-type": "text/plain" })).status, 415);
});

test("a small app is shut in, and the agent's own paths are not open to it", async () => {
  const { call, wish, see } = await start();
  const [first] = (await see(await wish())).variants;
  const policy = (await call("GET", first.url)).headers.get("content-security-policy")!;
  assert.match(policy, /^sandbox allow-scripts/);
  assert.doesNotMatch(policy, /allow-same-origin/);
  assert.match(policy, new RegExp(`connect-src http://127\\.0\\.0\\.1:8080/a/${first.id}/api/data;`));
  for (const path of ["_page", "_check", "_health", "api/data/../../_page"]) {
    assert.equal((await call("PUT", first.url + path, "x")).status, 404, path);
    assert.equal((await call("GET", first.url + path)).status, 404, path);
  }
});

test("a key is kept sealed in the visitor's browser, and used from there", async () => {
  const used: unknown[] = [];
  const { call, jar, wish } = await start(good, { hostAi: undefined }, {
    models: async () => ["claude-haiku-5-5", "claude-opus-5-6"],
    connect: (choice) => (used.push(choice), async (ask) => good(ask)),
  });
  assert.equal((await call("POST", "/api/wishes", { text: "a wish" })).status, 402);
  const choice = { provider: "anthropic", key: "sk-ant-secret-value" };
  assert.equal((await call("POST", "/api/ai", choice)).json.suggested, "claude-opus-5-6");
  assert.equal(jar.has("ai"), false);
  const saved = await call("POST", "/api/ai", { ...choice, model: "claude-opus-5-6" });
  assert.match(saved.headers.getSetCookie()[0], /HttpOnly; SameSite=Strict/);
  assert.ok(!jar.get("ai")!.includes("secret") && !Buffer.from(jar.get("ai")!, "base64url").includes("secret"));
  const me = await call("GET", "/api/me");
  assert.equal(me.json.ai.model, "claude-opus-5-6");
  assert.ok(!me.text.includes("sk-ant"));
  await wish();
  assert.deepEqual(used, [{ ...choice, model: "claude-opus-5-6" }]);
  jar.set("ai", jar.get("ai")!.replace(/^../, "xx"));
  assert.equal((await call("GET", "/api/me")).json.ai, null);
});

test("the host's AI is for those with the code", async () => {
  const { call } = await start(good, { accessCode: "open sesame" });
  assert.equal((await call("POST", "/api/wishes", { text: "a wish" })).status, 402);
  assert.equal((await call("POST", "/api/code", { code: "nope" })).status, 403);
  assert.equal((await call("POST", "/api/code", { code: "open sesame" })).status, 200);
  assert.equal((await call("POST", "/api/wishes", { text: "a wish" })).status, 200);
});

test("wishes are counted by visitor and in all", async () => {
  const { app, call, visitor } = await start(good, { perVisitor: 1, perDay: 2 });
  assert.equal((await call("POST", "/api/wishes", { text: "a wish" })).status, 200);
  await app.wishes.settled();
  assert.match((await call("POST", "/api/wishes", { text: "a wish" })).json.error, /your 1 wishes/);
  // The same address with its cookies thrown away
  const again = visitor();
  await again.call("GET", "/api/me");
  assert.equal((await again.call("POST", "/api/wishes", { text: "a wish" })).status, 429);
});

test("what a restart cut off is told, and its machines are let go of", async () => {
  const { app, see, wish } = await start();
  const id = await wish();
  app.db.setWish(id, { status: "granting" });
  await app.wishes.recover();
  assert.match((await see(id)).error, /restarted/);

  const other = await wish();
  app.db.setVariant((await see(other)).variants[0].id, { status: "building" });
  await app.wishes.recover();
  assert.deepEqual((await see(other)).variants.map((one: any) => one.status), ["failed", "ready", "ready"]);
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
  const machines = sandbar({ url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/gateway/custom_api/c1`, template: "three-wishes" });

  assert.equal(await machines.create(), "one");
  assert.deepEqual(JSON.parse(seen[0].body), { templateID: "three-wishes", timeout: 600, autoPause: true, autoResume: { enabled: true }, allow_internet_access: false, metadata: { app: "three-wishes" } });
  assert.equal(seen[0].headers["x-api-key"], undefined);
  assert.equal((await machines.request("one", "GET", "/api/data")).body, '{"here":"/v1/gateway/custom_api/c1/api/data"}');
  assert.equal(seen[1].headers["e2b-sandbox-port"], "8000");
  await assert.rejects(machines.request("gone", "GET", "/"), { constructor: (await import("../src/machines.ts")).MachineGone });
  // A fork that started beside one that did not is not left behind.
  await assert.rejects(machines.fork("one", 2), /1 of 2/);
  assert.equal(seen.at(-1)!.method + seen.at(-1)!.url.split("/c1")[1], "DELETE/sandboxes/a");
  await machines.remove("gone");
});
