import { Badge } from "@cloudflare/kumo/components/badge";
import { LinkButton } from "@cloudflare/kumo/components/button";
import { Text } from "@cloudflare/kumo/components/text";
import { GitBranchIcon, PencilSimpleIcon } from "@phosphor-icons/react";
import { Markdown } from "./markdown.tsx";
import type { RepoReadme } from "./model.ts";
import { Panel } from "../overview/parts.tsx";

export function ReadmeCard({ readme }: { readme: RepoReadme | null }) {
  const updated = readme ? updatedLabel(readme) : "";
  return (
    <Panel>
      <div className="flex items-center justify-between gap-3 border-b border-kumo-line px-5 py-4">
        <div className="flex min-w-0 items-center gap-2.5">
          <Text as="h2" bold>
            README.md
          </Text>
          {readme?.branch ? (
            <Badge variant="secondary">
              <span className="flex items-center gap-1">
                <GitBranchIcon size={11} />
                {readme.branch}
              </span>
            </Badge>
          ) : null}
        </div>
        <div className="flex shrink-0 items-center gap-3">
          {updated ? (
            <Text variant="secondary" size="xs">
              {updated}
            </Text>
          ) : null}
          {readme?.editUrl ? (
            <LinkButton href={readme.editUrl} size="sm" variant="secondary" icon={<PencilSimpleIcon />} external>
              Edit
            </LinkButton>
          ) : null}
        </div>
      </div>
      <div className="px-5 py-5">
        {readme?.markdown ? (
          <Markdown source={readme.markdown} />
        ) : (
          <Text variant="secondary" size="sm">
            No README in this repository yet.
          </Text>
        )}
      </div>
    </Panel>
  );
}

function updatedLabel(readme: RepoReadme): string {
  const when = readme.updatedAt ? relativeTime(readme.updatedAt) : "";
  if (when && readme.updatedBy) return `Updated ${when} by ${readme.updatedBy}`;
  if (when) return `Updated ${when}`;
  if (readme.updatedBy) return `Updated by ${readme.updatedBy}`;
  return "";
}

function relativeTime(value: string): string {
  const then = Date.parse(value);
  if (Number.isNaN(then)) return value.slice(0, 16).replace("T", " ");
  const delta = Date.now() - then;
  const minutes = Math.round(delta / 60_000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes} minute${minutes === 1 ? "" : "s"} ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours} hour${hours === 1 ? "" : "s"} ago`;
  const days = Math.round(hours / 24);
  return `${days} day${days === 1 ? "" : "s"} ago`;
}
