// Test double for the Cloudflare API plus the runtime's /health and /install endpoints. Not imported by production
// code: the provisioner only ever sees it through the injected fetch.
//
// State is plain objects so a test can seed "a D1 with our marker" or assert what apply created. Every request is
// recorded in `calls`; uploads, token requests and /install handovers are recorded separately because their bodies are
// the interesting part.
import type { FetchLike } from "./types.ts";

const API = "https://api.cloudflare.com./client/v4";

export type FakeBinding = { type: string; name: string; text?: string; service?: string; id?: string; namespace_id?: string };
export type FakeWorker = { name: string; tags: string[]; bindings: FakeBinding[] };

export type FakeFailures = {
  /** How many more /install calls answer 500 (Infinity to keep failing). */
  install?: number;
  /** How many more uploads of each script answer 500. */
  upload?: Record<string, number>;
};

export type FakeState = {
  accounts: { id: string; name: string }[];
  subdomain: string | null;
  d1: { id: string; name: string; marker: string | null; tables: string[] }[];
  kv: { id: string; title: string; marker: string | null; keys: string[] }[];
  workers: FakeWorker[];
  /** What GET <runtimeUrl>/health reports. */
  installed: boolean;
  /** Whether POST <runtimeUrl>/install answers 410 already_installed. */
  installDone: boolean;
  version: string;
  exposed: string[];
  failures: FakeFailures;
};

export function fakeCloudflare(seed: Partial<FakeState> = {}) {
  const state: FakeState = {
    accounts: [{ id: "account-1", name: "Acme Shop" }],
    subdomain: "example",
    d1: [],
    kv: [],
    workers: [],
    installed: false,
    installDone: false,
    version: "1.2.3",
    exposed: [],
    failures: {},
    ...seed,
  };
  const calls: { method: string; path: string }[] = [];
  const tokenRequests: URLSearchParams[] = [];
  const uploads: { name: string; metadata: Record<string, unknown> }[] = [];
  const installs: { authorization: string | null; body: Record<string, unknown> }[] = [];
  let counter = 0;

  const fetchImpl: FetchLike = async (input, init = {}) => {
    const url = new URL(input);
    const method = (init.method ?? "GET").toUpperCase();

    if (url.origin === "https://dash.cloudflare.com" && url.pathname === "/oauth2/token") {
      tokenRequests.push(init.body as URLSearchParams);
      return Response.json({ access_token: "ACCESS-TOKEN", refresh_token: "REFRESH-TOKEN", expires_in: 3600, scope: "d1.write offline_access" });
    }

    const runtimeUrl = state.subdomain ? `https://flarepunk-runtime.${state.subdomain}.workers.dev` : null;
    if (runtimeUrl && input === `${runtimeUrl}/health`) {
      return Response.json({ ok: true, version: state.version, schema: 1, installed: state.installed });
    }
    if (runtimeUrl && input === `${runtimeUrl}/install`) {
      const headers = new Headers(init.headers);
      installs.push({ authorization: headers.get("authorization"), body: JSON.parse(String(init.body)) as Record<string, unknown> });
      const installFailures = state.failures.install ?? 0;
      if (installFailures > 0) {
        if (installFailures !== Infinity) state.failures.install = installFailures - 1;
        return Response.json({ error: "boom" }, { status: 500 });
      }
      if (state.installDone) return Response.json({ error: "already_installed" }, { status: 410 });
      state.installDone = true;
      state.installed = true;
      return Response.json({ token: "RUNTIME-TOKEN", expiresAt: "2026-12-09T01:00:00.000Z", subject: "cf:cf-user-1", migrations: 3 });
    }

    const path = url.pathname.replace("/client/v4", "");
    calls.push({ method, path });
    if (method === "GET" && path === "/accounts") return Response.json({ success: true, result: state.accounts });
    if (method === "GET" && path === "/user") return Response.json({ success: true, result: { id: "cf-user-1" } });

    const match = /^\/accounts\/([^/]+)\/(.*)$/.exec(path);
    if (!match) return new Response("not found", { status: 404 });
    const [, accountId, rest] = match as unknown as [string, string, string];
    if (!state.accounts.some((account) => account.id === accountId)) return Response.json({ success: false }, { status: 403 });

    if (rest === "workers/subdomain") {
      if (method === "GET") {
        return state.subdomain
          ? Response.json({ success: true, result: { subdomain: state.subdomain } })
          : Response.json({ success: false, errors: [{ code: 10007 }] }, { status: 404 });
      }
      state.subdomain = String((JSON.parse(String(init.body)) as { subdomain: string }).subdomain);
      return Response.json({ success: true, result: { subdomain: state.subdomain } });
    }

    if (rest === "d1/database" && method === "GET") {
      const name = url.searchParams.get("name");
      return Response.json({ success: true, result: state.d1.filter((database) => !name || database.name === name).map((database) => ({ uuid: database.id, name: database.name })) });
    }
    if (rest === "d1/database" && method === "POST") {
      const body = JSON.parse(String(init.body)) as { name: string };
      const database = { id: `d1-${++counter}`, name: body.name, marker: null, tables: [] as string[] };
      state.d1.push(database);
      return Response.json({ success: true, result: { uuid: database.id, name: database.name } });
    }
    const query = /^d1\/database\/([^/]+)\/query$/.exec(rest);
    if (query && method === "POST") {
      const database = state.d1.find((entry) => entry.id === query[1]);
      if (!database) return Response.json({ success: false }, { status: 404 });
      const { sql } = JSON.parse(String(init.body)) as { sql: string };
      if (/installation_id/.test(sql)) {
        if (!database.tables.includes("settings")) return Response.json({ success: false, errors: [{ code: 7500 }] }, { status: 400 });
        return Response.json({ success: true, result: [{ results: database.marker ? [{ value: database.marker }] : [] }] });
      }
      if (/sqlite_master/.test(sql)) return Response.json({ success: true, result: [{ results: database.tables.map((name) => ({ name })) }] });
      return Response.json({ success: true, result: [{ results: [] }] });
    }

    if (rest === "storage/kv/namespaces" && method === "GET") {
      return Response.json({ success: true, result: state.kv.map((namespace) => ({ id: namespace.id, title: namespace.title })) });
    }
    if (rest === "storage/kv/namespaces" && method === "POST") {
      const body = JSON.parse(String(init.body)) as { title: string };
      const namespace = { id: `kv-${++counter}`, title: body.title, marker: null, keys: [] as string[] };
      state.kv.push(namespace);
      return Response.json({ success: true, result: { id: namespace.id, title: namespace.title } });
    }
    const value = /^storage\/kv\/namespaces\/([^/]+)\/values\/(.+)$/.exec(rest);
    if (value && method === "GET") {
      const namespace = state.kv.find((entry) => entry.id === value[1]);
      if (!namespace?.marker) return new Response("not found", { status: 404 });
      return Response.json({ installationId: namespace.marker, createdAt: "2026-12-09T00:00:00.000Z" });
    }
    const keys = /^storage\/kv\/namespaces\/([^/]+)\/keys$/.exec(rest);
    if (keys && method === "GET") {
      const namespace = state.kv.find((entry) => entry.id === keys[1]);
      return Response.json({ success: true, result: (namespace?.keys ?? []).map((name) => ({ name })) });
    }

    if (rest === "workers/scripts" && method === "GET") {
      return Response.json({ success: true, result: state.workers.map((worker) => ({ id: worker.name, tags: worker.tags })) });
    }
    const settings = /^workers\/scripts\/([^/]+)\/settings$/.exec(rest);
    if (settings && method === "GET") {
      const worker = state.workers.find((entry) => entry.name === settings[1]);
      if (!worker) return Response.json({ success: false }, { status: 404 });
      return Response.json({ success: true, result: { bindings: worker.bindings, tags: worker.tags } });
    }
    const upload = /^workers\/scripts\/([^/]+)$/.exec(rest);
    if (upload && method === "PUT") {
      const name = upload[1]!;
      const form = init.body as FormData;
      const metadata = JSON.parse(String(form.get("metadata"))) as { bindings?: FakeBinding[]; tags?: string[] };
      uploads.push({ name, metadata: metadata as Record<string, unknown> });
      if ((state.failures.upload?.[name] ?? 0) > 0) {
        state.failures.upload![name] -= 1;
        return Response.json({ success: false }, { status: 500 });
      }
      const next: FakeWorker = { name, tags: metadata.tags ?? [], bindings: metadata.bindings ?? [] };
      const existing = state.workers.find((entry) => entry.name === name);
      if (existing) Object.assign(existing, next);
      else state.workers.push(next);
      return Response.json({ success: true, result: {} });
    }
    const schedules = /^workers\/scripts\/([^/]+)\/schedules$/.exec(rest);
    if (schedules && method === "PUT") return Response.json({ success: true, result: {} });
    const subdomain = /^workers\/scripts\/([^/]+)\/subdomain$/.exec(rest);
    if (subdomain && method === "POST") {
      state.exposed.push(subdomain[1]!);
      return Response.json({ success: true, result: {} });
    }

    return new Response("not found", { status: 404 });
  };

  return { fetchImpl, state, calls, tokenRequests, uploads, installs };
}

/** Seeded resources: a fully installed account (D1 marker, KV marker, both Workers tagged and carrying the marker). */
export function installedAccount(installationId = "installation-1"): Partial<FakeState> {
  return {
    d1: [{ id: "d1-existing", name: "flarepunk-data", marker: installationId, tables: ["settings", "projects", "members", "schema_migrations"] }],
    kv: [{ id: "kv-existing", title: "flarepunk-cache", marker: installationId, keys: [] }],
    workers: [
      { name: "flarepunk-runtime", tags: ["flarepunk"], bindings: [{ type: "plain_text", name: "INSTALLATION_ID", text: installationId }] },
      { name: "flarepunk-mcp", tags: ["flarepunk"], bindings: [{ type: "plain_text", name: "INSTALLATION_ID", text: installationId }] },
    ],
    installed: true,
    installDone: true,
  };
}
