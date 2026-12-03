export type DashboardConfig = {
  cloudOrigin: string;
  /** Optional links on the sign-in screen. Hidden when empty. */
  docsUrl: string;
  repoUrl: string;
  connectOrigin: string;
  accountId: string;
};

export async function loadConfig(): Promise<DashboardConfig> {
  const response = await fetch("/config.json");
  const config = (await response.json()) as Partial<DashboardConfig>;
  return {
    cloudOrigin: config.cloudOrigin ?? "",
    docsUrl: safeLink(config.docsUrl),
    repoUrl: safeLink(config.repoUrl),
    connectOrigin: config.connectOrigin ?? "",
    accountId: config.accountId ?? "",
  };
}

/** Only absolute https links are shown; anything else is dropped. */
export function safeLink(value: unknown): string {
  if (typeof value !== "string") return "";
  try {
    const url = new URL(value);
    return url.protocol === "https:" ? url.href : "";
  } catch {
    return "";
  }
}
