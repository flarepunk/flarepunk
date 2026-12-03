import type { Kind, Resource, Worker } from "./model.ts";
import type { ServiceId } from "../../connect-api.ts";

export type ServiceCategory = "store" | "background" | "ai" | "web";

export type CatalogService = {
  id: ServiceId;
  category: ServiceCategory;
  name: string;
  tag: string;
  blurb: string;
  noun: string;
  action: string;
  hint: string;
  kind: Kind | null;
  needsName: boolean;
  extra?: "origin" | "class" | "destination" | "workflow" | "pipeline" | "vector";
};

export const SERVICE_CATEGORIES: { id: ServiceCategory | "all"; label: string }[] = [
  { id: "all", label: "All services" },
  { id: "store", label: "Store data" },
  { id: "background", label: "Background work" },
  { id: "ai", label: "AI" },
  { id: "web", label: "Web & browser" },
];

export const CATALOG: CatalogService[] = [
  {
    id: "d1",
    category: "store",
    name: "D1",
    tag: "SQL database",
    blurb: "Relational data with SQLite semantics. Great for users, orders, content.",
    noun: "D1 database",
    action: "Create D1 database",
    hint: "5 GB storage on the Free plan",
    kind: "d1",
    needsName: true,
  },
  {
    id: "kv",
    category: "store",
    name: "Workers KV",
    tag: "Key-value store",
    blurb: "Fast global reads for config, sessions and feature flags.",
    noun: "KV namespace",
    action: "Create KV namespace",
    hint: "1 GB stored data on the Free plan",
    kind: "kv",
    needsName: true,
  },
  {
    id: "r2",
    category: "store",
    name: "R2",
    tag: "Object storage",
    blurb: "Files, images and backups. S3-compatible, zero egress fees.",
    noun: "R2 bucket",
    action: "Create R2 bucket",
    hint: "10 GB free each month",
    kind: "r2",
    needsName: true,
  },
  {
    id: "durable_objects",
    category: "store",
    name: "Durable Objects",
    tag: "Stateful actors",
    blurb: "Strongly consistent state for rooms, counters and locks.",
    noun: "Durable Object",
    action: "Add Durable Object",
    hint: "Binds a class already in the Worker",
    kind: "object",
    needsName: true,
    extra: "class",
  },
  {
    id: "hyperdrive",
    category: "store",
    name: "Hyperdrive",
    tag: "Database accelerator",
    blurb: "Pool and cache connections to an existing Postgres or MySQL.",
    noun: "Hyperdrive connection",
    action: "Create Hyperdrive",
    hint: "Needs an origin connection string",
    kind: "hyperdrive",
    needsName: true,
    extra: "origin",
  },
  {
    id: "analytics_engine",
    category: "store",
    name: "Analytics Engine",
    tag: "Time-series events",
    blurb: "Write unlimited events from a Worker, query them with SQL.",
    noun: "Analytics Engine dataset",
    action: "Add Analytics Engine",
    hint: "The dataset is created on first write",
    kind: "analytics",
    needsName: true,
  },
  {
    id: "queues",
    category: "background",
    name: "Queues",
    tag: "Message queue",
    blurb: "Hand off work and retry it later, with batching built in.",
    noun: "queue",
    action: "Create queue",
    hint: "Producer binding on each connected Worker",
    kind: "queue",
    needsName: true,
  },
  {
    id: "workflows",
    category: "background",
    name: "Workflows",
    tag: "Durable execution",
    blurb: "Multi-step jobs that pause, retry and survive failures.",
    noun: "Workflow",
    action: "Add Workflow",
    hint: "Binds an existing Workflow",
    kind: "workflow",
    needsName: true,
    extra: "workflow",
  },
  {
    id: "workers_ai",
    category: "ai",
    name: "Workers AI",
    tag: "Model inference",
    blurb: "Run open models for text, images and speech on Cloudflare GPUs.",
    noun: "Workers AI",
    action: "Add Workers AI",
    hint: "Adds an AI binding; no extra resource",
    kind: "ai",
    needsName: true,
  },
  {
    id: "ai_gateway",
    category: "ai",
    name: "AI Gateway",
    tag: "AI proxy",
    blurb: "Cache, rate-limit and log calls to any AI provider.",
    noun: "AI Gateway",
    action: "Create AI Gateway",
    hint: "Bound as the gateway URL",
    kind: "gateway",
    needsName: true,
  },
  {
    id: "vectorize",
    category: "ai",
    name: "Vectorize",
    tag: "Vector database",
    blurb: "Store embeddings for semantic search and RAG.",
    noun: "Vectorize index",
    action: "Create Vectorize index",
    hint: "Default 768 dimensions, cosine",
    kind: "vector",
    needsName: true,
    extra: "vector",
  },
  {
    id: "browser",
    category: "web",
    name: "Browser Run",
    tag: "Headless browser",
    blurb: "Drive a real browser from a Worker for screenshots, PDFs, and scraping.",
    noun: "Browser Run",
    action: "Add Browser Run",
    hint: "Bind-only; no extra resource",
    kind: "browser",
    needsName: true,
  },
  {
    id: "email",
    category: "web",
    name: "Email",
    tag: "Send email",
    blurb: "Send email from a Worker through Email Routing.",
    noun: "Email",
    action: "Add Email",
    hint: "Email Routing must already be set up",
    kind: "email",
    needsName: true,
    extra: "destination",
  },
  {
    id: "images",
    category: "web",
    name: "Images",
    tag: "Image resizing",
    blurb: "Transform and serve images from a Worker binding.",
    noun: "Images",
    action: "Add Images",
    hint: "Bind-only; no extra resource",
    kind: "images",
    needsName: true,
  },
];

export function bindingVariable(name: string): string {
  const compact = name
    .trim()
    .replace(/[^A-Za-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .replace(/_+/g, "_")
    .toUpperCase();
  if (!compact) return "";
  return compact[0]?.match(/[A-Z]/) ? compact : `B_${compact}`;
}

export function filterCatalog(query: string, category: ServiceCategory | "all"): CatalogService[] {
  const needle = query.trim().toLowerCase();
  return CATALOG.filter((row) => {
    if (category !== "all" && row.category !== category) return false;
    if (!needle) return true;
    return `${row.name} ${row.tag} ${row.blurb} ${row.id}`.toLowerCase().includes(needle);
  });
}

export function categoryCount(category: ServiceCategory | "all"): number {
  return category === "all" ? CATALOG.length : CATALOG.filter((row) => row.category === category).length;
}

export type CreatedService = {
  type: ServiceId;
  name: string;
  binding: string;
  resourceId: string;
  workers: string[];
};

export function applyCreatedService(workers: Worker[], created: CreatedService): Worker[] {
  const row = CATALOG.find((item) => item.id === created.type);
  const kind: Kind = row?.kind ?? "generic";
  const noun = row?.noun ?? "Service";
  const resource: Resource = {
    name: created.name.replaceAll("_", " ").replace(/\s+/g, " ").trim() || created.name,
    summary: `${noun} bound as ${created.binding}`,
    kind,
    detail: created.resourceId && created.resourceId !== created.binding ? `${created.binding} · ${created.name}` : created.binding,
    variable: created.binding,
    resourceId: created.resourceId,
  };
  return workers.map((worker) => {
    if (!created.workers.includes(worker.script)) return worker;
    if (
      worker.resources.some(
        (item) => item.variable === created.binding || (created.resourceId && item.resourceId === created.resourceId),
      )
    ) {
      return worker;
    }
    return { ...worker, resources: [resource, ...worker.resources] };
  });
}
