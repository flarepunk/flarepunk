import { Badge } from "@cloudflare/kumo/components/badge";
import { Button } from "@cloudflare/kumo/components/button";
import { Empty } from "@cloudflare/kumo/components/empty";
import { Select } from "@cloudflare/kumo/components/select";
import { Switch } from "@cloudflare/kumo/components/switch";
import { Table } from "@cloudflare/kumo/components/table";
import { Text } from "@cloudflare/kumo/components/text";
import { Tooltip } from "@cloudflare/kumo/components/tooltip";
import { PulseIcon } from "@phosphor-icons/react";
import { useEffect, useMemo, useState } from "react";
import { connectLogin } from "../connect-api.ts";
import { useLive } from "../live/live-context.tsx";
import { AgentReconnectBanner } from "../live/agent-reconnect-banner.tsx";
import { PresenceChip } from "../live/presence-chip.tsx";
import type { ActivityEvent } from "../live/types.ts";
import { Page } from "./page.tsx";

const ALL = "all";

function parseTime(value: string): number {
  const iso = value.includes("T") ? value : value.replace(" ", "T");
  return Date.parse(/(Z|[+-]\d\d:?\d\d)$/.test(iso) ? iso : `${iso}Z`);
}

export function relativeTime(value: string, now: number): string {
  const at = parseTime(value);
  if (Number.isNaN(at)) return "";
  const seconds = Math.max(0, Math.round((now - at) / 1000));
  if (seconds < 60) return "just now";
  if (seconds < 3600) return `${Math.floor(seconds / 60)} min ago`;
  if (seconds < 86_400) return `${Math.floor(seconds / 3600)} h ago`;
  return `${Math.floor(seconds / 86_400)} d ago`;
}

function isRead(event: ActivityEvent): boolean {
  return event.event === "tool.end" && event.changes.length === 0;
}

const POPUP_BLOCKED = "The Cloudflare tab was blocked. Reopen it to approve access.";
const UNLINKED = "This session isn't linked for agent activity. Reconnect Cloudflare.";
const DEV_HINT = "Local dev: set TOKEN_ENCRYPTION_KEY and MCP_OAUTH_* in the cloud env.";

export function Activity({ cloudOrigin }: { cloudOrigin: string }) {
  const { events, unauthorized, loaded, projects, selectedScript, linked } = useLive();
  const [blocked, setBlocked] = useState(false);
  const [project, setProject] = useState(ALL);
  const [showReads, setShowReads] = useState(false);
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => window.clearInterval(timer);
  }, []);

  const items = useMemo(
    () => [
      { label: "All Projects", value: ALL },
      ...projects.projects.map((item) => ({
        label: selectedScript && item.primary_script === selectedScript ? `This Worker (${item.name})` : item.name,
        value: item.id,
      })),
    ],
    [projects.projects, selectedScript],
  );

  const rows = events.filter((event) => (showReads || !isRead(event)) && (project === ALL || event.project?.id === project));

  return (
    <Page title="Activity">
      <AgentReconnectBanner />
      {unauthorized ? (
        <Empty
          title="Reconnect Cloudflare to see agent activity"
          description={[
            linked === false ? UNLINKED : "Your Cloudflare session ended, so the activity feed stopped.",
            linked === false && import.meta.env.DEV ? DEV_HINT : "",
            blocked ? POPUP_BLOCKED : "",
          ]
            .filter(Boolean)
            .join(" ")}
          contents={
            <Button
              variant="primary"
              onClick={() => {
                setBlocked(!window.open(connectLogin(cloudOrigin), "flarepunk-cloudflare"));
              }}
            >
              Reconnect
            </Button>
          }
        />
      ) : (
        <>
          <div className="flex flex-wrap items-center gap-4">
            <Select
              size="sm"
              aria-label="Project"
              value={project}
              items={items}
              onValueChange={(value) => setProject(typeof value === "string" && value ? value : ALL)}
              renderValue={(value) => items.find((item) => item.value === value)?.label ?? "All Projects"}
            />
            <Switch label="Show reads" checked={showReads} onCheckedChange={setShowReads} />
            <PresenceChip />
          </div>
          {rows.length === 0 ? (
            <Empty
              icon={<PulseIcon size={40} />}
              title={loaded ? "No agent activity yet" : "Loading activity…"}
              description={loaded ? "Changes your agents make through MCP show up here." : undefined}
            />
          ) : (
            <div className="overflow-x-auto">
              <Table>
                <Table.Header>
                  <Table.Row>
                    <Table.Head>Actor</Table.Head>
                    <Table.Head>Tool</Table.Head>
                    <Table.Head>Summary</Table.Head>
                    <Table.Head>Project</Table.Head>
                    <Table.Head>When</Table.Head>
                  </Table.Row>
                </Table.Header>
                <Table.Body>
                  {rows.map((event) => {
                    const failed = event.event === "tool.error";
                    return (
                      <Table.Row key={event.seq}>
                        <Table.Cell>{event.actor_label || event.actor_kind}</Table.Cell>
                        <Table.Cell>{event.tool ? <Badge variant={failed ? "error" : "secondary"}>{event.tool}</Badge> : null}</Table.Cell>
                        <Table.Cell>{failed ? <Text variant="error">{event.summary}</Text> : event.summary}</Table.Cell>
                        <Table.Cell>{event.project?.name ?? ""}</Table.Cell>
                        <Table.Cell>
                          <Tooltip content={new Date(parseTime(event.created_at)).toLocaleString()} render={<span />}>
                            {relativeTime(event.created_at, now)}
                          </Tooltip>
                        </Table.Cell>
                      </Table.Row>
                    );
                  })}
                </Table.Body>
              </Table>
            </div>
          )}
        </>
      )}
    </Page>
  );
}
