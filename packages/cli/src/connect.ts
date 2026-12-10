// `flarepunk connect` points at the dashboard; it does not sign in. Cloudflare consent needs a browser, and the runtime URL
// that consent is for is the user's own — the dashboard stores it. The one thing the CLI can check on its own is that the
// stored runtime answers, so `connect status` reads `FLAREPUNK_RUNTIME_URL` and asks it for `/health`.
const DEFAULT_DASHBOARD = "https://app.flarepunk.com";

export async function connect(subcommand?: string): Promise<void> {
  if (subcommand === "status") {
    await status();
    return;
  }
  process.stdout.write(`Sign in at ${dashboardOrigin()}/connect\n`);
}

/** The runtime URL the user stored (`FLAREPUNK_RUNTIME_URL`), with the health it reports. */
async function status(): Promise<void> {
  const origin = runtimeOrigin();
  const response = await fetch(`${origin}/health`);
  if (!response.ok) throw new Error("connect_status_failed");
  const health = (await response.json().catch(() => ({}))) as { version?: unknown; schema?: unknown; installed?: unknown };
  process.stdout.write(`runtime: ${origin}\n`);
  if (typeof health.version === "string") process.stdout.write(`version: ${health.version}\n`);
  if (typeof health.schema === "number") process.stdout.write(`schema: ${health.schema}\n`);
  process.stdout.write(`installed: ${health.installed === true ? "yes" : "no"}\n`);
}

export async function disconnect(): Promise<void> {
  process.stdout.write(`Disconnecting is done in the dashboard: ${dashboardOrigin()}/connect\n`);
}

/** The runtime's origin, without a trailing slash. There is no default: guessing a backend would be a wrong answer. */
export function runtimeOrigin(): string {
  const origin = process.env.FLAREPUNK_RUNTIME_URL?.trim();
  if (!origin) throw new Error("missing_runtime_url (set FLAREPUNK_RUNTIME_URL; the dashboard shows it on /connect)");
  return origin.replace(/\/+$/, "");
}

export function dashboardOrigin(): string {
  const origin = process.env.FLAREPUNK_DASHBOARD_ORIGIN?.trim();
  return (origin || DEFAULT_DASHBOARD).replace(/\/+$/, "");
}
