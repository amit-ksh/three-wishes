// The one program in a machine. It is already running in the template, so a fork wakes with it, its page and its data.
import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { rename, writeFile } from "node:fs/promises";
import http from "node:http";
import { fileURLToPath } from "node:url";
import { createRuntime } from "./runtime.mjs";

const FILE = process.env.STATE_FILE ?? "/app/state.json";
const PORT = Number(process.env.PORT ?? 8000);

let saved = {};
try {
  saved = JSON.parse(readFileSync(FILE, "utf8"));
} catch {
  // The first start.
}

// Memory survives a pause. The file is for a machine that is started from its disk.
let writing = Promise.resolve();
const changed = (state) =>
  (writing = writing.catch(() => {}).then(async () => {
    await writeFile(`${FILE}.new`, JSON.stringify(state));
    await rename(`${FILE}.new`, FILE);
  }));

/** The page is tried in a process of its own: it may loop for ever. */
const check = (state) =>
  new Promise((resolve) => {
    const child = execFile(
      process.execPath,
      [fileURLToPath(new URL("./check.mjs", import.meta.url))],
      { timeout: 20_000, killSignal: "SIGKILL", maxBuffer: 1_000_000 },
      (error, stdout) => {
        try {
          resolve(JSON.parse(stdout));
        } catch {
          resolve([error?.killed ? "The page never finished loading: a script loops for ever" : "The page could not be tried"]);
        }
      },
    );
    child.stdin.on("error", () => {});
    child.stdin.end(JSON.stringify(state));
  });

const runtime = createRuntime({ ...saved, changed, check });

http
  .createServer(async (req, res) => {
    try {
      const chunks = [];
      let size = 0;
      for await (const chunk of req) {
        size += chunk.length;
        if (size > 4_000_000) return res.writeHead(413).end();
        chunks.push(chunk);
      }
      const path = new URL(req.url, "http://machine").pathname;
      const answer = await runtime.handle(req.method, path, Buffer.concat(chunks).toString("utf8"));
      res.writeHead(answer.status, { "content-type": answer.type, "cache-control": "no-store" }).end(answer.body);
    } catch (error) {
      console.error(error);
      if (!res.headersSent) res.writeHead(500);
      res.end();
    }
  })
  .listen(PORT, "0.0.0.0", () => console.log(`Listening on ${PORT}`));
