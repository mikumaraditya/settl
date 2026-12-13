import assert from "node:assert/strict";
import { test } from "node:test";
import { streamFinnReply } from "../src/services/finn/gemini.js";

const unavailable = Object.assign(new Error("private provider detail"), { status: 503 });
const streamPart = (part) => ({ candidates: [{ content: { parts: [part] } }] });

function requestOptions(generateContentStream) {
  return {
    sdk: { models: { generateContentStream } },
    model: "test-model",
    contents: [{ role: "user", parts: [{ text: "A budget question" }] }],
    tools: [],
    callTool: async () => assert.fail("Unexpected tool call"),
    onDelta: () => {},
    signal: new AbortController().signal,
  };
}

test("retries a transient Gemini error before streaming and logs only safe status", async t => {
  const warn = t.mock.method(console, "warn", () => {});
  const generate = t.mock.fn(async function* () {
    if (generate.mock.callCount() === 1) throw unavailable;
    yield streamPart({ text: "Budget reply" });
  });
  const chunks = [];
  const options = { ...requestOptions(generate), onDelta: text => chunks.push(text) };
  assert.equal(await streamFinnReply(options), "Budget reply");
  assert.deepEqual(chunks, ["Budget reply"]);
  assert.equal(generate.mock.callCount(), 2);
  assert.deepEqual(warn.mock.calls[0].arguments, ["Finn Gemini attempt failed.", { status: 503, retry: true }]);
});

test("does not restart after a partial reply or after calling a tool", async t => {
  t.mock.method(console, "warn", () => {});
  for (const part of [{ text: "First chunk" }, { functionCall: { name: "calculate", args: {} } }]) {
    const generate = t.mock.fn(async function* () {
      if (generate.mock.callCount() === 1) yield streamPart(part);
      if (part.text || generate.mock.callCount() > 1) throw unavailable;
    });
    const callTool = t.mock.fn(async () => ({ total: 10 }));
    await assert.rejects(streamFinnReply({ ...requestOptions(generate), callTool }), unavailable);
    assert.equal(generate.mock.callCount(), part.text ? 1 : 2);
    assert.equal(callTool.mock.callCount(), part.text ? 0 : 1);
  }
});

test("does not retry quota, permanent errors, or an already aborted request", async t => {
  t.mock.method(console, "warn", () => {});
  for (const status of [400, 403, 404, 429]) {
    const failure = Object.assign(new Error("rejected"), { status });
    const generate = t.mock.fn(async () => { throw failure; });
    await assert.rejects(streamFinnReply(requestOptions(generate)), failure);
    assert.equal(generate.mock.callCount(), 1);
  }
  const generate = t.mock.fn(async () => { throw unavailable; });
  const signal = AbortSignal.abort();
  await assert.rejects(streamFinnReply({ ...requestOptions(generate), signal }), { name: "AbortError" });
  assert.equal(generate.mock.callCount(), 0);
});
