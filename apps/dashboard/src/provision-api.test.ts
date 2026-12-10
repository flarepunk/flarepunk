import assert from "node:assert/strict";
import { test } from "node:test";
import { provisionApply, provisionExchange, provisionPlan, readNdjson, resourceLabel, type ApplyEvent } from "./provision-api.ts";

function streamOf(chunks: string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  });
}

test("readNdjson emits one event per line across chunk boundaries", async () => {
  const events: ApplyEvent[] = [];
  await readNdjson<ApplyEvent>(
    streamOf([
      '{"step":"storage","state":"active"}\n{"step":"stor',
      'age","state":"done"}\n\n{"done":true,"runtimeUrl":"https://flarepunk-runtime.example.workers.dev"}\n',
    ]),
    (event) => events.push(event),
  );
  assert.equal(events.length, 3);
  assert.deepEqual(events[0], { step: "storage", state: "active" });
  assert.deepEqual(events[1], { step: "storage", state: "done" });
  assert.deepEqual(events[2], { done: true, runtimeUrl: "https://flarepunk-runtime.example.workers.dev" });
});

test("provisionApply streams progress and returns the final event", async () => {
  const urls: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    urls.push(String(input));
    assert.equal(init?.method, "POST");
    return new Response(
      streamOf([
        '{"step":"storage","state":"done","detail":"flarepunk-data and flarepunk-cache"}\n',
        '{"step":"backend","state":"done"}\n{"done":true,"runtimeUrl":"https://flarepunk-runtime.example.workers.dev","token":"bearer","expiresAt":"2026-01-01T00:00:00.000Z","installationId":"i1"}\n',
      ]),
      { headers: { "content-type": "application/x-ndjson" } },
    );
  }) as typeof fetch;

  const events: ApplyEvent[] = [];
  const outcome = await provisionApply(
    "https://cloud.example/",
    { continuation: "sealed", accountId: "a1", adopt: ["flarepunk-data"] },
    (event) => events.push(event),
  );
  assert.equal(outcome.done, true);
  assert.equal(events.length, 3);
  assert.equal(urls[0], "https://cloud.example/provision/v1/apply");
  assert.equal(new URL(urls[0]).search, "");
});

test("exchange posts the PKCE code in the body, never in the URL", async () => {
  let url = "";
  let body = "";
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    url = String(input);
    body = String(init?.body ?? "");
    return Response.json({ continuation: "sealed", accounts: [{ id: "a1", name: "Acme" }] });
  }) as typeof fetch;

  const exchange = await provisionExchange("https://cloud.example", {
    code: "the-code",
    codeVerifier: "the-verifier",
    redirectUri: "https://app.example/callback",
  });
  assert.equal(url, "https://cloud.example/provision/v1/exchange");
  assert.equal(new URL(url).search, "");
  assert.equal(url.includes("the-code"), false);
  assert.deepEqual(JSON.parse(body), {
    code: "the-code",
    codeVerifier: "the-verifier",
    redirectUri: "https://app.example/callback",
  });
  assert.deepEqual(exchange.accounts, [{ id: "a1", name: "Acme" }]);
});

test("a provisioner failure surfaces its error code", async () => {
  globalThis.fetch = (async () => Response.json({ error: "needs_confirmation" }, { status: 409 })) as typeof fetch;
  await assert.rejects(
    () => provisionPlan("https://cloud.example", { continuation: "sealed", accountId: "a1" }),
    /needs_confirmation/,
  );
});

test("a response with no error code falls back to the status", async () => {
  globalThis.fetch = (async () => new Response("not json", { status: 502 })) as typeof fetch;
  await assert.rejects(
    () => provisionPlan("https://cloud.example", { continuation: "sealed", accountId: "a1" }),
    /provision_502/,
  );
});

test("an incomplete stream is reported, not silently accepted", async () => {
  globalThis.fetch = (async () => new Response(streamOf(['{"step":"backend","state":"active"}\n']))) as typeof fetch;
  await assert.rejects(
    () => provisionApply("https://cloud.example", { continuation: "c", accountId: "a", adopt: [] }, () => {}),
    /stream_incomplete/,
  );
});

test("resourceLabel names the resource kind", () => {
  assert.equal(resourceLabel({ kind: "d1", name: "flarepunk-data" }), "D1 database flarepunk-data");
  assert.equal(resourceLabel({ kind: "kv", name: "flarepunk-cache" }), "KV namespace flarepunk-cache");
  assert.equal(resourceLabel({ kind: "mcp", name: "flarepunk-mcp" }), "Worker flarepunk-mcp");
});
