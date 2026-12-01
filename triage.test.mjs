import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { createTriageServer } from "./server.mjs";

const server = createTriageServer();
const manualReview = { status: "manual_review", topic: null, draft: null };
const socketName = `neowise-${randomUUID()}`;
const socketPath = process.platform === "win32"
  ? `\\\\.\\pipe\\${socketName}`
  : join(tmpdir(), `${socketName}.sock`);

before(async () => {
  server.listen(socketPath);
  await once(server, "listening");
});

after(async () => {
  if (!server.listening) return;
  const closed = once(server, "close");
  server.close();
  await closed;
});

async function post(body) {
  const outgoing = request({
    socketPath,
    path: "/api/triage",
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Content-Length": Buffer.byteLength(body),
    },
  });
  const incoming = once(outgoing, "response");
  outgoing.end(body);

  const [response] = await incoming;
  const chunks = [];
  for await (const chunk of response) chunks.push(chunk);
  return {
    status: response.statusCode,
    body: JSON.parse(Buffer.concat(chunks).toString("utf8")),
  };
}

for (const [topic, text] of [
  ["delivery", "Когда будет доставка?"],
  ["pricing", "Подскажите стоимость."],
  ["other", "Можно уточнить детали?"],
]) {
  test(`returns a draft for topic ${topic}`, async () => {
    const response = await post(JSON.stringify({ text }));
    assert.deepEqual(response, {
      status: 200,
      body: { status: "ready", topic, draft: "Спасибо за обращение. Уточним детали заявки." },
    });
  });
}

for (const [label, body] of [
  ["empty body", ""],
  ["malformed JSON", '{"text":'],
  ["missing text", "{}"],
  ["null payload", "null"],
  ["non-string text", '{"text":42}'],
  ["empty text", '{"text":""}'],
  ["whitespace-only text", JSON.stringify({ text: " \n\t " })],
]) {
  test(`rejects ${label}`, async () => {
    assert.deepEqual(await post(body), { status: 400, body: { status: "invalid_input" } });
  });
}

for (const marker of ["[error]", "[bad-json]", "[bad-topic]", "[empty-draft]"]) {
  test(`requests manual review for ${marker}`, async () => {
    assert.deepEqual(await post(JSON.stringify({ text: marker })), { status: 200, body: manualReview });
  });
}

test("requests manual review before the slow model finishes", async () => {
  const start = performance.now();
  const response = await post(JSON.stringify({ text: "[timeout]" }));
  const elapsedMs = performance.now() - start;

  assert.deepEqual(response, { status: 200, body: manualReview });
  // Allow for HTTP and timer overhead around the 300 ms limit.
  assert.ok(elapsedMs < 800, `Triage took ${Math.round(elapsedMs)} ms`);
});
