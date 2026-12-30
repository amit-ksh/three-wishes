// A visitor's Box. They pick files in a list, and copies of those go into the machine of a task. The agent never gets the
// sign-in, sees no other file, and saves into one folder of its own alone.
import type { Db } from "./db.ts";
import { HttpError } from "./http.ts";
import type { Seal } from "./seal.ts";

const API = "https://api.box.com";
const UPLOAD = "https://upload.box.com/api/2.0";
/** Everything that is saved goes below this folder */
const OWN_FOLDER = "Three Wishes";
const MOST_FILES = 40;
const MOST_FILE = 20_000_000;
const MOST_TOGETHER = 60_000_000;

export interface BoxItem {
  type: "file" | "folder";
  id: string;
  name: string;
  size?: number;
}
export interface BoxFile {
  /** Folders and name, such as ["Invoices", "may.pdf"] */
  path: string[];
  content: Buffer;
}
interface Tokens {
  access: string;
  refresh: string;
  until: number;
}

const again = () => new HttpError(409, "Box is not connected any more. Connect it again");
const size = (bytes: number) => `${Math.round(bytes / 1e6)} MB`;
/** A name as Box takes it */
export const boxName = (name: string) => name.replace(/[\\/\p{C}]/gu, " ").replace(/\s+/g, " ").trim().slice(0, 200).trim().replace(/^\.+$/, "") || "Untitled";

export function createBox({ id, secret }: { id: string; secret: string }, back: string, db: Db, { seal, unseal }: Seal, fetchImpl: typeof fetch = fetch) {
  /** A refresh token works once, so two requests at the same time share one refresh */
  const refreshing = new Map<string, Promise<Tokens>>();

  async function tokens(form: Record<string, string>): Promise<Tokens> {
    const answer = await fetchImpl(`${API}/oauth2/token`, { method: "POST", body: new URLSearchParams({ client_id: id, client_secret: secret, ...form }), signal: AbortSignal.timeout(20_000) });
    const got: any = await answer.json().catch(() => ({}));
    if (!answer.ok || !got.access_token) {
      if (answer.status >= 500) throw new HttpError(502, "Box does not answer. Try again in a minute");
      console.error(`Box refused a sign-in: ${answer.status} ${got.error}`);
      throw again();
    }
    return { access: got.access_token, refresh: got.refresh_token, until: Date.now() + (got.expires_in - 120) * 1000 };
  }

  async function access(owner: string): Promise<string> {
    const kept = unseal<Tokens>(db.box(owner)?.tokens);
    if (!kept) throw again();
    if (kept.until > Date.now()) return kept.access;
    let running = refreshing.get(owner);
    if (!running) {
      running = tokens({ grant_type: "refresh_token", refresh_token: kept.refresh })
        .then((fresh) => (db.setBox(owner, { tokens: seal(fresh) }), fresh))
        .catch((error) => {
          if (error instanceof HttpError && error.status === 409) db.removeBox(owner);
          throw error;
        })
        .finally(() => refreshing.delete(owner));
      refreshing.set(owner, running);
    }
    return (await running).access;
  }

  async function ask(owner: string, method: string, url: string, body?: string | FormData): Promise<Response> {
    for (let attempt = 0; ; attempt++) {
      const answer = await fetchImpl(url.startsWith("/") ? `${API}/2.0${url}` : url, {
        method,
        headers: { authorization: `Bearer ${await access(owner)}`, ...(typeof body === "string" ? { "content-type": "application/json" } : {}) },
        body,
        signal: AbortSignal.timeout(60_000),
      });
      const wait = Number(answer.headers.get("retry-after"));
      if (attempt < 3 && (answer.status === 429 || answer.status === 202 || (method === "GET" && answer.status >= 500))) {
        await answer.body?.cancel();
        await new Promise((resolve) => setTimeout(resolve, Math.min(wait || attempt + 1, 10) * 1000));
        continue;
      }
      if ((answer.ok && answer.status !== 202) || answer.status === 409) return answer;
      const { code } = (await answer.json().catch(() => ({}))) as { code?: string };
      console.error(`Box: ${method} ${answer.status} ${code}`);
      if (answer.status === 401) throw again();
      if (answer.status === 403) throw new HttpError(403, "Box does not let this app do that with this file or folder");
      if (answer.status === 404) throw new HttpError(404, "This is not in Box any more");
      throw new HttpError(502, "Box did not do that. Try again in a minute");
    }
  }
  const json = async (owner: string, method: string, path: string, body?: unknown): Promise<any> => (await ask(owner, method, path, body === undefined ? undefined : JSON.stringify(body))).json();

  const items = async (owner: string, folder: string): Promise<BoxItem[]> => {
    const { entries = [] } = await json(owner, "GET", `/folders/${folder}/items?limit=500&fields=id,type,name,size`);
    return entries.filter((one: BoxItem) => one.type === "file" || one.type === "folder").map(({ type, id, name, size }: BoxItem) => ({ type, id, name, size }));
  };

  /** The folder of that name in another, made when it is not there */
  async function folder(owner: string, parent: string, name: string): Promise<string> {
    const answer = await ask(owner, "POST", "/folders", JSON.stringify({ name, parent: { id: parent } }));
    const got: any = await answer.json();
    if (answer.status !== 409) return got.id;
    const there = got.context_info?.conflicts;
    const found = (Array.isArray(there) ? there[0] : there)?.id ?? (await items(owner, parent)).find((one) => one.type === "folder" && one.name.toLowerCase() === name.toLowerCase())?.id;
    if (!found) throw new HttpError(502, `Box could not make the folder ${name}`);
    return found;
  }

  return {
    signIn: (state: string) => `https://account.box.com/api/oauth2/authorize?${new URLSearchParams({ response_type: "code", client_id: id, redirect_uri: back, state })}`,

    async connect(owner: string, code: string) {
      const fresh = await tokens({ grant_type: "authorization_code", code }).catch((error) => {
        throw error instanceof HttpError && error.status === 409 ? new HttpError(400, "Box did not let us in. Try again") : error;
      });
      db.setBox(owner, { tokens: seal(fresh), name: "" });
      const { name, login } = await json(owner, "GET", "/users/me?fields=name,login");
      db.setBox(owner, { name: String(name || login || "Box").slice(0, 80) });
    },

    name: (owner: string) => db.box(owner)?.name,

    async forget(owner: string) {
      const kept = unseal<Tokens>(db.box(owner)?.tokens);
      db.removeBox(owner);
      if (kept) await fetchImpl(`${API}/oauth2/revoke`, { method: "POST", body: new URLSearchParams({ client_id: id, client_secret: secret, token: kept.refresh }), signal: AbortSignal.timeout(20_000) }).catch((error) => console.error(`Box: revoke: ${error}`));
    },

    async look(owner: string, id: string) {
      const [{ name, path_collection }, entries] = await Promise.all([json(owner, "GET", `/folders/${id}?fields=name,path_collection`), items(owner, id)]);
      return { path: [...(path_collection?.entries ?? []), { id, name }].map((one: BoxItem) => ({ id: one.id, name: one.id === "0" ? "Box" : one.name })), entries: entries.sort((one, other) => Number(other.type === "folder") - Number(one.type === "folder") || one.name.localeCompare(other.name)) };
    },

    /** Copies of what was picked. A folder comes with all that is in it. */
    async copies(owner: string, picked: BoxItem[]): Promise<BoxFile[]> {
      const list: { id: string; path: string[]; size: number }[] = [];
      const open = picked.map((one) => ({ ...one, before: [] as string[] }));
      let looked = 0;
      for (let one = open.shift(); one; one = open.shift()) {
        const path = [...one.before, one.name];
        if (one.type === "folder") {
          if (++looked > MOST_FILES) throw new HttpError(400, "This folder has too many folders in it. Pick a smaller one");
          open.push(...(await items(owner, one.id)).map((inside) => ({ ...inside, before: path })));
        } else {
          // Its name and size as Box has them, whatever the page said
          const file = one.before.length ? one : await json(owner, "GET", `/files/${one.id}?fields=name,size`);
          if (file.size > MOST_FILE) throw new HttpError(400, `${file.name} is larger than ${size(MOST_FILE)}, the most for one file`);
          list.push({ id: one.id, path: [...one.before, file.name], size: file.size ?? 0 });
        }
        if (list.length > MOST_FILES) throw new HttpError(400, `These are more than ${MOST_FILES} files. Pick fewer`);
      }
      if (list.reduce((sum, one) => sum + one.size, 0) > MOST_TOGETHER) throw new HttpError(400, `These files have more than ${size(MOST_TOGETHER)} together. Pick fewer`);
      const files: BoxFile[] = [];
      for (const { id, path } of list) files.push({ path, content: Buffer.from(await (await ask(owner, "GET", `/files/${id}/content`)).arrayBuffer()) });
      return files;
    },

    /** Saves into the app's own folder, as a new version when the file is there already. Answers where it is. */
    async save(owner: string, task: string, name: string, content: Buffer): Promise<string> {
      const into = await folder(owner, await folder(owner, "0", OWN_FOLDER), boxName(task));
      const plain = boxName(name.split("/").at(-1)!);
      const form = () => {
        const made = new FormData();
        // This order is asked for.
        made.append("attributes", JSON.stringify({ name: plain, parent: { id: into } }));
        made.append("file", new Blob([new Uint8Array(content)]), plain);
        return made;
      };
      let answer = await ask(owner, "POST", `${UPLOAD}/files/content`, form());
      let got: any = await answer.json();
      if (answer.status === 409) {
        const there = got.context_info?.conflicts;
        const found = (Array.isArray(there) ? there[0] : there)?.id;
        if (!found) throw new HttpError(409, "Box did not take the file: it is full, or the name is taken");
        answer = await ask(owner, "POST", `${UPLOAD}/files/${found}/content`, form());
        got = await answer.json();
      }
      const id = got.entries?.[0]?.id;
      if (!id) throw new HttpError(502, "Box did not take the file. Try again");
      return `https://app.box.com/file/${id}`;
    },
  };
}
export type Box = ReturnType<typeof createBox>;
