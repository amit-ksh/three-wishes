import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { after, test } from "node:test";
import { connect, models } from "../src/ai.ts";
import { loadConfig } from "../src/config.ts";
import { isPublicAddress, parseBaseUrl, send } from "../src/net.ts";
import { readEdits, readPage, readPlan } from "../src/prompts.ts";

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
  assert.equal(await connect(choice, true)({ system: "s", prompt: "p" }), "hello");
  answer = () => [200, { data: [{ id: "b" }, { id: "text-embedding-1" }, { id: "a" }] }];
  assert.deepEqual(await models(choice, true), ["a", "b"]);
});

test("a refused key is told without the service's words", async () => {
  answer = () => [401, { error: "bad key secret-key" }];
  await assert.rejects(models(choice, true), { message: "That service did not accept this key" });
});

test("an answer that was cut off is no answer", async () => {
  answer = () => [200, { choices: [{ finish_reason: "length", message: { content: "<!doctype" } }] }];
  await assert.rejects(connect(choice, true)({ system: "s", prompt: "p" }), /ran out of room/);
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

test("plans and pages are found in what surrounds them", () => {
  const plan = { title: "T", emoji: "x", data_json: "{}", ways: [1, 2, 3].map((n) => ({ name: `n${n}`, idea: "i" })) };
  assert.equal(readPlan("Here it is:\n```json\n" + JSON.stringify(plan) + "\n```").ways.length, 3);
  assert.throws(() => readPlan(JSON.stringify({ ...plan, ways: [] })));
  assert.equal(readPage("Sure!\n<!DOCTYPE html><html></html>\nEnjoy"), "<!DOCTYPE html><html></html>");
  assert.throws(() => readPage("<!doctype html><html>cut"));
});

test("edits are made where they belong, and nowhere else", () => {
  const html = "<!doctype html><html>\n<p>one</p>\n<p>two</p>\n<p>two</p>\n</html>";
  const edit = (find: string, put: string) => `<<<<<<< FIND\n${find}\n=======\n${put}${put && "\n"}>>>>>>> END`;
  assert.equal(readEdits(html, `Here:\n${edit("<p>one</p>", "<p>$& 1</p>")}\n${edit("<p>$& 1</p>\n<p>two</p>", "")}`), "<!doctype html><html>\n\n<p>two</p>\n</html>");
  assert.throws(() => readEdits(html, edit("<p>two</p>", "x")), /twice/);
  assert.throws(() => readEdits(html, edit("<p>three</p>", "x")), /not in the page/);
  assert.equal(readEdits(html, "<!doctype html><html>new</html>"), "<!doctype html><html>new</html>");
});

test("a server that others reach does not start half set up", () => {
  const env = { HOST: "0.0.0.0", PUBLIC_URL: "https://x.example", APP_SECRET: "s".repeat(32), SANDBAR_URL: "http://sprite.internal/x" };
  assert.equal(loadConfig(env).local, false);
  for (const name of ["PUBLIC_URL", "APP_SECRET", "SANDBAR_URL"]) assert.throws(() => loadConfig({ ...env, [name]: "" }), new RegExp(name));
  assert.throws(() => loadConfig({ ...env, HOST_AI_PROVIDER: "anthropic" }), /ACCESS_CODE/);
});
