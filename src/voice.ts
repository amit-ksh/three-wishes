// Speech to text, by Deepgram. For what a person says in place of typing, and for recordings that an agent works with.
import { HttpError } from "./http.ts";

/** On a Sprite `url` is a connector's gateway, which adds the key. */
export function createVoice({ url, key }: { url: string; key?: string }, fetchImpl: typeof fetch = fetch) {
  return async function hear(audio: Buffer, type: string, speakers = false): Promise<string> {
    const query = new URLSearchParams({ model: "nova-3", language: "multi", smart_format: "true", ...(speakers ? { diarize: "true", paragraphs: "true" } : {}) });
    const answer = await fetchImpl(`${url}/v1/listen?${query}`, {
      method: "POST",
      headers: { "content-type": type, ...(key ? { authorization: `Token ${key}` } : {}) },
      body: new Uint8Array(audio),
      signal: AbortSignal.timeout(180_000),
    });
    if (!answer.ok) {
      console.error(`Deepgram: ${answer.status} ${(await answer.text()).slice(0, 300)}`);
      throw answer.status === 400 ? new HttpError(400, "This recording could not be read") : new HttpError(502, "Speech could not be written down right now. Try again, or type");
    }
    const best = ((await answer.json()) as any).results?.channels?.[0]?.alternatives?.[0];
    return String((speakers && best?.paragraphs?.transcript) || best?.transcript || "").trim();
  };
}
export type Voice = ReturnType<typeof createVoice>;
