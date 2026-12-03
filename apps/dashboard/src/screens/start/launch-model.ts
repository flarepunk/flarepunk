export const CREATE_NAME = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

export function isNewWorkerName(value: string): boolean {
  return CREATE_NAME.test(value);
}

export function matchesWorkerName(name: string, query: string): boolean {
  const needle = query.trim().toLowerCase();
  if (!needle) return true;
  return name.toLowerCase().includes(needle);
}

export function relativeModified(iso: string | null, now = Date.now()): string {
  if (!iso) return "";
  const then = Date.parse(iso);
  if (Number.isNaN(then)) return "";
  const minutes = Math.max(0, Math.round((now - then) / 60_000));
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.round(hours / 24);
  if (days < 7) return `${days}d ago`;
  const weeks = Math.round(days / 7);
  if (weeks < 5) return `${weeks}w ago`;
  const months = Math.round(days / 30);
  if (months < 12) return `${months}mo ago`;
  return `${Math.round(days / 365)}y ago`;
}

// Services that can be created with a new Worker. Mirrors LAUNCH_SERVICES in apps/cloud.
import type { LaunchServiceId } from "../../connect-api.ts";

export type { LaunchServiceId };

export type LaunchServiceDef = {
  id: LaunchServiceId;
  name: string;
  tag: string;
  binding: string;
  suffix: string | null;
};

export const LAUNCH_SERVICE_DEFS: LaunchServiceDef[] = [
  { id: "d1", name: "D1", tag: "SQL database", binding: "DB", suffix: "db" },
  { id: "r2", name: "R2", tag: "Object storage", binding: "BUCKET", suffix: "files" },
  { id: "kv", name: "Workers KV", tag: "Key-value store", binding: "KV", suffix: "kv" },
  { id: "queues", name: "Queues", tag: "Background jobs", binding: "QUEUE", suffix: "jobs" },
  { id: "workers_ai", name: "Workers AI", tag: "Models at the edge", binding: "AI", suffix: null },
];

// Mirrors launchResourceName in apps/cloud: the Worker name is the template.
export function serviceNameFor(worker: string, def: LaunchServiceDef): string {
  if (!def.suffix) return "";
  const base = (worker.trim().toLowerCase() || "my-project").slice(0, 62 - def.suffix.length).replace(/-+$/g, "");
  return `${base}-${def.suffix}`;
}
