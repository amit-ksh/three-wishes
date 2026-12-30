import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { after, test } from "node:test";
import { connect, models } from "../src/ai.ts";
import { loadConfig } from "../src/config.ts";
import { isPublicAddress, parseBaseUrl, send } from "../src/net.ts";

let answer: (req: http.IncomingMessage, body: string) => [number, unknown];
const server = http.createServer(async (req, res) => {
  let body = "";
  for await (const chunk of req) body += chunk;
  const [status, value] = answer(req, body);
  res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(value));
});
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
after(() => (server.closeAllConnections(), server.close()));
const choice = { provider: "custom", key: "secret-key", baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`, model: "m" };

test("an OpenAI-compatible service answers", async () => {
  answer = (req, body) => {
    assert.equal(req.url, "/v1/chat/completions");
    assert.equal(req.headers.authorization, "Bearer secret-key");
    assert.equal(JSON.parse(body).model, "m");
    return [200, { choices: [{ finish_reason: "stop", message: { content: "hello" } }] }];
  };
  assert.equal(await connect(choice, true).ask({ system: "s", prompt: "p" }), "hello");
  answer = () => [200, { data: [{ id: "b" }, { id: "text-embedding-1" }, { id: "a" }] }];
  assert.deepEqual(await models(choice, true), ["a", "b"]);
});

test("a refused key is told without the service's words", async () => {
  answer = () => [401, { error: "bad key secret-key" }];
  await assert.rejects(models(choice, true), { message: "That service did not accept this key" });
});

test("an answer that was cut off is no answer", async () => {
  answer = () => [200, { choices: [{ finish_reason: "length", message: { content: "<!doctype" } }] }];
  await assert.rejects(connect(choice, true).ask({ system: "s", prompt: "p" }), /ran out of room/);
});

test("the host's own address may be an inner one, and no visitor can say that theirs is", async () => {
  answer = (req) => (assert.equal(req.headers.authorization, undefined), [200, { choices: [{ finish_reason: "stop", message: { content: "hello" } }] }]);
  const { baseUrl } = choice;
  assert.equal(await connect({ provider: "fireworks", baseUrl, model: "m", trusted: true }, false).ask({ system: "s", prompt: "p" }), "hello");
  await assert.rejects(connect({ ...choice, baseUrl }, false).ask({ system: "s", prompt: "p" }), /https/);
});

test("a model that takes no word on how long to think is asked without one", async () => {
  const efforts: unknown[] = [];
  answer = (_, body) => {
    const { reasoning_effort } = JSON.parse(body);
    efforts.push(reasoning_effort);
    return reasoning_effort ? [400, { error: "unknown field" }] : [200, { choices: [{ finish_reason: "stop", message: { content: "hello" } }] }];
  };
  const ai = connect({ provider: "fireworks", baseUrl: choice.baseUrl, model: "plain", trusted: true }, false);
  for (let count = 0; count < 2; count++) assert.equal(await ai.ask({ system: "s", prompt: "p" }), "hello");
  assert.deepEqual(efforts, ["low", undefined, undefined]);
});

test("a visitor's address cannot lead inside", async () => {
  for (const url of ["http://sprite.internal/v1", "https://sprite.internal/v1", "https://127.0.0.1/v1", "https://[::1]/", "https://169.254.169.254/", "https://localhost/v1", "http://example.com/v1", "https://example.com:8443/", "https://a:b@example.com/", "https://2130706433/", "nonsense"]) {
    assert.throws(() => parseBaseUrl(url, false), url);
  }
  assert.equal(parseBaseUrl("https://api.example.com/v1", false).hostname, "api.example.com");
  assert.equal(parseBaseUrl("http://localhost:11434/v1", true).port, "11434");
  for (const address of ["10.0.0.1", "100.64.0.1", "::ffff:127.0.0.1", "fd00::1", "::1"]) assert.equal(isPublicAddress(address), false, address);
  // A name that is public to look at and leads here is caught when the connection is made.
  await assert.rejects(send(new URL(choice.baseUrl.replace("127.0.0.1", "localhost"))), /not public/);
});

test("tools are offered, called and answered, and the provider gets its own message back", async () => {
  const bodies: any[] = [];
  answer = (_, body) => {
    bodies.push(JSON.parse(body));
    const message = bodies.length === 1
      ? { role: "assistant", content: "Looking", extra: "theirs", tool_calls: [{ id: "a.1", type: "function", function: { name: "run", arguments: '{"command":"ls"}' } }, { type: "function", function: { name: "run", arguments: "{broken" } }] }
      : { role: "assistant", content: "Done" };
    return [200, { choices: [{ finish_reason: "stop", message }] }];
  };
  const tools = [{ name: "run", description: "d", parameters: { type: "object" as const, properties: {}, required: [], additionalProperties: false as const } }];
  const said = [{ kind: "user" as const, text: "before" }, { kind: "tool" as const, id: "t1", name: "run", input: { a: 1 }, ok: true, output: "" }, { kind: "user" as const, text: "now" }];
  const talk = connect(choice, true).talk({ system: "s", said, tools, signal: new AbortController().signal });
  const first = await talk([]);
  assert.deepEqual(first.calls.map(({ name, input }) => [name, input]), [["run", { command: "ls" }], ["run", undefined]]);
  assert.deepEqual(bodies[0].messages.map((one: any) => one.role), ["system", "user", "assistant", "tool", "user"]);
  assert.equal((await talk(first.calls.map(({ id }) => ({ id, ok: false, output: "no" })))).text, "Done");
  const sent = bodies[1].messages.slice(-3);
  assert.equal(sent[0].extra, "theirs");
  assert.deepEqual(sent[0].tool_calls.map((one: any) => one.id), [sent[1].tool_call_id, sent[2].tool_call_id]);
});

test("Claude is spoken to in its own way, and what a declined answer called is not run", async () => {
  const bodies: any[] = [];
  const stream = (content: any[], stop: string) => {
    const events: any[] = [{ type: "message_start", message: { id: "m", type: "message", role: "assistant", model: "claude-opus-5-6", content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } } }];
    content.forEach((block, index) => events.push({ type: "content_block_start", index, content_block: block }, { type: "content_block_stop", index }));
    events.push({ type: "message_delta", delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: 1 } }, { type: "message_stop" });
    return events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("");
  };
  const claude = http.createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    bodies.push(JSON.parse(body));
    const call = (id: string) => ({ type: "tool_use", id, name: "run", input: { id } });
    const answers = [
      stream([call("declined"), { type: "fallback", from: { model: "a" }, to: { model: "b" } }, { type: "text", text: "Hi", citations: null }, call("good")], "tool_use"),
      stream([{ type: "text", text: "Done", citations: null }], "end_turn"),
    ];
    res.writeHead(200, { "content-type": "text/event-stream" }).end(answers[bodies.length - 1]);
  });
  await new Promise<void>((resolve) => claude.listen(0, "127.0.0.1", resolve));
  try {
    const said = [{ kind: "user" as const, text: "a" }, { kind: "say" as const, text: "b" }, { kind: "tool" as const, id: "t", name: "run", input: {}, ok: false, output: "" }, { kind: "user" as const, text: "c" }];
    const talk = connect({ provider: "anthropic", key: "k", model: "claude-opus-5-6", baseUrl: `http://127.0.0.1:${(claude.address() as AddressInfo).port}` }, true).talk({ system: "s", said, tools: [], signal: new AbortController().signal });
    const first = await talk([]);
    assert.deepEqual([first.text, first.calls.map((one) => one.id)], ["Hi", ["good"]]);
    assert.deepEqual(bodies[0].messages.map((one: any) => [one.role, one.content.map((block: any) => block.type)]), [["user", ["text"]], ["assistant", ["text", "tool_use"]], ["user", ["tool_result", "text"]]]);
    assert.equal((await talk([{ id: "good", ok: true, output: "x" }])).text, "Done");
    assert.deepEqual(bodies[1].messages.slice(-2).map((one: any) => one.content.map((block: any) => block.type)), [["fallback", "text", "tool_use"], ["tool_result"]]);
  } finally {
    claude.closeAllConnections();
    claude.close();
  }
});

test("a server that others reach does not start half set up", () => {
  const env = { HOST: "0.0.0.0", PUBLIC_URL: "https://x.example", APP_SECRET: "s".repeat(32), SANDBAR_URL: "http://sprite.internal/x", ACCESS_CODE: "c" };
  assert.equal(loadConfig(env).local, false);
  for (const name of ["PUBLIC_URL", "APP_SECRET", "SANDBAR_URL", "ACCESS_CODE"]) assert.throws(() => loadConfig({ ...env, [name]: "" }), new RegExp(name));
  assert.throws(() => loadConfig({ ...env, HOST_AI_PROVIDER: "claude-cli" }), /this machine/);
  // Behind a proxy on the same server it is no less open to others.
  const { HOST, ...behind } = { ...env, HOST: "" };
  assert.equal(loadConfig(behind).local, false);
  assert.throws(() => loadConfig({ ...behind, ACCESS_CODE: "" }), /ACCESS_CODE/);
  assert.equal(loadConfig({}).local, true);
});
