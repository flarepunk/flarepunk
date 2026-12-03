import { applyPreviewGraph, type PreviewDetail } from "./connect-api.ts";
import type { Worker } from "./screens/overview/model.ts";

function assertEqual<T>(actual: T, expected: T, message: string): void {
  if (actual !== expected) throw new Error(`${message}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
}

function worker(script: string, links: string[] = []): Worker {
  return {
    name: script,
    script,
    summary: script === "acme-web" ? "Primary Worker" : "Connected Worker",
    health: "ok",
    healthDetail: "No error data",
    variables: 0,
    secrets: 0,
    links,
    bindings: links.map((target) => ({ variable: "API", script: target })),
    resources: [],
  };
}

{
  const detail: PreviewDetail = {
    id: "p1",
    name: "feature-login",
    slug: "feature-login",
    url: "https://feature-login-acme-web.example.workers.dev",
    deploymentUrl: null,
    deploymentId: null,
    deployedOn: null,
    source: null,
    siteStatus: 200,
    health: { health: "ok", healthDetail: "No error data" },
    bindings: [
      { type: "service", variable: "API", resourceId: "acme-api", resourceName: "acme-api", note: "", productionTarget: "acme-api" },
      { type: "service", variable: "OTHER", resourceId: "ghost-worker", resourceName: "ghost-worker", note: "", productionTarget: null },
    ],
  };
  const graph = applyPreviewGraph([worker("acme-web"), worker("acme-api")], "acme-web", detail);
  assertEqual(graph.map((item) => item.script).join(","), "acme-web,acme-api", "preview graph should not invent worker-preview columns");
  assertEqual(graph.some((item) => item.branch), false, "preview graph should not mark stub workers");
}

console.log("connect-api-previews.test.ts ok");
