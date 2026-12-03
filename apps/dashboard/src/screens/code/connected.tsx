import { Badge } from "@cloudflare/kumo/components/badge";
import { Button, LinkButton } from "@cloudflare/kumo/components/button";
import { Table } from "@cloudflare/kumo/components/table";
import { Text } from "@cloudflare/kumo/components/text";
import { ArrowSquareOutIcon, CloudIcon, CpuIcon, GitBranchIcon, GithubLogoIcon } from "@phosphor-icons/react";
import { useState } from "react";
import { connectRepoPreview } from "../../connect-api.ts";
import type { Branch, RepoLatestCommit, RepoLink, RepoReadme, RepoSync } from "./model.ts";
import { ReadmeCard } from "./readme.tsx";
import { Fact, Panel, StatusDot } from "../overview/parts.tsx";

export function ConnectedRepo({
  cloudOrigin,
  repo,
  branches,
  latestCommit,
  sync,
  workers,
  readme,
  onBranches,
}: {
  cloudOrigin: string;
  repo: RepoLink;
  branches: Branch[];
  latestCommit: RepoLatestCommit | null;
  sync: RepoSync | null;
  workers: string[];
  readme: RepoReadme | null;
  onBranches: (branches: Branch[]) => void;
}) {
  const [previewing, setPreviewing] = useState("");
  const [notice, setNotice] = useState("");
  const connectedCount = branches.filter((row) => row.connected).length;
  const idleCount = branches.length - connectedCount;
  const extraWorkers = workers.filter((name) => name !== repo.scriptName);
  const workerDetail = extraWorkers.length === 0 ? repo.scriptName : extraWorkers.length === 1 ? `${repo.scriptName}, ${extraWorkers[0]}` : `${repo.scriptName}, ${extraWorkers[0]}, +${extraWorkers.length - 1}`;

  async function preview(name: string) {
    if (previewing) return;
    setPreviewing(name);
    setNotice("");
    try {
      const result = await connectRepoPreview(cloudOrigin, name);
      onBranches(
        branches.map((row) =>
          row.name === name ? { ...row, connected: true, url: result.url ?? row.url, worker: row.worker || repo.scriptName } : row,
        ),
      );
    } catch (error) {
      const code = error instanceof Error ? error.message : "request_failed";
      setNotice(code === "reconnect" ? "Reconnect Cloudflare to trigger a preview build." : "Could not start a preview build for that branch.");
    } finally {
      setPreviewing("");
    }
  }

  return (
    <div className="flex flex-col gap-6">
      <div className="flex items-center gap-3.5">
        <span className="flex size-10 shrink-0 items-center justify-center rounded-[10px] border border-kumo-line bg-kumo-fill text-kumo-primary">
          <GitBranchIcon size={20} />
        </span>
        <div className="flex min-w-0 flex-col gap-1">
          <div className="flex flex-wrap items-center gap-2.5">
            <Text variant="heading" size="lg" as="h1">
              {repo.repoName}
            </Text>
            <Badge variant="secondary">
              <span className="flex items-center gap-1 font-mono">
                {repo.provider === "github" ? <GithubLogoIcon size={12} /> : <CloudIcon size={12} />}
                {repo.repoFullName}
              </span>
            </Badge>
          </div>
          <span className="flex items-center gap-1.5">
            <CloudIcon size={12} className="text-kumo-brand" />
            <Text variant="secondary" size="xs">
              {repo.provider === "github" ? "Stored on Cloudflare Artifacts · mirrored from GitHub" : "Stored on Cloudflare Artifacts"}
            </Text>
          </span>
        </div>
      </div>

      <Panel>
        <div className="flex items-center justify-between gap-3 border-b border-kumo-line px-5 py-4">
          <Text as="h2" bold>
            Repository status
          </Text>
          <span className="flex items-center gap-2">
            <StatusDot className={sync?.status === "ok" ? "bg-kumo-success" : sync?.status === "stale" ? "bg-[#F97316]" : "bg-kumo-fill"} />
            <Text variant="secondary" size="xs">
              {sync?.detail || "Sync status unknown"}
            </Text>
          </span>
        </div>
        <div className="grid gap-4 border-b border-kumo-line p-5 sm:grid-cols-2 lg:grid-cols-4">
          <Fact label="Production branch" value={repo.productionBranch} detail="Production" />
          <Fact label="Latest commit" value={latestCommit ? latestCommit.sha.slice(0, 7) : "Unavailable"} detail={latestCommit?.message || undefined} />
          <Fact label="Branches" value={String(branches.length)} detail={`${connectedCount} connected · ${idleCount} idle`} />
          <Fact label="Workers" value={String(workers.length || 1)} detail={workerDetail} />
        </div>
        <div className="flex items-center justify-between gap-3 px-5 pt-4">
          <div className="flex items-center gap-2.5">
            <Text as="h3" size="sm" bold>
              Branches & deployments
            </Text>
            <Text variant="secondary" size="xs">
              newest deploy first
            </Text>
          </div>
          <Text variant="secondary" size="xs">
            main always deploys to Production
          </Text>
        </div>
        {notice ? (
          <div className="px-5 pt-3">
            <Text variant="error">{notice}</Text>
          </div>
        ) : null}
        <div className="overflow-x-auto px-2 pb-2">
          <Table>
            <Table.Header>
              <Table.Row>
                <Table.Head>Branch</Table.Head>
                <Table.Head>Worker</Table.Head>
                <Table.Head>URL</Table.Head>
                <Table.Head>Last deployed</Table.Head>
                <Table.Head />
              </Table.Row>
            </Table.Header>
            <Table.Body>
              {branches.length === 0 ? (
                <Table.Row>
                  <Table.Cell colSpan={5}>
                    <Text variant="secondary" size="sm">
                      No branches reported for this repository.
                    </Text>
                  </Table.Cell>
                </Table.Row>
              ) : (
                branches.map((row) => (
                  <Table.Row key={row.name}>
                    <Table.Cell>
                      <span className="flex items-center gap-2">
                        <GitBranchIcon size={13} className={row.production ? "text-kumo-brand" : "text-kumo-secondary"} />
                        <span className="font-mono text-sm">
                          {row.name}
                        </span>
                        {row.production ? <Badge variant="secondary">Production</Badge> : null}
                      </span>
                    </Table.Cell>
                    <Table.Cell>
                      {row.worker ? (
                        <span className="flex items-center gap-2">
                          <CpuIcon size={13} />
                          <Text as="span" size="sm">
                            {row.worker}
                          </Text>
                        </span>
                      ) : (
                        <Text as="span" size="sm" variant="secondary">
                          —
                        </Text>
                      )}
                    </Table.Cell>
                    <Table.Cell>
                      {row.url ? (
                        <span className="font-mono text-sm">
                          {hostOf(row.url)}
                        </span>
                      ) : (
                        <Text as="span" size="sm" variant="secondary">
                          —
                        </Text>
                      )}
                    </Table.Cell>
                    <Table.Cell>
                      <Text as="span" size="sm" variant="secondary">
                        {row.lastDeployed ? row.lastDeployed.slice(0, 16).replace("T", " ") : "—"}
                      </Text>
                    </Table.Cell>
                    <Table.Cell>
                      {row.production ? null : row.connected && row.url ? (
                        <LinkButton href={row.url} size="sm" variant="secondary" icon={<ArrowSquareOutIcon />} external>
                          Open
                        </LinkButton>
                      ) : (
                        <Button size="sm" variant="primary" disabled={previewing === row.name} onClick={() => void preview(row.name)}>
                          Preview
                        </Button>
                      )}
                    </Table.Cell>
                  </Table.Row>
                ))
              )}
            </Table.Body>
          </Table>
        </div>
      </Panel>

      <ReadmeCard readme={readme} />
    </div>
  );
}

function hostOf(href: string): string {
  try {
    return new URL(href).host;
  } catch {
    return href.replace(/^https?:\/\//, "");
  }
}
