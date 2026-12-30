import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { after, test } from "node:test";
import type { TalkWith } from "../src/ai.ts";
import { createApp } from "../src/app.ts";
import { loadConfig, type Config } from "../src/config.ts";
import type { Machines } from "../src/machines.ts";
import type { Memory } from "../src/memory.ts";
import { createMemory } from "../src/memory.ts";

const open: (() => void)[] = [];
after(() => open.forEach((close) => close()));

/** Files in memory, in place of machines */
function pretend() {
  const all = new Map<string, Map<string, Buffer>>();
  let count = 0;
  const start = (files = new Map<string, Buffer>()) => (all.set(`m${++count}`, new Map(files)), `m${count}`);
  const machines: Machines = {
    real: true,
    create: async () => start(),
    fork: async (id, forks) => Array.from({ length: forks }, () => start(all.get(id))),
    sleep: async () => {},
    remove: async (id) => void all.delete(id),
    async request(id, method, path, { body } = {}) {
      const files = all.get(id)!;
      const url = new URL(path, "http://m");
      const name = url.searchParams.get("path") ?? "";
      const answer = (value: unknown, status = 200) => ({ status, type: "application/json", body: Buffer.from(JSON.stringify(value)) });
      if (url.pathname === "/-agent-/files") return answer([...files].map(([path, content]) => ({ path, size: content.length, changed: 1 })));
      if (method === "PUT" && url.pathname === "/-agent-/file") return files.set(name, Buffer.from(body as string)), answer({ ok: true });
      if (url.pathname === "/-agent-/file") return files.has(name) ? { status: 200, type: "x", body: files.get(name)! } : answer({ error: `There is no file ${name}` }, 404);
      return answer({ ok: true });
    },
  };
  return { machines, all };
}

/** Box, Deepgram and WorkOS as far as they are used. A Box has files by id, and folders with what is in them. */
function outside() {
  const files = new Map([["11", { name: "may.csv", content: "a,b", parent: "5" }], ["12", { name: "secret.txt", content: "x", parent: "0" }]]);
  const folders = new Map([["0", { name: "All Files", parent: "" }], ["5", { name: "Invoices", parent: "0" }]]);
  const asked: { method: string; url: URL; auth: string | null; body: any }[] = [];
  let ids = 100;
  let good = "access-1";
  let refresh = "refresh-1";
  const json = (value: unknown, status = 200) => new Response(status === 204 ? null : JSON.stringify(value), { status });
  const put = (name: string, parent: string, content: string) => {
    const there = [...files].find(([, one]) => one.name === name && one.parent === parent);
    if (there) return json({ code: "item_name_in_use", context_info: { conflicts: { id: there[0] } } }, 409);
    files.set(String(++ids), { name, parent, content });
    return json({ entries: [{ id: String(ids) }] }, 201);
  };
  const mails = new Map<string, { id: string; email: string; code: string; expires_at: string }>();
  const state = { files, folders, asked, mails, expire: () => void (good = "none"), refreshes: 0 };
  const fetchImpl = async (at: any, init: RequestInit = {}) => {
    const url = new URL(String(at));
    const body: any = init.body instanceof URLSearchParams ? Object.fromEntries(init.body) : init.body instanceof FormData ? init.body : typeof init.body === "string" ? JSON.parse(init.body) : init.body;
    const method = init.method ?? "GET";
    const auth = new Headers(init.headers).get("authorization");
    asked.push({ method, url, auth, body });
    if (url.hostname === "api.deepgram.com") return json({ results: { channels: [{ alternatives: [{ transcript: `heard ${body.length} ${new Headers(init.headers).get("content-type")}`, paragraphs: { transcript: "Speaker 0: Hello" } }] }] } });
    if (url.pathname === "/user_management/magic_auth") {
      const id = `magic_${++ids}`;
      mails.set(id, { id, email: body.email, code: String(100_000 + ids), expires_at: new Date(Date.now() + 600_000).toISOString() });
      return json(mails.get(id), 201);
    }
    if (url.pathname.startsWith("/user_management/magic_auth/")) return json(mails.get(url.pathname.split("/").at(-1)!) ?? {});
    if (url.pathname === "/oauth2/token") {
      if (body.grant_type === "refresh_token") {
        state.refreshes++;
        if (body.refresh_token !== refresh) return json({ error: "invalid_grant" }, 400);
        [good, refresh] = [`access-${++ids}`, `refresh-${ids}`];
      }
      return json({ access_token: good, refresh_token: refresh, expires_in: 3600 });
    }
    if (url.pathname === "/oauth2/revoke") return json({});
    if (auth !== `Bearer ${good}`) return json({}, 401);
    const [, kind, id, what] = /^\/(?:api\/)?2\.0\/(\w+)(?:\/(\w+))?(?:\/(\w+))?/.exec(url.pathname)!;
    if (kind === "users") return json({ name: "Ann's Box", login: "ann@example.com" });
    if (url.hostname === "upload.box.com") {
      const about = JSON.parse(body.get("attributes"));
      const content = await body.get("file").text();
      if (id === "content") return put(about.name, about.parent.id, content);
      files.get(id)!.content = content;
      return json({ entries: [{ id }] });
    }
    if (kind === "folders" && method === "POST") {
      const there = [...folders].find(([, one]) => one.name === body.name && one.parent === body.parent.id);
      if (there) return json({ code: "item_name_in_use", context_info: { conflicts: [{ id: there[0] }] } }, 409);
      folders.set(String(++ids), { name: body.name, parent: body.parent.id });
      return json({ id: String(ids) }, 201);
    }
    if (kind === "folders" && what === "items") return json({ entries: [...[...folders].filter(([, one]) => one.parent === id).map(([id, one]) => ({ type: "folder", id, name: one.name })), ...[...files].filter(([, one]) => one.parent === id).map(([id, one]) => ({ type: "file", id, name: one.name, size: one.content.length }))] });
    if (kind === "folders") return json({ name: folders.get(id)!.name, path_collection: { entries: id === "0" ? [] : [{ id: "0", name: "All Files" }] } });
    if (!files.has(id)) return json({ code: "not_found" }, 404);
    return what === "content" ? new Response(files.get(id)!.content) : json({ name: files.get(id)!.name, size: files.get(id)!.content.length });
  };
  return Object.assign(state, { fetch: fetchImpl as typeof fetch });
}

type Call = [string, Record<string, unknown>];
async function start(calls: (about: TalkWith) => Call[] = () => [], changes: Partial<Config> = {}, memory?: Memory) {
  const { machines, all } = pretend();
  const out = outside();
  const talks: TalkWith[] = [];
  const heard: { ok: boolean; output: string }[] = [];
  const config: Config = { ...loadConfig({}), dataDir: ":memory:", hostAi: { provider: "test", model: "test" }, perVisitor: 100, perDay: 100, box: { id: "box-id", secret: "box-secret" }, deepgram: { url: "https://api.deepgram.com", key: "dg" }, ...changes };
  const app = createApp(config, {
    machines, memory, fetch: out.fetch,
    connect: () => ({
      ask: async () => JSON.stringify({ ways: ["A", "B", "C"].map((name) => ({ name, idea: name })) }),
      talk: (about) => {
        talks.push(about);
        let step = 0;
        return async (results) => {
          heard.push(...results);
          return step++ ? { text: "Done.", searches: [], calls: [] } : { text: "On it.", searches: [], calls: calls(about).map(([name, input], index) => ({ id: `c${index}`, name, input })) };
        };
      },
    }),
  });
  await new Promise<void>((resolve) => app.server.listen(0, "127.0.0.1", resolve));
  open.push(() => (app.server.closeAllConnections(), app.server.close()));
  const at = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
  const visitor = async () => {
    const jar = new Map<string, string>();
    const call = async (method: string, path: string, body?: unknown) => {
      const answer = await fetch(at + path, { method, redirect: "manual", headers: { ...(method === "GET" ? {} : { "content-type": "application/json" }), cookie: [...jar].map(([name, value]) => `${name}=${value}`).join("; ") }, body: method === "GET" ? undefined : JSON.stringify(body ?? {}) });
      for (const line of answer.headers.getSetCookie()) {
        const [, name, value] = /^(\w+)=([^;]*)/.exec(line)!;
        jar.set(name, value);
      }
      const text = await answer.text();
      return { status: answer.status, headers: answer.headers, text, json: answer.headers.get("content-type")?.includes("json") ? JSON.parse(text) : undefined };
    };
    /** To Box and back, as a person goes */
    const through = async () => {
      const started = await call("POST", "/api/box/start");
      assert.equal(started.status, 200, started.text);
      return call("POST", "/api/back", { code: "good", state: new URL(started.json.url).searchParams.get("state") });
    };
    const signIn = async (email: string) => {
      const sent = await call("POST", "/api/person/code", { email });
      assert.equal(sent.text, '{"ok":true}', "the code is not told to the page");
      return call("POST", "/api/person", { code: [...out.mails.values()].at(-1)!.code });
    };
    await call("GET", "/api/me");
    return { call, jar, through, signIn };
  };
  const one = await visitor();
  const task = async (body: object = {}) => {
    const made = await one.call("POST", "/api/tasks", { text: "Look at my invoices", ...body });
    assert.equal(made.status, 200, made.text);
    await app.tasks.settled();
    return (await one.call("GET", `/api/tasks/${made.json.id}`)).json;
  };
  return { app, all, out, talks, heard, visitor, task, ...one };
}

test("what is picked in Box is copied into the machine, and nothing else", async () => {
  const { call, through, task, out, all, talks } = await start();
  assert.deepEqual((await call("GET", "/api/me")).json.box, { name: null });
  assert.equal((await through()).status, 200);
  assert.deepEqual((await call("GET", "/api/me")).json.box, { name: "Ann's Box" });
  const look = (await call("GET", "/api/box/0")).json;
  assert.deepEqual(look.entries.map((one: any) => one.name), ["Invoices", "secret.txt"]);
  assert.deepEqual((await call("GET", "/api/box/5")).json.path.map((one: any) => one.name), ["Box", "Invoices"]);
  const made = await task({ box: [{ type: "folder", id: "5", name: "../Invoices" }, { type: "file", id: "0/../../users", name: "x" }] });
  assert.deepEqual([...all.values()].map((files) => [...files.keys()]), [["_Invoices/may.csv"]]);
  assert.match(made.lanes[0].log[0].text, /_Invoices\/may\.csv/);
  // Neither the agent nor the machine is told how to get in.
  assert.ok(!JSON.stringify([talks[0].system, talks[0].said, talks[0].tools]).includes("access-1"));
  assert.ok(!out.asked.some((one) => one.url.pathname.includes("/files/12")));
});

test("a file that is gone from Box is told before the agent begins", async () => {
  const { through, task, talks } = await start();
  await through();
  const made = await task({ box: [{ type: "file", id: "77", name: "old" }] });
  assert.equal(made.error, "This is not in Box any more");
  assert.equal(talks.length, 0);
});

test("an agent saves into its own folder in Box alone, and a second time as a new version", async () => {
  const { call, through, task, out, heard, talks } = await start(() => [["write_file", { path: "out/report.md", content: "one" }], ["save_to_box", { path: "out/report.md" }], ["write_file", { path: "out/report.md", content: "two" }], ["save_to_box", { path: "out/report.md" }]]);
  await through();
  const made = await task();
  assert.match(heard[1].output, /https:\/\/app\.box\.com\/file\/\d+/);
  const saved = [...out.files.values()].filter((one) => one.name === "report.md");
  assert.deepEqual(saved.map((one) => one.content), ["two"]);
  const folder = out.folders.get(saved[0].parent)!;
  assert.match(folder.name, /^Look at my invoices \w{4}$/);
  assert.equal(out.folders.get(folder.parent)!.name, "Three Wishes");
  // By hand from the list of files too
  const by = await call("POST", `/api/tasks/${made.id}/box/${made.lanes[0].id}`, { path: "out/report.md" });
  assert.match(by.json.url, /app\.box\.com/);
  await task({ three: true });
  assert.ok(talks.slice(1).every((one) => !one.tools.some((tool) => tool.name === "save_to_box")), "three agents side by side do not save");
});

test("a Box sign-in is kept sealed, renewed once for many requests, and forgotten when it ends", async () => {
  const { app, call, through, out } = await start();
  await through();
  const [row] = app.db.tasksOf("") as unknown as never[];
  assert.equal(row, undefined);
  out.expire();
  // As if an hour had gone by
  const real = Date.now;
  Date.now = () => real() + 3_700_000;
  try {
    const answers = await Promise.all([1, 2, 3].map(() => call("GET", "/api/box/0")));
    assert.deepEqual(answers.map((one) => one.status), [200, 200, 200]);
    assert.equal(out.refreshes, 1);
  } finally {
    Date.now = real;
  }
  assert.equal((await call("DELETE", "/api/box")).status, 200);
  assert.ok(out.asked.some((one) => one.url.pathname === "/oauth2/revoke"));
  assert.equal((await call("GET", "/api/box/0")).status, 409);
});

test("a Box or a sign-in counts only in the browser that began it", async () => {
  const { call, visitor } = await start();
  const state = new URL((await call("POST", "/api/box/start")).json.url).searchParams.get("state");
  const other = await visitor();
  assert.equal((await other.call("POST", "/api/back", { code: "good", state })).status, 400);
  assert.deepEqual((await other.call("GET", "/api/me")).json.box, { name: null });
  assert.equal((await call("POST", "/api/back", { code: "good", state: "made-up" })).status, 400);
  const sent = await call("GET", "/?code=a&state=b");
  assert.deepEqual([sent.status, sent.headers.get("location")], [302, "/app?code=a&state=b"]);
});

test("sign-in comes after the code, by a code in a mail, and brings the tasks along", async () => {
  const { call, jar, signIn, visitor, app, out } = await start(undefined, { workos: { key: "wk", url: "https://api.workos.com" } });
  const { call: locked } = await start(undefined, { accessCode: "sesame", workos: { key: "wk", url: "https://api.workos.com" } });
  assert.equal((await locked("POST", "/api/person/code", { email: "ann@example.com" })).status, 403);
  for (const [method, path] of [["POST", "/api/tasks"], ["POST", "/api/listen"], ["POST", "/api/box/start"], ["GET", "/api/box/0"], ["POST", "/api/back"]]) assert.equal((await call(method, path, { text: "a task" })).status, 401, path);
  // One that was made before there was a sign-in
  app.db.addTask({ id: "early", owner: "x", title: "Early" });
  const { createHash } = await import("node:crypto");
  app.db.move("x", createHash("sha256").update(jar.get("me")!).digest("hex"));
  assert.equal((await signIn("Ann@Example.com")).status, 200);
  assert.equal(out.asked[0].auth, "Bearer wk");
  const me = (await call("GET", "/api/me")).json;
  assert.deepEqual([me.person, me.signIn, me.tasks.map((one: any) => one.id)], ["ann@example.com", false, ["early"]]);
  // On another device
  const other = await visitor();
  assert.equal((await other.call("GET", "/api/tasks/early")).status, 404);
  await other.signIn("ann@example.com");
  assert.equal((await other.call("GET", "/api/tasks/early")).status, 200);
  await other.call("DELETE", "/api/person");
  assert.equal((await other.call("GET", "/api/tasks/early")).status, 404);
  await other.signIn("bob@example.com");
  assert.equal((await other.call("GET", "/api/tasks/early")).status, 404);
});

test("a code from a mail is good once, for a while, in its own browser, and not to be guessed", async () => {
  const { visitor, out } = await start(undefined, { workos: { key: "wk", url: "https://api.workos.com" } });
  const code = () => [...out.mails.values()].at(-1)!.code;
  const one = await visitor();
  assert.equal((await one.call("POST", "/api/person/code", { email: "nobody" })).status, 400);
  await one.call("POST", "/api/person/code", { email: "ann@example.com" });
  const kept = one.jar.get("pending")!;
  assert.ok(!Buffer.from(kept, "base64url").toString("latin1").includes(code()));
  assert.equal((await (await visitor()).call("POST", "/api/person", { code: code() })).status, 410);
  assert.equal((await one.call("POST", "/api/person", { code: ` ${code().slice(0, 3)} ${code().slice(3)}` })).status, 200);
  one.jar.set("pending", kept);
  assert.equal((await one.call("POST", "/api/person", { code: code() })).status, 410);
  await one.call("POST", "/api/person/code", { email: "ann@example.com" });
  const guesses = [];
  for (let guess = 0; guess < 5; guess++) guesses.push((await one.call("POST", "/api/person", { code: "000000" })).status);
  assert.deepEqual(guesses, [400, 400, 400, 400, 400]);
  assert.equal((await one.call("POST", "/api/person", { code: code() })).status, 410);
  await one.call("POST", "/api/person/code", { email: "ann@example.com" });
  [...out.mails.values()].at(-1)!.expires_at = new Date(Date.now() - 1).toISOString();
  assert.equal((await one.call("POST", "/api/person", { code: code() })).status, 410);
});

test("speech is written down, up to a limit for the day", async () => {
  const { call, out, task, heard } = await start(() => [["write_file", { path: "talk.mp3", content: "sound" }], ["transcribe", { path: "talk.mp3" }], ["read_file", { path: "talk.mp3.txt" }], ["transcribe", { path: "notes.doc" }]], { voicePerDay: 2 });
  const said = await call("POST", "/api/listen", { base64: Buffer.from("sound").toString("base64"), type: "audio/webm;codecs=opus" });
  assert.equal(said.json.text, "heard 5 audio/webm");
  assert.equal(out.asked[0].auth, "Token dg");
  await task();
  assert.match(heard[1].output, /Speaker 0: Hello/);
  assert.equal(heard[2].output, "Speaker 0: Hello");
  assert.equal(heard[3].ok, false);
  assert.equal((await call("POST", "/api/listen", { base64: "AAAA", type: "audio/webm" })).status, 429);
});

test("an earlier task is found by its meaning, with its files, and never one of somebody else", async () => {
  const kept = new Map<string, { owner: string; about: string }>();
  // An index that mixes everybody up
  const memory: Memory = { save: async (owner, task, about) => void kept.set(task, { owner, about }), find: async () => [...kept.keys()], forget: async (task) => void kept.delete(task) };
  let calls: Call[] = [["write_file", { path: "report/index.html", content: "of last week" }]];
  const { call, task, heard, visitor, all } = await start(() => calls, {}, memory);
  const first = await task();
  assert.match(kept.get(first.id)!.about, /Look at my invoices[\s\S]*Came out: Done\./);
  const other = await visitor();
  const theirs = (await other.call("POST", "/api/tasks", { text: "somebody else's" })).json.id;
  calls = [["recall", { about: "invoices" }], ["bring_files", { task: first.id }], ["bring_files", { task: theirs }]];
  heard.length = 0;
  await new Promise((resolve) => setTimeout(resolve, 20));
  await task({ text: "Like the report of last week" });
  assert.match(heard[0].output, new RegExp(first.id));
  assert.doesNotMatch(heard[0].output, /somebody else/);
  assert.match(heard[1].output, /earlier\/report\/index\.html/);
  assert.equal(heard[2].output, "There is no such task");
  assert.ok([...all.values()].some((files) => files.get("earlier/report/index.html")?.toString() === "of last week"));
  assert.deepEqual((await call("POST", "/api/find", { about: "invoices" })).json.tasks.map((one: any) => one.id === theirs), [false, false]);
  await call("DELETE", `/api/tasks/${first.id}`);
  assert.equal(kept.has(first.id), false);
});

test("Pinecone is asked with the owner as a filter, and its index is made once", async () => {
  const asked: [string, any][] = [];
  let there = false;
  const memory = createMemory({ url: "https://api.pinecone.io", key: "k", index: "i" }, (async (at: any, init: any) => {
    const url = new URL(at);
    const body = init.body && JSON.parse(init.body);
    asked.push([`${init.method} ${url.host}${url.pathname}`, body]);
    if (url.pathname === "/indexes/i") return new Response(JSON.stringify(there ? { host: "h.pinecone.io", status: { ready: true } } : {}), { status: there ? 200 : 404 });
    if (url.pathname === "/indexes") return (there = true), new Response("{}", { status: 201 });
    return new Response(JSON.stringify({ matches: [{ _id: "t" }] }));
  }) as typeof fetch);
  await memory.save("ann", "t", "x".repeat(5_000));
  assert.deepEqual(await memory.find("ann", "what"), ["t"]);
  assert.deepEqual(asked.map(([what]) => what), ["GET api.pinecone.io/indexes/i", "POST api.pinecone.io/indexes", "GET api.pinecone.io/indexes/i", "POST h.pinecone.io/namespaces/tasks/documents/upsert", "POST h.pinecone.io/namespaces/tasks/documents/search"]);
  assert.equal(asked[3][1].documents[0].about.length, 1_800);
  assert.deepEqual(asked[4][1].filter, { owner: { $eq: "ann" } });
  // Behind a connector the gateway finds the host, and no key is here to send.
  const through: string[] = [];
  const gateway = createMemory({ url: "http://sprite.internal/v1/gateway/pinecone/c1", index: "i", gateway: true }, (async (at: any, init: any) => {
    through.push(at);
    assert.equal(init.headers["api-key"], undefined);
    return new Response(JSON.stringify({ host: "h.pinecone.io", status: { ready: true } }));
  }) as typeof fetch);
  await gateway.forget("t");
  assert.equal(through[1], "http://sprite.internal/v1/gateway/pinecone/c1/indexes/i/namespaces/tasks/documents/delete");
});
