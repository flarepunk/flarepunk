/**
 * The connect progress model: one pure function from a state to the steps the card draws, so the step count is always
 * `steps.length` and a step is only "done" because the flow says it ran.
 *
 * Steps follow the plan table (docs/plans/user-owned-data.md, "Progress steps"):
 *   Authorize → Choose account → Create storage → Install backend → Prepare database → Connect agents → Workers listed
 * A returning sign-in already has a backend, so 3–6 collapse into "Checking your backend". The dashboard's own sign-in
 * creates nothing — the provisioner and the runtime do that on /callback — so it has no setup steps.
 */

export type Stage =
  | "authorize"
  | "account"
  | "storage"
  | "backend"
  | "database"
  | "agents"
  | "checking"
  | "workers";

/** first-connect: the provisioner builds the backend. returning: the backend exists. grant: the dashboard's sign-in. */
export type ProgressFlow = "first-connect" | "returning" | "grant";

export type StepState = "done" | "active" | "wait" | "error";
export type ProgressStep = { title: string; detail: string; state: StepState };
export type ConnectProgress = { percent: number; step: number; total: number; steps: ProgressStep[] };

export type ProgressState = {
  flow: ProgressFlow;
  /** The stage in flight, or the stage that failed when `failed` is set. */
  stage: Stage;
  /** Replaces the default detail line of a stage that has been reached (account name, release version, counts…). */
  detail?: Partial<Record<Stage, string>>;
  /** The stage that failed: it renders as an error and every later stage waits. */
  failed?: Stage;
};

const flowStages: Record<ProgressFlow, Stage[]> = {
  "first-connect": ["authorize", "account", "storage", "backend", "database", "agents", "workers"],
  returning: ["authorize", "account", "checking", "workers"],
  grant: ["authorize", "account", "workers"],
};

const titles: Record<Stage, string> = {
  authorize: "Authorize",
  account: "Choose account",
  storage: "Create storage",
  backend: "Install backend",
  database: "Prepare database",
  agents: "Connect agents",
  checking: "Checking your backend",
  workers: "Workers listed",
};

const details: Record<Stage, string> = {
  authorize: "Approve access in Cloudflare.",
  account: "Reading the accounts you authorized.",
  storage: "Creating flarepunk-data and flarepunk-cache…",
  backend: "Deploying flarepunk-runtime.",
  database: "Applying migrations.",
  agents: "Deploying flarepunk-mcp.",
  checking: "Checking the backend you already set up.",
  workers: "Asking Cloudflare for script names.",
};

export function progressFor(state: ProgressState): ConnectProgress {
  const stages = flowStages[state.flow];
  const failed = state.failed !== undefined;
  const current = collapse(state.flow, failed ? (state.failed as Stage) : state.stage);
  const index = Math.max(0, stages.indexOf(current));
  const steps = stages.map((stage, at) => ({
    title: titles[stage],
    // A step that has not been reached shows no detail: it has nothing true to say yet.
    detail: at > index ? "" : state.detail?.[stage] ?? details[stage],
    state: at < index ? "done" : at === index ? (failed ? "error" : "active") : "wait",
  }));
  return {
    percent: Math.round((index / stages.length) * 100),
    step: index + 1,
    total: stages.length,
    steps: steps as ProgressStep[],
  };
}

/** A stage the flow does not have (a setup stage on a returning sign-in) belongs to the step that replaces it. */
function collapse(flow: ProgressFlow, stage: Stage): Stage {
  const stages = flowStages[flow];
  if (stages.includes(stage)) return stage;
  return flow === "returning" ? "checking" : "workers";
}
