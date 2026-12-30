import http from "node:http";
import { readFile } from "node:fs/promises";
import path from "node:path";

export class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export interface Ctx {
  req: http.IncomingMessage;
  res: http.ServerResponse;
  params: string[];
  ip: string;
  path: string;
  bytes: () => Promise<Buffer>;
  body: () => Promise<Record<string, unknown>>;
}

interface Route {
  method: string;
  pattern: RegExp;
  handler: (ctx: Ctx) => unknown;
  /** For what the agent made, whose pages have no origin of their own */
  foreign: boolean;
}

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml", ".jpg": "image/jpeg", ".png": "image/png", ".woff2": "font/woff2", ".txt": "text/plain; charset=utf-8",
};

// The video on the first page is YouTube's, and comes when somebody presses play.
const CSP = "default-src 'self'; img-src 'self' data: blob:; frame-src 'self' https://www.youtube-nocookie.com; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'";

export function createServer(publicDir: string, publicUrl: string, local: boolean) {
  const routes: Route[] = [];

  async function file(pathname: string, res: http.ServerResponse): Promise<boolean> {
    const name = pathname === "/" ? "index.html" : pathname === "/app" ? "app.html" : pathname.slice(1);
    // No part may start with a dot, which rules out "..".
    const type = TYPES[path.extname(name)];
    if (!type || !/^([\w-][\w.-]*\/)*[\w-][\w.-]*$/.test(name)) return false;
    const content = await readFile(path.join(publicDir, name)).catch(() => undefined);
    if (!content) return false;
    res.writeHead(200, { "content-type": type, "cache-control": name.endsWith(".woff2") ? "public, max-age=604800" : "no-cache" }).end(content);
    return true;
  }

  async function handle(req: http.IncomingMessage, res: http.ServerResponse) {
    const url = new URL(req.url ?? "/", "http://here");
    // On a person's own machine, a name that points here is somebody else's page trying its luck (DNS rebinding).
    if (local && !/^(localhost|127\.0\.0\.1)(:\d+)?$/.test(req.headers.host ?? "")) throw new HttpError(421, "Unknown host");
    for (const route of routes) {
      const match = (route.method === req.method || route.method === "*") && route.pattern.exec(url.pathname);
      if (!match) continue;
      if (req.method !== "GET" && !route.foreign) {
        // Another site can send neither without asking first, and is refused then.
        if (!req.headers["content-type"]?.startsWith("application/json")) throw new HttpError(415, "Send JSON");
        const origin = req.headers.origin;
        if (origin && origin !== publicUrl && !(local && /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin))) throw new HttpError(403, "Refused");
      }
      const bytes = async () => {
        const chunks: Buffer[] = [];
        let size = 0;
        for await (const chunk of req) {
          size += chunk.length;
          if (size > 14_000_000) throw new HttpError(413, "This is too large. 10 MB is the most");
          chunks.push(chunk);
        }
        return Buffer.concat(chunks);
      };
      const answer = await route.handler({
        req,
        res,
        params: match.slice(1),
        ip: String(req.headers["fly-client-ip"] ?? req.socket.remoteAddress ?? ""),
        path: url.pathname + url.search,
        bytes,
        body: async () => {
          try {
            const value = JSON.parse((await bytes()).toString("utf8") || "{}");
            if (value && typeof value === "object") return value;
          } catch (error) {
            if (error instanceof HttpError) throw error;
          }
          throw new HttpError(400, "That is not JSON");
        },
      });
      if (!res.headersSent) res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" }).end(JSON.stringify(answer ?? { ok: true }));
      return;
    }
    // Box and WorkOS send people back to the first page. What they bring along is for the workspace.
    if (req.method === "GET" && url.pathname === "/" && url.searchParams.has("state")) return void res.writeHead(302, { location: `/app${url.search}`, "cache-control": "no-store" }).end();
    if (req.method === "GET" && (await file(url.pathname, res))) return;
    throw new HttpError(404, "Not found");
  }

  const server = http.createServer((req, res) => {
    res.setHeader("x-content-type-options", "nosniff");
    res.setHeader("referrer-policy", "no-referrer");
    res.setHeader("content-security-policy", CSP);
    if (publicUrl.startsWith("https:")) res.setHeader("strict-transport-security", "max-age=31536000");
    handle(req, res).catch((error) => {
      const status = error instanceof HttpError ? error.status : 500;
      if (status === 500) console.error(error);
      if (res.headersSent) return res.end();
      res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
      res.end(JSON.stringify({ error: status === 500 ? "Something went wrong on our side" : error.message }));
    });
  });
  const add = (method: string, pattern: RegExp, handler: Route["handler"], foreign = false) => void routes.push({ method, pattern, handler, foreign });
  return { server, add };
}
