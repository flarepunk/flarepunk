// CORS for /provision/v1/*: the dashboard origin only, and no credentials. The provisioner never reads or sets a cookie,
// so `Access-Control-Allow-Credentials` stays off — a misconfigured origin therefore yields no CORS headers at all
// instead of a browser that is allowed to send cookies.
const DEFAULT_ORIGIN = "http://localhost:5173";

export function provisionCors(request: Request, response: Response, dashboardOrigin: string | undefined): Response {
  const origin = request.headers.get("origin");
  const allow = (dashboardOrigin || DEFAULT_ORIGIN).replace(/\/$/, "");
  if (!origin || origin !== allow) return response;
  const headers = new Headers(response.headers);
  headers.set("Access-Control-Allow-Origin", origin);
  headers.set("Access-Control-Allow-Headers", "content-type");
  headers.set("Access-Control-Allow-Methods", "POST, OPTIONS");
  headers.set("Vary", "Origin");
  return new Response(response.body, { status: response.status, headers });
}
