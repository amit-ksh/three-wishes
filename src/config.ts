const number = (text: string | undefined, or: number) => (text && Number.isFinite(Number(text)) ? Number(text) : or);
const trimmed = (url: string | undefined) => url?.trim().replace(/\/+$/, "") || undefined;

export interface Config {
  host: string;
  port: number;
  /** For the one person at this computer: nobody else reaches it, by a proxy either */
  local: boolean;
  publicUrl: string;
  secret: string;
  dataDir: string;
  sandbar?: { url: string; key?: string; template: string };
  /** The image of a machine, for containers on this computer in place of machines */
  image: string;
  /** The AI the host pays for. Everybody else brings a key. */
  hostAi?: { provider: string; key?: string; baseUrl?: string; model: string; trusted?: boolean };
  accessCode?: string;
  perVisitor: number;
  perDay: number;
  atOnce: number;
  keepAwake: boolean;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const host = env.HOST || "127.0.0.1";
  const port = number(env.PORT, 8080);
  const local = ["127.0.0.1", "localhost"].includes(host) && !/^https:/.test(env.PUBLIC_URL ?? "");
  const publicUrl = trimmed(env.PUBLIC_URL) ?? `http://127.0.0.1:${port}`;
  if (!local && !trimmed(env.PUBLIC_URL)) throw new Error("Set PUBLIC_URL, the address people use");
  if (!local && (env.APP_SECRET ?? "").length < 32) throw new Error("Set APP_SECRET to at least 32 characters");
  const url = trimmed(env.SANDBAR_URL);
  if (!local && !url) throw new Error("Set SANDBAR_URL: containers are for this computer alone");
  const model = env.HOST_AI_MODEL;
  const hostAi = env.HOST_AI_PROVIDER
    ? { provider: env.HOST_AI_PROVIDER, key: env.HOST_AI_KEY || undefined, baseUrl: trimmed(env.HOST_AI_URL), model: model || "claude-opus-5-6", trusted: Boolean(env.HOST_AI_URL) }
    : undefined;
  if (!local && !env.ACCESS_CODE) throw new Error("Set ACCESS_CODE: whoever is let in gets Linux machines with internet access");
  if (!local && hostAi?.provider === "claude-cli") throw new Error("claude-cli is for this machine alone");
  return {
    host,
    port,
    local,
    publicUrl: new URL(publicUrl).origin,
    secret: env.APP_SECRET || "only-for-this-machine-only-for-this-machine",
    dataDir: env.DATA_DIR || "data",
    sandbar: url ? { url, key: env.SANDBAR_API_KEY || undefined, template: env.SANDBAR_TEMPLATE || "three-wishes" } : undefined,
    image: env.MACHINE_IMAGE || "three-wishes-machine",
    hostAi,
    accessCode: env.ACCESS_CODE || undefined,
    perVisitor: number(env.TURNS_PER_VISITOR, 12),
    perDay: number(env.TURNS_PER_DAY, 30),
    atOnce: number(env.TASKS_AT_ONCE, 4),
    keepAwake: env.KEEP_AWAKE === "yes",
  };
}
