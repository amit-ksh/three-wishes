import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type http from "node:http";
import { fileURLToPath } from "node:url";
import { AiProblem, connect, models, PROVIDERS, type Ai, type AiChoice } from "./ai.ts";
import type { Config } from "./config.ts";
import { openDb, type Wish } from "./db.ts";
import { createServer, HttpError, type Ctx } from "./http.ts";
import { MachineGone, type Machines } from "./machines.ts";
import { createWishes } from "./wishes.ts";

const MONTH = 30 * 86_400;

/** What is shown of a small app gets a page's rights and nobody's identity: no cookies, no other address. */
const appPolicy = (origin: string, id: string) =>
  [
    "sandbox allow-scripts allow-forms allow-modals allow-downloads",
    "default-src 'none'",
    "script-src 'unsafe-inline'",
    "style-src 'unsafe-inline'",
    "img-src data: blob:",
    "media-src data: blob:",
    "font-src data:",
    `connect-src ${origin}/a/${id}/api/data`,
    "form-action 'none'",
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
  const wishes = createWishes(db, machines, config, parts.awake);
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

  function mine(ctx: Ctx): Wish {
    const wish = db.wish(ctx.params[0]);
    if (!wish || wish.owner !== owner(ctx)) throw new HttpError(404, "This wish is not here");
    return wish;
  }
  const whoPays = (ctx: Ctx) => [`visitor:${owner(ctx)}`, `ip:${hashed(ctx.ip + config.secret)}`];

  add("GET", /^\/api\/me$/, (ctx) => {
    const me = owner(ctx, true)!;
    const own = ownAi(ctx);
    return {
      ai: own ? { provider: own.provider, name: PROVIDERS[own.provider]?.name, model: own.model } : null,
      host: mayUseHost(ctx),
      code: Boolean(config.hostAi && config.accessCode) && !mayUseHost(ctx),
      real: machines.real,
      providers: Object.entries(PROVIDERS).map(([id, { name, keys }]) => ({ id, name, keys: keys ?? null })),
      wishes: db.wishesOf(me).map(({ id, title, emoji, text, status }) => ({ id, title, emoji, text, status })),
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

  add("POST", /^\/api\/wishes$/, async (ctx) => {
    const wish = text((await ctx.body()).text, "your wish", 1_500, 3);
    const me = owner(ctx);
    if (!me) throw new HttpError(401, "Allow cookies for this site, and load the page again");
    return { id: wishes.make(me, whoPays(ctx), wish, ai(ctx)) };
  });
  const one = "/api/wishes/([\\w-]+)";
  add("GET", new RegExp(`^${one}$`), (ctx) => wishes.view(mine(ctx)));
  add("DELETE", new RegExp(`^${one}$`), (ctx) => wishes.remove(mine(ctx)));
  add("POST", new RegExp(`^${one}/pick$`), async (ctx) => wishes.pick(mine(ctx), String((await ctx.body()).variant)));
  add("POST", new RegExp(`^${one}/undo$`), (ctx) => wishes.undo(mine(ctx)));
  add("POST", new RegExp(`^${one}/change$`), async (ctx) => {
    const asked = text((await ctx.body()).text, "what to change", 1_500, 3);
    return wishes.change(mine(ctx), whoPays(ctx), asked, ai(ctx));
  });
  add("POST", new RegExp(`^${one}/broken$`), async (ctx) => {
    const { variant, message } = await ctx.body();
    return { fixing: wishes.broken(mine(ctx), String(variant), text(message, "a message", 500), ai(ctx)) };
  });

  // The small apps. Whoever has an app's address can use it, as with a shared document.

  async function app(ctx: Ctx, path: string, body?: string) {
    const [id] = ctx.params;
    ctx.res.setHeader("content-security-policy", appPolicy(config.publicUrl, id));
    const variant = db.variant(id);
    if (!variant?.html || variant.status === "failed") throw new HttpError(404, "This app is not here");
    try {
      const answer = await machines.request(variant.machine, ctx.req.method!, path, body);
      // Its page has no origin, so to a browser even its own address is another's.
      ctx.res.writeHead(answer.status, { "content-type": answer.type, "cache-control": "no-store", "access-control-allow-origin": "*" }).end(answer.body);
    } catch (error) {
      if (error instanceof MachineGone) throw new HttpError(410, "The machine this app ran on is gone");
      throw error;
    }
  }
  const at = "^/a/([\\w-]{24})/";
  add("GET", new RegExp(`${at}$`), (ctx) => app(ctx, "/"));
  add("GET", new RegExp(`${at}api/data$`), (ctx) => app(ctx, "/api/data"));
  add("PUT", new RegExp(`${at}api/data$`), async (ctx) => app(ctx, "/api/data", await ctx.text()), true);
  add("OPTIONS", new RegExp(`${at}api/data$`), (ctx) => void ctx.res.writeHead(204, { "access-control-allow-origin": "*", "access-control-allow-methods": "GET, PUT", "access-control-allow-headers": "content-type", "access-control-max-age": "600" }).end(), true);

  return { server, db, wishes };
}
