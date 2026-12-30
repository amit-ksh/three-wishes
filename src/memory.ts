// Finds tasks again by what they were about, with Pinecone. It is asked for ids alone, and each is looked up here: a
// task of somebody else is never answered, whatever the index says.
import { setTimeout as wait } from "node:timers/promises";

const VERSION = "2026-10";
const SPACE = "tasks";
/** What the model reads of a text. It cuts off the rest */
const MOST_TEXT = 1_800;

/** On a Sprite `url` is a connector's gateway: it adds the key, and finds the index's own host. */
export function createMemory({ url, key, index, gateway = false }: { url: string; key?: string; index: string; gateway?: boolean }, fetchImpl: typeof fetch = fetch) {
  async function ask(method: string, at: string, body?: unknown): Promise<{ status: number; value: any }> {
    for (let attempt = 0; ; attempt++) {
      const answer = await fetchImpl(at, {
        method,
        headers: { "x-pinecone-api-version": VERSION, ...(key ? { "api-key": key } : {}), ...(body ? { "content-type": "application/json" } : {}) },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(20_000),
      });
      if (attempt < 2 && (answer.status === 429 || answer.status >= 500)) {
        await wait(1000 * (attempt + 1));
        continue;
      }
      const text = await answer.text();
      if (!answer.ok && ![404, 409].includes(answer.status)) throw new Error(`Pinecone: ${method} ${new URL(at).pathname}: ${answer.status} ${text.slice(0, 300)}`);
      return { status: answer.status, value: text ? JSON.parse(text) : {} };
    }
  }

  let host: Promise<string> | undefined;
  /** The index, made at its first use */
  function at(): Promise<string> {
    host ??= (async () => {
      for (let tries = 0; tries < 60; tries++) {
        const { status, value } = await ask("GET", `${url}/indexes/${index}`);
        if (status === 200 && value.status?.ready) return `${gateway ? `${url}/indexes/${index}` : `https://${value.host}`}/namespaces/${SPACE}/documents`;
        if (status === 404) {
          await ask("POST", `${url}/indexes`, {
            name: index,
            deployment: { deployment_type: "managed", cloud: "aws", region: "us-east-1" },
            schema: { fields: { about: { type: "string", embed: { model: "multilingual-e5-large" } } } },
          });
        }
        await wait(2000);
      }
      throw new Error("Pinecone: the index did not get ready");
    })().catch((error) => {
      host = undefined;
      throw error;
    });
    return host;
  }

  return {
    async save(owner: string, task: string, about: string) {
      await ask("POST", `${await at()}/upsert`, { documents: [{ _id: task, owner, about: about.slice(0, MOST_TEXT) }] });
    },
    /** Ids of tasks, the likest first */
    async find(owner: string, about: string): Promise<string[]> {
      const { value } = await ask("POST", `${await at()}/search`, { score_by: [{ type: "embed", fields: ["about"], query: about.slice(0, MOST_TEXT) }], filter: { owner: { $eq: owner } }, top_k: 8, include_fields: [] });
      return (value.matches ?? []).map((one: { _id: string }) => one._id);
    },
    async forget(task: string) {
      await ask("POST", `${await at()}/delete`, { ids: [task] });
    },
  };
}
export type Memory = ReturnType<typeof createMemory>;
