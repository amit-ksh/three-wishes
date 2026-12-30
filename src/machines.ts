// Where the work is done: virtax microVMs behind sandbar, or for development containers on this computer.
import { execFile } from "node:child_process";
import { promisify } from "node:util";

export interface Answer {
  status: number;
  type: string;
  body: Buffer;
  location?: string;
}
export interface Asked {
  body?: string | Buffer;
  type?: string;
}

export interface Machines {
  /** Machines, whose forks go on where they were, or containers, whose forks have the files alone */
  real: boolean;
  create(): Promise<string>;
  /** Running copies, each with the memory the first one has now */
  fork(id: string, count: number): Promise<string[]>;
  /** One request to the program in the machine. A machine that sleeps wakes for it. */
  request(id: string, method: string, path: string, asked?: Asked): Promise<Answer>;
  sleep(id: string): Promise<void>;
  remove(id: string): Promise<void>;
}

export class MachineGone extends Error {}

const PORT = 8000;
/** Seconds a machine runs before it is put to sleep. The next request wakes it. */
const AWAKE = 600;

const INSIDE = ["10.0.0.0/8", "100.64.0.0/10", "169.254.0.0/16", "172.16.0.0/12", "192.168.0.0/16"];

async function ask(fetchImpl: typeof fetch, url: string, method: string, { body, type }: Asked, headers: Record<string, string>): Promise<Answer> {
  const answer = await fetchImpl(url, {
    method,
    headers: { ...headers, ...(body === undefined ? {} : { "content-type": type ?? "application/json" }) },
    body: body as BodyInit | undefined,
    redirect: "manual",
    signal: AbortSignal.timeout(60_000),
  });
  return { status: answer.status, type: answer.headers.get("content-type") ?? "text/plain", body: Buffer.from(await answer.arrayBuffer()), location: answer.headers.get("location") ?? undefined };
}

/** E2B's API, as sandbar serves it. On a Sprite `url` is a connector's gateway, which adds the key. */
export function sandbar({ url, key, template }: { url: string; key?: string; template: string }, fetchImpl: typeof fetch = fetch): Machines {
  // A gateway on this same server lets a request into a machine by the machine's name alone. The key is not sent along
  // then: what runs in there could read it. One that is reached from outside keeps it at its door (scripts/front.sh).
  const near = ["127.0.0.1", "localhost"].includes(new URL(url).hostname);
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
        // The internet, and not the network that the server itself is in.
        network: { denyOut: INSIDE },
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
    async request(id, method, path, asked = {}) {
      const answer = await ask(fetchImpl, url + path, method, asked, { ...(key && !near ? { "x-api-key": key } : {}), "e2b-sandbox-id": id, "e2b-sandbox-port": String(PORT) });
      if (answer.status === 502 && answer.body.includes("The sandbox was not found")) throw new MachineGone(id);
      return answer;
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

const LABEL = "three-wishes";

/** Containers on this computer, to develop with. A fork of one has its files and nothing that ran in it. */
export function containers(image: string): Machines {
  const exec = promisify(execFile);
  const docker = async (...args: string[]) => (await exec("docker", args, { windowsHide: true, timeout: 110_000 })).stdout.trim();
  const ports = new Map<string, string>();
  async function start(from: string) {
    const id = await docker("run", "-d", "--label", LABEL, "--memory", "1500m", "--pids-limit", "512", "-p", "127.0.0.1::8000", from, "node", "/app/server.mjs");
    for (let tries = 0; ; tries++) {
      try {
        await at(id, "GET", "/-agent-/health");
        return id;
      } catch (error) {
        if (tries > 60) throw error;
        await new Promise((resolve) => setTimeout(resolve, 150));
      }
    }
  }
  async function at(id: string, method: string, path: string, asked: Asked = {}) {
    let port = ports.get(id);
    if (!port) {
      port = await docker("port", id, "8000/tcp").then((text) => text.split(":").at(-1)!, () => undefined);
      if (!port) throw new MachineGone(id);
      ports.set(id, port);
    }
    return ask(fetch, `http://127.0.0.1:${port}${path}`, method, asked, {});
  }
  return {
    real: false,
    create: () => start(image),
    async fork(id, count) {
      const copy = await docker("commit", id);
      return Promise.all(Array.from({ length: count }, () => start(copy)));
    },
    request: at,
    sleep: async () => {},
    async remove(id) {
      ports.delete(id);
      await docker("rm", "-f", id).catch(() => {});
      // The images of forks, once no container is made from them. A commit takes the label along.
      await docker("image", "prune", "-f", "--filter", `label=${LABEL}`).catch(() => {});
    },
  };
}
