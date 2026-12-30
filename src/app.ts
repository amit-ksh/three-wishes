import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type http from "node:http";
import { fileURLToPath } from "node:url";
import { AiProblem, connect, models, PROVIDERS, type Ai, type AiChoice } from "./ai.ts";
import { createBox, type BoxItem } from "./box.ts";
import type { Config } from "./config.ts";
import { openDb, type Task } from "./db.ts";
import { createServer, HttpError, type Ctx } from "./http.ts";
import { MachineGone, type Machines } from "./machines.ts";
import { createMemory, type Memory } from "./memory.ts";
import { createSeal } from "./seal.ts";
import { createTasks, type Message } from "./tasks.ts";
import { createVoice } from "./voice.ts";

const MONTH = 30 * 86_400;

/** What an agent made gets a page's rights and nobody's identity: no cookies, no storage, no address but its own. */
const madePolicy = (at: string) =>
  [
    "sandbox allow-scripts allow-forms allow-modals allow-downloads allow-popups allow-popups-to-escape-sandbox",
    "default-src 'none'",
    `script-src 'unsafe-inline' 'unsafe-eval' blob: ${at}`,
    `style-src 'unsafe-inline' ${at}`,
    `img-src data: blob: ${at}`,
    `media-src data: blob: ${at}`,
    `font-src data: ${at}`,
    `worker-src blob: ${at}`,
    `connect-src data: blob: ${at}`,
    `form-action ${at}`,
    "base-uri 'none'",
    "frame-ancestors 'self'",
  ].join("; ");

export interface Parts {
  machines: Machines;
  connect?: typeof connect;
  models?: typeof models;
  awake?: () => void;
  memory?: Memory;
  /** For Box, Deepgram and WorkOS */
  fetch?: typeof fetch;
}

/** A person who signed in */
interface Person {
  id: string;
  name: string;
  session?: string;
  at: number;
}

export function createApp(config: Config, parts: Parts) {
  const { machines } = parts;
  const db = openDb(config.dataDir);
  const { seal, unseal } = createSeal(config.secret);
  const fetchImpl = parts.fetch ?? fetch;
  const memory = parts.memory ?? (config.pinecone && createMemory(config.pinecone, fetchImpl));
  const tasks = createTasks(db, machines, config, parts.awake, memory);
  const back = `${config.publicUrl}/`;
  const box = config.box && createBox(config.box, back, db, { seal, unseal }, fetchImpl);
  const voice = config.deepgram && createVoice(config.deepgram, fetchImpl);
  const { server, add } = createServer(fileURLToPath(new URL("../public", import.meta.url)), config.publicUrl, config.local);
  const secure = config.publicUrl.startsWith("https:");

  // Who is asking, and with which AI. A key is kept in the visitor's own browser, sealed, where no script reads it.

  const cookie = (req: http.IncomingMessage, name: string) =>
    req.headers.cookie?.split(";").map((part) => part.trim().split("=")).find(([key]) => key === name)?.[1];

  function setCookie(res: http.ServerResponse, name: string, value: string, age = MONTH) {
    const before = (res.getHeader("set-cookie") as string[] | undefined) ?? [];
    res.setHeader("set-cookie", [...before, `${name}=${value}; Path=/api; HttpOnly; SameSite=Strict; Max-Age=${age}${secure ? "; Secure" : ""}`]);
  }

  const hashed = (text: string) => createHash("sha256").update(text).digest("hex");
  const same = (one: string, other: string) => timingSafeEqual(Buffer.from(hashed(one)), Buffer.from(hashed(other)));
  const passOf = (code: string) => createHmac("sha256", config.secret).update(`code:${code}`).digest("base64url");

  function person(ctx: Ctx): Person | undefined {
    const found = config.workos && unseal<Person>(cookie(ctx.req, "person"));
    return found && found.at > Date.now() - MONTH * 1000 ? found : undefined;
  }

  /** Whose tasks these are: a person's, or without sign-in a browser's */
  function owner(ctx: Ctx, make = false): string | undefined {
    const signedIn = person(ctx);
    return signedIn ? hashed(`person:${signedIn.id}`) : browser(ctx, make);
  }
  function browser(ctx: Ctx, make = false): string | undefined {
    let me = cookie(ctx.req, "me");
    if (!me || me.length < 30) {
      if (!make) return;
      me = randomBytes(32).toString("base64url");
      setCookie(ctx.res, "me", me, 12 * MONTH);
    }
    return hashed(me);
  }

  const ownAi = (ctx: Ctx) => unseal<AiChoice>(cookie(ctx.req, "ai"));
  const mayUseHost = (ctx: Ctx) => Boolean(config.hostAi) && (!config.accessCode || same(cookie(ctx.req, "pass") ?? "", passOf(config.accessCode)));

  function ai(ctx: Ctx): Ai {
    const choice = ownAi(ctx) ?? (mayUseHost(ctx) ? config.hostAi : undefined);
    if (!choice) throw new HttpError(402, "Connect an AI first");
    return (parts.connect ?? connect)(choice, config.local);
  }

  const tries = new Map<string, number[]>();
  function slow(what: string, most: number, ctx: Ctx) {
    const name = `${what}:${ctx.ip}`;
    const recent = (tries.get(name) ?? []).filter((at) => at > Date.now() - 600_000);
    if (recent.length >= most) throw new HttpError(429, "Too many tries. Wait ten minutes");
    if (tries.size > 10_000) tries.clear();
    tries.set(name, [...recent, Date.now()]);
  }

  const text = (value: unknown, what: string, most: number, least = 1): string => {
    const found = typeof value === "string" ? value.trim() : "";
    if (found.length < least) throw new HttpError(400, `Write ${what}`);
    if (found.length > most) throw new HttpError(400, `Keep ${what} under ${most} characters`);
    return found;
  };

  function mine(ctx: Ctx): Task {
    const task = db.task(ctx.params[0]);
    if (!task || task.owner !== owner(ctx)) throw new HttpError(404, "This task is not here");
    return task;
  }
  const whoPays = (ctx: Ctx) => [`visitor:${owner(ctx)}`, `ip:${hashed(ctx.ip + config.secret)}`];

  /** On a server that others reach, nobody gets a machine without the code. */
  function letIn(ctx: Ctx) {
    withCode(ctx);
    if (config.workos && !person(ctx)) throw new HttpError(401, "Sign in first");
  }
  function withCode(ctx: Ctx) {
    if (config.accessCode && !same(cookie(ctx.req, "pass") ?? "", passOf(config.accessCode))) throw new HttpError(403, "Enter the access code first");
  }

  add("GET", /^\/api\/me$/, (ctx) => {
    const me = owner(ctx, true)!;
    const own = ownAi(ctx);
    return {
      ai: own ? { provider: own.provider, name: PROVIDERS[own.provider]?.name, model: own.model } : null,
      host: mayUseHost(ctx),
      code: Boolean(config.accessCode) && !same(cookie(ctx.req, "pass") ?? "", passOf(config.accessCode!)),
      signIn: Boolean(config.workos) && !person(ctx),
      person: person(ctx)?.name ?? null,
      box: box ? { name: box.name(me) ?? null } : null,
      voice: Boolean(voice),
      memory: Boolean(memory),
      real: machines.real,
      providers: Object.entries(PROVIDERS).map(([id, { name, keys }]) => ({ id, name, keys: keys ?? null })),
      tasks: db.tasksOf(me).map(({ id, title, status }) => ({ id, title, status })),
    };
  });

  /** Without a model: tries the key and answers what it can use. With one: remembers both. */
  add("POST", /^\/api\/ai$/, async (ctx) => {
    slow("ai", 30, ctx);
    const asked = await ctx.body();
    const provider = String(asked.provider);
    if (!Object.hasOwn(PROVIDERS, provider)) throw new HttpError(400, "Choose a provider");
    const choice = {
      provider,
      key: provider === "custom" && !asked.key ? undefined : text(asked.key, "the key", 600, 8),
      baseUrl: provider === "custom" ? text(asked.baseUrl, "the address", 300) : undefined,
    };
    if (choice.key && !/^[\x21-\x7e]+$/.test(choice.key)) throw new HttpError(400, "A key has no spaces or special letters. Copy it once more");
    if (!asked.model) {
      const found = await (parts.models ?? models)(choice, config.local).catch((error) => {
        throw error instanceof AiProblem ? new HttpError(400, error.message) : error;
      });
      return { models: found.slice(0, 1_000), suggested: found.includes("claude-opus-5-6") ? "claude-opus-5-6" : null };
    }
    setCookie(ctx.res, "ai", seal({ ...choice, model: text(asked.model, "the model", 200) }));
  });
  add("DELETE", /^\/api\/ai$/, (ctx) => setCookie(ctx.res, "ai", "", 0));

  add("POST", /^\/api\/code$/, async (ctx) => {
    slow("code", 10, ctx);
    const { code } = await ctx.body();
    if (!config.accessCode || !same(String(code ?? "").trim(), config.accessCode)) throw new HttpError(403, "This code is not right");
    setCookie(ctx.res, "pass", passOf(config.accessCode));
  });

  // Signing in, and connecting a Box. Both send the person away and back to the first page with a code, which the page
  // then hands in. It counts in the browser that began it alone, so nobody is signed in to what is somebody else's.

  interface Away {
    to: "box" | "person";
    browser?: string;
    at: number;
    /** Shows WorkOS that whoever hands in the code is who asked for it, in place of a secret (PKCE). Sealed on its way */
    proof: string;
  }
  const away = (ctx: Ctx, to: Away["to"], proof = "") => seal({ to, browser: browser(ctx), at: Date.now(), proof } satisfies Away);

  add("POST", /^\/api\/person\/start$/, (ctx) => {
    withCode(ctx);
    if (!config.workos) throw new HttpError(404, "There is no sign-in here");
    const proof = randomBytes(32).toString("base64url");
    const challenge = createHash("sha256").update(proof).digest("base64url");
    return { url: `https://api.workos.com/user_management/authorize?${new URLSearchParams({ response_type: "code", client_id: config.workos.id, redirect_uri: back, provider: "authkit", state: away(ctx, "person", proof), code_challenge: challenge, code_challenge_method: "S256" })}` };
  });
  add("DELETE", /^\/api\/person$/, async (ctx) => {
    const session = person(ctx)?.session;
    setCookie(ctx.res, "person", "", 0);
    // Without this, WorkOS still knows the browser and signs straight back in.
    if (config.workos?.trusted && session) {
      const { url, key } = config.workos;
      await fetchImpl(`${url}/user_management/sessions/revoke`, { method: "POST", headers: { ...(key ? { authorization: `Bearer ${key}` } : {}), "content-type": "application/json" }, body: JSON.stringify({ session_id: session }), signal: AbortSignal.timeout(20_000) }).catch((error) => console.error(`WorkOS: ${error}`));
    }
  });

  add("POST", /^\/api\/box\/start$/, (ctx) => {
    letIn(ctx);
    if (!box) throw new HttpError(404, "Box is not set up here");
    return { url: box.signIn(away(ctx, "box")) };
  });
  add("DELETE", /^\/api\/box$/, (ctx) => box?.forget(owner(ctx) ?? ""));
  add("GET", /^\/api\/box\/(\d{1,20})$/, (ctx) => {
    letIn(ctx);
    if (!box) throw new HttpError(404, "Box is not set up here");
    return box.look(owner(ctx) ?? "", ctx.params[0]);
  });

  async function signIn(ctx: Ctx, code: string, proof: string) {
    const answer = await fetchImpl("https://api.workos.com/user_management/authenticate", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ client_id: config.workos!.id, grant_type: "authorization_code", code, code_verifier: proof }),
      signal: AbortSignal.timeout(20_000),
    });
    const got = (await answer.json().catch(() => ({}))) as { user?: { id: string; email: string; first_name?: string }; access_token?: string; error?: string };
    if (!answer.ok || !got.user) {
      console.error(`WorkOS: ${answer.status} ${got.error}`);
      throw new HttpError(502, "The sign-in did not work. Try again");
    }
    let session: string | undefined;
    try {
      // The token came straight from WorkOS, so it is only read.
      session = JSON.parse(Buffer.from(got.access_token!.split(".")[1], "base64url").toString("utf8")).sid;
    } catch {
      // Signing out ends it here alone then.
    }
    const one: Person = { id: got.user.id, name: (got.user.first_name || got.user.email).slice(0, 80), session, at: Date.now() };
    const before = browser(ctx);
    if (before) tasks.move(before, hashed(`person:${one.id}`));
    setCookie(ctx.res, "person", seal(one));
  }

  add("POST", /^\/api\/back$/, async (ctx) => {
    slow("back", 30, ctx);
    const asked = await ctx.body();
    const state = unseal<Away>(String(asked.state ?? ""));
    if (!state?.browser || state.browser !== browser(ctx) || state.at < Date.now() - 900_000) throw new HttpError(400, "This took too long, or began in another browser. Try again");
    const code = text(asked.code, "the code", 2_000);
    if (state.to === "person" && config.workos) {
      withCode(ctx);
      await signIn(ctx, code, state.proof);
    } else if (state.to === "box" && box) {
      letIn(ctx);
      await box.connect(owner(ctx)!, code);
    }
    return { to: state.to };
  });

  // Speech

  /** Counted in MB, all together: an hour of talk is about 10 */
  async function hear(audio: Buffer, type: string, speakers: boolean) {
    const cost = Math.ceil(audio.length / 1e6);
    if (db.spentSince(Date.now() - 86_400_000, "voice") + cost > config.voicePerDay) throw new HttpError(429, "Today's speech is used up for everybody. Type, or come back tomorrow");
    for (let count = 0; count < cost; count++) db.spend("voice");
    return voice!(audio, type, speakers);
  }
  const SOUNDS: Record<string, string> = { mp3: "audio/mpeg", m4a: "audio/mp4", mp4: "video/mp4", wav: "audio/wav", webm: "video/webm", ogg: "audio/ogg", opus: "audio/ogg", flac: "audio/flac", aac: "audio/aac" };
  const hearFile = (content: Buffer, name: string) => {
    const type = SOUNDS[name.split(".").at(-1)!.toLowerCase()];
    if (!type) throw new HttpError(400, `Only these are heard: ${Object.keys(SOUNDS).join(", ")}`);
    return hear(content, type, true);
  };

  add("POST", /^\/api\/listen$/, async (ctx) => {
    letIn(ctx);
    if (!voice) throw new HttpError(404, "Speech is not set up here");
    slow("listen", 40, ctx);
    const asked = await ctx.body();
    const audio = Buffer.from(String(asked.base64 ?? ""), "base64");
    if (!audio.length || audio.length > 4_000_000) throw new HttpError(400, "Speak for up to two minutes");
    return { text: await hear(audio, /^audio\/[\w.+-]+/.exec(String(asked.type))?.[0] ?? "audio/webm", false) };
  });

  add("POST", /^\/api\/find$/, async (ctx) => {
    slow("find", 60, ctx);
    if (!memory) throw new HttpError(404, "Search is not set up here");
    return { tasks: await tasks.find(owner(ctx) ?? "", text((await ctx.body()).about, "what the task was about", 500)) };
  });

  async function message(ctx: Ctx): Promise<Message> {
    const asked = await ctx.body();
    const files = (Array.isArray(asked.files) ? asked.files : []).slice(0, 10).map((file) => ({ name: String(file?.name ?? "file"), content: Buffer.from(String(file?.base64 ?? ""), "base64") }));
    const me = owner(ctx) ?? "";
    const picked = (Array.isArray(asked.box) ? asked.box : []).slice(0, 40).flatMap((one): BoxItem[] =>
      /^\d{1,20}$/.test(one?.id) && one.id !== "0" && ["file", "folder"].includes(one?.type) ? [{ type: one.type, id: one.id, name: String(one.name ?? "").slice(0, 255) }] : [],
    );
    return {
      text: text(asked.text, "what you want done", 20_000, 2),
      files,
      three: asked.three === true,
      hear: voice && hearFile,
      ...(box?.name(me) !== undefined ? { picked: picked.length ? () => box.copies(me, picked) : undefined, save: (task, name, content) => box.save(me, task, name, content) } : {}),
    };
  }

  add("POST", /^\/api\/tasks$/, async (ctx) => {
    letIn(ctx);
    const said = await message(ctx);
    const me = owner(ctx);
    if (!me) throw new HttpError(401, "Allow cookies for this site, and load the page again");
    return { id: tasks.make(me, whoPays(ctx), said, ai(ctx)) };
  });
  const one = "/api/tasks/([\\w-]+)";
  add("GET", new RegExp(`^${one}$`), (ctx) => {
    const task = mine(ctx);
    const revision = tasks.revision(task);
    if (new URL(ctx.path, "http://here").searchParams.get("seen") === String(revision)) return { same: true, working: tasks.view(task).working };
    return { revision, ...tasks.view(task) };
  });
  add("DELETE", new RegExp(`^${one}$`), (ctx) => tasks.remove(mine(ctx)));
  add("POST", new RegExp(`^${one}/say$`), async (ctx) => {
    letIn(ctx);
    const said = await message(ctx);
    tasks.say(mine(ctx), whoPays(ctx), said, ai(ctx));
  });
  add("POST", new RegExp(`^${one}/stop$`), async (ctx) => {
    const { lane } = await ctx.body();
    tasks.stop(mine(ctx), lane ? String(lane) : undefined);
  });
  add("POST", new RegExp(`^${one}/keep$`), async (ctx) => tasks.keep(mine(ctx), String((await ctx.body()).lane)));
  add("POST", new RegExp(`^${one}/back$`), async (ctx) => tasks.back(mine(ctx), String((await ctx.body()).to)));

  const laneOf = (ctx: Ctx) => {
    const task = mine(ctx);
    const lane = db.lane(ctx.params[1]);
    if (lane?.task !== task.id) throw new HttpError(404, "This is not here");
    return lane;
  };
  add("GET", new RegExp(`^${one}/files/([\\w-]+)$`), async (ctx) => gone(() => tasks.files(laneOf(ctx))));
  add("GET", new RegExp(`^${one}/file/([\\w-]+)$`), async (ctx) => {
    const path = new URL(ctx.path, "http://here").searchParams.get("path") ?? "";
    const answer = await gone(() => tasks.file(laneOf(ctx), path));
    if (answer.status !== 200) throw new HttpError(404, "This file is not there");
    const name = path.split("/").at(-1)!.replace(/[^\w. -]/g, "_");
    // Handed over and never opened here: it would run with this site's rights.
    ctx.res.writeHead(200, { "content-type": "application/octet-stream", "content-disposition": `attachment; filename="${name}"`, "cache-control": "no-store" }).end(answer.body);
  });

  add("POST", new RegExp(`^${one}/box/([\\w-]+)$`), async (ctx) => {
    letIn(ctx);
    const task = mine(ctx);
    const lane = laneOf(ctx);
    if (!box) throw new HttpError(404, "Box is not set up here");
    const path = String((await ctx.body()).path ?? "");
    const answer = await gone(() => tasks.file(lane, path));
    if (answer.status !== 200) throw new HttpError(404, "This file is not there");
    return { url: await box.save(task.owner, `${task.title} ${task.id.slice(0, 4)}`, path, answer.body) };
  });

  async function gone<T>(job: () => Promise<T>): Promise<T> {
    try {
      return await job();
    } catch (error) {
      if (error instanceof MachineGone) throw new HttpError(410, "The machine of this task is gone");
      throw error;
    }
  }

  // What the agent shows. Whoever has its address can use it, as with a shared document.

  add("*", /^\/a\/([\w-]{24})(\/.*)$/, async (ctx) => {
    const [id, path] = ctx.params;
    const at = `${config.publicUrl}/a/${id}/`;
    ctx.res.setHeader("content-security-policy", madePolicy(at));
    // Its page has no origin, so to a browser even its own address is another's.
    ctx.res.setHeader("access-control-allow-origin", "*");
    if (ctx.req.method === "OPTIONS") {
      ctx.res.writeHead(204, { "access-control-allow-methods": "GET, HEAD, POST, PUT, PATCH, DELETE", "access-control-allow-headers": ctx.req.headers["access-control-request-headers"] ?? "content-type", "access-control-max-age": "600" }).end();
      return;
    }
    let plain = path;
    try {
      plain = decodeURIComponent(path);
    } catch {
      throw new HttpError(400, "This address cannot be read");
    }
    const lane = db.lane(id);
    // The paths that are for the agent alone are open to nobody else, however they are written.
    if (!lane?.shown || plain.includes("-agent-")) throw new HttpError(404, "There is nothing here");
    const body = ["GET", "HEAD"].includes(ctx.req.method!) ? undefined : await ctx.bytes();
    const query = ctx.path.includes("?") ? ctx.path.slice(ctx.path.indexOf("?")) : "";
    const answer = await gone(() => machines.request(lane.machine, ctx.req.method!, path + query, body && { body, type: ctx.req.headers["content-type"] }));
    const to = answer.location && (answer.location.startsWith("/") && !answer.location.startsWith("//") ? at + answer.location.slice(1) : /^[\w.-]+(\/|$)/.test(answer.location) ? answer.location : undefined);
    ctx.res.writeHead(answer.status, { "content-type": answer.type, "cache-control": "no-store", ...(to ? { location: to } : {}) }).end(answer.body);
  }, true);

  return { server, db, tasks };
}
