import assert from "node:assert/strict";
import { test } from "node:test";
import { MCP_UNAVAILABLE, RELAY_DISCLOSURE, mcpUrlFor, relayUrlFor } from "./mcp-endpoint.ts";

const BACKEND = "https://flarepunk-runtime.example.workers.dev";

test("the MCP URL is the backend URL with the Worker label swapped", () => {
  assert.equal(mcpUrlFor(BACKEND), "https://flarepunk-mcp.example.workers.dev/mcp");
  // A trailing slash or a path on the stored backend URL does not change the derived Worker name.
  assert.equal(mcpUrlFor(`${BACKEND}/`), "https://flarepunk-mcp.example.workers.dev/mcp");
  assert.equal(mcpUrlFor(`${BACKEND}/connect/status`), "https://flarepunk-mcp.example.workers.dev/mcp");
  assert.equal(mcpUrlFor(` ${BACKEND} `), "https://flarepunk-mcp.example.workers.dev/mcp");
  // A hostname is case-insensitive, and the derived URL is the lowercase form.
  assert.equal(mcpUrlFor("https://flarepunk-runtime.Example.workers.dev"), "https://flarepunk-mcp.example.workers.dev/mcp");
});

test("the relay URL is the same installation behind mcp.flarepunk.com", () => {
  assert.equal(relayUrlFor(BACKEND), "https://mcp.flarepunk.com/example/mcp");
  assert.equal(relayUrlFor("https://flarepunk-runtime.demo.workers.dev"), "https://mcp.flarepunk.com/demo/mcp");
});

test("the relay ships with the hop it discloses", () => {
  assert.match(RELAY_DISCLOSURE, /pass through Flarepunk in memory/);
  assert.match(RELAY_DISCLOSURE, /workers\.dev URL/);
});

test("a backend that is not a workers.dev runtime has no MCP URL", () => {
  const unavailable = [
    "", // nothing stored yet
    "https://runtime.example.com", // a custom domain: the Worker name is not in the URL
    "http://localhost:8788", // the dev server
    "https://flarepunk-runtime.acme.example.com", // the label is right, the host is not workers.dev
    "https://my-worker.example.workers.dev", // an unexpected Worker name
    "https://flarepunk-mcp.example.workers.dev", // the MCP Worker's own URL, passed by mistake
    "https://flarepunk-runtime.acme.demo.workers.dev", // a subdomain that is not one DNS label
    "http://flarepunk-runtime.example.workers.dev", // never over plain http
    "not a url",
  ];
  for (const value of unavailable) {
    assert.equal(mcpUrlFor(value), null, value);
    assert.equal(relayUrlFor(value), null, value);
  }
  assert.match(MCP_UNAVAILABLE, /unavailable/);
});
