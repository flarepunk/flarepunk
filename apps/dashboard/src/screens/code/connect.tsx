import { Badge } from "@cloudflare/kumo/components/badge";
import { Button } from "@cloudflare/kumo/components/button";
import { Text } from "@cloudflare/kumo/components/text";
import { CloudIcon, FileZipIcon, FolderPlusIcon, GithubLogoIcon, GitBranchIcon } from "@phosphor-icons/react";
import { type ReactNode, useState } from "react";
import { connectLogin, connectRepoImport, connectRepoLink } from "../../connect-api.ts";
import { GithubStep } from "./github-step.tsx";
import { githubRepoMatching } from "./github-step.ts";
import { initials } from "../../shell/mark.tsx";
import type { RepoCandidate, RepoLink } from "./model.ts";
import { Panel } from "../overview/parts.tsx";
import { artifactsConfirm, confirmationRequiredNotice } from "../overview/artifacts-confirm.ts";

type Source = "github" | "zip" | "empty";

export function ConnectRepo({
  cloudOrigin,
  scriptName,
  candidates,
  onLinked,
}: {
  cloudOrigin: string;
  scriptName: string;
  candidates: RepoCandidate[];
  onLinked: (repo: RepoLink) => void;
}) {
  const [source, setSource] = useState<Source | "">("");
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const [githubStep, setGithubStep] = useState(false);
  const canContinue = source === "github" || source === "empty";

  async function continueSource() {
    if (!canContinue || busy) return;
    setBusy(true);
    setNotice("");
    try {
      if (source === "github") {
        const match = githubRepoMatching(candidates, scriptName);
        if (!match) {
          setGithubStep(true);
          return;
        }
        onLinked(await connectRepoLink(cloudOrigin, match));
        return;
      }
      onLinked(await connectRepoImport(cloudOrigin, { source: "empty", repoName: scriptName, confirm: true }));
    } catch (error) {
      const code = error instanceof Error ? error.message : "request_failed";
      setNotice(notices[code] ?? "Could not connect that repository.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex min-h-[70vh] flex-col items-center justify-center gap-5 px-4 py-10">
      <Panel className="w-full max-w-xl">
        <div className="flex flex-col gap-4 px-8 pt-8 pb-6">
          <div className="flex items-center gap-3">
            <span className="flex size-11 shrink-0 items-center justify-center rounded-[10px] bg-kumo-brand text-sm font-semibold text-kumo-contrast">
              {initials(scriptName).slice(0, 1) || "W"}
            </span>
            <span className="flex items-center gap-1" aria-hidden>
              <span className="size-1 rounded-full bg-kumo-fill" />
              <span className="size-1 rounded-full bg-kumo-fill" />
              <span className="size-1 rounded-full bg-kumo-fill" />
            </span>
            <span className="flex size-11 shrink-0 items-center justify-center rounded-[10px] border border-kumo-line bg-kumo-fill text-kumo-primary">
              <GitBranchIcon size={22} />
            </span>
          </div>
          <div className="flex flex-col gap-2">
            <Text variant="heading" size="lg" as="h1">
              Connect a repository
            </Text>
            <Text variant="secondary">
              Choose where {scriptName}'s source code lives. Every push triggers a build and deploys to your Workers automatically.
            </Text>
          </div>
        </div>
        <div className="h-px bg-kumo-line" />
        {githubStep ? (
          <div className="flex flex-col gap-2.5 px-8 py-6">
            <GithubStep cloudOrigin={cloudOrigin} candidates={candidates} onLinked={onLinked} onCancel={() => setGithubStep(false)} />
          </div>
        ) : (
          <>
        <div className="flex flex-col gap-2.5 px-8 py-6">
          <Text variant="secondary" size="xs">
            CHOOSE A SOURCE
          </Text>
          <SourceOption
            title="Import from GitHub"
            detail="Pick a repo — deploys on every push to main"
            selected={source === "github"}
            icon={<GithubLogoIcon size={18} />}
            badge="RECOMMENDED"
            onSelect={() => setSource("github")}
          />
          <SourceOption
            title="Upload a .zip folder"
            detail="Zip import is not available yet. Artifacts has no raw zip endpoint."
            selected={false}
            disabled
            icon={<FileZipIcon size={18} />}
            onSelect={() => {}}
          />
          <SourceOption
            title="Create an empty repo"
            detail="Start fresh with a new Git repo hosted for you"
            selected={source === "empty"}
            icon={<FolderPlusIcon size={18} />}
            onSelect={() => setSource("empty")}
          />
        </div>
        <div className="flex flex-col gap-3.5 border-t border-kumo-line bg-kumo-recessed px-8 py-5">
          {notice ? (
            <div className="flex flex-col gap-2">
              <Text variant="error">{notice}</Text>
              {notice === notices.reconnect ? (
                <Button variant="secondary" onClick={() => window.location.assign(connectLogin(cloudOrigin))}>
                  Reconnect Cloudflare
                </Button>
              ) : null}
            </div>
          ) : null}
          <Button variant="primary" disabled={!canContinue || busy} icon={source === "github" ? <GithubLogoIcon /> : undefined} onClick={() => void continueSource()}>
            {source === "empty" ? artifactsConfirm(scriptName, "").continueLabel : "Continue with GitHub"}
          </Button>
          <div className="flex items-center justify-between gap-3">
            <span className="flex items-center gap-1 text-kumo-secondary">
              <CloudIcon size={13} className="text-kumo-brand" />
              <Text as="span" size="xs" variant="secondary">
                Powered by
              </Text>
              <Text as="span" size="xs">
                Cloudflare Artifacts
              </Text>
            </span>
            <a href="https://developers.cloudflare.com/artifacts/" target="_blank" rel="noreferrer" className="text-xs font-medium text-[#5491F6]">
              Learn more
            </a>
          </div>
        </div>
          </>
        )}
      </Panel>
      <div className="flex items-center gap-1.5">
        <Text as="span" size="xs" variant="secondary">
          Using GitLab or Bitbucket?
        </Text>
        <button type="button" disabled className="text-xs font-medium text-kumo-primary opacity-60">
          Connect another provider
        </button>
      </div>
    </div>
  );
}

function SourceOption({
  title,
  detail,
  selected,
  disabled,
  badge,
  icon,
  onSelect,
}: {
  title: string;
  detail: string;
  selected: boolean;
  disabled?: boolean;
  badge?: string;
  icon: ReactNode;
  onSelect: () => void;
}) {
  return (
    <button
      type="button"
      role="radio"
      aria-checked={selected}
      disabled={disabled}
      onClick={onSelect}
      className={`flex w-full items-center gap-3.5 rounded-[10px] border p-3.5 text-left ${
        selected ? "border-kumo-brand bg-kumo-brand/10" : "border-kumo-line bg-kumo-recessed"
      } ${disabled ? "cursor-not-allowed opacity-55" : ""}`}
    >
      <span className={`flex size-9 shrink-0 items-center justify-center rounded-lg ${selected ? "bg-kumo-brand/20 text-kumo-brand" : "bg-kumo-fill text-kumo-primary"}`}>
        {icon}
      </span>
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="flex flex-wrap items-center gap-2">
          <Text as="span" size="sm" bold>
            {title}
          </Text>
          {badge ? <Badge variant="secondary">{badge}</Badge> : null}
        </span>
        <Text variant="secondary" size="xs">
          {detail}
        </Text>
      </span>
      <span className={`size-4 shrink-0 rounded-full border ${selected ? "border-[5px] border-kumo-brand bg-kumo-base" : "border-kumo-line"}`} />
    </button>
  );
}

const notices: Record<string, string> = {
  reconnect: "Reconnect Cloudflare to grant Artifacts and Workers Builds access.",
  not_connected: "Connect Cloudflare and choose a Worker.",
  worker_not_selected: "Choose a Worker on the Connect screen.",
  invalid_input: "That repository name is not valid.",
  unavailable: "Cloudflare Artifacts did not accept that import.",
  confirmation_required: confirmationRequiredNotice,
};
