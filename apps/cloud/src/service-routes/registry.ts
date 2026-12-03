import type { Env } from "../env.ts";
import { route as d1 } from "./d1.ts";
import { route as kv } from "./kv.ts";
import { route as r2 } from "./r2.ts";
import { route as object } from "./object.ts";
import { route as hyperdrive } from "./hyperdrive.ts";
import { route as analytics } from "./analytics.ts";
import { route as queue } from "./queue.ts";
import { route as workflow } from "./workflow.ts";
import { route as pipeline } from "./pipeline.ts";
import { route as ai } from "./ai.ts";
import { route as gateway } from "./gateway.ts";
import { route as vector } from "./vector.ts";
import { route as browser } from "./browser.ts";
import { route as email } from "./email.ts";
import { route as images } from "./images.ts";
import { route as host } from "./host.ts";

type Handler = (request: Request, env: Env, body: Record<string, unknown>) => Promise<Response>;

const routes: Record<string, Handler> = {
  d1,
  kv,
  r2,
  object,
  hyperdrive,
  analytics,
  queue,
  workflow,
  pipeline,
  ai,
  gateway,
  vector,
  browser,
  email,
  images,
  host,
};

// Dispatched from connect.ts for /cloud/v1/connect/services/<service>/*.
export async function serviceRoute(request: Request, path: string, env: Env, body: Record<string, unknown>): Promise<Response> {
  const rest = path.slice("/cloud/v1/connect/services/".length);
  const service = rest.split("/")[0] ?? "";
  const handler = routes[service];
  if (!handler) return Response.json({ error: "not_found" }, { status: 404 });
  return handler(request, env, body);
}