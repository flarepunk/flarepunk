export type Env = {
  BROWSER: BrowserRun;
  PREVIEWS: R2Bucket;
  /** Service binding to the cloud Worker. Used when set: on one zone, a Worker cannot fetch() another route-attached Worker. */
  CLOUD?: Fetcher;
  CLOUD_ORIGIN?: string;
  DASHBOARD_ORIGIN?: string;
};

/** Calls the cloud Worker: through the `CLOUD` service binding when present, else over HTTP to CLOUD_ORIGIN (local dev). */
export function cloudFetch(env: Env, path: string, init: RequestInit): Promise<Response> {
  const origin = (env.CLOUD_ORIGIN || "http://127.0.0.1:8788").replace(/\/$/, "");
  const url = `${origin}${path}`;
  return env.CLOUD ? env.CLOUD.fetch(url, init) : fetch(url, init);
}
