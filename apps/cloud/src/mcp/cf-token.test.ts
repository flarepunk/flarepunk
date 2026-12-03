import type { Env } from "../env.ts";
import { cfTokenFor, dropCachedToken, resetCfTokenCache, setCfTokenClock, type CfTokenOutcome } from "./cf-token.ts";
import { encryptToken } from "./crypto.ts";
import { createFakeD1 } from "./fake-d1.ts";
import type { McpIdentity } from "./tools.ts";

const cases: [string, () => Promise<void>][] = [];
function test(name: string, fn: () => Promise<void>): void {
  cases.push([name, fn]);
}
function assertEqual<T>(actual: T, expected: T, message: string): void {
  if (actual !== expected) throw new Error(`${message}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
}

const NOW = new Date().toISOString();
const KEY = btoa(String.fromCharCode(...new Uint8Array(32).fill(7)));
const identity: McpIdentity = { accountId: "acct", orgId: "org", connectionId: "tokconn", clientId: "client" };
const project = { connection_id: "cfc" };
const RECONNECT = "Reconnect required: sign in with Cloudflare again";
const SERVER = "Flarepunk could not use this Cloudflare connection; this has been logged";

async function setup(options: { withKey?: boolean; owner?: string; revoked?: boolean; refreshEnc?: string } = {}) {
  resetCfTokenCache();
  setCfTokenClock();
  const { db, sqlite } = createFakeD1();
  const env = {
    DB: db,
    OAUTH_CLIENT_ID: "dash-id",
    OAUTH_CLIENT_SECRET: "dash-secret",
    MCP_OAUTH_CLIENT_ID: "mcp-id",
    MCP_OAUTH_CLIENT_SECRET: "mcp-secret",
    MCP_OAUTH_REDIRECT_URI: "https://mcp.example.com/cb",
    ...(options.withKey === false ? {} : { TOKEN_ENCRYPTION_KEY: KEY }),
  } as Env;
  sqlite.exec(`INSERT INTO accounts (id, email, created_at) VALUES ('acct', 'a@x.com', '${NOW}'), ('other', 'o@x.com', '${NOW}')`);
  sqlite
    .prepare(
      "INSERT INTO cf_connections (id, owner_account_id, cf_user_id, cf_account_id, refresh_token_enc, scopes, revoked_at, created_at, updated_at) VALUES ('cfc', ?, 'u', 'cf-acct-1', ?, 's', ?, ?, ?)",
    )
    .run(options.owner ?? "acct", options.refreshEnc ?? (await encryptToken(KEY, "R0")), options.revoked ? NOW : null, NOW, NOW);
  return { env, sqlite };
}

/** Replaces fetch for one run; counts the calls so "no refresh attempted" is provable. */
async function withFetch<T>(handler: () => Response | Promise<Response>, run: (calls: () => number) => Promise<T>): Promise<T> {
  const real = globalThis.fetch;
  let count = 0;
  globalThis.fetch = (async () => {
    count++;
    return handler();
  }) as unknown as typeof fetch;
  try {
    return await run(() => count);
  } finally {
    globalThis.fetch = real;
  }
}

/** Captures console.error output for one run. */
async function captureErrors<T>(run: () => Promise<T>): Promise<{ value: T; logged: string[] }> {
  const real = console.error;
  const logged: string[] = [];
  console.error = (...args: unknown[]) => {
    logged.push(args.map(String).join(" "));
  };
  try {
    return { value: await run(), logged };
  } finally {
    console.error = real;
  }
}

function failure(outcome: CfTokenOutcome): { kind: string; message: string } {
  if (outcome.ok) throw new Error("expected a failure outcome");
  return { kind: outcome.kind, message: outcome.message };
}

const ok = () => Response.json({ access_token: "access-1", expires_in: 3600 });

test("owner mismatch is refused with the exact message and no refresh attempt", async () => {
  const { env } = await setup({ owner: "other" });
  await withFetch(ok, async (calls) => {
    const result = failure(await cfTokenFor(env, identity, project));
    assertEqual(result.kind, "owner_mismatch", "kind");
    assertEqual(result.message, "This Project uses another member's Cloudflare connection. Only that member can run Cloudflare tools on it.", "message");
    assertEqual(calls(), 0, "no Cloudflare call");
  });
});

test("missing connection row maps to not_found without a refresh", async () => {
  const { env } = await setup();
  await withFetch(ok, async (calls) => {
    const result = failure(await cfTokenFor(env, identity, { connection_id: "nope" }));
    assertEqual(result.kind, "not_found", "kind");
    assertEqual(result.message, "Connection not found", "message");
    assertEqual(calls(), 0, "no Cloudflare call");
  });
});

test("success returns the row's cf_account_id and expires_in", async () => {
  const { env } = await setup();
  await withFetch(ok, async () => {
    const result = await cfTokenFor(env, identity, project);
    assertEqual(result.ok, true, "ok");
    if (!result.ok) return;
    assertEqual(result.token, "access-1", "token");
    assertEqual(result.cfAccountId, "cf-acct-1", "cfAccountId");
    assertEqual(result.expiresIn, 3600, "expiresIn");
  });
});

test("expires_in absent gives null", async () => {
  const { env } = await setup();
  await withFetch(() => Response.json({ access_token: "access-1" }), async () => {
    const result = await cfTokenFor(env, identity, project);
    assertEqual(result.ok && result.expiresIn, null, "expiresIn");
  });
});

test("one refresh per call when the cache is reset between calls", async () => {
  const { env } = await setup();
  await withFetch(ok, async (calls) => {
    await cfTokenFor(env, identity, project);
    resetCfTokenCache();
    await cfTokenFor(env, identity, project);
    assertEqual(calls(), 2, "refresh calls");
  });
});

test("token cache: second call within TTL makes no refresh", async () => {
  const { env } = await setup();
  await withFetch(ok, async (calls) => {
    const first = await cfTokenFor(env, identity, project);
    const second = await cfTokenFor(env, identity, project);
    assertEqual(calls(), 1, "refresh calls");
    assertEqual(second.ok && second.token, "access-1", "cached token");
    assertEqual(second.ok && second.cfAccountId, "cf-acct-1", "cfAccountId from row");
    assertEqual(first.ok && second.ok && second.expiresIn, 3600, "expiresIn");
  });
});

test("token cache: a changed updated_at misses", async () => {
  const { env, sqlite } = await setup();
  await withFetch(ok, async (calls) => {
    await cfTokenFor(env, identity, project);
    sqlite.exec("UPDATE cf_connections SET updated_at = '2030-01-01T00:00:00.000Z' WHERE id = 'cfc'");
    await cfTokenFor(env, identity, project);
    assertEqual(calls(), 2, "refresh calls");
    await cfTokenFor(env, identity, project);
    assertEqual(calls(), 2, "re-cached under the new updated_at");
  });
});

test("token cache: a rotated refresh token keeps the new token cached", async () => {
  const { env } = await setup();
  await withFetch(() => Response.json({ access_token: "access-1", refresh_token: "R1", expires_in: 3600 }), async (calls) => {
    await cfTokenFor(env, identity, project);
    await cfTokenFor(env, identity, project);
    assertEqual(calls(), 1, "refresh calls after rotation");
  });
});

test("token cache: a revoked row is refused even when cached", async () => {
  const { env, sqlite } = await setup();
  await withFetch(ok, async (calls) => {
    await cfTokenFor(env, identity, project);
    sqlite.exec(`UPDATE cf_connections SET revoked_at = '${NOW}' WHERE id = 'cfc'`);
    const result = failure(await cfTokenFor(env, identity, project));
    assertEqual(result.kind, "reconnect", "kind");
    assertEqual(calls(), 1, "no further refresh");
  });
});

test("token cache: dropping the entry (Cloudflare 401) makes the next call refresh once", async () => {
  const { env } = await setup();
  await withFetch(ok, async (calls) => {
    await cfTokenFor(env, identity, project);
    dropCachedToken("cfc");
    await cfTokenFor(env, identity, project);
    assertEqual(calls(), 2, "refresh after drop");
    await cfTokenFor(env, identity, project);
    assertEqual(calls(), 2, "cached again");
  });
});

test("token cache: a refresh failure drops the entry", async () => {
  const { env } = await setup();
  let now = 0;
  setCfTokenClock(() => now);
  let respond: () => Response = ok;
  await withFetch(() => respond(), async (calls) => {
    await cfTokenFor(env, identity, project);
    now = 51 * 60 * 1000;
    respond = () => Response.json({ error: "server_error" }, { status: 503 });
    await captureErrors(() => cfTokenFor(env, identity, project));
    assertEqual(calls(), 2, "expired entry refreshed and failed");
    now = 0;
    respond = ok;
    await cfTokenFor(env, identity, project);
    assertEqual(calls(), 3, "failed refresh left nothing cached");
  });
});

test("token cache: TTL is 50 minutes, capped at expires_in - 600 s", async () => {
  const { env } = await setup();
  let now = 1_000;
  setCfTokenClock(() => now);
  let expiresIn = 3600;
  await withFetch(() => Response.json({ access_token: "access-1", expires_in: expiresIn }), async (calls) => {
    await cfTokenFor(env, identity, project);
    now = 1_000 + 50 * 60 * 1000 - 1;
    await cfTokenFor(env, identity, project);
    assertEqual(calls(), 1, "still cached just inside 50 min");
    now = 1_000 + 50 * 60 * 1000;
    await cfTokenFor(env, identity, project);
    assertEqual(calls(), 2, "expired at 50 min");

    resetCfTokenCache();
    expiresIn = 1200; // cap: 600 s
    now = 0;
    await cfTokenFor(env, identity, project);
    now = 599_999;
    await cfTokenFor(env, identity, project);
    assertEqual(calls(), 3, "cached inside expires_in - 600");
    now = 600_000;
    await cfTokenFor(env, identity, project);
    assertEqual(calls(), 4, "expired at expires_in - 600");
  });
});

test("token cache: no expires_in, or one under 600 s, is not cached", async () => {
  const { env } = await setup();
  await withFetch(() => Response.json({ access_token: "access-1" }), async (calls) => {
    await cfTokenFor(env, identity, project);
    await cfTokenFor(env, identity, project);
    assertEqual(calls(), 2, "refresh each call");
  });
});

test("revoked maps to reconnect", async () => {
  const { env } = await setup({ revoked: true });
  const result = failure(await cfTokenFor(env, identity, project));
  assertEqual(result.kind, "reconnect", "kind");
  assertEqual(result.message, RECONNECT, "message");
});

test("invalid_grant from Cloudflare maps to reconnect", async () => {
  const { env } = await setup();
  await withFetch(() => Response.json({ error: "invalid_grant", error_description: "secret-body" }, { status: 400 }), async () => {
    const { value } = await captureErrors(() => cfTokenFor(env, identity, project));
    const result = failure(value);
    assertEqual(result.kind, "reconnect", "kind");
    assertEqual(result.message, RECONNECT, "message");
  });
});

test("not_configured (no encryption key) maps to server and logs the code once", async () => {
  const { env } = await setup({ withKey: false });
  const { value, logged } = await captureErrors(() => cfTokenFor(env, identity, project));
  const result = failure(value);
  assertEqual(result.kind, "server", "kind");
  assertEqual(result.message, SERVER, "message");
  assertEqual(logged.length, 1, "console.error calls");
  assertEqual(logged[0]!.includes("not_configured"), true, "logged code");
});

test("decrypt_failed maps to server and logs the code once, never a token", async () => {
  const { env } = await setup({ refreshEnc: "not-a-valid-ciphertext" });
  const { value, logged } = await captureErrors(() => cfTokenFor(env, identity, project));
  const result = failure(value);
  assertEqual(result.kind, "server", "kind");
  assertEqual(result.message, SERVER, "message");
  assertEqual(logged.length, 1, "console.error calls");
  assertEqual(logged[0]!.includes("decrypt_failed"), true, "logged code");
  assertEqual(logged[0]!.includes("not-a-valid-ciphertext"), false, "no token in log");
});

test("refresh_failed (Cloudflare 5xx) maps to unavailable", async () => {
  const { env } = await setup();
  await withFetch(() => Response.json({ error: "server_error", error_description: "secret-body" }, { status: 503 }), async () => {
    const { value } = await captureErrors(() => cfTokenFor(env, identity, project));
    const result = failure(value);
    assertEqual(result.kind, "unavailable", "kind");
    assertEqual(result.message, "Cloudflare unavailable, retry", "message");
  });
});

test("refresh not_found (row vanishes after the owner read) maps to not_found", async () => {
  const { env } = await setup();
  const realDb = env.DB;
  let ownerReads = 0;
  // The first cf_connections read (owner check) hits the real row; the refresh's own read sees it gone.
  env.DB = {
    prepare(sql: string) {
      const statement = realDb.prepare(sql);
      if (!sql.startsWith("SELECT refresh_token_enc")) return statement;
      ownerReads++;
      return { bind: () => ({ first: async () => null }) } as unknown as D1PreparedStatement;
    },
    batch: realDb.batch.bind(realDb),
  } as unknown as D1Database;
  const result = failure(await cfTokenFor(env, identity, project));
  assertEqual(ownerReads, 1, "refresh read intercepted");
  assertEqual(result.kind, "not_found", "kind");
  assertEqual(result.message, "Connection not found", "message");
});

test("logs expires_in once per refresh, and null when absent", async () => {
  const { env } = await setup();
  const real = console.log;
  const logged: unknown[][] = [];
  console.log = (...args: unknown[]) => {
    logged.push(args);
  };
  try {
    await withFetch(ok, async () => {
      await cfTokenFor(env, identity, project);
    });
    resetCfTokenCache();
    await withFetch(() => Response.json({ access_token: "access-1" }), async () => {
      await cfTokenFor(env, identity, project);
    });
  } finally {
    console.log = real;
  }
  assertEqual(logged.length, 2, "one log per refresh");
  assertEqual(JSON.stringify(logged[0]), JSON.stringify(["cf_token_expires_in", 3600]), "first log");
  assertEqual(JSON.stringify(logged[1]), JSON.stringify(["cf_token_expires_in", null]), "null logged");
});

for (const [name, fn] of cases) {
  await fn();
  console.log(`ok - ${name}`);
}
console.log("cf-token tests passed");
