import type { Env } from "../../env.ts";

// Service handler — not implemented yet; returns 501.
export async function route(
  _request: Request,
  _env: Env,
  _body: Record<string, unknown>,
): Promise<Response> {
  return Response.json({ error: "not_implemented" }, { status: 501 });
}
