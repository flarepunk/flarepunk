// `flarepunk connect`: the dashboard owns sign-in, so the CLI prints the URL; `connect status` reads the runtime URL the
// user stored and asks that runtime for its health.
import assert from "node:assert/strict";
import { test } from "node:test";
import { connect, dashboardOrigin, disconnect, runtimeOrigin } from "./connect.ts";

const RUNTIME = "https://flarepunk-runtime.example.workers.dev";

type Captured = { out: string[]; restore: () => void };

function captureStdout(): Captured {
  const out: string[] = [];
  const real = process.stdout.write;
  process.stdout.write = ((chunk: string | Uint8Array) => {
    out.push(String(chunk));
    return true;
  }) as typeof process.stdout.write;
  return { out, restore: () => void (process.stdout.write = real) };
}

/** Replaces `globalThis.fetch` with one answer and records the URLs it was asked for. */
function stubFetch(response: () => Response): { urls: string[]; restore: () => void } {
  const urls: string[] = [];
  const real = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    urls.push(String(input));
    return response();
  }) as typeof fetch;
  return { urls, restore: () => void (globalThis.fetch = real) };
}

function withEnv(values: Record<string, string | undefined>, fn: () => Promise<void>): Promise<void> {
  const keys = ["FLAREPUNK_RUNTIME_URL", "FLAREPUNK_DASHBOARD_ORIGIN"];
  const before = new Map(keys.map((key) => [key, process.env[key]]));
  for (const [key, value] of Object.entries(values)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  return fn().finally(() => {
    for (const [key, value] of before) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
}

test("connect status reads FLAREPUNK_RUNTIME_URL and calls its /health", async () => {
  const stdout = captureStdout();
  const fetched = stubFetch(() => Response.json({ ok: true, version: "1.2.3", schema: 7, installed: true }));
  try {
    await withEnv({ FLAREPUNK_RUNTIME_URL: `${RUNTIME}/` }, () => connect("status"));
  } finally {
    stdout.restore();
    fetched.restore();
  }
  assert.deepEqual(fetched.urls, [`${RUNTIME}/health`]);
  assert.deepEqual(stdout.out, [`runtime: ${RUNTIME}\n`, "version: 1.2.3\n", "schema: 7\n", "installed: yes\n"]);
});

test("connect status reports a runtime that is not installed and a health that fails", async () => {
  const stdout = captureStdout();
  const fetched = stubFetch(() => Response.json({ ok: true, version: "1.2.3", schema: 7, installed: false }));
  try {
    await withEnv({ FLAREPUNK_RUNTIME_URL: RUNTIME }, () => connect("status"));
  } finally {
    stdout.restore();
    fetched.restore();
  }
  assert.equal(stdout.out.includes("installed: no\n"), true);

  const failing = stubFetch(() => new Response("", { status: 502 }));
  try {
    await withEnv({ FLAREPUNK_RUNTIME_URL: RUNTIME }, async () => {
      await assert.rejects(() => connect("status"), /connect_status_failed/);
    });
  } finally {
    failing.restore();
  }
});

test("connect status needs a runtime URL and never guesses one", async () => {
  await withEnv({ FLAREPUNK_RUNTIME_URL: undefined }, async () => {
    await assert.rejects(() => connect("status"), /missing_runtime_url/);
    assert.throws(() => runtimeOrigin(), /missing_runtime_url/);
  });
});

test("connect prints the dashboard's connect screen", async () => {
  const stdout = captureStdout();
  try {
    await withEnv({ FLAREPUNK_DASHBOARD_ORIGIN: undefined }, () => connect());
    await withEnv({ FLAREPUNK_DASHBOARD_ORIGIN: "https://dash.example.com/" }, () => connect());
  } finally {
    stdout.restore();
  }
  assert.deepEqual(stdout.out, ["Sign in at https://app.flarepunk.com/connect\n", "Sign in at https://dash.example.com/connect\n"]);
  assert.equal(dashboardOrigin(), "https://app.flarepunk.com", "no dashboard env var: the hosted default");
});

test("disconnect points at the dashboard instead of calling a route that no longer exists", async () => {
  const stdout = captureStdout();
  const fetched = stubFetch(() => Response.json({}));
  try {
    await withEnv({ FLAREPUNK_DASHBOARD_ORIGIN: "https://dash.example.com" }, () => disconnect());
  } finally {
    stdout.restore();
    fetched.restore();
  }
  assert.deepEqual(stdout.out, ["Disconnecting is done in the dashboard: https://dash.example.com/connect\n"]);
  assert.deepEqual(fetched.urls, [], "no cloud route is called");
});
