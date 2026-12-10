import assert from "node:assert/strict";
import { test } from "node:test";
import { approveBody, approveConsent, consentBackend, denyUrl, readConsentRequest, redirectHost } from "./oauth-consent.ts";
import { setRuntimeSession } from "./runtime-session.ts";

const BACKEND = "https://flarepunk-runtime.example.workers.dev";
const QUERY =
  "?client_id=client-1&client_name=Cursor&redirect_uri=https%3A%2F%2Fclient.example%2Fcb%3Fx%3D1" +
  "&state=state-1&code_challenge=challenge-1&code_challenge_method=S256&scope=projects.read+activity.read";

function memoryStore(): Storage {
  const values = new Map<string, string>();
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => void values.set(key, value),
    removeItem: (key: string) => void values.delete(key),
  } as unknown as Storage;
}

/** A signed-in runtime: a stored backend URL and a live bearer. */
function harness(): void {
  const local = memoryStore();
  (globalThis as unknown as { localStorage: Storage }).localStorage = local;
  (globalThis as unknown as { sessionStorage: Storage }).sessionStorage = memoryStore();
  local.setItem("fp-runtime-url", BACKEND);
  setRuntimeSession({ token: "bearer-1", expiresAt: new Date(Date.now() + 3_600_000).toISOString() });
}

function recordFetch(response: () => Response): { calls: { url: string; init: RequestInit }[] } {
  const calls: { url: string; init: RequestInit }[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
    calls.push({ url: String(input), init });
    return response();
  }) as typeof fetch;
  return { calls };
}

test("the consent query carries the client, the redirect and the PKCE challenge", () => {
  const request = readConsentRequest(QUERY);
  assert.deepEqual(request, {
    clientId: "client-1",
    clientName: "Cursor",
    redirectUri: "https://client.example/cb?x=1",
    state: "state-1",
    scope: "projects.read activity.read",
    codeChallenge: "challenge-1",
    responseType: "code",
    runtime: "",
  });
  assert.equal(redirectHost(request.redirectUri), "client.example");
  assert.deepEqual(approveBody(request), {
    response_type: "code",
    client_id: "client-1",
    redirect_uri: "https://client.example/cb?x=1",
    state: "state-1",
    scope: "projects.read activity.read",
    code_challenge: "challenge-1",
    code_challenge_method: "S256",
  });
});

test("an incomplete or unregistered-looking query is refused", () => {
  assert.throws(() => readConsentRequest(""), /invalid_request/);
  assert.throws(() => readConsentRequest("?client_id=c&redirect_uri=https%3A%2F%2Fclient.example%2Fcb"), /invalid_request/);
  assert.throws(
    () => readConsentRequest("?client_id=c&redirect_uri=https%3A%2F%2Fclient.example%2Fcb&state=s&code_challenge=k&code_challenge_method=plain"),
    /invalid_request/,
  );
  assert.throws(
    () => readConsentRequest("?client_id=c&redirect_uri=https%3A%2F%2Fclient.example%2Fcb&state=s&code_challenge=k&response_type=token"),
    /invalid_request/,
  );
  // A link cannot send the browser to a plain-http host or a non-web scheme.
  assert.throws(
    () => readConsentRequest("?client_id=c&redirect_uri=http%3A%2F%2Fclient.example%2Fcb&state=s&code_challenge=k"),
    /invalid_request/,
  );
  assert.throws(
    () => readConsentRequest("?client_id=c&redirect_uri=javascript%3Aalert(1)&state=s&code_challenge=k"),
    /invalid_request/,
  );
  // Loopback http is what a local MCP client registers with.
  assert.equal(
    readConsentRequest("?client_id=c&redirect_uri=http%3A%2F%2F127.0.0.1%3A33418%2Fcb&state=s&code_challenge=k").redirectUri,
    "http://127.0.0.1:33418/cb",
  );
});

test("the runtime that sent the browser here travels in the query", () => {
  const request = readConsentRequest(`${QUERY}&runtime=${encodeURIComponent(BACKEND)}`);
  assert.equal(request.runtime, BACKEND);
  assert.equal(consentBackend(request.runtime, BACKEND), "match");
  assert.equal(consentBackend(request.runtime, `${BACKEND}/`), "match", "the trailing slash does not make it another backend");
  assert.equal(consentBackend(request.runtime, "https://flarepunk-runtime.demo.workers.dev"), "mismatch");
});

test("a claim that is not a backend URL is refused, and no claim is not a mismatch", () => {
  assert.equal(consentBackend("", BACKEND), "unknown", "an older runtime does not name itself");
  assert.equal(consentBackend(BACKEND, ""), "unknown", "a new browser has no backend to compare with");
  assert.equal(consentBackend("javascript:alert(1)", BACKEND), "mismatch");
  assert.equal(consentBackend("http://client.example", BACKEND), "mismatch");
});

test("denying goes back to the client with access_denied and never calls the runtime", () => {
  harness();
  const { calls } = recordFetch(() => Response.json({ redirect: "https://client.example/cb?code=leaked" }));
  const request = readConsentRequest(QUERY);

  const url = new URL(denyUrl(request));

  assert.equal(url.origin + url.pathname, "https://client.example/cb");
  assert.equal(url.searchParams.get("error"), "access_denied");
  assert.equal(url.searchParams.get("state"), "state-1");
  assert.equal(url.searchParams.get("x"), "1", "the client's own query parameters survive");
  assert.equal(url.searchParams.get("code"), null);
  assert.equal(calls.length, 0, "denying mints nothing");
});

test("approving posts the parameters with the bearer and returns the client redirect", async () => {
  harness();
  const { calls } = recordFetch(() => Response.json({ redirect: "https://client.example/cb?x=1&code=abc&state=state-1" }));

  const redirect = await approveConsent(BACKEND, readConsentRequest(QUERY));

  assert.equal(redirect, "https://client.example/cb?x=1&code=abc&state=state-1");
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.url, `${BACKEND}/oauth/authorize/approve`);
  assert.equal(calls[0]!.init.method, "POST");
  assert.equal(calls[0]!.init.credentials, "omit");
  assert.equal(new Headers(calls[0]!.init.headers).get("authorization"), "Bearer bearer-1");
  assert.deepEqual(JSON.parse(String(calls[0]!.init.body)), approveBody(readConsentRequest(QUERY)));
});

test("an approve the runtime refuses is an error, not a redirect", async () => {
  harness();
  recordFetch(() => Response.json({ error: "invalid_client" }, { status: 400 }));

  await assert.rejects(() => approveConsent(BACKEND, readConsentRequest(QUERY)), /invalid_client/);
});
