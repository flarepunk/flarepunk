import { connectPost } from "./transport.ts";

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

export function connectEmailHealth(id: string, domain: string, signal?: AbortSignal): Promise<EmailHealth> {
  return connectPost<EmailHealth>("/connect/services/email", { action: "health", id, domain: domain || undefined }, signal);
}

export function connectEmailSetting(
  id: string,
  next: { zoneId: string; tag: string; key: EmailSettingKey; enabled: boolean },
): Promise<{ previewEnabled: boolean | null; dropSuppressedRecipients: boolean | null }> {
  return connectPost("/connect/services/email", { action: "setting", id, ...next });
}
