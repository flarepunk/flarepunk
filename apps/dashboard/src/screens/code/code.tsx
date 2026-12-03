import { Button } from "@cloudflare/kumo/components/button";
import { Text } from "@cloudflare/kumo/components/text";
import { useEffect, useState } from "react";
import {
  connectRepo,
  connectRepoBranches,
  connectRepoCandidates,
  connectRepoReadme,
  type ConnectStatus,
} from "../../connect-api.ts";
import { useNavigate } from "../../shell/link.tsx";
import { ConnectRepo } from "./connect.tsx";
import { ConnectedRepo } from "./connected.tsx";
import type { Branch, RepoCandidate, RepoLatestCommit, RepoLink, RepoReadme, RepoSync } from "./model.ts";
import { Panel, Skeleton } from "../overview/parts.tsx";

export function Code({
  cloudOrigin,
  connection,
  resolved,
}: {
  cloudOrigin: string;
  connection: ConnectStatus | null;
  resolved: boolean;
}) {
  const go = useNavigate();
  const scriptName = connection?.scriptName || "";
  const [repo, setRepo] = useState<RepoLink | null | undefined>(undefined);
  const [candidates, setCandidates] = useState<RepoCandidate[]>([]);
  const [branches, setBranches] = useState<Branch[]>([]);
  const [latestCommit, setLatestCommit] = useState<RepoLatestCommit | null>(null);
  const [sync, setSync] = useState<RepoSync | null>(null);
  const [workers, setWorkers] = useState<string[]>([]);
  const [readme, setReadme] = useState<RepoReadme | null>(null);
  const [notice, setNotice] = useState("");

  useEffect(() => {
    if (!resolved) return;
    if (connection?.status !== "connected" || !scriptName) {
      setRepo(null);
      setCandidates([]);
      setBranches([]);
      setLatestCommit(null);
      setSync(null);
      setWorkers([]);
      setReadme(null);
      setNotice("");
      return;
    }
    const controller = new AbortController();
    setRepo(undefined);
    setNotice("");
    void connectRepo(cloudOrigin, controller.signal)
      .then((next) => {
        if (controller.signal.aborted) return;
        setRepo(next);
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        setRepo(null);
        const code = error instanceof Error ? error.message : "request_failed";
        setNotice(notices[code] ?? "Could not load the linked repository.");
      });
    return () => controller.abort();
  }, [cloudOrigin, connection?.status, resolved, scriptName]);

  useEffect(() => {
    if (!cloudOrigin || repo !== null) return;
    const controller = new AbortController();
    void connectRepoCandidates(cloudOrigin, controller.signal)
      .then((next) => {
        if (!controller.signal.aborted) setCandidates(next.candidates);
      })
      .catch(() => {
        if (!controller.signal.aborted) setCandidates([]);
      });
    return () => controller.abort();
  }, [cloudOrigin, repo]);

  useEffect(() => {
    if (!cloudOrigin || !repo) {
      setBranches([]);
      setLatestCommit(null);
      setSync(null);
      setWorkers(repo ? [repo.scriptName] : []);
      setReadme(null);
      return;
    }
    const controller = new AbortController();
    void connectRepoBranches(cloudOrigin, controller.signal)
      .then((next) => {
        if (controller.signal.aborted) return;
        setBranches(next.branches);
        setLatestCommit(next.latestCommit);
        setSync(next.sync);
        setWorkers(next.workers.length ? next.workers : [repo.scriptName]);
      })
      .catch(() => {
        if (controller.signal.aborted) return;
        setBranches([]);
        setLatestCommit(null);
        setSync({ status: "unknown", detail: "Could not load branches." });
        setWorkers([repo.scriptName]);
      });
    void connectRepoReadme(cloudOrigin, controller.signal)
      .then((next) => {
        if (!controller.signal.aborted) setReadme(next);
      })
      .catch(() => {
        if (!controller.signal.aborted) setReadme(null);
      });
    return () => controller.abort();
  }, [cloudOrigin, repo]);

  if (!resolved || (connection?.status === "connected" && scriptName && repo === undefined)) {
    return <CodeSkeleton />;
  }

  if (connection?.status !== "connected" || !scriptName) {
    return (
      <Panel className="flex flex-col gap-3 p-7">
        <Text variant="heading" size="lg" as="h1">
          No Worker connected
        </Text>
        <Text variant="secondary">{notice || "Connect Cloudflare and choose a Worker before linking a repository."}</Text>
        <div>
          <Button variant="primary" onClick={() => go("/connect")}>
            Connect Cloudflare
          </Button>
        </div>
      </Panel>
    );
  }

  if (notice && !repo) {
    return (
      <Panel className="flex flex-col gap-3 p-7">
        <Text variant="heading" size="lg" as="h1">
          Could not load Code
        </Text>
        <Text variant="secondary">{notice}</Text>
      </Panel>
    );
  }

  if (!repo) {
    return (
      <ConnectRepo
        cloudOrigin={cloudOrigin}
        scriptName={scriptName}
        candidates={candidates}
        onLinked={(next) => {
          setNotice("");
          setRepo(next);
        }}
      />
    );
  }

  return (
    <ConnectedRepo
      cloudOrigin={cloudOrigin}
      repo={repo}
      branches={branches}
      latestCommit={latestCommit}
      sync={sync}
      workers={workers}
      readme={readme}
      onBranches={setBranches}
    />
  );
}

function CodeSkeleton() {
  return (
    <div className="flex flex-col gap-6">
      <Panel className="flex flex-col gap-4 p-7">
        <Skeleton className="h-7 w-48" />
        <Skeleton className="h-4 w-3/4 max-w-md" />
        <div className="grid gap-4 border-t border-kumo-line pt-4 sm:grid-cols-4">
          <Skeleton className="h-12 w-full" />
          <Skeleton className="h-12 w-full" />
          <Skeleton className="h-12 w-full" />
          <Skeleton className="h-12 w-full" />
        </div>
      </Panel>
      <Panel className="flex flex-col gap-3 p-7">
        <Skeleton className="h-5 w-40" />
        <Skeleton className="h-24 w-full" />
      </Panel>
    </div>
  );
}

const notices: Record<string, string> = {
  scan_failed: "Could not read that Worker. The grant may be missing workers-scripts.metadata_read.",
  not_connected: "Connect Cloudflare and choose a Worker.",
  worker_not_selected: "Choose a Worker on the Connect screen.",
  reconnect: "Reconnect Cloudflare to grant Artifacts and Workers Builds access.",
};
