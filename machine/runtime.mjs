// What serves one small app: its page, and one JSON document that the page loads and saves.
// It runs in the machine, and in tests and local development in the server's own process.

const MOST_DATA = 1_000_000;
const MOST_HTML = 2_000_000;

// Given to every page. `store` is all of a server that a page has. Errors are told to the page that frames it.
const HELPER = `<script>(() => {
  const tell = (message) => parent !== window && parent.postMessage({ type: "three-wishes:broken", message: String(message).slice(0, 500) }, "*");
  addEventListener("error", (event) => tell(event.message));
  addEventListener("unhandledrejection", (event) => tell(event.reason?.message ?? event.reason));
  if (window.store) return;
  let last = Promise.resolve();
  window.store = {
    async load() {
      const answer = await fetch("api/data", { cache: "no-store" });
      if (!answer.ok) throw new Error("The data could not be loaded");
      return answer.json();
    },
    save(value) {
      const body = JSON.stringify(value);
      // One after the other, so that an older save never lands on a newer one.
      return (last = last.catch(() => {}).then(async () => {
        const answer = await fetch("api/data", { method: "PUT", headers: { "content-type": "application/json" }, body });
        if (!answer.ok) throw new Error("The data could not be saved");
      }));
    },
  };
})()</script>`;

export function withHelper(html) {
  const head = /<head[^>]*>/i.exec(html) ?? /<html[^>]*>/i.exec(html) ?? /<!doctype[^>]*>/i.exec(html);
  const at = head ? head.index + head[0].length : 0;
  return html.slice(0, at) + HELPER + html.slice(at);
}

const json = (value, status = 200) => ({ status, type: "application/json", body: JSON.stringify(value) });

export function createRuntime({ html = "<!doctype html><title>Nothing yet</title>", data = {}, changed = () => {}, check = async () => [] } = {}) {
  const state = { html, data };
  return {
    state,
    /** Paths with an underscore are for the agent. The public address never passes them on. */
    async handle(method, path, body = "") {
      if (method === "GET" && path === "/") return { status: 200, type: "text/html; charset=utf-8", body: withHelper(state.html) };
      if (method === "GET" && path === "/api/data") return json(state.data);
      if (method === "PUT" && path === "/api/data") {
        if (body.length > MOST_DATA) return json({ error: "Too much data" }, 413);
        try {
          state.data = JSON.parse(body);
        } catch {
          return json({ error: "That is not JSON" }, 400);
        }
        await changed(state);
        return json({ ok: true });
      }
      if (method === "PUT" && path === "/_page") {
        if (body.length > MOST_HTML) return json({ error: "The page is too large" }, 413);
        state.html = body;
        await changed(state);
        return json({ ok: true });
      }
      if (method === "POST" && path === "/_check") return json({ problems: await check(state) });
      if (method === "GET" && path === "/_health") return json({ ok: true });
      return json({ error: "Not found" }, 404);
    },
  };
}
