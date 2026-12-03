import type { ReactNode } from "react";
import type { ResourceRelation } from "../model.ts";
import { cloudflareDashUrl } from "../dash-url.ts";
import { CopyButton, DashLink, SectionHead, type ServicePaneProps } from "./shared.tsx";

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <li className="flex items-start gap-2 py-0.5">
      <span className="w-28 shrink-0 text-[11px] text-hyper-muted">{label}</span>
      <span className="min-w-0 flex-1 truncate font-mono text-[11px] text-hyper-ink">{children}</span>
    </li>
  );
}

function Relation({ relation }: { relation?: ResourceRelation }) {
  if (!relation) return null;
  return <Row label="Relation">{relation.target || relation.branch || relation.label}</Row>;
}

export function GenericPane({ view, resource, workers }: ServicePaneProps) {
  return (
    <div className="grid h-full grid-cols-1 divide-y divide-hyper-line overflow-y-auto lg:grid-cols-[20.5rem_minmax(18rem,1fr)] lg:divide-x lg:divide-y-0">
      <div className="flex h-full min-h-0 flex-col gap-3 overflow-hidden px-5 py-4">
        <SectionHead title="At a glance" />
        <div className="flex min-h-0 flex-col gap-2 border-l-2 border-hyper-primary pl-3">
          <span className="truncate text-[15px] font-semibold leading-none text-hyper-ink">{resource.name}</span>
          <span className="text-[12px] leading-snug text-hyper-subtle">{view.subtitle}</span>
          <span className="text-[11px] text-hyper-muted">{resource.summary}</span>
        </div>
      </div>
      <div className="flex h-full min-h-0 flex-col gap-3 overflow-hidden px-5 py-4">
        <SectionHead title="Binding details" />
        <ul className="flex min-h-0 flex-col gap-1">
          <Row label="Name">
            <span className="flex min-w-0 items-center gap-1.5">
              <span className="truncate">{resource.name}</span>
              <DashLink href={cloudflareDashUrl(resource.kind, resource.resourceId)} />
            </span>
          </Row>
          <Row label="Kind">{resource.kind}</Row>
          <Row label="Variable">{resource.variable || "—"}</Row>
          <Row label="Resource ID">
            <span className="flex min-w-0 items-center gap-1.5">
              <span className="truncate">{resource.resourceId || "—"}</span>
              <CopyButton value={resource.resourceId} label="resource ID" />
            </span>
          </Row>
          <Row label="Detail">{resource.detail || "—"}</Row>
          <Relation relation={resource.relation} />
          <Row label="Used by">{workers.map((worker) => worker.script).join(", ") || "—"}</Row>
          {resource.shared ? <Row label="Shared">yes</Row> : null}
          {resource.note ? <Row label="Note">{resource.note}</Row> : null}
        </ul>
      </div>
    </div>
  );
}