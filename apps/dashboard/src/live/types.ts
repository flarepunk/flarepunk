// Shapes shared by the live modules. They mirror apps/cloud/src/mcp/activity-feed.ts.

export type ActivityChange = { kind: string; op: string; id: string };

export type ActivityEvent = {
  seq: number;
  created_at: string;
  project: { id: string; name: string; primary_script: string | null } | null;
  actor_kind: string;
  actor_label: string | null;
  event: string;
  tool: string | null;
  summary: string;
  changes: ActivityChange[];
  /** Set only on dashboard-written (`ui.*`) rows; reserved for request-id suppression. */
  request_id?: string;
};

export type ActivityPage = {
  events: ActivityEvent[];
  next_since: number;
  latest_seq: number;
  has_more: boolean;
};

export type CloudProject = {
  id: string;
  name: string;
  mode: string;
  primary_script: string | null;
  resources: { id: string; kind: string; label: string | null; cloudflare_id: string | null }[];
  previews: { id: string; name: string; url: string | null }[];
};

/** Store keys the dashboard knows how to refetch. */
export type StoreKey = "cloudProjects" | "previewList" | "graph";
