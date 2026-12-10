/**
 * The one connect step model: a pure function from a state to the steps the splash draws, so the step count is always
 * `steps.length` and a step is only "done" because the flow says it ran.
 *
 * Both sign-in paths show the same first two steps, and differ only in what happens once the account is known:
 *   first connect: Approve access → Choose account → Provisioning resources → Loading your projects
 *   returning:     Approve access → Choose account → Checking your backend   → Loading your projects
 * The provisioner streams its own apply steps (storage, backend, database, agents); they all belong to "Provisioning
 * resources", which shows the latest detail line the stream sent.
 */

export type ApplyStage = "storage" | "backend" | "database" | "agents";
export type Stage = "authorize" | "account" | "provision" | "checking" | "workers";

/** first-connect: the provisioner builds the backend. returning: the backend already exists. */
export type ProgressFlow = "first-connect" | "returning";

export type StepState = "done" | "active" | "wait" | "error";
export type ProgressStep = { title: string; detail: string; state: StepState };
export type ConnectProgress = { percent: number; step: number; total: number; steps: ProgressStep[] };

export type ProgressState = {
  flow: ProgressFlow;
  /** The stage in flight, or the stage that failed when `failed` is set. */
  stage: Stage;
  /** The provisioner's apply step in flight: it renders on the "Provisioning resources" step. */
  apply?: ApplyStage;
  /** Replaces the default detail line of a stage (account name, release version, the streamed step detail…). */
  detail?: Partial<Record<Stage | ApplyStage, string>>;
  /** The stage that failed: it renders as an error and every later stage waits. */
  failed?: Stage;
};

const flowStages: Record<ProgressFlow, Stage[]> = {
  "first-connect": ["authorize", "account", "provision", "workers"],
  returning: ["authorize", "account", "checking", "workers"],
};

const titles: Record<Stage, string> = {
  authorize: "Approve access",
  account: "Choose account",
  provision: "Provisioning resources",
  checking: "Checking your backend",
  workers: "Loading your projects",
};

const details: Record<Stage, string> = {
  authorize: "Approve access in Cloudflare.",
  account: "Reading the accounts you authorized.",
  provision: "Setting up the backend in your account.",
  checking: "Checking the backend you already set up.",
  workers: "Asking Cloudflare for your projects.",
};

export function progressFor(state: ProgressState): ConnectProgress {
  const stages = flowStages[state.flow];
  const failed = state.failed !== undefined;
  const current = collapse(state.flow, failed ? (state.failed as Stage) : state.stage);
  const index = Math.max(0, stages.indexOf(current));
  const steps = stages.map((stage, at) => ({
    title: titles[stage],
    // A step that has not been reached shows no detail: it has nothing true to say yet.
    detail: at > index ? "" : detailFor(state, stage),
    state: at < index ? "done" : at === index ? (failed ? "error" : "active") : "wait",
  }));
  return {
    percent: Math.round((index / stages.length) * 100),
    step: index + 1,
    total: stages.length,
    steps: steps as ProgressStep[],
  };
}

/**
 * "Provisioning resources" is one step for the user and several for the provisioner, so the streamed apply detail wins
 * over the step's own copy.
 */
function detailFor(state: ProgressState, stage: Stage): string {
  if (stage === "provision") {
    return (state.apply ? state.detail?.[state.apply] : "") || state.detail?.provision || details.provision;
  }
  return state.detail?.[stage] ?? details[stage];
}

/** A stage the flow does not have (a setup stage on a returning sign-in) belongs to the step that replaces it. */
function collapse(flow: ProgressFlow, stage: Stage): Stage {
  const stages = flowStages[flow];
  if (stages.includes(stage)) return stage;
  return flow === "returning" ? "checking" : "provision";
}
