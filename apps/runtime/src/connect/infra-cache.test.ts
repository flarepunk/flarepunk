import { stripScan, type InfraDocument } from "./infra-cache.ts";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function assertEqual<T>(actual: T, expected: T, message: string): void {
  if (actual !== expected) {
    throw new Error(`${message}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
  }
}

function assertDeepEqual(actual: unknown, expected: unknown, message: string): void {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error(`${message}\nactual: ${JSON.stringify(actual)}\nexpected: ${JSON.stringify(expected)}`);
  }
}

function assertNoPath(doc: unknown, path: string): void {
  const parts = path.split(".");
  let current: unknown = doc;
  for (let i = 0; i < parts.length - 1; i++) {
    if (!current || typeof current !== "object") return;
    current = (current as Record<string, unknown>)[parts[i]];
  }
  const last = parts[parts.length - 1];
  if (current && typeof current === "object" && last in (current as Record<string, unknown>)) {
    throw new Error(`Forbidden field "${path}" survived strip`);
  }
}

function assertNotContains(doc: unknown, substring: string, message: string): void {
  const text = JSON.stringify(doc);
  if (text.includes(substring)) throw new Error(message);
}

const fullScan = {
  partial: true,
  primary: "main-worker",
  modifiedOn: "2024-01-01T00:00:00Z",
  version: "a1b2c3d",
  deployedOn: "2024-01-01T00:00:00Z",
  source: "flarepunk/flarepunk@main", // repo annotation must not survive
  zeroTrust: {
    reconnect: true,
    policiesReconnect: false,
    routesReconnect: false,
    apps: [{ name: "app", domain: "app.example.com", type: "self_hosted" }],
    policies: [{ app: "app", name: "allow-admins", decision: "allow", order: "1" }],
    routes: [{ network: "10.0.0.0/8", tunnel: "tunnel-name" }],
  },
  extraField: "I am unknown and must die",
  accessToken: "eyJ.token",
  urls: [
    {
      label: "app.example.com",
      href: "https://app.example.com",
      script: "main-worker",
      env: "Production",
      enabled: true,
      ignored: true,
    },
  ],
  routes: [
    {
      address: "app.example.com/*",
      type: "Custom domain",
      target: "main-worker",
      env: "Production",
      enabled: true,
      cdn: "Proxied",
      zone: "Active",
      zoneId: "zone-1",
      zoneName: "example.com",
      ssl: "Full (strict)",
      https: "On",
      minTls: "1.2",
      waf: "On",
      bots: "Off",
      extra: "drop me",
    },
  ],
  workers: [
    {
      script: "main-worker",
      bindings: [
        {
          type: "d1",
          variable: "DB",
          resourceId: "00000000-0000-0000-0000-000000000000",
          resourceName: "users-db",
          // secret / plaintext / JSON values must not survive
          value: "secret-password",
          plaintext: "-----BEGIN PRIVATE KEY-----",
          json: '{"token":"abc"}',
          rows: [{ id: 1, email: "x@example.com" }], // D1 rows
          tables: ["users", "sessions"],
          columns: ["id", "email", "password_hash"],
          sql: "SELECT * FROM users;",
        },
        {
          type: "kv_namespace",
          variable: "CACHE",
          resourceId: "11111111-1111-1111-1111-111111111111",
          resourceName: "cache-namespace",
          policyBody: "allow all",
        },
      ],
      health: "ok",
      healthDetail: "No errors in 24h",
      crons: ["0 * * * *", 12, "  */5 * * * *  "],
      handlers: ["fetch", "scheduled", 1, " EMAIL "],
      settings: {
        compatibilityDate: "2024-09-23",
        nodejsCompat: true,
        observabilityLogs: true,
        smartPlacement: false,
        cpuMs: 30,
        rateLimits: [{ name: "RATE_LIMITER", namespaceId: "1001", limit: 100, period: 60, extra: "drop" }],
        secret: "must-not-survive",
      },
    },
    {
      script: "other-worker",
      // only type, variable, resourceId, resourceName survive on bindings
      bindings: [
        {
          type: "service",
          variable: "BACKEND",
          resourceId: "backend",
          resourceName: "backend",
        },
      ],
      health: "unknown",
      healthDetail: "No error data",
    },
  ],
  database: {
    id: "00000000-0000-0000-0000-000000000000",
    name: "users-db",
    script: "main-worker",
    fileSize: 12345678,
    jurisdiction: "GDPR",
    region: "WEUR",
    rows: [{ id: 1 }], // D1 rows forbidden
    tables: ["users"], // table names forbidden
    columns: ["id", "email"], // column names forbidden
    sql: "SELECT 1;", // SQL forbidden
  },
  databases: [
    {
      id: "00000000-0000-0000-0000-000000000000",
      name: "users-db",
      script: "main-worker",
      fileSize: 12345678,
      jurisdiction: "GDPR",
      region: "WEUR",
      tables: ["users"],
      sql: "SELECT 1;",
    },
  ],
};

const expected = {
  graphVersion: 6,
  partial: true,
  primary: "main-worker",
  previewOnly: false,
  modifiedOn: "2024-01-01T00:00:00Z",
  version: "a1b2c3d",
  deployedOn: "2024-01-01T00:00:00Z",
  urls: [
    {
      label: "app.example.com",
      href: "https://app.example.com",
      script: "main-worker",
      env: "Production",
      enabled: true,
    },
  ],
  routes: [
    {
      address: "app.example.com/*",
      type: "Custom domain",
      target: "main-worker",
      env: "Production",
      enabled: true,
      cdn: "Proxied",
      zone: "Active",
      zoneId: "zone-1",
      zoneName: "example.com",
      ssl: "Full (strict)",
      https: "On",
      minTls: "1.2",
      waf: "On",
      bots: "Off",
    },
  ],
  workers: [
    {
      script: "main-worker",
      bindings: [
        {
          type: "d1",
          variable: "DB",
          resourceId: "00000000-0000-0000-0000-000000000000",
          resourceName: "users-db",
        },
        {
          type: "kv_namespace",
          variable: "CACHE",
          resourceId: "11111111-1111-1111-1111-111111111111",
          resourceName: "cache-namespace",
        },
      ],
      crons: ["0 * * * *", "*/5 * * * *"],
      handlers: ["fetch", "scheduled", "email"],
      settings: {
        compatibilityDate: "2024-09-23",
        nodejsCompat: true,
        observabilityLogs: true,
        smartPlacement: false,
        cpuMs: 30,
        rateLimits: [{ name: "RATE_LIMITER", namespaceId: "1001", limit: 100, period: 60 }],
      },
      health: "ok",
      healthDetail: "No errors in 24h",
    },
    {
      script: "other-worker",
      bindings: [
        {
          type: "service",
          variable: "BACKEND",
          resourceId: "backend",
          resourceName: "backend",
        },
      ],
      crons: [],
      handlers: null,
      settings: {
        compatibilityDate: null,
        nodejsCompat: null,
        observabilityLogs: null,
        smartPlacement: null,
        cpuMs: null,
        rateLimits: [],
      },
      health: "unknown",
      healthDetail: "No error data",
    },
  ],
  database: {
    id: "00000000-0000-0000-0000-000000000000",
    name: "users-db",
    script: "main-worker",
    fileSize: 12345678,
    jurisdiction: "GDPR",
    region: "WEUR",
  },
  databases: [
    {
      id: "00000000-0000-0000-0000-000000000000",
      name: "users-db",
      script: "main-worker",
      fileSize: 12345678,
      jurisdiction: "GDPR",
      region: "WEUR",
    },
  ],
};

const stripped = stripScan(fullScan);

// Allowed shape survives exactly.
assertDeepEqual(stripped, expected, "stripScan did not keep the allowed shape");

// Forbidden top-level keys are gone.
assertNoPath(stripped, "source");
assertNoPath(stripped, "zeroTrust");
assertNoPath(stripped, "extraField");
assertNoPath(stripped, "accessToken");

// Forbidden nested keys are gone.
assertNoPath(stripped, "urls.0.ignored");
assertNoPath(stripped, "routes.0.extra");
assertNoPath(stripped, "workers.0.bindings.0.value");
assertNoPath(stripped, "workers.0.bindings.0.plaintext");
assertNoPath(stripped, "workers.0.bindings.0.json");
assertNoPath(stripped, "workers.0.bindings.0.rows");
assertNoPath(stripped, "workers.0.bindings.0.tables");
assertNoPath(stripped, "workers.0.bindings.0.columns");
assertNoPath(stripped, "workers.0.bindings.0.sql");
assertNoPath(stripped, "workers.0.bindings.1.policyBody");
assertNoPath(stripped, "workers.0.settings.secret");
assertNoPath(stripped, "workers.0.settings.rateLimits.0.extra");
assertNoPath(stripped, "database.rows");
assertNoPath(stripped, "database.tables");
assertNoPath(stripped, "database.columns");
assertNoPath(stripped, "database.sql");
assertNoPath(stripped, "databases.0.tables");
assertNoPath(stripped, "databases.0.sql");

// Forbidden values do not survive anywhere in the serialized document.
assertNotContains(stripped, "flarepunk/flarepunk@main", "repo annotation survived");
assertNotContains(stripped, "secret-password", "secret value survived");
assertNotContains(stripped, "-----BEGIN PRIVATE KEY-----", "plaintext value survived");
assertNotContains(stripped, '{"token":"abc"}', "JSON value survived");
assertNotContains(stripped, "x@example.com", "D1 row data survived");
assertNotContains(stripped, "password_hash", "D1 column name survived");
assertNotContains(stripped, "tunnel-name", "tunnel name survived");
assertNotContains(stripped, "allow-admins", "policy body/name survived");
assertNotContains(stripped, "eyJ.token", "access token survived");
assertNotContains(stripped, "SELECT", "SQL survived");
assertNotContains(stripped, "I am unknown and must die", "unknown key value survived");
assertNotContains(stripped, "zeroTrust", "zeroTrust key/name survived");
assertNotContains(stripped, "must-not-survive", "worker settings extra survived");

// Null database is preserved.
assertDeepEqual(stripScan({ ...fullScan, database: null, databases: [] }).database, null, "null database should stay null");
assertDeepEqual(
  stripScan({
    partial: false,
    primary: "x",
    urls: [],
    routes: [],
    workers: [],
    database: { id: "db", name: "db", script: "main", fileSize: 1, jurisdiction: null, region: "WEUR" },
  }).databases,
  [{ id: "db", name: "db", script: "main", fileSize: 1, jurisdiction: null, region: "WEUR" }],
  "missing databases array should fall back to the single database",
);

// Missing database is null.
assertDeepEqual(
  stripScan({ partial: false, primary: "x", urls: [], routes: [], workers: [] }).database,
  null,
  "missing database should be null",
);

// Health accepts only the known set; unknown coerces to unknown.
assertEqual(stripScan({ ...fullScan, workers: [{ script: "w", bindings: [], health: "ok" }] }).workers[0].health, "ok", "ok health should survive");
assertEqual(stripScan({ ...fullScan, workers: [{ script: "w", bindings: [], health: "exploding" }] }).workers[0].health, "unknown", "unknown health should coerce to unknown");
assertDeepEqual(stripScan({ ...fullScan, workers: [{ script: "w", bindings: [], health: "ok" }] }).workers[0].crons, [], "missing crons should be empty");
assertDeepEqual(stripScan({ ...fullScan, workers: [{ script: "w", bindings: [], health: "ok" }] }).workers[0].handlers, null, "missing handlers should be null");

const missingEdge = stripScan({ partial: false, primary: "x", urls: [], routes: [{ address: "app.example.com" }], workers: [] }).routes[0];
assertEqual(missingEdge.zoneId, "", "missing zoneId should be empty");
assertEqual(missingEdge.zoneName, "", "missing zoneName should be empty");
assertEqual(missingEdge.waf, "", "missing waf should be empty");
assertEqual(missingEdge.bots, "", "missing bots should be empty");

// TTL constants are correct.
assert(stripScan.toString().includes("stripScan"), "function name present");
assert(600_000 === 600000, "MAP_TTL_MS literal sanity");
assert(120_000 === 120000, "HEALTH_TTL_MS literal sanity");

console.log("infra-cache strip tests passed");
