import { Button } from "@cloudflare/kumo/components/button";
import { Input } from "@cloudflare/kumo/components/input";
import { Text } from "@cloudflare/kumo/components/text";
import { GithubLogoIcon } from "@phosphor-icons/react";
import { useState } from "react";
import { connectLogin, connectRepoImport, connectRepoLink } from "../../connect-api.ts";
import { GITHUB_STEP_TEXT, importFromGithub, knownGithubRepos, pickKnownRepo, type StepOutcome } from "./github-step.ts";
import type { RepoCandidate, RepoLink } from "./model.ts";

/** Second step of "Link GitHub" when Cloudflare has no matching repository. Never saves a placeholder. */
export function GithubStep({
  cloudOrigin,
  candidates,
  linked,
  onLinked,
  onCancel,
}: {
  cloudOrigin: string;
  candidates: RepoCandidate[];
  linked?: string | null;
  onLinked: (repo: RepoLink) => void;
  onCancel: () => void;
}) {
  const [field, setField] = useState("");
  const [busy, setBusy] = useState("");
  const [message, setMessage] = useState("");
  const known = knownGithubRepos(candidates, linked);
  const api = {
    link: (repo: RepoCandidate) => connectRepoLink(cloudOrigin, repo),
    importRepo: (repoFullName: string) => connectRepoImport(cloudOrigin, { source: "github", repoFullName }),
  };

  async function settle(label: string, action: () => Promise<StepOutcome>) {
    if (busy) return;
    setBusy(label);
    setMessage("");
    const outcome = await action();
    setBusy("");
    if ("repo" in outcome) onLinked(outcome.repo);
    else setMessage(outcome.error);
  }

  return (
    <div className="flex flex-col gap-3">
      <Text variant="secondary" size="sm">
        {GITHUB_STEP_TEXT}
      </Text>
      {known.map((row) => (
        <button
          key={row.repoFullName}
          type="button"
          disabled={Boolean(busy)}
          onClick={() => void settle(row.repoFullName, () => pickKnownRepo(api, row))}
          className="flex w-full items-center gap-3 border border-kumo-line p-3 text-left disabled:opacity-60"
        >
          <GithubLogoIcon size={18} />
          <Text as="span" size="sm" bold>
            {busy === row.repoFullName ? "Linking…" : row.repoFullName}
          </Text>
        </button>
      ))}
      <form
        className="flex flex-col gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          void settle("import", () => importFromGithub(api, field));
        }}
      >
        <Input aria-label="GitHub repository (owner/repo)" placeholder="owner/repo" value={field} onChange={(event) => setField(event.target.value)} />
        <div className="flex items-center gap-2">
          <Button type="submit" variant="primary" disabled={Boolean(busy) || !field.trim()} icon={<GithubLogoIcon />}>
            {busy === "import" ? "Importing…" : "Import from GitHub"}
          </Button>
          <Button type="button" variant="secondary" disabled={Boolean(busy)} onClick={onCancel}>
            Cancel
          </Button>
        </div>
      </form>
      {message ? <Text variant="error">{message}</Text> : null}
      {message.startsWith("Reconnect") ? (
        <Button variant="secondary" onClick={() => window.location.assign(connectLogin(cloudOrigin))}>
          Reconnect Cloudflare
        </Button>
      ) : null}
    </div>
  );
}
