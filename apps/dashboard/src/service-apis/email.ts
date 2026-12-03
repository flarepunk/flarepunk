import { cloudPost, origin } from "./transport.ts";

export type EmailDnsKind = "MX" | "SPF" | "DKIM";
export type EmailDnsState = "ok" | "missing" | "mismatch" | "unknown";

export type EmailDnsRow = {
  kind: EmailDnsKind;
  type: string;
  name: string;
  expected: string;
  actual: string | null;
  state: EmailDnsState;
};

export type EmailDomainRow = {
  zoneId: string | null;
  zoneName: string | null;
  tag: string | null;
  name: string;
  enabled: boolean | null;
  returnPathDomain: string | null;
  created: string | null;
  dkimSelector: string | null;
  previewEnabled: boolean | null;
  dropSuppressedRecipients: boolean | null;
};

export type EmailMetrics = {
  sent: number;
  delivered: number;
  bounced: number;
  rejected: number;
  failed: number;
  complaints: number | null;
  priorSent: number | null;
  topProvider: string | null;
  attribution: { customer: number; nonCustomer: number } | null;
  bars: { sent: number[]; delivered: number[]; failed: number[] };
};

export type EmailHealth = {
  binding: string;
  onboarded: boolean;
  domains: EmailDomainRow[];
  selected: EmailDomainRow | null;
  dns: { records: EmailDnsRow[]; checkedAt: string; error: string | null } | null;
  metrics24h: EmailMetrics | null;
  notes: string[];
};

export type EmailSettingKey = "preview" | "drop_suppressed";

export async function connectEmailHealth(cloudOrigin: string, id: string, domain: string, signal?: AbortSignal): Promise<EmailHealth> {
  const response = await fetch(`${origin(cloudOrigin)}/cloud/v1/connect/services/email`, {
    method: "POST",
    credentials: "include",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ action: "health", id, domain: domain || undefined }),
    signal,
  });
  const data = (await response.json().catch(() => ({}))) as EmailHealth & { error?: string };
  if (!response.ok) throw new Error(data.error || "request_failed");
  return data;
}

export function connectEmailSetting(
  cloudOrigin: string,
  id: string,
  next: { zoneId: string; tag: string; key: EmailSettingKey; enabled: boolean },
): Promise<{ previewEnabled: boolean | null; dropSuppressedRecipients: boolean | null }> {
  return cloudPost(cloudOrigin, "/cloud/v1/connect/services/email", { action: "setting", id, ...next });
}
