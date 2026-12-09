import test from "node:test";
import assert from "node:assert/strict";

import {
  getGroqContent,
  getGroqErrorCode,
  getGroqErrorMessage,
  groqFailureMessage,
  parseAIResponse,
  requestGroqAnalysis,
} from "../supabase/functions/_shared/groq-response.mjs";

test("valid Groq chat completion yields the report content", () => {
  const content = getGroqContent({
    choices: [{ message: { content: "{\"overall_status\":\"WARNING\"}" } }],
  });

  assert.deepEqual(parseAIResponse(content), { overall_status: "WARNING" });
});

test("invalid AI JSON is rejected instead of becoming a report", () => {
  assert.throws(() => parseAIResponse("not valid json"), /unreadable response/);
  assert.throws(() => parseAIResponse("[]"), /unreadable response/);
  assert.throws(() => getGroqContent({ choices: [] }), /did not contain message content/);
});

test("provider failures expose a safe error code but not the raw response body", () => {
  const body = JSON.stringify({
    error: {
      code: "model_not_found",
      message: "The model was not found; request included private document contents",
    },
  });

  assert.equal(getGroqErrorCode(body), "model_not_found");
  const message = groqFailureMessage(400, body);
  assert.match(message, /HTTP 400/);
  assert.match(message, /model_not_found/);
  assert.equal(getGroqErrorMessage(body), "configured model unavailable");
  assert.doesNotMatch(getGroqErrorMessage(body), /private document contents/);
});

test("Groq request reads and parses the complete successful response", async () => {
  let requestUrl;
  let requestOptions;
  const response = await requestGroqAnalysis({
    apiKey: "test-key",
    body: "{\"model\":\"openai/gpt-oss-20b\"}",
    fetchImpl: async (url, options) => {
      requestUrl = url;
      requestOptions = options;
      return new Response("{\"choices\":[{\"message\":{\"content\":\"{}\"}}]}", {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    },
  });

  assert.equal(requestUrl, "https://api.groq.com/openai/v1/chat/completions");
  assert.equal(requestOptions.method, "POST");
  assert.equal(requestOptions.headers.Authorization, "Bearer test-key");
  assert.equal(response.status, 200);
  assert.equal(response.bodyState, "parsed");
  assert.deepEqual(response.bodyData, {
    choices: [{ message: { content: "{}" } }],
  });
});

test("Groq provider HTTP errors return parsed diagnostics without throwing", async () => {
  const response = await requestGroqAnalysis({
    apiKey: "test-key",
    body: "{}",
    fetchImpl: async () => new Response(
      JSON.stringify({
        error: {
          type: "authentication_error",
          message: "Invalid API key",
        },
      }),
      { status: 401 },
    ),
  });

  assert.equal(response.ok, false);
  assert.equal(response.status, 401);
  assert.equal(response.bodyState, "parsed");
  assert.equal(getGroqErrorCode(response.bodyText), "authentication_error");
  assert.equal(getGroqErrorMessage(response.bodyText), "provider authentication rejected");
});

test("invalid and empty provider response bodies are distinguished", async () => {
  const invalid = await requestGroqAnalysis({
    apiKey: "test-key",
    body: "{}",
    fetchImpl: async () => new Response("not JSON", { status: 200 }),
  });
  const empty = await requestGroqAnalysis({
    apiKey: "test-key",
    body: "{}",
    fetchImpl: async () => new Response("", { status: 200 }),
  });

  assert.equal(invalid.bodyState, "invalid_json");
  assert.equal(empty.bodyState, "empty");
});

test("empty AI message content is rejected", () => {
  assert.throws(
    () => getGroqContent({ choices: [{ message: { content: "  " } }] }),
    /did not contain message content/,
  );
});

test("Groq request timeout is surfaced explicitly", async () => {
  const fetchImpl = (_url, { signal }) => new Promise((_resolve, reject) => {
    signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
  });

  await assert.rejects(
    requestGroqAnalysis({
      apiKey: "test-key",
      body: "{}",
      fetchImpl,
      timeoutMs: 10,
    }),
    /request timed out/,
  );
});

test("Groq timeout remains active while the response body is being read", async () => {
  const fetchImpl = async (_url, { signal }) => ({
    ok: true,
    status: 200,
    text: () => new Promise((_resolve, reject) => {
      signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
    }),
  });

  await assert.rejects(
    requestGroqAnalysis({
      apiKey: "test-key",
      body: "{}",
      fetchImpl,
      timeoutMs: 10,
    }),
    /request timed out/,
  );
});

test("a non-timeout body-read failure has a safe diagnostic", async () => {
  await assert.rejects(
    requestGroqAnalysis({
      apiKey: "test-key",
      body: "{}",
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        text: async () => { throw new Error("sensitive provider detail"); },
      }),
    }),
    /response body could not be read/,
  );
});
