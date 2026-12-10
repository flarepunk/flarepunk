// The runtime updater: a signed manifest is trusted only when its Ed25519 signature verifies, both bundles match the
// sha256 the manifest pins, and the re-upload keeps every binding the script already had. The tests generate their own
// keypair and pass it through `options.keys`, so nothing here depends on the placeholder key that ships in
// RELEASE_PUBLIC_KEYS.
import assert from "node:assert/strict";
import { test } from "node:test";
import { canonicalManifest, type ReleaseManifest, type SignedManifest } from "@flarepunk/core";
import { sha256, sha256Bytes } from "../crypto.ts";
import type { Env } from "../env.ts";
import worker from "../index.ts";
import { MIGRATIONS } from "../migrations-data.ts";
import {
  applyUpdate,
  KEYS_KEY,
  LATEST_KEY,
  PENDING_MCP_KEY,
  refreshLatest,
  UPDATE_FAILED_KEY,
  uploadPendingMcp,
} from "../update.ts";
import { createEmptyD1, createFakeKv, createRuntimeD1, type FakeD1 } from "./fake-d1.ts";

const ORIGIN = "https://releases.example.com";
const RUNTIME_URL = "https://flarepunk-runtime.example.workers.dev";
const ACCOUNT = "account-1";
const KEY_ID = "test-key";
const NEXT_KEY_ID = "next-key";
const NOW = "2026-02-01T10:00:00.000Z";

const RUNTIME_BYTES = new TextEncoder().encode("export default { fetch: () => new Response('v1.1.0') };\n");
const MCP_BYTES = new TextEncoder().encode("export default { fetch: () => new Response('mcp v1.1.0') };\n");

type Keypair = { keys: Record<string, string>; publicKey: string; privateKey: CryptoKey };

async function newKeypair(): Promise<Keypair> {
  const pair = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair;
  const publicKey = base64(await crypto.subtle.exportKey("raw", pair.publicKey));
  return { keys: { [KEY_ID]: publicKey }, publicKey, privateKey: pair.privateKey };
}

function base64(bytes: ArrayBuffer | Uint8Array): string {
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let binary = "";
  for (const byte of view) binary += String.fromCharCode(byte);
  return btoa(binary);
}

async function signWith(key: Keypair, manifest: ReleaseManifest, keyId = KEY_ID): Promise<SignedManifest> {
  const signature = await crypto.subtle.sign(
    { name: "Ed25519" },
    key.privateKey,
    new TextEncoder().encode(canonicalManifest(manifest)),
  );
  return { manifest, signature: base64(signature), keyId };
}

async function manifestFor(overrides: Partial<ReleaseManifest> = {}): Promise<ReleaseManifest> {
  return {
    version: "1.1.0",
    schema: MIGRATIONS.at(-1)!.version,
    minDashboard: "0.1.0",
    breaking: false,
    runtime: { url: "v1.1.0/runtime/index.js", sha256: await sha256Bytes(RUNTIME_BYTES) },
    mcp: { url: "v1.1.0/mcp/index.js", sha256: await sha256Bytes(MCP_BYTES) },
    migrations: MIGRATIONS.map(({ version, name, checksum }) => ({ version, name, checksum })),
    publishedAt: NOW,
    ...overrides,
  };
}

const RUNTIME_SETTINGS = {
  bindings: [
    { type: "d1", name: "DB", id: "database-1" },
    { type: "kv_namespace", name: "CACHE", namespace_id: "namespace-1" },
    { type: "browser", name: "BROWSER" },
    { type: "service", name: "AGENTS", service: "flarepunk-mcp" },
    { type: "plain_text", name: "INSTALLATION_ID", text: "installation-1" },
    { type: "plain_text", name: "CF_ACCOUNT_ID", text: ACCOUNT },
    { type: "plain_text", name: "RUNTIME_VERSION", text: "1.0.0" },
    { type: "secret_text", name: "FIELD_KEY" },
  ],
  compatibility_date: "2026-10-01",
  compatibility_flags: ["nodejs_compat"],
  tags: ["flarepunk"],
};

const MCP_SETTINGS = {
  bindings: [
    { type: "service", name: "RUNTIME", service: "flarepunk-runtime" },
    { type: "plain_text", name: "INSTALLATION_ID", text: "installation-1" },
    { type: "secret_text", name: "SOMETHING" },
  ],
  compatibility_date: "2026-10-01",
  tags: ["flarepunk"],
};

type Call = { url: string; method: string; form: FormData | null };

type Routes = {
  manifest?: unknown;
  bundles?: Record<string, Uint8Array>;
  runtimeSettings?: unknown;
  mcpSettings?: unknown;
  uploadStatus?: number;
};

/** Every Cloudflare and releases call the updater can make, with the requests it made and the multipart forms it sent. */
function stubNetwork(routes: Routes) {
  const real = globalThis.fetch;
  const calls: Call[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    const form = init?.body instanceof FormData ? init.body : null;
    calls.push({ url, method, form });
    if (url.endsWith("/manifest.json")) {
      return routes.manifest === undefined ? new Response("missing", { status: 404 }) : Response.json(routes.manifest);
    }
    const bundle = routes.bundles?.[new URL(url).pathname];
    if (bundle) return new Response(bundle);
    if (url.includes("/workers/scripts/flarepunk-runtime/settings")) {
      return Response.json({ result: routes.runtimeSettings ?? RUNTIME_SETTINGS });
    }
    if (url.includes("/workers/scripts/flarepunk-mcp/settings")) {
      return routes.mcpSettings === null ? new Response(null, { status: 404 }) : Response.json({ result: routes.mcpSettings ?? MCP_SETTINGS });
    }
    if (method === "PUT" && /\/workers\/scripts\/flarepunk-(runtime|mcp)$/.test(url)) {
      return new Response(null, { status: routes.uploadStatus ?? 200 });
    }
    throw new Error(`unexpected ${method} ${url}`);
  }) as typeof fetch;
  return { calls, restore: () => void (globalThis.fetch = real) };
}

function metadataOf(call: Call): Record<string, unknown> {
  assert.ok(call.form, `expected a multipart upload to ${call.url}`);
  return JSON.parse(String(call.form.get("metadata"))) as Record<string, unknown>;
}

type Harness = { env: Env; sqlite: FakeD1["sqlite"] };

/** A booted runtime: schema and ledger applied, and a live (plaintext, self-hosted) grant so Cloudflare calls have a token. */
async function harness(options: { db?: FakeD1; version?: string } = {}): Promise<Harness> {
  const { db, sqlite } = options.db ?? createRuntimeD1();
  // A database the migrator has not touched yet has no `grant` table; the caller then has no token, which is fine.
  const granted = sqlite.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'grant'").get();
  if (granted) {
    sqlite
      .prepare(
        "INSERT INTO grant (id, cf_user_id, account_id, scopes, refresh_token_enc, access_token_enc, access_expires_at, updated_at) VALUES (1, 'user-1', ?, 'd1.read', 'refresh-1', 'access-1', ?, ?)",
      )
      .run(ACCOUNT, new Date(Date.now() + 3_600_000).toISOString(), NOW);
  }
  const env = {
    DB: db,
    CACHE: createFakeKv().kv,
    RELEASES_ORIGIN: ORIGIN,
    CF_ACCOUNT_ID: ACCOUNT,
    DASHBOARD_ORIGINS: "https://app.example.com",
    RUNTIME_VERSION: options.version ?? "1.0.0",
  } as Env;
  return { env, sqlite };
}

function setting(sqlite: FakeD1["sqlite"], key: string): unknown {
  const row = sqlite.prepare("SELECT value FROM settings WHERE key = ?").get(key) as { value: string } | undefined;
  return row ? JSON.parse(row.value) : null;
}

/**
 * Trusts a test key the way a verified release does: through settings `release_keys_extra`, which only a verified
 * manifest's `nextKeys` ever writes. The private halves stay in this file, so the shipped placeholder key signs nothing.
 */
async function trustKey(env: Env, key: Keypair): Promise<void> {
  await env.DB.prepare("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
    .bind(KEYS_KEY, JSON.stringify([key.publicKey]))
    .run();
}

function uploads(calls: Call[], script: string): Call[] {
  return calls.filter((call) => call.method === "PUT" && call.url.endsWith(`/workers/scripts/${script}`));
}

function bundles(): Record<string, Uint8Array> {
  return {
    "/v1.1.0/runtime/index.js": RUNTIME_BYTES,
    "/v1.1.0/mcp/index.js": MCP_BYTES,
  };
}

test("a newer signed release is uploaded with the bindings the script already has", async () => {
  const { env, sqlite } = await harness();
  const key = await newKeypair();
  const signed = await signWith(key, await manifestFor());
  const stub = stubNetwork({ manifest: signed, bundles: bundles() });
  try {
    const result = await applyUpdate(env, { keys: key.keys });
    assert.deepEqual(result, { updated: true, version: "1.1.0" });

    const [upload] = uploads(stub.calls, "flarepunk-runtime");
    assert.ok(upload, "the runtime script was re-uploaded");
    const metadata = metadataOf(upload);
    assert.equal(metadata.main_module, "index.js");
    assert.equal(metadata.compatibility_date, "2026-10-01");
    assert.deepEqual(metadata.compatibility_flags, ["nodejs_compat"]);
    assert.deepEqual(metadata.keep_bindings, ["secret_text"], "the runtime's own secrets survive the upload");
    assert.deepEqual(metadata.tags, ["flarepunk"]);
    assert.deepEqual(metadata.bindings, [
      { type: "d1", name: "DB", id: "database-1" },
      { type: "kv_namespace", name: "CACHE", namespace_id: "namespace-1" },
      { type: "browser", name: "BROWSER" },
      { type: "service", name: "AGENTS", service: "flarepunk-mcp" },
      { type: "plain_text", name: "INSTALLATION_ID", text: "installation-1" },
      { type: "plain_text", name: "CF_ACCOUNT_ID", text: ACCOUNT },
      { type: "plain_text", name: "RUNTIME_VERSION", text: "1.1.0" },
    ]);

    const module = upload.form!.get("index.js") as File;
    assert.equal(module.name, "index.js");
    assert.equal(await module.text(), new TextDecoder().decode(RUNTIME_BYTES), "the module is the bundle the manifest pins");

    assert.deepEqual(setting(sqlite, PENDING_MCP_KEY), {
      version: "1.1.0",
      url: "v1.1.0/mcp/index.js",
      sha256: await sha256Bytes(MCP_BYTES),
    });
    const latest = setting(sqlite, LATEST_KEY) as { version: string; breaking: boolean; schema: number; checkedAt: number };
    assert.equal(latest.version, "1.1.0");
    assert.equal(latest.breaking, false);
    assert.equal(latest.schema, MIGRATIONS.at(-1)!.version);
    assert.ok(Math.abs(Date.now() - latest.checkedAt) < 60_000, "the cache records when it was checked");
    assert.equal(setting(sqlite, UPDATE_FAILED_KEY), null);
    assert.equal(uploads(stub.calls, "flarepunk-mcp").length, 0, "the MCP Worker waits for the new runtime to migrate");
  } finally {
    stub.restore();
  }
});

test("a manifest signed by an untrusted key uploads nothing and records update_failed", async () => {
  const { env, sqlite } = await harness();
  const trusted = await newKeypair();
  const impostor = await newKeypair();
  const signed = await signWith(impostor, await manifestFor());
  const stub = stubNetwork({ manifest: signed, bundles: bundles() });
  try {
    await assert.rejects(applyUpdate(env, { keys: trusted.keys }), /release_signature_invalid/);
    assert.equal(uploads(stub.calls, "flarepunk-runtime").length, 0);
    assert.equal(setting(sqlite, PENDING_MCP_KEY), null);
    const failed = setting(sqlite, UPDATE_FAILED_KEY) as { version: string; code: string; at: string };
    assert.equal(failed.code, "release_signature_invalid");
    assert.equal(failed.version, "", "no release version is trusted when the signature fails");
    assert.ok(Date.parse(failed.at) > 0);
    assert.equal(env.RUNTIME_VERSION, "1.0.0", "the running version is untouched");
  } finally {
    stub.restore();
  }
});

test("a bundle whose sha256 does not match the manifest is refused", async () => {
  const { env, sqlite } = await harness();
  const key = await newKeypair();
  const signed = await signWith(
    key,
    await manifestFor({ runtime: { url: "v1.1.0/runtime/index.js", sha256: "b".repeat(64) } }),
  );
  const stub = stubNetwork({ manifest: signed, bundles: bundles() });
  try {
    await assert.rejects(applyUpdate(env, { keys: key.keys }), /bundle_checksum_mismatch/);
    assert.equal(uploads(stub.calls, "flarepunk-runtime").length, 0);
    assert.equal((setting(sqlite, UPDATE_FAILED_KEY) as { code: string }).code, "bundle_checksum_mismatch");
    assert.equal(setting(sqlite, PENDING_MCP_KEY), null);
  } finally {
    stub.restore();
  }
});

test("a migration checksum that disagrees with the embedded SQL is refused", async () => {
  const { env, sqlite } = await harness();
  const key = await newKeypair();
  const drifted = MIGRATIONS.map(({ version, name, checksum }) =>
    version === MIGRATIONS[0]!.version ? { version, name, checksum: "c".repeat(64) } : { version, name, checksum },
  );
  const signed = await signWith(key, await manifestFor({ migrations: drifted }));
  const stub = stubNetwork({ manifest: signed, bundles: bundles() });
  try {
    await assert.rejects(applyUpdate(env, { keys: key.keys }), /migration_checksum_mismatch/);
    assert.equal(uploads(stub.calls, "flarepunk-runtime").length, 0);
    assert.equal((setting(sqlite, UPDATE_FAILED_KEY) as { code: string }).code, "migration_checksum_mismatch");
  } finally {
    stub.restore();
  }
});

test("the same or an older release is a no-op", async () => {
  const key = await newKeypair();
  for (const version of ["1.0.0", "0.9.0"]) {
    const { env, sqlite } = await harness();
    const signed = await signWith(key, await manifestFor({ version }));
    const stub = stubNetwork({ manifest: signed, bundles: bundles() });
    try {
      const result = await applyUpdate(env, { keys: key.keys });
      assert.deepEqual(result, { updated: false, version: "1.0.0" }, version);
      assert.equal(uploads(stub.calls, "flarepunk-runtime").length, 0, `${version}: nothing is uploaded`);
      assert.equal(setting(sqlite, PENDING_MCP_KEY), null, `${version}: no MCP upload is queued`);
      assert.equal((setting(sqlite, LATEST_KEY) as { version: string }).version, version, "the check still caches the release");
    } finally {
      stub.restore();
    }
  }
});

test("a key a verified manifest added through nextKeys is trusted afterwards", async () => {
  const { env, sqlite } = await harness();
  const trusted = await newKeypair();
  const rotated = await newKeypair();
  const routes: Routes = {
    manifest: await signWith(trusted, await manifestFor({ nextKeys: [rotated.publicKey] })),
    bundles: bundles(),
  };
  const stub = stubNetwork(routes);
  try {
    await refreshLatest(env, { keys: trusted.keys });
    assert.deepEqual(setting(sqlite, KEYS_KEY), [rotated.publicKey], "the rotated key is remembered");

    // A later manifest signed by the rotated key under a keyId this runtime never shipped.
    routes.manifest = await signWith(rotated, await manifestFor({ version: "1.2.0" }), NEXT_KEY_ID);
    const manifest = await refreshLatest(env, { keys: trusted.keys });
    assert.equal(manifest.version, "1.2.0");
  } finally {
    stub.restore();
  }
});

test("the MCP Worker is uploaded from the pending release and the marker is cleared", async () => {
  const { env, sqlite } = await harness();
  await env.DB.prepare("INSERT INTO settings (key, value) VALUES (?, ?)")
    .bind(PENDING_MCP_KEY, JSON.stringify({ version: "1.1.0", url: "v1.1.0/mcp/index.js", sha256: await sha256Bytes(MCP_BYTES) }))
    .run();
  const stub = stubNetwork({ bundles: bundles() });
  try {
    assert.equal(await uploadPendingMcp(env), true);
    const [upload] = uploads(stub.calls, "flarepunk-mcp");
    const metadata = metadataOf(upload!);
    assert.equal(metadata.main_module, "index.js");
    assert.deepEqual(metadata.keep_bindings, ["secret_text"]);
    assert.deepEqual(metadata.bindings, [
      { type: "service", name: "RUNTIME", service: "flarepunk-runtime" },
      { type: "plain_text", name: "INSTALLATION_ID", text: "installation-1" },
    ]);
    assert.equal(await (upload!.form!.get("index.js") as File).text(), new TextDecoder().decode(MCP_BYTES));
    assert.equal(setting(sqlite, PENDING_MCP_KEY), null, "the marker is cleared after the upload");
  } finally {
    stub.restore();
  }
});

test("a failed update never queues an MCP upload", async () => {
  const { env, sqlite } = await harness();
  const key = await newKeypair();
  const signed = await signWith(key, await manifestFor());
  const stub = stubNetwork({ manifest: signed, bundles: {} });
  try {
    await assert.rejects(applyUpdate(env, { keys: key.keys }), /bundle_fetch_failed/);
    assert.equal(setting(sqlite, PENDING_MCP_KEY), null);
  } finally {
    stub.restore();
  }
});

test("/health reports the cached release and checks again at most every 15 minutes", async () => {
  const { env, sqlite } = await harness();
  const cached = (checkedAt: number) =>
    JSON.stringify({ version: "1.1.0", breaking: false, schema: MIGRATIONS.at(-1)!.version, checkedAt });
  // Any refresh would fail (the stub serves no manifest), which is how these assertions prove none ran.
  const stub = stubNetwork({});
  const pending: Promise<unknown>[] = [];
  const ctx = { waitUntil: (task: Promise<unknown>) => void pending.push(task), passThroughOnException: () => undefined };
  try {
    await env.DB.prepare("INSERT INTO settings (key, value) VALUES (?, ?)").bind(LATEST_KEY, cached(Date.now())).run();
    const first = (await (await worker.fetch(new Request(`${RUNTIME_URL}/health`), env, ctx as unknown as ExecutionContext)).json()) as {
      update: unknown;
    };
    assert.deepEqual(first.update, { available: true, version: "1.1.0", breaking: false });
    assert.equal(pending.length, 0, "a fresh cache entry is not checked again");

    await env.DB.prepare("UPDATE settings SET value = ? WHERE key = ?")
      .bind(cached(Date.now() - 16 * 60 * 1000), LATEST_KEY)
      .run();
    await worker.fetch(new Request(`${RUNTIME_URL}/health`), env, ctx as unknown as ExecutionContext);
    assert.equal(pending.length, 1, "a stale cache entry schedules the check in ctx.waitUntil");
    await Promise.all(pending);
    assert.equal(stub.calls.filter((call) => call.url.endsWith("/manifest.json")).length, 1, "one check per request");

    const after = (await (await worker.fetch(new Request(`${RUNTIME_URL}/health`), env, ctx as unknown as ExecutionContext)).json()) as {
      update: unknown;
    };
    assert.deepEqual(
      after.update,
      { available: true, version: "1.1.0", breaking: false },
      "a check that could not be verified keeps the last verified release",
    );
    assert.equal(pending.length, 2, "and it is retried on the next request");
    assert.equal((setting(sqlite, LATEST_KEY) as { version: string }).version, "1.1.0");
  } finally {
    stub.restore();
  }
});

test("a verified check replaces the cached release", async () => {
  const { env, sqlite } = await harness();
  const key = await newKeypair();
  await trustKey(env, key);
  const stub = stubNetwork({ manifest: await signWith(key, await manifestFor()), bundles: bundles() });
  try {
    await refreshLatest(env);
    const health = (await (await worker.fetch(new Request(`${RUNTIME_URL}/health`), env)).json()) as { update: unknown };
    assert.deepEqual(health.update, { available: true, version: "1.1.0", breaking: false });
    assert.equal((setting(sqlite, LATEST_KEY) as { version: string }).version, "1.1.0");
  } finally {
    stub.restore();
  }
});

test("a breaking release that is not newer does not block writes", async () => {
  const { env } = await harness({ version: "2.0.0" });
  const key = await newKeypair();
  const stub = stubNetwork({ manifest: await signWith(key, await manifestFor({ breaking: true })), bundles: bundles() });
  try {
    await refreshLatest(env, { keys: key.keys });
    const health = (await (await worker.fetch(new Request(`${RUNTIME_URL}/health`), env)).json()) as { update: unknown };
    assert.deepEqual(health.update, { available: false, version: "1.1.0" });
  } finally {
    stub.restore();
  }
});

test("POST /update is owner-only and installs the release", async () => {
  const { env, sqlite } = await harness();
  const bearer = "runtime-bearer-value";
  sqlite.prepare("INSERT INTO members (subject, role, created_at) VALUES ('cf:user-1', 'owner', ?)").run(NOW);
  sqlite.prepare("INSERT INTO members (subject, role, created_at) VALUES ('cf:viewer', 'viewer', ?)").run(NOW);
  const viewer = "viewer-bearer-value";
  const expires = new Date(Date.now() + 3_600_000).toISOString();
  sqlite
    .prepare("INSERT INTO access_tokens (token_hash, subject, expires_at, created_at) VALUES (?, 'cf:user-1', ?, ?)")
    .run(await sha256(bearer), expires, NOW);
  sqlite
    .prepare("INSERT INTO access_tokens (token_hash, subject, expires_at, created_at) VALUES (?, 'cf:viewer', ?, ?)")
    .run(await sha256(viewer), expires, NOW);
  const key = await newKeypair();
  await trustKey(env, key);
  const stub = stubNetwork({ manifest: await signWith(key, await manifestFor()), bundles: bundles() });
  try {
    const anonymous = await worker.fetch(new Request(`${RUNTIME_URL}/update`, { method: "POST" }), env);
    assert.equal(anonymous.status, 401);
    const notOwner = await worker.fetch(
      new Request(`${RUNTIME_URL}/update`, { method: "POST", headers: { authorization: `Bearer ${viewer}` } }),
      env,
    );
    assert.equal(notOwner.status, 403);

    const response = await worker.fetch(
      new Request(`${RUNTIME_URL}/update`, { method: "POST", headers: { authorization: `Bearer ${bearer}` } }),
      env,
    );
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { updated: true, version: "1.1.0" });
  } finally {
    stub.restore();
  }
});

test("the new runtime uploads the MCP Worker only after its migrations succeed", async () => {
  const pending = JSON.stringify({ version: "1.1.0", url: "v1.1.0/mcp/index.js", sha256: await sha256Bytes(MCP_BYTES) });

  // Success: the schema is up to date, so the MCP upload runs in ctx.waitUntil.
  const healthy = await harness();
  await healthy.env.DB.prepare("INSERT INTO settings (key, value) VALUES (?, ?)").bind(PENDING_MCP_KEY, pending).run();
  const first = stubNetwork({ bundles: bundles() });
  try {
    const tasks: Promise<unknown>[] = [];
    const ctx = { waitUntil: (task: Promise<unknown>) => void tasks.push(task), passThroughOnException: () => undefined };
    await worker.fetch(new Request(`${RUNTIME_URL}/health`), healthy.env, ctx as unknown as ExecutionContext);
    await Promise.all(tasks);
    assert.equal(uploads(first.calls, "flarepunk-mcp").length, 1, "the MCP Worker follows a successful migration");
    assert.equal(setting(healthy.sqlite, PENDING_MCP_KEY), null);
  } finally {
    first.restore();
  }

  // Failure: the ledger drifted, so writes are refused and the MCP Worker is never uploaded.
  const drifted = await harness({ db: createRuntimeD1() });
  await drifted.sqlite.prepare("UPDATE schema_migrations SET checksum = ? WHERE version = 1").run("0".repeat(64));
  await drifted.env.DB.prepare("INSERT INTO settings (key, value) VALUES (?, ?)").bind(PENDING_MCP_KEY, pending).run();
  const second = stubNetwork({ bundles: bundles() });
  try {
    const tasks: Promise<unknown>[] = [];
    const ctx = { waitUntil: (task: Promise<unknown>) => void tasks.push(task), passThroughOnException: () => undefined };
    const response = await worker.fetch(new Request(`${RUNTIME_URL}/health`), drifted.env, ctx as unknown as ExecutionContext);
    await Promise.all(tasks);
    assert.equal(response.status, 200, "reads keep working");
    assert.equal(uploads(second.calls, "flarepunk-mcp").length, 0, "a failed migration never uploads the MCP Worker");
    assert.deepEqual(setting(drifted.sqlite, PENDING_MCP_KEY), JSON.parse(pending), "the marker stays for a later attempt");
  } finally {
    second.restore();
  }
});

test("a runtime without a release source reports no update and refuses POST /update", async () => {
  const { env } = await harness();
  const withoutRelease = { ...env, RELEASES_ORIGIN: undefined } as Env;
  const health = (await (await worker.fetch(new Request(`${RUNTIME_URL}/health`), withoutRelease)).json()) as { update: unknown };
  assert.equal(health.update, null);
  const bearer = "runtime-bearer-value";
  await env.DB.prepare("INSERT INTO members (subject, role, created_at) VALUES ('cf:user-1', 'owner', ?)").bind(NOW).run();
  await env.DB.prepare("INSERT INTO access_tokens (token_hash, subject, expires_at, created_at) VALUES (?, 'cf:user-1', ?, ?)")
    .bind(await sha256(bearer), new Date(Date.now() + 3_600_000).toISOString(), NOW)
    .run();
  const response = await worker.fetch(
    new Request(`${RUNTIME_URL}/update`, { method: "POST", headers: { authorization: `Bearer ${bearer}` } }),
    withoutRelease,
  );
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), { error: "release_not_configured" });
});

test("an empty database is migrated before the update path reads it", async () => {
  const { env } = await harness({ db: createEmptyD1() });
  const response = await worker.fetch(new Request(`${RUNTIME_URL}/health`), env);
  assert.equal(response.status, 200);
  const health = (await response.json()) as { schema: number; update: unknown };
  assert.equal(health.schema, MIGRATIONS.at(-1)!.version);
  assert.equal(health.update, null, "no cached release, and no RELEASES_ORIGIN to check one");
});
