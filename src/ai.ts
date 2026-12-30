// The AI a visitor connected, or the host's. All of them do one thing here: answer a prompt with text.
import Anthropic from "@anthropic-ai/sdk";
import { spawn } from "node:child_process";
import os from "node:os";
import { BlockedUrl, parseBaseUrl, send } from "./net.ts";

export interface Ask {
  system: string;
  prompt: string;
  /** Asks for JSON of this shape, where the provider can hold the answer to it */
  schema?: { [name: string]: unknown };
}
export type Ai = (ask: Ask) => Promise<string>;

export interface AiChoice {
  provider: string;
  key?: string;
  baseUrl?: string;
  model: string;
}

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
  return async ({ system, prompt, schema }) => {
    try {
      const message = await client.beta.messages
        .stream({
          model,
          max_tokens: 64_000,
          system,
          messages: [{ role: "user", content: prompt }],
          ...(fallback ? { betas: ["server-side-fallback-2026-07-01" as const], fallbacks: "default" as const } : {}),
          ...(five ? { output_config: { effort: "medium" as const, ...(schema ? { format: { type: "json_schema" as const, schema } } : {}) } } : {}),
        })
        .finalMessage();
      if (message.stop_reason === "refusal") throw new AiProblem("Claude declined this wish. Try saying it another way");
      if (message.stop_reason !== "end_turn") throw new AiProblem(`Claude stopped early (${message.stop_reason})`);
      const from = message.content.map((block) => block.type).lastIndexOf("fallback");
      console.log(`ai=${message.model} input=${message.usage.input_tokens} output=${message.usage.output_tokens}`);
      return message.content.slice(from + 1).map((block) => (block.type === "text" ? block.text : "")).join("");
    } catch (error) {
      if (error instanceof Anthropic.APIError) {
        console.error(`anthropic: ${error.status} ${error.name}`);
        throw problem("anthropic", error.status);
      }
      throw error;
    }
  };
}

function base(choice: AiChoice, local: boolean): string {
  const given = choice.provider === "custom" || !PROVIDERS[choice.provider]?.baseUrl ? choice.baseUrl : PROVIDERS[choice.provider].baseUrl;
  if (!given) throw new AiProblem("Give the address of the service");
  return parseBaseUrl(given, local).href.replace(/\/+$/, "");
}

async function call(choice: AiChoice, local: boolean, path: string, body?: unknown): Promise<any> {
  const headers: Record<string, string> = { accept: "application/json" };
  if (choice.key) headers.authorization = `Bearer ${choice.key}`;
  if (body) headers["content-type"] = "application/json";
  let answer;
  try {
    answer = await send(new URL(base(choice, local) + path), { method: body ? "POST" : "GET", headers, body: body ? JSON.stringify(body) : undefined, local, timeoutMs: body ? 480_000 : 20_000 });
  } catch (error) {
    if (error instanceof AiProblem) throw error;
    if (error instanceof BlockedUrl) throw new AiProblem(error.message);
    console.error(`${choice.provider}: ${(error as Error).message}`);
    throw problem(choice.provider, undefined);
  }
  if (answer.status < 200 || answer.status > 299) {
    console.error(`${choice.provider}: ${answer.status}`);
    throw Object.assign(problem(choice.provider, answer.status), { retry: answer.status === 429 || answer.status >= 500 });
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
  return async ({ system, prompt }) => {
    const body = { model: choice.model, ...limit, messages: [{ role: "system", content: system }, { role: "user", content: prompt }] };
    let answer: any;
    try {
      answer = await call(choice, local, "/chat/completions", body);
    } catch (error) {
      if (!(error as { retry?: boolean }).retry) throw error;
      await new Promise((resolve) => setTimeout(resolve, 3_000));
      answer = await call(choice, local, "/chat/completions", body);
    }
    const first = answer.choices?.[0];
    const text = first?.message?.content;
    if (first?.finish_reason === "length") throw new AiProblem("The AI ran out of room before it was done. Try a smaller wish or another model");
    if (typeof text !== "string" || !text) throw new AiProblem("The AI answered with nothing. Try another model");
    console.log(`ai=${choice.provider} input=${answer.usage?.prompt_tokens} output=${answer.usage?.completion_tokens}`);
    return text;
  };
}

/** For development: the Claude Code that is signed in on this machine, with every tool off. */
function cli(model: string): Ai {
  return ({ system, prompt }) =>
    new Promise((resolve, reject) => {
      const args = ["-p", "--output-format", "json", "--model", model, "--tools", "", "--strict-mcp-config", "--safe-mode", "--no-session-persistence", "--system-prompt", system];
      const child = spawn("claude", args, { cwd: os.tmpdir(), stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
      let out = "";
      const timer = setTimeout(() => child.kill(), 480_000);
      child.stdout.on("data", (chunk) => (out += chunk));
      child.on("error", reject);
      child.on("close", (code) => {
        clearTimeout(timer);
        try {
          const result = JSON.parse(out);
          if (result.is_error || typeof result.result !== "string") throw new Error();
          resolve(result.result);
        } catch {
          reject(new AiProblem(`The claude command failed (${code})`));
        }
      });
      child.stdin.end(prompt);
    });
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
