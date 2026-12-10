// The MCP Worker is a front door and nothing else: it forwards the MCP and OAuth paths to the runtime over the service
// binding with the two trust headers, and answers 404 for everything else without touching the runtime.
import assert from "node:assert/strict";
import { test } from "node:test";
import worker, { forwards, runtimeOrigin, type Env } from "../index.ts";

const MCP_URL = "https://flarepunk-mcp.example.workers.dev";

function harness(options: { installationId?: string } = {}): { env: Env; forwarded: Request[] } {
  const forwarded: Request[] = [];
  const env = {
    INSTALLATION_ID: options.installationId ?? "installation-1",
    RUNTIME: {
      fetch: async (request: Request) => {
        forwarded.push(request);
        return Response.json({ from: "runtime" }, { status: 200, headers: { "x-runtime": "1" } });
      },
    },
  } as unknown as Env;
  return { env, forwarded };
}

test("/mcp is forwarded with its path, query, method, body and bearer, and the two trust headers", async () => {
  const { env, forwarded } = harness();
  const response = await worker.fetch(
    new Request(`${MCP_URL}/mcp?session=abc`, {
      method: "POST",
      headers: { authorization: "Bearer runtime-token", "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    }),
    env,
  );

  assert.equal(response.status, 200, "the runtime's answer comes back unchanged");
  assert.equal(response.headers.get("x-runtime"), "1");
  assert.deepEqual(await response.json(), { from: "runtime" });

  assert.equal(forwarded.length, 1);
  const sent = forwarded[0]!;
  assert.equal(new URL(sent.url).pathname, "/mcp");
  assert.equal(new URL(sent.url).search, "?session=abc");
  assert.equal(new URL(sent.url).host, "flarepunk-runtime.example.workers.dev", "only the host is rewritten");
  assert.equal(sent.method, "POST");
  assert.equal(sent.headers.get("authorization"), "Bearer runtime-token");
  assert.equal(sent.headers.get("accept"), "application/json");
  assert.deepEqual(await sent.json(), { jsonrpc: "2.0", id: 1, method: "tools/list" });
  assert.equal(sent.headers.get("x-flarepunk-front-door"), MCP_URL, "the runtime advertises this Worker's URL");
  assert.equal(sent.headers.get("x-flarepunk-installation"), "installation-1");
});

test("the OAuth paths an MCP client needs are forwarded too", async () => {
  const { env, forwarded } = harness();
  for (const path of [
    "/.well-known/oauth-protected-resource",
    "/.well-known/oauth-authorization-server",
    "/oauth/register",
    "/oauth/authorize",
    "/oauth/token",
  ]) {
    const response = await worker.fetch(new Request(`${MCP_URL}${path}`, { method: path === "/oauth/authorize" ? "GET" : "POST" }), env);
    assert.equal(response.status, 200, path);
  }
  assert.deepEqual(
    forwarded.map((request) => new URL(request.url).pathname),
    [
      "/.well-known/oauth-protected-resource",
      "/.well-known/oauth-authorization-server",
      "/oauth/register",
      "/oauth/authorize",
      "/oauth/token",
    ],
  );
});

test("everything else is a 404 and never reaches the runtime", async () => {
  const { env, forwarded } = harness();
  for (const path of ["/", "/connect/status", "/oauth/authorize/approve", "/v1/projects", "/.well-known/webfinger"]) {
    const response = await worker.fetch(new Request(`${MCP_URL}${path}`), env);
    assert.equal(response.status, 404, path);
    assert.deepEqual(await response.json(), { error: "not_found" }, path);
  }
  assert.deepEqual(forwarded, []);
});

test("a Worker without an installation id forwards no claim, so the runtime trusts no front door", async () => {
  const { env, forwarded } = harness({ installationId: "" });
  await worker.fetch(new Request(`${MCP_URL}/mcp`, { method: "POST", body: "{}" }), env);
  assert.equal(forwarded.length, 1);
  assert.equal(forwarded[0]!.headers.get("x-flarepunk-installation"), null);
  assert.equal(forwarded[0]!.headers.get("x-flarepunk-front-door"), MCP_URL, "the origin is still disclosed");
});

test("the runtime origin is derived from this Worker's own workers.dev name, and not from a custom domain", () => {
  assert.equal(runtimeOrigin(new URL(MCP_URL)), "https://flarepunk-runtime.example.workers.dev");
  assert.equal(runtimeOrigin(new URL("http://flarepunk-mcp.localhost:8789")), "http://flarepunk-runtime.localhost:8789");
  assert.equal(runtimeOrigin(new URL("https://mcp.example.com")), null);
  assert.equal(runtimeOrigin(new URL("https://flarepunk-mcp.")), null);
});

test("the forwarded path set is exactly the MCP surface", () => {
  assert.equal(forwards("/mcp"), true);
  assert.equal(forwards("/.well-known/oauth-protected-resource"), true);
  assert.equal(forwards("/oauth/token"), true);
  assert.equal(forwards("/mcp/extra"), false);
  assert.equal(forwards("/oauth/authorize/approve"), false);
});
