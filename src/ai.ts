// The AI a visitor connected, or the host's: one answer to one prompt, or a talk in which it uses tools.
import Anthropic from "@anthropic-ai/sdk";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import os from "node:os";
import { BlockedUrl, parseBaseUrl, send } from "./net.ts";

export interface Ask {
  system: string;
  prompt: string;
  /** Asks for JSON of this shape, where the provider can hold the answer to it */
  schema?: { [name: string]: unknown };
  signal?: AbortSignal;
}

export interface Tool {
  name: string;
  description: string;
  parameters: { type: "object"; properties: Record<string, unknown>; required: string[]; additionalProperties: false };
}
export interface Call {
  id: string;
  name: string;
  /** Undefined when what the model wrote is not JSON */
  input?: Record<string, unknown>;
}
export interface Result {
  id: string;
  ok: boolean;
  output: string;
}
/** What was said before, as any provider can be told it */
export type Said = { kind: "user"; text: string } | { kind: "say"; text: string } | { kind: "tool"; id: string; name: string; input: Record<string, unknown>; ok: boolean; output: string };
export interface Reply {
  text: string;
  calls: Call[];
  /** What the provider looked up on the web by itself */
  searches: string[];
}
/** Goes on with the results of the calls before. A talk is over when a reply calls nothing. */
export type Talk = (results: Result[]) => Promise<Reply>;
export interface TalkWith {
  system: string;
  said: Said[];
  tools: Tool[];
  signal: AbortSignal;
}

export interface Ai {
  ask(ask: Ask): Promise<string>;
  talk(about: TalkWith): Talk;
}

export interface AiChoice {
  provider: string;
  key?: string;
  baseUrl?: string;
  model: string;
  /** The address is the host's own setting, such as a connector's, and not a visitor's: it may be an inner one */
  trusted?: boolean;
}

/** Models on Fireworks that take no word on how long to think, found out by asking */
const thinkAsTheyLike = new Set<string>();

/** A problem to be told to the person as it is */
export class AiProblem extends Error {}

export const PROVIDERS: Record<string, { name: string; baseUrl?: string; keys?: string }> = {
  anthropic: { name: "Anthropic (Claude)", keys: "https://platform.claude.com/settings/keys" },
  openai: { name: "OpenAI", baseUrl: "https://api.openai.com/v1", keys: "https://platform.openai.com/api-keys" },
  gemini: { name: "Google Gemini", baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai", keys: "https://aistudio.google.com/apikey" },
  openrouter: { name: "OpenRouter", baseUrl: "https://openrouter.ai/api/v1", keys: "https://openrouter.ai/settings/keys" },
  fireworks: { name: "Fireworks AI", baseUrl: "https://api.fireworks.ai/inference/v1", keys: "https://app.fireworks.ai/settings/users/api-keys" },
  nebius: { name: "Nebius Token Factory", baseUrl: "https://api.tokenfactory.nebius.com/v1", keys: "https://tokenfactory.nebius.com" },
  custom: { name: "Another OpenAI-compatible service" },
};

const nameOf = (provider: string) => (provider === "custom" ? "That service" : (PROVIDERS[provider]?.name ?? provider));

/** What a refusal means to the person. The provider's own words go to the log alone: they can repeat part of a key. */
function problem(provider: string, status: number | undefined): AiProblem {
  const name = nameOf(provider);
  if (status === 401 || status === 403) return new AiProblem(`${name} did not accept this key`);
  if (status === 402) return new AiProblem(`${name} says this account has no credit left`);
  if (status === 404) return new AiProblem(`${name} does not know this model or address`);
  if (status === 429) return new AiProblem(`${name} says this key is over its limit. Wait a little, or check your plan there`);
  if (status) return new AiProblem(`${name} answered with an error (${status})`);
  return new AiProblem(`${name} could not be reached`);
}

function anthropic(choice: AiChoice) {
  // A connector's gateway adds the key itself.
  return new Anthropic({ apiKey: choice.key ?? "added-by-the-connector", baseURL: choice.baseUrl, maxRetries: 2, timeout: 480_000 });
}

function claude(choice: AiChoice): Ai {
  const client = anthropic(choice);
  const { model } = choice;
  const five = /^claude-(opus|sonnet|haiku|fable)-5/.test(model);
  // A request that a safety check declines is given to another model.
  const fallback = /^claude-(opus-5|sonnet-5-[56]|fable-5)/.test(model);
  async function told<T>(job: () => Promise<T>): Promise<T> {
    try {
      return await job();
    } catch (error) {
      if (error instanceof Anthropic.APIUserAbortError) throw error;
      if (error instanceof Anthropic.APIError) {
        console.error(`anthropic: ${error.status} ${error.name}`);
        throw problem("anthropic", error.status);
      }
      throw error;
    }
  }
  const usual = {
    model,
    max_tokens: 64_000,
    ...(fallback ? { betas: ["server-side-fallback-2026-07-01" as const], fallbacks: "default" as const } : {}),
  };
  const stopped = (message: Anthropic.Beta.BetaMessage) => {
    console.log(`ai=${message.model} input=${message.usage.input_tokens} cached=${message.usage.cache_read_input_tokens} output=${message.usage.output_tokens}`);
    if (message.stop_reason === "refusal") throw new AiProblem("Claude declined this. Try saying it another way");
    if (message.stop_reason === "max_tokens") throw new AiProblem("Claude ran out of room in one answer. Ask for it in smaller parts");
  };
  const ask: Ai["ask"] = ({ system, prompt, schema, signal }) =>
    told(async () => {
      const message = await client.beta.messages
        .stream({
          ...usual,
          system,
          messages: [{ role: "user", content: prompt }],
          ...(five ? { output_config: { effort: "low" as const, ...(schema ? { format: { type: "json_schema" as const, schema } } : {}) } } : {}),
        }, { signal })
        .finalMessage();
      stopped(message);
      return afterFallback(message.content).map((block) => (block.type === "text" ? block.text : "")).join("");
    });

  const talk: Ai["talk"] = ({ system, said, tools, signal }) => {
    const messages = claudeHistory(said);
    let container: string | undefined;
    const searches = !/^claude-(3|haiku-4|sonnet-4-5|opus-4-[015])/.test(model);
    const given: Anthropic.Beta.BetaToolUnion[] = [
      ...tools.map((tool) => ({ name: tool.name, description: tool.description, input_schema: tool.parameters })),
      ...(searches ? [{ type: "web_search_20260318" as const, name: "web_search" as const, max_uses: 8 }] : []),
    ];
    return (results) =>
      told(async () => {
        if (results.length) {
          messages.push({ role: "user", content: results.map((one) => ({ type: "tool_result" as const, tool_use_id: one.id, content: one.output || "(no output)", is_error: !one.ok })) });
        }
        const reply: Reply = { text: "", calls: [], searches: [] };
        // A long search is handed back half way, to be sent again as it is.
        for (let part = 0; part < 6; part++) {
          const message = await client.beta.messages
            .stream({
              ...usual,
              system,
              tools: given,
              messages,
              cache_control: { type: "ephemeral" },
              ...(container ? { container } : {}),
              ...(five ? { output_config: { effort: "medium" as const } } : {}),
            }, { signal })
            .finalMessage();
          stopped(message);
          container = message.container?.id ?? container;
          const content = afterFallback(message.content);
          // What the model that declined thought and called is not the other one's.
          const kept = message.content.filter((block, index) => index >= message.content.length - content.length || (block.type !== "thinking" && block.type !== "redacted_thinking" && block.type !== "tool_use"));
          messages.push({ role: "assistant", content: kept as Anthropic.Beta.BetaContentBlockParam[] });
          for (const block of content) {
            if (block.type === "text") reply.text += block.text;
            else if (block.type === "server_tool_use" && block.name === "web_search") reply.searches.push(String((block.input as { query?: unknown }).query ?? ""));
            else if (block.type === "tool_use" && message.stop_reason === "tool_use") reply.calls.push({ id: block.id, name: block.name, input: block.input as Record<string, unknown> });
          }
          if (message.stop_reason !== "pause_turn") break;
        }
        return reply;
      });
  };
  return { ask, talk };
}

function afterFallback(content: Anthropic.Beta.BetaContentBlock[]) {
  return content.slice(content.map((block) => block.type).lastIndexOf("fallback") + 1);
}

function claudeHistory(said: Said[]): Anthropic.Beta.BetaMessageParam[] {
  const messages: { role: "user" | "assistant"; content: Anthropic.Beta.BetaContentBlockParam[] }[] = [];
  const add = (role: "user" | "assistant", block: Anthropic.Beta.BetaContentBlockParam) => {
    const last = messages.at(-1);
    if (last?.role === role) last.content.push(block);
    else messages.push({ role, content: [block] });
  };
  for (const one of said) {
    if (one.kind === "user") add("user", { type: "text", text: one.text });
    else if (one.kind === "say") add("assistant", { type: "text", text: one.text });
    else {
      add("assistant", { type: "tool_use", id: one.id, name: one.name, input: one.input });
      add("user", { type: "tool_result", tool_use_id: one.id, content: one.output || "(no output)", is_error: !one.ok });
    }
  }
  return messages;
}

function base(choice: AiChoice, local: boolean): string {
  if (choice.trusted && choice.baseUrl) return choice.baseUrl;
  const given = choice.provider === "custom" || !PROVIDERS[choice.provider]?.baseUrl ? choice.baseUrl : PROVIDERS[choice.provider].baseUrl;
  if (!given) throw new AiProblem("Give the address of the service");
  return parseBaseUrl(given, local).href.replace(/\/+$/, "");
}

async function call(choice: AiChoice, local: boolean, path: string, body?: unknown, signal?: AbortSignal, session?: string): Promise<any> {
  const headers: Record<string, string> = { accept: "application/json" };
  if (choice.key) headers.authorization = `Bearer ${choice.key}`;
  if (body) headers["content-type"] = "application/json";
  // Fireworks keeps what a talk repeats with every step, at a fifth of the price, on the server that saw it last.
  if (session) headers["x-session-affinity"] = session;
  let answer;
  try {
    answer = await send(new URL(base(choice, local) + path), { method: body ? "POST" : "GET", headers, body: body ? JSON.stringify(body) : undefined, local, trusted: choice.trusted, signal, timeoutMs: body ? 480_000 : 20_000 });
  } catch (error) {
    if (error instanceof AiProblem || signal?.aborted) throw error;
    if (error instanceof BlockedUrl) throw new AiProblem(error.message);
    console.error(`${choice.provider}: ${(error as Error).message}`);
    throw problem(choice.provider, undefined);
  }
  if (answer.status < 200 || answer.status > 299) {
    console.error(`${choice.provider}: ${answer.status}`);
    throw Object.assign(problem(choice.provider, answer.status), { status: answer.status, retry: answer.status === 429 || answer.status >= 500 });
  }
  try {
    return JSON.parse(answer.text);
  } catch {
    throw new AiProblem(`${nameOf(choice.provider)} did not answer as an OpenAI-compatible service does`);
  }
}

function compatible(choice: AiChoice, local: boolean): Ai {
  // OpenAI's newer models refuse the old name, and many others know only that one.
  const limit = choice.provider === "openai" ? { max_completion_tokens: 32_000 } : { max_tokens: 32_000 };
  async function complete(messages: unknown[], signal?: AbortSignal, tools?: Tool[], session?: string): Promise<any> {
    // Left alone, GLM thinks for ten times as long as it writes, and an agent has a next step to think in.
    const effort = choice.provider === "fireworks" && !thinkAsTheyLike.has(choice.model);
    const body = {
      model: choice.model,
      ...limit,
      ...(effort ? { reasoning_effort: "low" } : {}),
      messages,
      ...(tools ? { tools: tools.map(({ name, description, parameters }) => ({ type: "function", function: { name, description, parameters } })) } : {}),
    };
    let answer: any;
    try {
      answer = await call(choice, local, "/chat/completions", body, signal, session);
    } catch (error) {
      if (effort && (error as { status?: number }).status === 400) {
        thinkAsTheyLike.add(choice.model);
        return complete(messages, signal, tools, session);
      }
      if (!(error as { retry?: boolean }).retry) throw error;
      await new Promise((resolve) => setTimeout(resolve, 3_000));
      answer = await call(choice, local, "/chat/completions", body, signal, session);
    }
    const first = answer.choices?.[0];
    if (first?.finish_reason === "length") throw new AiProblem("The AI ran out of room in one answer. Ask for it in smaller parts, or use another model");
    if (!first?.message) throw new AiProblem("The AI answered with nothing. Try another model");
    console.log(`ai=${choice.provider} input=${answer.usage?.prompt_tokens} cached=${answer.usage?.prompt_tokens_details?.cached_tokens} output=${answer.usage?.completion_tokens}`);
    return first.message;
  }
  return {
    async ask({ system, prompt, signal }) {
      const { content } = await complete([{ role: "system", content: system }, { role: "user", content: prompt }], signal);
      if (typeof content !== "string" || !content) throw new AiProblem("The AI answered with nothing. Try another model");
      return content;
    },
    talk({ system, said, tools, signal }) {
      const session = randomUUID();
      const messages: unknown[] = [{ role: "system", content: system }];
      for (const one of said) {
        if (one.kind === "user") messages.push({ role: "user", content: one.text });
        else if (one.kind === "say") messages.push({ role: "assistant", content: one.text });
        else {
          messages.push({ role: "assistant", content: null, tool_calls: [{ id: one.id, type: "function", function: { name: one.name, arguments: JSON.stringify(one.input) } }] });
          messages.push({ role: "tool", tool_call_id: one.id, content: one.output || "(no output)" });
        }
      }
      return async (results) => {
        for (const one of results) messages.push({ role: "tool", tool_call_id: one.id, content: (one.ok ? "" : "This failed.\n") + (one.output || "(no output)") });
        const message = await complete(messages, signal, tools, session);
        // As it came: some providers want what they put into it back.
        messages.push(message);
        const calls = (message.tool_calls ?? []).map((one: any, index: number): Call => {
          // Some give no id, or one that another provider would not take later.
          one.id = String(one.id || `call_${messages.length}_${index}`).replace(/[^\w-]/g, "_");
          let input;
          try {
            input = JSON.parse(one.function.arguments || "{}");
          } catch {
            // Told to the model as the call's result.
          }
          return { id: one.id, name: String(one.function?.name), input: input && typeof input === "object" ? input : undefined };
        });
        return { text: typeof message.content === "string" ? message.content : "", calls, searches: [] };
      };
    },
  };
}

/** For development: the Claude Code that is signed in on this computer. It has no tools of its own: it says which of ours to use. */
function cli(model: string): Ai {
  const once = (system: string, prompt: string, schema?: object, signal?: AbortSignal) =>
    new Promise<any>((resolve, reject) => {
      const args = ["-p", "--output-format", "json", "--model", model, "--tools", "", "--strict-mcp-config", "--safe-mode", "--no-session-persistence", "--system-prompt", system, ...(schema ? ["--json-schema", JSON.stringify(schema)] : [])];
      const child = spawn("claude", args, { cwd: os.tmpdir(), stdio: ["pipe", "pipe", "pipe"], windowsHide: true, signal, timeout: 480_000 });
      let out = "";
      child.stdout.on("data", (chunk) => (out += chunk));
      child.on("error", reject);
      child.on("close", (code) => {
        try {
          const result = JSON.parse(out);
          if (result.is_error) throw new Error();
          resolve(schema ? result.structured_output : result.result);
        } catch {
          reject(new AiProblem(`The claude command failed (${code})`));
        }
      });
      child.stdin.end(prompt);
    });
  const reply = {
    type: "object",
    additionalProperties: false,
    required: ["say", "calls"],
    properties: { say: { type: "string" }, calls: { type: "array", items: { type: "object", additionalProperties: false, required: ["name", "input_json"], properties: { name: { type: "string" }, input_json: { type: "string" } } } } },
  };
  return {
    ask: ({ system, prompt, signal }) => once(system, prompt, undefined, signal),
    talk({ system, said, tools, signal }) {
      const lines = said.map((one) => JSON.stringify(one));
      let count = 0;
      const how = `${system}\n\nYou use tools by answering with "calls": each has the tool's "name" and its input as JSON text in "input_json". Their results come with the next message. "say" is what the person reads. With no calls, your turn is over.\n\nThe tools:\n${JSON.stringify(tools)}`;
      return async (results) => {
        lines.push(...results.map((one) => JSON.stringify({ kind: "result", ...one })));
        const answer = await once(how, `What was said and done so far, one JSON object a line:\n${lines.join("\n")}\n\nGo on.`, reply, signal);
        const calls: Call[] = answer.calls.map((one: { name: string; input_json: string }) => {
          let input;
          try {
            input = JSON.parse(one.input_json);
          } catch {
            // As above
          }
          return { id: `call-${Date.now()}-${++count}`, name: one.name, input };
        });
        if (answer.say) lines.push(JSON.stringify({ kind: "say", text: answer.say }));
        lines.push(...calls.map((one) => JSON.stringify({ kind: "call", ...one })));
        return { text: answer.say, calls, searches: [] };
      };
    },
  };
}

export function connect(choice: AiChoice, local: boolean): Ai {
  if (choice.provider === "claude-cli") return cli(choice.model);
  return choice.provider === "anthropic" ? claude(choice) : compatible(choice, local);
}

const NOT_FOR_TEXT = /embed|whisper|tts|audio|image|dall-e|moderation|rerank|transcribe|realtime|flux|sora|veo|imagen/i;

/** The models a key can use. Asking for them is also how a key is tried, before anything is spent. */
export async function models(choice: Omit<AiChoice, "model">, local: boolean): Promise<string[]> {
  if (choice.provider === "anthropic") {
    try {
      const found: string[] = [];
      for await (const model of anthropic({ ...choice, model: "" }).models.list()) found.push(model.id);
      return found;
    } catch (error) {
      if (error instanceof Anthropic.APIError) throw problem("anthropic", error.status);
      throw error;
    }
  }
  const asked = { ...choice, model: "" };
  // OpenRouter lists its models to anybody, so the key is asked about by itself.
  if (choice.provider === "openrouter") await call(asked, local, "/key");
  const answer = await call(asked, local, "/models");
  const list = Array.isArray(answer) ? answer : answer.data;
  if (!Array.isArray(list)) throw new AiProblem(`${nameOf(choice.provider)} did not list its models`);
  return list.map((model) => String(model.id ?? "")).filter((id) => id && !NOT_FOR_TEXT.test(id)).sort();
}
