// The one program that is always in a machine. It does what the agent asks (runs commands, reads and writes files),
// and shows people what the agent chose to show: a file, a folder, or a server that runs here.
// It is running in the template already, so a fork wakes with it, and with all it had started.
import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync } from "node:fs";
import { mkdir, readdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { promisify } from "node:util";
import { marked } from "marked";

const WORK = process.env.WORK ?? "/work";
const STATE = process.env.STATE_FILE ?? "/app/state.json";
const PORT = Number(process.env.PORT ?? 8000);
const AGENT = "/-agent-/";
const HEAD = 6_000;
const TAIL = 18_000;
const MOST_FILE = 20_000_000;

mkdirSync(WORK, { recursive: true });
let state = { store: {}, show: null };
try {
  state = { ...state, ...JSON.parse(readFileSync(STATE, "utf8")) };
} catch {
  // The first start.
}
let writing = Promise.resolve();
const keep = () =>
  (writing = writing.catch(() => {}).then(async () => {
    await writeFile(`${STATE}.new`, JSON.stringify(state));
    await rename(`${STATE}.new`, STATE);
  }));

class Refused extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}
const inWork = (name) => {
  const full = path.resolve(WORK, name);
  if (full !== WORK && !full.startsWith(WORK + path.sep)) throw new Refused(400, `Keep to ${WORK}`);
  return full;
};
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Commands. One that takes long goes on, and is asked about again: no request between here and the agent is long.

const jobs = new Map();
const environment = { ...process.env, HOME: process.env.HOME && process.env.HOME !== "/" ? process.env.HOME : WORK, PWD: WORK, CI: "1", TERM: "dumb", NO_COLOR: "1", DEBIAN_FRONTEND: "noninteractive" };
delete environment.PORT;

function run(command, seconds, id = randomUUID()) {
  const job = { id, head: "", tail: "", cut: 0, done: false, code: null, late: false };
  // A group of its own, so that all it started can be ended with it.
  const child = spawn("bash", ["-lc", command], { cwd: WORK, env: environment, detached: true, stdio: ["ignore", "pipe", "pipe"] });
  const hear = (chunk) => {
    let text = chunk.toString("utf8");
    if (job.head.length < HEAD) {
      const fits = HEAD - job.head.length;
      job.head += text.slice(0, fits);
      text = text.slice(fits);
    }
    const all = job.tail + text;
    job.cut += Math.max(0, all.length - TAIL);
    job.tail = all.slice(-TAIL);
  };
  child.stdout.on("data", hear);
  child.stderr.on("data", hear);
  job.kill = () => {
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch {
      // It has ended.
    }
  };
  const timer = setTimeout(() => {
    job.late = true;
    job.kill();
  }, seconds * 1000);
  job.ended = new Promise((resolve) => {
    // "exit" and not "close": a server it left running holds its output open for ever.
    child.on("exit", (code) => setTimeout(() => resolve(code), 60));
    child.on("error", (error) => (hear(error.message), resolve(127)));
  }).then((code) => {
    clearTimeout(timer);
    job.done = true;
    job.code = code;
    setTimeout(() => jobs.delete(id), 600_000).unref();
  });
  jobs.set(id, job);
  return job;
}

async function told(job, ms) {
  await Promise.race([job.ended, wait(ms)]);
  const output = job.head + (job.cut ? `\n… ${job.cut} characters left out …\n` : "") + job.tail;
  return { id: job.id, done: job.done, code: job.code, late: job.late, output };
}

// Files

const SKIP = new Set(["node_modules", ".git", ".cache", ".npm", "__pycache__", ".venv", "venv"]);
async function list(folder = WORK, found = []) {
  for (const entry of (await readdir(folder, { withFileTypes: true }).catch(() => [])).sort((a, b) => a.name.localeCompare(b.name))) {
    if (found.length >= 400) break;
    const full = path.join(folder, entry.name);
    if (entry.isDirectory()) {
      if (!SKIP.has(entry.name) && !entry.name.startsWith(".")) await list(full, found);
    } else if (entry.isFile() && !entry.name.startsWith(".")) {
      const { size, mtimeMs } = await stat(full).catch(() => ({ size: 0, mtimeMs: 0 }));
      found.push({ path: path.relative(WORK, full), size, changed: Math.round(mtimeMs) });
    }
  }
  return found;
}

// What is shown

// Given to every page. `store` keeps a small JSON document, as localStorage is closed to it. Errors go to the page around it.
const HELPER = `<script>(() => {
  const base = /^\\/a\\/[\\w-]+\\//.exec(location.pathname)?.[0] ?? "/";
  const tell = (message) => parent !== window && parent.postMessage({ type: "three-wishes:broken", message: String(message).slice(0, 500) }, "*");
  addEventListener("error", (event) => event.message && tell(event.message));
  addEventListener("unhandledrejection", (event) => tell(event.reason?.message ?? event.reason));
  let last = Promise.resolve();
  window.store ??= {
    async load() {
      const answer = await fetch(base + "~store", { cache: "no-store" });
      if (!answer.ok) throw new Error("The data could not be loaded");
      return answer.json();
    },
    save(value) {
      const body = JSON.stringify(value);
      return (last = last.catch(() => {}).then(async () => {
        const answer = await fetch(base + "~store", { method: "PUT", headers: { "content-type": "application/json" }, body });
        if (!answer.ok) throw new Error("The data could not be saved");
      }));
    },
  };
})()</script>`;
function withHelper(html) {
  const at = /<head[^>]*>/i.exec(html) ?? /<html[^>]*>/i.exec(html) ?? /<!doctype[^>]*>/i.exec(html);
  const index = at ? at.index + at[0].length : 0;
  return html.slice(0, index) + HELPER + html.slice(index);
}

const TYPES = {
  html: "text/html; charset=utf-8", htm: "text/html; charset=utf-8", js: "text/javascript; charset=utf-8", mjs: "text/javascript; charset=utf-8", css: "text/css; charset=utf-8",
  json: "application/json", svg: "image/svg+xml", png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", ico: "image/x-icon",
  pdf: "application/pdf", mp3: "audio/mpeg", wav: "audio/wav", mp4: "video/mp4", webm: "video/webm", woff2: "font/woff2", woff: "font/woff", wasm: "application/wasm",
};
const typeOf = (name) => TYPES[path.extname(name).slice(1).toLowerCase()] ?? "text/plain; charset=utf-8";

const document = (body, title) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${title}</title><style>
body{font:16px/1.6 system-ui,sans-serif;max-width:46rem;margin:0 auto;padding:1.5rem;color:#22203a;background:#fff;overflow-wrap:break-word}
h1,h2,h3{line-height:1.25}h1{font-size:1.8rem}table{border-collapse:collapse;display:block;overflow-x:auto}th,td{border:1px solid #c9c6d8;padding:.4rem .6rem;text-align:left;vertical-align:top}th{background:#f1eff8}
pre{background:#f4f2fa;padding:.8rem;overflow-x:auto;border-radius:8px}code{font-size:.92em}img{max-width:100%}blockquote{margin-left:0;padding-left:1rem;border-left:3px solid #c9c6d8}a{color:#3b34a5}</style></head><body>${body}</body></html>`;

async function file(name) {
  const full = inWork(name);
  const found = await stat(full).catch(() => null);
  if (found?.isDirectory()) return file(path.join(name, "index.html"));
  if (!found) throw new Refused(404, "There is no such file");
  if (found.size > MOST_FILE) throw new Refused(413, "This file is too large to show");
  const content = await readFile(full);
  if (/\.(md|markdown)$/i.test(full)) {
    const html = marked.parse(content.toString("utf8")).replaceAll("<a href=", '<a target="_blank" rel="noreferrer" href=');
    return { type: TYPES.html, body: document(html, path.basename(full)) };
  }
  const type = typeOf(full);
  return { type, body: type === TYPES.html ? withHelper(content.toString("utf8")) : content };
}

/** What is opened by itself. A picture is made to fit, and a PDF is drawn: no browser opens one in a closed frame. */
const poppler = (program, ...rest) => promisify(execFile)(program, rest, { encoding: "buffer", timeout: 30_000, maxBuffer: 40_000_000 });
const sheet = (body, title) => `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${title}</title><style>body{margin:0;min-height:100vh;display:grid;place-items:center;gap:1rem;background:#e9e6f2;font:16px system-ui,sans-serif;padding:1rem;box-sizing:border-box}img{display:block;max-width:100%;height:auto;background:#fff;box-shadow:0 1px 6px #0003}img.one{max-height:calc(100vh - 2rem)}</style></head><body>${body}</body></html>`;
async function opened(name) {
  const base = path.basename(name);
  if (/\.(png|jpe?g|gif|webp|svg)$/i.test(name)) return { type: TYPES.html, body: sheet(`<img class="one" src="${encodeURIComponent(base)}" alt="">`, "Picture") };
  if (!/\.pdf$/i.test(name)) return file(name);
  const { stdout } = await poppler("pdfinfo", inWork(name)).catch(() => {
    throw new Refused(400, "This PDF cannot be read");
  });
  const pages = Number(/^Pages:\s+(\d+)/m.exec(stdout.toString("latin1"))?.[1] ?? 1);
  const most = Math.min(pages, 60);
  const images = Array.from({ length: most }, (_, index) => `<img src="~page-${index + 1}.png" loading="lazy" alt="Page ${index + 1}">`).join("");
  return { type: TYPES.html, body: sheet(`${images}<a href="${encodeURIComponent(base)}" download>${pages > most ? `The first ${most} of ${pages} pages. ` : ""}Download the PDF</a>`, "PDF") };
}

const MINE = new Set(["host", "connection", "accept-encoding", "content-length", "transfer-encoding", "upgrade", "keep-alive"]);
function pass(req, port, url, body) {
  const headers = Object.fromEntries(Object.entries(req.headers).filter(([name]) => !MINE.has(name) && !name.startsWith("e2b-") && name !== "x-api-key"));
  return new Promise((resolve, reject) => {
    const asked = http.request({ host: "127.0.0.1", port, method: req.method, path: url, headers: { ...headers, host: `localhost:${port}`, "content-length": body.length }, timeout: 45_000 }, async (answer) => {
      const chunks = [];
      for await (const chunk of answer) chunks.push(chunk);
      let content = Buffer.concat(chunks);
      const type = answer.headers["content-type"] ?? "application/octet-stream";
      if (type.startsWith("text/html")) content = withHelper(content.toString("utf8"));
      resolve({ status: answer.statusCode, type, body: content, location: answer.headers.location });
    });
    asked.on("timeout", () => asked.destroy(new Error("The server in the machine did not answer")));
    asked.on("error", reject);
    asked.end(body);
  });
}

let starting;
async function shown(req, url, body) {
  if (!state.show) throw new Refused(404, "Nothing is shown yet");
  if (state.show.port) {
    try {
      return await pass(req, state.show.port, url, body);
    } catch (error) {
      if (error.code !== "ECONNREFUSED" || !state.show.start) throw new Refused(502, `The server on port ${state.show.port} does not answer`);
      // The machine was started from its disk, and what ran in it did not come along.
      starting ??= (async () => {
        run(`nohup sh -c ${JSON.stringify(state.show.start).replaceAll("$", "\\$").replaceAll("`", "\\`")} >/tmp/shown.log 2>&1 &`, 60);
        for (let tries = 0; tries < 80; tries++) {
          await wait(250);
          if (await fetch(`http://127.0.0.1:${state.show.port}/`).then(() => true, () => false)) break;
        }
      })().finally(() => (starting = undefined));
      await starting;
      return pass(req, state.show.port, url, body).catch(() => {
        throw new Refused(502, `The server on port ${state.show.port} does not start`);
      });
    }
  }
  if (req.method !== "GET") throw new Refused(405, "Only a server can take this");
  const pathname = decodeURIComponent(new URL(url, "http://here").pathname);
  if (pathname === "/") return opened(state.show.path);
  const page = /^\/~page-(\d{1,2})\.png$/.exec(pathname)?.[1];
  if (page) return { type: TYPES.png, body: (await poppler("pdftoppm", "-png", "-r", "110", "-f", page, "-l", page, inWork(state.show.path))).stdout };
  const from = path.extname(state.show.path) ? path.dirname(state.show.path) : state.show.path;
  return file(path.join(from, pathname));
}

const json = (value, status = 200) => ({ status, type: "application/json", body: JSON.stringify(value) });
async function handle(req, body) {
  const url = new URL(req.url, "http://machine");
  const asked = () => JSON.parse(body.toString("utf8") || "{}");
  if (!url.pathname.startsWith(AGENT)) {
    if (url.pathname !== "/~store") return shown(req, url.pathname + url.search, body);
    if (req.method === "GET") return json(state.store);
    if (req.method !== "PUT" || body.length > 1_000_000) throw new Refused(400, "That cannot be saved");
    state.store = asked();
    await keep();
    return json({ ok: true });
  }
  const [what, id] = url.pathname.slice(AGENT.length).split("/");
  const does = `${req.method} ${what}`;
  if (does === "GET health") return json({ ok: true });
  if (does === "POST run" && !id) {
    // The one who asks names it, and so can end it before the first answer.
    const { command, seconds, id } = asked();
    return json(await told(run(String(command), Math.min(Math.max(1, Number(seconds) || 120), 900), id), 20_000));
  }
  if (what === "run") {
    const job = jobs.get(id);
    if (!job) throw new Refused(404, "This command is not known any more");
    if (req.method === "DELETE") job.kill();
    return json(await told(job, 20_000));
  }
  if (does === "GET files") return json(await list());
  const name = url.searchParams.get("path") ?? "";
  if (does === "GET file") {
    const found = await stat(inWork(name)).catch(() => null);
    if (!found?.isFile()) throw new Refused(404, `There is no file ${name}`);
    if (found.size > MOST_FILE) throw new Refused(413, `${name} is too large (${found.size} bytes)`);
    return { type: typeOf(name), body: await readFile(inWork(name)) };
  }
  if (does === "PUT file") {
    const full = inWork(name);
    await mkdir(path.dirname(full), { recursive: true });
    await writeFile(full, body);
    return json({ ok: true });
  }
  if (does === "PUT show") {
    const { path: shownPath, port, start } = asked();
    if (port) state.show = { port: Number(port), start: start ? String(start) : undefined };
    else {
      const name = path.relative(WORK, inWork(String(shownPath)));
      // Looked at now, so that the agent hears of a mistake and not the person.
      await opened(name);
      state.show = { path: name || "." };
    }
    await keep();
    return json({ ok: true });
  }
  throw new Refused(404, "Not found");
}

http
  .createServer(async (req, res) => {
    let answer;
    try {
      const chunks = [];
      let size = 0;
      for await (const chunk of req) {
        size += chunk.length;
        if (size > MOST_FILE) throw new Refused(413, "Too large");
        chunks.push(chunk);
      }
      answer = await handle(req, Buffer.concat(chunks));
    } catch (error) {
      if (!(error instanceof Refused) && !(error instanceof SyntaxError)) console.error(error);
      answer = json({ error: error.message }, error.status ?? (error instanceof SyntaxError ? 400 : 500));
    }
    res.writeHead(answer.status ?? 200, { "content-type": answer.type, "cache-control": "no-store", ...(answer.location ? { location: answer.location } : {}) }).end(answer.body);
  })
  .listen(PORT, "0.0.0.0", () => console.log(`Listening on ${PORT}`));
