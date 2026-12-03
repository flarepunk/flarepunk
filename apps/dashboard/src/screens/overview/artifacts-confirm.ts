/** Exact copy for the deliberate "create an Artifacts repository" step. */
export function artifactsConfirm(scriptName: string, accountName: string): {
  heading: string;
  open: string;
  title: string;
  note: string;
  confirm: string;
  cancel: string;
  continueLabel: string;
} {
  const account = accountName.trim() || "your Cloudflare account";
  return {
    heading: "Or create a new repository",
    open: "Create Artifacts repo…",
    title: `Create Artifacts repository flarepunk/${scriptName} in ${account}?`,
    note: "This creates a real repository in your Cloudflare account.",
    confirm: "Create repository",
    cancel: "Cancel",
    continueLabel: `Create repo ${scriptName}`,
  };
}

export type ArtifactsImportRequest = { source: "empty"; repoName: string; confirm: true };

export type ArtifactsConfirmState = { confirming: boolean; request: ArtifactsImportRequest | null };

/** `ask` opens the confirm, `cancel` closes it, `confirm` is the only action that yields a request. */
export function artifactsConfirmStep(state: ArtifactsConfirmState, action: "ask" | "cancel" | "confirm", scriptName: string): ArtifactsConfirmState {
  if (action === "ask") return { confirming: true, request: null };
  if (action === "cancel") return { confirming: false, request: null };
  if (!state.confirming) return { confirming: false, request: null };
  return { confirming: false, request: { source: "empty", repoName: scriptName, confirm: true } };
}

export const confirmationRequiredNotice = "Creating a repository needs your confirmation. Try again and confirm.";
