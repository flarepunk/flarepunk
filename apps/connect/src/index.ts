import type { Env } from "./env.ts";
import { handleIcon } from "./icon.ts";
import { handlePreview } from "./preview.ts";

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (request.method === "GET" && url.pathname === "/connect/v1/preview") return handlePreview(request, env);
    if (request.method === "GET" && url.pathname === "/connect/v1/icon") return handleIcon(request, env);
    return new Response(null, { status: 404 });
  },
};
