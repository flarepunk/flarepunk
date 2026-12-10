const GRAPHQL = /^\/graphql$/;

export async function cfGet<T>(token: string, path: string): Promise<T> {
  return cfCall<T>(token, "GET", path);
}

export async function cfCall<T>(token: string, method: string, path: string, body?: string): Promise<T> {
  const pathname = path.split("?")[0] ?? path;
  if (method !== "GET" && !(method === "POST" && GRAPHQL.test(pathname))) {
    throw new Error("method_not_allowed");
  }
  const response = await fetch(`https://api.cloudflare.com/client/v4${path}`, {
    method,
    body,
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
    },
    signal: AbortSignal.timeout(10000),
  });
  if (!response.ok) throw new Error("cloudflare_request_failed");
  return response.json() as Promise<T>;
}

export async function cfStatus<T>(token: string, method: "GET" | "POST", path: string, body?: string): Promise<{ status: number; body: T | null }> {
  const pathname = path.split("?")[0] ?? path;
  if (method !== "GET" && !(method === "POST" && GRAPHQL.test(pathname))) {
    throw new Error("method_not_allowed");
  }
  const response = await fetch(`https://api.cloudflare.com/client/v4${path}`, {
    method,
    body,
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
    },
    signal: AbortSignal.timeout(10000),
  });
  return { status: response.status, body: (await response.json().catch(() => null)) as T | null };
}
