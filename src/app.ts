import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type http from "node:http";
import { fileURLToPath } from "node:url";
import { AiProblem, connect, models, PROVIDERS, type Ai, type AiChoice } from "./ai.ts";
import type { Config } from "./config.ts";
import { openDb, type Task } from "./db.ts";
import { createServer, HttpError, type Ctx } from "./http.ts";
import { MachineGone, type Machines } from "./machines.ts";
import { createTasks, type Message } from "./tasks.ts";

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
}

export function createApp(config: Config, parts: Parts) {
  const { machines } = parts;
  const db = openDb(config.dataDir);
  const tasks = createTasks(db, machines, config, parts.awake);
  const { server, add } = createServer(fileURLToPath(new URL("../public", import.meta.url)), config.publicUrl, config.local);
  const secure = config.publicUrl.startsWith("https:");
  const key = createHash("sha256").update(`cookies:${config.secret}`).digest();

  // Who is asking, and with which AI. A key is kept in the visitor's own browser, sealed, where no script reads it.

  const cookie = (req: http.IncomingMessage, name: string) =>
    req.headers.cookie?.split(";").map((part) => part.trim().split("=")).find(([key]) => key === name)?.[1];

  function setCookie(res: http.ServerResponse, name: string, value: string, age = MONTH) {
    const before = (res.getHeader("set-cookie") as string[] | undefined) ?? [];
    res.setHeader("set-cookie", [...before, `${name}=${value}; Path=/api; HttpOnly; SameSite=Strict; Max-Age=${age}${secure ? "; Secure" : ""}`]);
  }

  function seal(value: unknown): string {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", key, iv);
    const sealed = Buffer.concat([cipher.update(JSON.stringify(value), "utf8"), cipher.final()]);
    return Buffer.concat([iv, cipher.getAuthTag(), sealed]).toString("base64url");
  }

  function unseal<T>(text: string | undefined): T | undefined {
    if (!text) return;
    try {
      const all = Buffer.from(text, "base64url");
      const decipher = createDecipheriv("aes-256-gcm", key, all.subarray(0, 12)).setAuthTag(all.subarray(12, 28));
      return JSON.parse(Buffer.concat([decipher.update(all.subarray(28)), decipher.final()]).toString("utf8"));
    } catch {
      return;
    }
  }

  const hashed = (text: string) => createHash("sha256").update(text).digest("hex");
  const same = (one: string, other: string) => timingSafeEqual(Buffer.from(hashed(one)), Buffer.from(hashed(other)));
  const passOf = (code: string) => createHmac("sha256", config.secret).update(`code:${code}`).digest("base64url");

  function owner(ctx: Ctx, make = false): string | undefined {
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
    if (config.accessCode && !same(cookie(ctx.req, "pass") ?? "", passOf(config.accessCode))) throw new HttpError(403, "Enter the access code first");
  }

  add("GET", /^\/api\/me$/, (ctx) => {
    const me = owner(ctx, true)!;
    const own = ownAi(ctx);
    return {
      ai: own ? { provider: own.provider, name: PROVIDERS[own.provider]?.name, model: own.model } : null,
      host: mayUseHost(ctx),
      code: Boolean(config.accessCode) && !same(cookie(ctx.req, "pass") ?? "", passOf(config.accessCode!)),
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

  async function message(ctx: Ctx): Promise<Message> {
    const asked = await ctx.body();
    const files = (Array.isArray(asked.files) ? asked.files : []).slice(0, 10).map((file) => ({ name: String(file?.name ?? "file"), content: Buffer.from(String(file?.base64 ?? ""), "base64") }));
    return { text: text(asked.text, "what you want done", 20_000, 2), files, three: asked.three === true };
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
