// The opt-in MCP relay: it proxies only the label/mcp shape, strips the client's network metadata, never adds the
// front-door claim, and holds no storage. The storage rule is a boundary rule, so it is asserted in
// boundary-rules.test.ts next to the provisioner's; this file stays free of Node built-ins, which the Workers-typed
// tsconfig of this app does not declare.
import { isCloudRoute, relayTarget } from "./allowlist.ts";
import type { Env } from "./env.ts";
import worker from "./index.ts";
import { relay } from "./relay.ts";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}
function assertEqual<T>(actual: T, expected: T, message: string): void {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) throw new Error(`${message}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
}

const cases: [string, () => Promise<void>][] = [];
const test = (name: string, fn: () => Promise<void>) => void cases.push([name, fn]);

/** The relay logs one status line per hop; the suite does not need it on stdout. */
function quiet(): () => void {
  const real = console.error;
  console.error = () => {};
  return () => void (console.error = real);
}

/** Records the outgoing hop and answers like the user's MCP Worker would. */
function stubFetch(response: () => Response = () => new Response("ok", { status: 200 })): {
  calls: { url: string; init: RequestInit }[];
  restore: () => void;
} {
  const calls: { url: string; init: RequestInit }[] = [];
  const real = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(input), init: init ?? {} });
    return response();
  }) as typeof fetch;
  return { calls, restore: () => void (globalThis.fetch = real) };
}

test("only the relay's shape is a relay path, and the label must be a DNS label", async () => {
  assertEqual(relayTarget("/acme/mcp"), { label: "acme", path: "/mcp" }, "a workers.dev subdomain label");
  assertEqual(relayTarget("/acme/oauth/token"), { label: "acme", path: "/oauth/token" }, "oauth");
  assertEqual(relayTarget("/acme/.well-known/oauth-authorization-server"), { label: "acme", path: "/.well-known/oauth-authorization-server" }, "metadata");
  for (const path of [
    "/mcp",
    "/SHOP/mcp",
    "/shop_1/mcp",
    "/shop.example.com/mcp",
    `/${"a".repeat(64)}/mcp`,
    "/acme/mcp/extra",
    "/acme/connect/status",
    "/acme/",
    "/acme",
    "/../mcp",
  ]) {
    assertEqual(relayTarget(path), null, `refused ${path}`);
    assertEqual(isCloudRoute("GET", path), false, `not a cloud route: ${path}`);
  }
});

test("a bad label is a 404 from the Worker, and the runtime is never reached", async () => {
  const stub = stubFetch();
  try {
    const relayed = await relay(new Request("https://mcp.example.com/Shop/mcp"), "/Shop/mcp", "");
    assertEqual(relayed, null, "not the relay's shape");
    assertEqual(stub.calls.length, 0, "no hop");
  } finally {
    stub.restore();
  }
});

test("a relay request is proxied to the label's MCP Worker with the path and query", async () => {
  const stub = stubFetch(() => new Response("runtime answer", { status: 200, headers: { "x-mcp": "1" } }));
  const restore = quiet();
  try {
    const request = new Request("https://mcp.example.com/acme/mcp?session=abc", {
      method: "POST",
      headers: { authorization: "Bearer runtime-token", "content-type": "application/json", "cf-connecting-ip": "203.0.113.7" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    const response = await relay(request, "/acme/mcp", "?session=abc");
    assert(response !== null, "the path is the relay's shape");
    assertEqual(response!.status, 200, "the Worker's answer comes back");
    assertEqual(await response!.text(), "runtime answer", "the body is passed through");

    assertEqual(stub.calls.length, 1, "one hop");
    assertEqual(stub.calls[0]!.url, "https://flarepunk-mcp.acme.workers.dev/mcp?session=abc", "label, path and query");
    assertEqual(stub.calls[0]!.init.method, "POST", "method preserved");
    assertEqual(stub.calls[0]!.init.redirect, "manual", "the OAuth redirect belongs to the client");
    const headers = stub.calls[0]!.init.headers as Headers;
    assertEqual(headers.get("authorization"), "Bearer runtime-token", "the client's own credential is forwarded");
    assertEqual(headers.get("cf-connecting-ip"), null, "the client's network metadata is stripped");
    assertEqual(headers.get("x-flarepunk-front-door"), null, "the relay never claims a front door");
    assertEqual(headers.get("x-flarepunk-installation"), null, "the relay never claims an installation");
  } finally {
    stub.restore();
    restore();
  }
});

test("the OAuth paths are relayed too, with no method of their own", async () => {
  const stub = stubFetch();
  const restore = quiet();
  try {
    const request = new Request("https://mcp.example.com/acme/oauth/authorize?client_id=c1", { method: "GET" });
    const response = await relay(request, "/acme/oauth/authorize", "?client_id=c1");
    assert(response !== null, "oauth is relayed");
    assertEqual(stub.calls[0]!.url, "https://flarepunk-mcp.acme.workers.dev/oauth/authorize?client_id=c1", "target");
    assertEqual(stub.calls[0]!.init.method, "GET", "method preserved");
  } finally {
    stub.restore();
    restore();
  }
});

test("a hop that fails is a 502 with a code, not a stack trace", async () => {
  const real = globalThis.fetch;
  globalThis.fetch = (async () => {
    throw new Error("dial tcp: no such Worker");
  }) as typeof fetch;
  const logged: string[] = [];
  const realError = console.error;
  console.error = (...args: unknown[]) => void logged.push(args.map((arg) => String(arg)).join(" "));
  try {
    const response = await relay(new Request("https://mcp.example.com/acme/mcp"), "/acme/mcp", "");
    assert(response !== null, "the path is the relay's shape");
    assertEqual(response!.status, 502, "a failed hop is a gateway error");
    assertEqual(await response!.json(), { error: "relay_failed" }, "a code, not the upstream message");
    assert(!logged.join("\n").includes("no such Worker"), "the upstream message is never logged");
  } finally {
    globalThis.fetch = real;
    console.error = realError;
  }
});

test("the Worker's entry point relays the label/mcp shape and 404s a bad label", async () => {
  const stub = stubFetch(() => new Response("ok", { status: 200 }));
  const restore = quiet();
  try {
    const proxied = await worker.fetch(new Request("https://mcp.example.com/acme/mcp"), {} as Env);
    assertEqual(proxied.status, 200, "relayed");
    const rejected = await worker.fetch(new Request("https://mcp.example.com/ACME/mcp"), {} as Env);
    assertEqual(rejected.status, 404, "a bad label is a 404");
    assertEqual(stub.calls.length, 1, "only the good label made a hop");
  } finally {
    stub.restore();
    restore();
  }
});

for (const [name, fn] of cases) {
  await fn();
  console.log(`ok - ${name}`);
}
console.log("relay tests passed");
