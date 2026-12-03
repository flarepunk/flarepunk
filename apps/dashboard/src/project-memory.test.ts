import { cloudProjectOptions, emptyMemory, iconSrc, isWorkerMissing, memoryFromSession, rememberIcon, resumeTarget, workerFor } from "./project-memory.ts";

function assertEqual<T>(actual: T, expected: T, message: string) {
  if (actual !== expected) throw new Error(`${message}: expected ${String(expected)}, got ${String(actual)}`);
}

function assertDeepEqual(actual: unknown, expected: unknown, message: string) {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error(`${message}\nactual: ${JSON.stringify(actual)}\nexpected: ${JSON.stringify(expected)}`);
  }
}

assertDeepEqual(emptyMemory(), { id: "", workers: {}, icons: {} }, "empty");

assertDeepEqual(
  cloudProjectOptions([
    { id: "p1", name: "Shop", primary_script: "shop-web" },
    { id: "p2", name: "Blank", primary_script: null },
  ]),
  [
    { id: "p1", name: "Shop", workers: ["shop-web"] },
    { id: "p2", name: "Blank", workers: [] },
  ],
  "hosted projects become options with at most one Worker",
);

const options = [
  { id: "p1", workers: ["shop-web"] },
  { id: "p2", workers: ["blog-web"] },
];
assertDeepEqual(memoryFromSession(emptyMemory(), options, "blog-web"), { id: "p2", workers: { p2: "blog-web" }, icons: {} }, "reload reopens the session Worker's project");
const kept = { id: "p1", workers: { p1: "shop-web" }, icons: {} };
assertEqual(memoryFromSession(kept, options, "blog-web"), kept, "an in-app selection wins over the session");
assertEqual(memoryFromSession(emptyMemory(), options, null).id, "", "no session Worker: nothing to reopen");
assertEqual(memoryFromSession(emptyMemory(), options, "gone").id, "", "unknown Worker: nothing to reopen");

assertEqual(workerFor({ id: "p1", workers: ["a", "b"] }, { p1: "b" }), "b", "remembered worker");

const acme = { id: "acme", workers: ["acme-web"] };
const bluebird = { id: "bluebird", workers: ["bluebird-api"] };
const lastAcme = { id: "acme", workers: { acme: "acme-web" }, icons: {} };
assertDeepEqual(
  resumeTarget([bluebird, acme], lastAcme),
  { kind: "worker", projectId: "acme", scriptName: "acme-web" },
  "last opened worker wins over first project",
);
assertDeepEqual(
  resumeTarget([bluebird, acme], lastAcme, ["bluebird-api"]),
  { kind: "missing", projectId: "acme", scriptName: "acme-web" },
  "missing last worker keeps the selected project",
);
assertDeepEqual(
  resumeTarget([bluebird, acme], { id: "acme", workers: {}, icons: {} }, ["other"]),
  { kind: "missing", projectId: "acme", scriptName: "acme-web" },
  "forgotten worker memory still keeps the selected project",
);
assertDeepEqual(
  resumeTarget([bluebird, { id: "empty", workers: [] }], { id: "empty", workers: {}, icons: {} }, ["bluebird-api"]),
  { kind: "worker", projectId: "bluebird", scriptName: "bluebird-api" },
  "selected project with no worker still falls back to first project",
);
assertDeepEqual(
  resumeTarget([bluebird, acme], { id: "", workers: {}, icons: {} }),
  { kind: "worker", projectId: "bluebird", scriptName: "bluebird-api" },
  "no memory opens first project worker",
);
assertDeepEqual(resumeTarget([], lastAcme), { kind: "picker" }, "no projects opens picker");
assertDeepEqual(
  resumeTarget([{ id: "empty", workers: [] }], { id: "", workers: {}, icons: {} }),
  { kind: "assign", projectId: "empty" },
  "first project without a worker opens picker",
);
assertDeepEqual(
  resumeTarget([bluebird], { id: "bluebird", workers: { bluebird: "bluebird-api" }, icons: {} }, ["other"]),
  { kind: "missing", projectId: "bluebird", scriptName: "bluebird-api" },
  "attached worker gone from the account is missing",
);
assertDeepEqual(
  resumeTarget([bluebird], { id: "bluebird", workers: { bluebird: "bluebird-api" }, icons: {} }, null),
  { kind: "worker", projectId: "bluebird", scriptName: "bluebird-api" },
  "unknown availability still tries the worker",
);
assertEqual(isWorkerMissing(new Error("worker_not_found")), true, "worker_not_found is missing");
assertEqual(isWorkerMissing(new Error("worker_select_failed")), false, "other errors are not missing");
assertEqual(isWorkerMissing("worker_not_found"), false, "non-errors are not missing");
assertEqual(iconSrc("http://localhost:5173/", "web"), "http://localhost:5173/connect/v1/icon?script=web", "icon src");
assertEqual(iconSrc("", "web"), undefined, "no origin");

const next = rememberIcon({ id: "p1", workers: {}, icons: {} }, "p1", "web");
assertDeepEqual(next.icons, { p1: "web" }, "stores icon script");
assertEqual(rememberIcon(next, "p1", "web"), next, "noop when unchanged");

console.log("project-memory tests passed");
