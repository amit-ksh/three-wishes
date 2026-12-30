// Where the small apps run: virtax microVMs behind sandbar, or for development a stand-in in this process.
import vm from "node:vm";
import { createRuntime } from "../machine/runtime.mjs";

export interface Answer {
  status: number;
  type: string;
  body: string;
}

export interface Machines {
  /** Real machines, or the stand-in */
  real: boolean;
  create(): Promise<string>;
  /** Running copies, each with the memory the first one has now */
  fork(id: string, count: number): Promise<string[]>;
  /** One request to the program in the machine. A machine that sleeps wakes for it. */
  request(id: string, method: string, path: string, body?: string): Promise<Answer>;
  sleep(id: string): Promise<void>;
  remove(id: string): Promise<void>;
}

export class MachineGone extends Error {}

const PORT = 8000;
/** Seconds a machine runs before it is put to sleep. The next request wakes it. */
const AWAKE = 600;

/** E2B's API, as sandbar serves it. On a Sprite `url` is a connector's gateway, which adds the key. */
export function sandbar({ url, key, template }: { url: string; key?: string; template: string }, fetchImpl: typeof fetch = fetch): Machines {
  async function api(method: string, path: string, body?: unknown, idempotent = method !== "POST"): Promise<any> {
    for (let attempt = 0; ; attempt++) {
      const answer = await fetchImpl(url + path, {
        method,
        headers: { ...(key ? { "x-api-key": key } : {}), ...(body ? { "content-type": "application/json" } : {}) },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(60_000),
      });
      const text = await answer.text();
      if (answer.ok) return text ? JSON.parse(text) : undefined;
      if (idempotent && attempt < 2 && answer.status >= 500) {
        await new Promise((resolve) => setTimeout(resolve, 500 * (attempt + 1)));
        continue;
      }
      if (answer.status === 404) throw new MachineGone(`${method} ${path}: not found`);
      throw new Error(`sandbar: ${method} ${path}: ${answer.status} ${text.slice(0, 300)}`);
    }
  }
  return {
    real: true,
    async create() {
      const made = await api("POST", "/v2/sandboxes", {
        templateID: template,
        timeout: AWAKE,
        autoPause: true,
        autoResume: { enabled: true },
        // What an AI wrote has no business on the internet.
        allow_internet_access: false,
        metadata: { app: "three-wishes" },
      });
      return made.sandboxID;
    },
    async fork(id, count) {
      // Only a machine that runs can be forked. This wakes it, or gives it more time.
      await api("POST", `/sandboxes/${id}/connect`, { timeout: AWAKE }, true);
      const forks: { sandbox?: { sandboxID: string }; error?: { message?: string } }[] = await api("POST", `/sandboxes/${id}/fork`, { count, timeout: AWAKE });
      const made = forks.flatMap((fork) => (fork.sandbox ? [fork.sandbox.sandboxID] : []));
      if (made.length < count) {
        await Promise.allSettled(made.map((one) => this.remove(one)));
        throw new Error(`sandbar: only ${made.length} of ${count} forks started`);
      }
      return made;
    },
    async request(id, method, path, body) {
      const answer = await fetchImpl(url + path, {
        method,
        headers: { ...(key ? { "x-api-key": key } : {}), "e2b-sandbox-id": id, "e2b-sandbox-port": String(PORT), ...(body === undefined ? {} : { "content-type": "application/json" }) },
        body,
        redirect: "manual",
        signal: AbortSignal.timeout(60_000),
      });
      const text = await answer.text();
      if (answer.status === 502 && text.includes("The sandbox was not found")) throw new MachineGone(id);
      return { status: answer.status, type: answer.headers.get("content-type") ?? "text/plain", body: text };
    },
    async sleep(id) {
      await api("POST", `/sandboxes/${id}/pause`, { memory: true });
    },
    async remove(id) {
      await api("DELETE", `/sandboxes/${id}`).catch((error) => {
        if (!(error instanceof MachineGone)) throw error;
      });
    },
  };
}

/** Scripts are read and not run: this process is not a machine to throw away. */
function readable(html: string): string[] {
  const problems: string[] = [];
  for (const [, attributes, code] of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)) {
    if (/type\s*=\s*["']?(module|application\/json|text\/template)/i.test(attributes)) continue;
    try {
      new vm.Script(code);
    } catch (error) {
      problems.push(`A script cannot be read: ${(error as Error).message}`);
    }
  }
  return problems;
}

/** No machines at all: the same program, in this process, forgotten when it ends. */
export function standIn(): Machines {
  const all = new Map<string, ReturnType<typeof createRuntime>>();
  let count = 0;
  const start = (state: { html?: string; data?: unknown }) => {
    const id = `stand-in-${++count}`;
    all.set(id, createRuntime({ ...structuredClone(state), check: async (now: { html: string }) => readable(now.html) }));
    return id;
  };
  const of = (id: string) => {
    const found = all.get(id);
    if (!found) throw new MachineGone(id);
    return found;
  };
  return {
    real: false,
    create: async () => start({}),
    fork: async (id, count) => Array.from({ length: count }, () => start(of(id).state)),
    request: async (id, method, path, body) => of(id).handle(method, path, body),
    sleep: async () => {},
    remove: async (id) => void all.delete(id),
  };
}
