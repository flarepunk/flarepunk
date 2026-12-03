import { kinds, type Kind, type Resource, type Route, type Worker } from "./model.ts";

export type CanvasSelection =
  | { type: "worker"; script: string }
  | { type: "resource"; kind: Kind; id: string }
  | { type: "route"; address: string; env: string; routeType: string };

export type SelectionView = {
  title: string;
  subtitle: string;
  sharedCount: number;
  health?: Worker["health"];
  icon: Kind | "worker" | "route";
};

const kindSet = new Set<string>(kinds);

export function resourceKey(resource: Pick<Resource, "resourceId" | "detail" | "name">): string {
  const id = resource.resourceId?.trim();
  if (id) return id;
  const detail = resource.detail?.trim();
  if (detail) return detail;
  return resource.name;
}

export function sameSelection(a: CanvasSelection | null, b: CanvasSelection | null): boolean {
  if (a === b) return true;
  if (!a || !b || a.type !== b.type) return false;
  if (a.type === "worker" && b.type === "worker") return a.script === b.script;
  if (a.type === "resource" && b.type === "resource") return a.kind === b.kind && a.id === b.id;
  if (a.type === "route" && b.type === "route") {
    return a.address === b.address && a.env === b.env && a.routeType === b.routeType;
  }
  return false;
}

export function encodeSelection(selection: CanvasSelection): string {
  if (selection.type === "worker") return `worker:${enc(selection.script)}`;
  if (selection.type === "resource") return `resource:${selection.kind}:${enc(selection.id)}`;
  return `route:${enc(selection.env)}:${enc(selection.routeType)}:${enc(selection.address)}`;
}

export function decodeSelection(raw: string | null | undefined): CanvasSelection | null {
  if (!raw) return null;
  const parts = raw.split(":");
  const type = parts[0];
  if (type === "worker") {
    const script = dec(parts.slice(1).join(":"));
    return script ? { type: "worker", script } : null;
  }
  if (type === "resource") {
    const kind = parts[1];
    const id = dec(parts.slice(2).join(":"));
    if (!kind || !kindSet.has(kind) || !id) return null;
    return { type: "resource", kind: kind as Kind, id };
  }
  if (type === "route") {
    const env = dec(parts[1] ?? "");
    const routeType = dec(parts[2] ?? "");
    const address = dec(parts.slice(3).join(":"));
    if (!env || !routeType || !address) return null;
    return { type: "route", env, routeType, address };
  }
  return null;
}

export function selectionFromSearch(search: string): CanvasSelection | null {
  const params = new URLSearchParams(search.startsWith("?") ? search.slice(1) : search);
  return decodeSelection(params.get("sel"));
}

export function searchWithSelection(search: string, selection: CanvasSelection | null): string {
  const params = new URLSearchParams(search.startsWith("?") ? search.slice(1) : search);
  if (selection) params.set("sel", encodeSelection(selection));
  else params.delete("sel");
  const next = params.toString();
  return next ? `?${next}` : "";
}

export function selectionExists(selection: CanvasSelection, workers: Worker[], routes: Route[]): boolean {
  return viewForSelection(selection, workers, routes) !== null;
}

export function viewForSelection(selection: CanvasSelection, workers: Worker[], routes: Route[]): SelectionView | null {
  if (selection.type === "worker") {
    const worker = workers.find((item) => item.script === selection.script);
    if (!worker) return null;
    return {
      title: worker.name,
      subtitle: `${worker.script} · Worker`,
      sharedCount: 0,
      health: worker.health,
      icon: "worker",
    };
  }
  if (selection.type === "resource") {
    const hits = workers.flatMap((worker) =>
      worker.resources.filter((resource) => resource.kind === selection.kind && resourceKey(resource) === selection.id),
    );
    const resource = hits[0];
    if (!resource) return null;
    const sharedCount = new Set(
      workers
        .filter((worker) => worker.resources.some((item) => item.kind === selection.kind && resourceKey(item) === selection.id))
        .map((worker) => worker.script),
    ).size;
    return {
      title: resource.name,
      subtitle: `${resource.variable ? `${resource.variable} · ` : ""}${labelOf(resource.kind)}`,
      sharedCount,
      icon: resource.kind,
    };
  }
  const route = routes.find(
    (item) => item.address === selection.address && item.env === selection.env && item.type === selection.routeType,
  );
  if (!route) return null;
  return {
    title: route.address,
    subtitle: `${route.type} · ${route.env}`,
    sharedCount: 0,
    icon: "route",
  };
}

export type JumpGroup = "Workers" | "Services" | "Routes";

export type JumpItem = {
  id: string;
  label: string;
  hint: string;
  group: JumpGroup;
  selection: CanvasSelection;
  keywords: string;
};

export const JUMP_GROUPS: JumpGroup[] = ["Workers", "Services", "Routes"];

export function jumpItems(workers: Worker[], routes: Route[]): JumpItem[] {
  const items: JumpItem[] = [];
  for (const worker of workers) {
    const selection: CanvasSelection = { type: "worker", script: worker.script };
    items.push({
      id: encodeSelection(selection),
      label: worker.name,
      hint: `${worker.script} · Worker`,
      group: "Workers",
      selection,
      keywords: `${worker.script} ${worker.summary} worker`,
    });
  }
  const seen = new Set<string>();
  for (const worker of workers) {
    for (const resource of worker.resources) {
      const selection: CanvasSelection = { type: "resource", kind: resource.kind, id: resourceKey(resource) };
      const id = encodeSelection(selection);
      if (seen.has(id)) continue;
      seen.add(id);
      items.push({
        id,
        label: resource.name,
        hint: `${resource.variable ? `${resource.variable} · ` : ""}${labelOf(resource.kind)}`,
        group: "Services",
        selection,
        keywords: `${resource.kind} ${resource.detail} ${resource.variable ?? ""} ${resource.resourceId ?? ""} ${resource.summary}`,
      });
    }
  }
  for (const route of routes) {
    const selection: CanvasSelection = { type: "route", address: route.address, env: route.env, routeType: route.type };
    items.push({
      id: encodeSelection(selection),
      label: route.address,
      hint: `${route.type} · ${route.env}`,
      group: "Routes",
      selection,
      keywords: `${route.target} ${route.zoneName} ${route.type} route`,
    });
  }
  return items;
}

export function filterJumpItems(items: JumpItem[], query: string): JumpItem[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return items;
  return items.filter((item) => `${item.label} ${item.hint} ${item.keywords}`.toLowerCase().includes(needle));
}

export function fallbackView(selection: CanvasSelection): SelectionView {
  if (selection.type === "worker") {
    return { title: selection.script, subtitle: `${selection.script} · Worker`, sharedCount: 0, icon: "worker" };
  }
  if (selection.type === "resource") {
    return { title: selection.id, subtitle: labelOf(selection.kind), sharedCount: 0, icon: selection.kind };
  }
  return { title: selection.address, subtitle: `${selection.routeType} · ${selection.env}`, sharedCount: 0, icon: "route" };
}

function labelOf(kind: Kind): string {
  if (kind === "d1") return "D1 Database";
  if (kind === "kv") return "KV Store";
  if (kind === "r2") return "R2 bucket";
  if (kind === "object") return "Durable Object";
  if (kind === "vector") return "Vectorize";
  if (kind === "gateway") return "AI Gateway";
  if (kind === "browser") return "Browser Run · binding";
  return kind;
}

function enc(value: string): string {
  return encodeURIComponent(value);
}

function dec(value: string): string {
  if (!value) return "";
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}
