import type { Kind } from "./model.ts";

// Cloudflare dashboard deep links. `?to=/:account/...` lets the dashboard pick the
// signed-in account, so we do not need the account ID here.
const DASH = "https://dash.cloudflare.com/?to=/:account";

export function cloudflareDashUrl(kind: Kind | "worker" | "route", id?: string | null): string | null {
  const ref = id?.trim() ? encodeURIComponent(id.trim()) : "";
  switch (kind) {
    case "worker":
      return ref ? `${DASH}/workers/services/view/${ref}/production` : `${DASH}/workers-and-pages`;
    case "route":
      return ref ? `${DASH}/${ref}` : null;
    case "d1":
      return ref ? `${DASH}/workers/d1/databases/${ref}` : `${DASH}/workers/d1`;
    case "kv":
      return ref ? `${DASH}/workers/kv/namespaces/${ref}` : `${DASH}/workers/kv/namespaces`;
    case "r2":
      return ref ? `${DASH}/r2/default/buckets/${ref}` : `${DASH}/r2/overview`;
    case "queue":
      return `${DASH}/workers/queues`;
    case "hyperdrive":
      return `${DASH}/workers/hyperdrive`;
    case "object":
      return `${DASH}/workers/durable-objects`;
    case "workflow":
      return `${DASH}/workers/workflows`;
    case "vector":
      return `${DASH}/ai/vectorize`;
    case "ai":
      return `${DASH}/ai/workers-ai`;
    case "gateway":
      return `${DASH}/ai/ai-gateway`;
    case "images":
      return `${DASH}/images`;
    case "browser":
      return `${DASH}/workers/browser-rendering`;
    case "email":
      return `${DASH}/email-service`;
    case "pipeline":
      return `${DASH}/pipelines`;
    case "analytics":
      return `${DASH}/workers/analytics-engine`;
    default:
      return `${DASH}/workers-and-pages`;
  }
}
