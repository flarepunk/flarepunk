export async function connect(subcommand?: string): Promise<void> {
  const origin = getCloudOrigin();

  if (subcommand === "status") {
    const response = await fetch(`${origin}/cloud/v1/connect/status`);
    if (!response.ok) throw new Error("connect_status_failed");

    const data = (await response.json()) as {
      status?: string;
      accountId?: string | null;
      zoneName?: string | null;
      scriptName?: string | null;
    };

    process.stdout.write(`status: ${data.status ?? "unknown"}\n`);
    if (data.accountId != null) process.stdout.write(`account: ${data.accountId}\n`);
    if (data.zoneName != null) process.stdout.write(`zone: ${data.zoneName}\n`);
    if (data.scriptName != null) process.stdout.write(`worker: ${data.scriptName}\n`);
    return;
  }

  const dashboard = process.env.FLAREPUNK_DASHBOARD_ORIGIN?.replace(/\/+$/, "");
  const login = dashboard ? `${dashboard}/cloud/v1/connect/login` : `${origin}/cloud/v1/connect/login`;
  process.stdout.write(`Open ${login} to authorize Cloudflare and choose a Worker.\n`);
}

export async function disconnect(): Promise<void> {
  const origin = getCloudOrigin();
  const response = await fetch(`${origin}/cloud/v1/connect/disconnect`, { method: "POST" });
  if (!response.ok) throw new Error("disconnect_failed");
  process.stdout.write("Cloudflare connection removed.\n");
}

function getCloudOrigin(): string {
  const origin = process.env.FLAREPUNK_CLOUD_ORIGIN;
  if (!origin) throw new Error("missing_cloud_origin");
  return origin.replace(/\/+$/, "");
}
