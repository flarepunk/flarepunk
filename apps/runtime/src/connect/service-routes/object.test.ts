import { hourBars, memoryLimitMb, objectBindingId, pickNamespace } from "./object.ts";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function assertEqual<T>(actual: T, expected: T, message: string): void {
  if (actual !== expected) throw new Error(`${message}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
}

// Class names are JS identifiers; namespace ids are 32 hex. No slashes, queries or spaces.
assertEqual(objectBindingId("ChatRoom"), "ChatRoom", "class name");
assertEqual(objectBindingId("$counter"), "$counter", "dollar identifier");
assertEqual(objectBindingId("5fd1cafff895419c8bcc647fc64ab8f0"), "5fd1cafff895419c8bcc647fc64ab8f0", "namespace id");
assertEqual(objectBindingId("../etc"), null, "path id rejected");
assertEqual(objectBindingId("abc?x=1"), null, "query id rejected");
assertEqual(objectBindingId("abc/def"), null, "slash rejected");
assertEqual(objectBindingId(""), null, "empty id rejected");
assertEqual(objectBindingId(12), null, "non-string id rejected");

const rows = [
  { id: "a1", class: "ChatRoom", name: "ChatRoom", script: "chat", use_sqlite: true },
  { id: "b2", class: "ChatRoom", name: "rooms", script: "rooms-worker", use_sqlite: false },
  { id: "c3", class: "Counter", name: "Counter", script: "chat", use_sqlite: true },
];

const hinted = pickNamespace(rows, "ChatRoom", "rooms-worker");
assertEqual(hinted.id, "b2", "script hint wins over the first match");
assertEqual(hinted.useSqlite, false, "key-value backend reported");
assertEqual(hinted.candidates.length, 2, "both namespaces listed as candidates");

const byName = pickNamespace(rows, "rooms", null);
assertEqual(byName.id, "b2", "exact name match");

const first = pickNamespace(rows, "ChatRoom", null);
assertEqual(first.id, "a1", "falls back to the first match");
assertEqual(first.script, "chat", "script reported");

const single = pickNamespace([rows[2]!], "Counter", null);
assertEqual(single.candidates.length, 1, "single candidate");
assertEqual(single.useSqlite, true, "sqlite backend");

let threw = false;
try {
  pickNamespace(rows, "Missing", null);
} catch (error) {
  threw = error instanceof Error && error.message === "not_found";
}
assert(threw, "unknown class throws not_found");

// 0 in the dimension means "unset", which is the 128 MB default.
assertEqual(memoryLimitMb([{ dimensions: { actorMemoryMb: 0 } }]), 128, "unset memory limit defaults to 128 MB");
assertEqual(memoryLimitMb([{ dimensions: { actorMemoryMb: 256 } }, { dimensions: { actorMemoryMb: 512 } }]), 512, "largest configured limit");
assertEqual(memoryLimitMb([]), 128, "no rows defaults to 128 MB");

const end = new Date("2026-11-16T18:00:00.000Z");
const bars = hourBars(
  [
    { hour: "2026-11-16T18:00:00.000Z", value: 5 },
    { hour: "2026-11-16T17:10:00.000Z", value: 2 },
    { hour: "2026-11-15T19:00:00.000Z", value: 9 },
    { hour: "2026-11-14T18:00:00.000Z", value: 40 },
  ],
  end,
);
assertEqual(bars.length, 24, "24 hourly buckets");
assertEqual(bars[23], 5, "current hour");
assertEqual(bars[22], 2, "previous hour");
assertEqual(bars[0], 9, "24h ago hour");
assertEqual(bars.reduce((total, value) => total + value, 0), 16, "out-of-window points dropped");

console.log("service-routes/object.test.ts ok");
