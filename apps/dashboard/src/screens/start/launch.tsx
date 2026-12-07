import {
  ArrowRightIcon,
  BrainIcon,
  CheckCircleIcon,
  CheckIcon,
  CpuIcon,
  DatabaseIcon,
  KeyIcon,
  MagnifyingGlassIcon,
  PackageIcon,
  PlusIcon,
  QueueIcon,
  RocketLaunchIcon,
  TerminalWindowIcon,
  type Icon,
} from "@phosphor-icons/react";
import { useEffect, useRef, useState, type FormEvent, type KeyboardEvent } from "react";
import {
  accountLabel,
  connectCreateWorker,
  connectSelect,
  connectWorkerCatalog,
  LaunchError,
  type ConnectStatus,
  type CreatedWorker,
  type WorkerChoice,
} from "../../connect-api.ts";
import {
  isNewWorkerName,
  LAUNCH_SERVICE_DEFS,
  matchesWorkerName,
  relativeModified,
  serviceNameFor,
  type LaunchServiceDef,
  type LaunchServiceId,
} from "./launch-model.ts";
import { CopyButton } from "./copy-block.tsx";
import { Skeleton } from "../overview/parts.tsx";
import { WranglerModal } from "./wrangler-modal.tsx";
import { wranglerSnippet } from "./wrangler-snippet.ts";

type Option = "existing" | "create" | "mcp";

const MCP_PROMPT = "Use flarepunk MCP to help launch a new project";

const SERVICE_ICONS: Record<LaunchServiceId, Icon> = {
  d1: DatabaseIcon,
  r2: PackageIcon,
  kv: KeyIcon,
  queues: QueueIcon,
  workers_ai: BrainIcon,
};

const errors: Record<string, string> = {
  worker_list_failed:
    "Could not list Workers. The grant may be missing workers-scripts.metadata_read.",
  worker_select_failed: "Could not save that Worker.",
  worker_create_failed: "Could not create that Worker.",
  worker_exists: "That Worker name is already in use on this account.",
  invalid_input: "Use lowercase letters, numbers, and dashes.",
  reconnect:
    "Cloudflare rejected the create. Enable Workers Edit on the OAuth client, then connect again.",
  worker_create_denied:
    "Cloudflare did not allow creating that Worker. Check the cloud worker log for the API error.",
  name_taken: "Already in use on this account. Pick a different Worker name:",
  create_failed: "Could not create one of the services. Nothing was kept.",
  rollback_partial: "Launch failed and some services could not be cleaned up:",
};

export function Launch({
  cloudOrigin,
  status,
  variant = "first",
  takenWorkers = [],
  ensureProject,
  onLaunched,
  onDismiss,
}: {
  cloudOrigin: string;
  status: ConnectStatus;
  variant?: "first" | "next";
  takenWorkers?: string[];
  ensureProject: (scriptName: string) => Promise<void>;
  onLaunched: (scriptName: string) => void;
  onDismiss: () => void;
}) {
  const [option, setOption] = useState<Option>("existing");
  const [workers, setWorkers] = useState<WorkerChoice[] | null>(null);
  const [subdomain, setSubdomain] = useState<string | null>(null);
  const [picked, setPicked] = useState("");
  const [createdName, setCreatedName] = useState("");
  const [chosen, setChosen] = useState<LaunchServiceId[]>([]);
  const [launched, setLaunched] = useState<CreatedWorker | null>(null);
  const [query, setQuery] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const inflight = useRef<AbortController | null>(null);
  const takenKey = takenWorkers.join("\0");
  const available =
    workers?.filter((worker) => !takenWorkers.includes(worker.name)) ?? null;
  const visible =
    available?.filter((worker) => matchesWorkerName(worker.name, query)) ??
    null;
  const noWorkers = workers !== null && workers.length === 0;

  useEffect(() => {
    const ac = new AbortController();
    void connectWorkerCatalog(cloudOrigin, ac.signal)
      .then((page) => {
        setWorkers(page.workers);
        setSubdomain(page.subdomain);
      })
      .catch((reason: unknown) => {
        if (ac.signal.aborted) return;
        setWorkers([]);
        setError(message(reason));
      });
    return () => ac.abort();
  }, [cloudOrigin]);

  useEffect(() => {
    if (!workers) return;
    const taken = takenKey ? takenKey.split("\0") : [];
    if (workers.length === 0) {
      setPicked("");
      setOption((current) => (current === "existing" ? "create" : current));
      return;
    }
    const first =
      workers.find((worker) => !taken.includes(worker.name))?.name ?? "";
    setPicked((current) =>
      current &&
      workers.some((worker) => worker.name === current) &&
      !taken.includes(current)
        ? current
        : first,
    );
    if (!first)
      setOption((current) => (current === "existing" ? "create" : current));
  }, [workers, takenKey]);

  const listing = workers === null;
  const name = createdName.trim().toLowerCase();
  const canCreate = isNewWorkerName(name);
  const services = LAUNCH_SERVICE_DEFS.filter((def) => chosen.includes(def.id));
  const ctaName = option === "existing" ? picked : name;
  const disabled =
    busy ||
    listing ||
    option === "mcp" ||
    (option === "existing" ? !picked : !canCreate);
  const next = variant === "next";

  async function launch() {
    if (disabled) return;
    const ac = new AbortController();
    inflight.current = ac;
    setBusy(true);
    setError("");
    try {
      if (option === "create") {
        const created = await connectCreateWorker(
          cloudOrigin,
          name,
          services.map((def) => def.id),
          ac.signal,
        );
        await ensureProject(created.scriptName);
        if (ac.signal.aborted) return;
        if (created.resources.length === 0) {
          onLaunched(created.scriptName);
          return;
        }
        setLaunched(created);
        setBusy(false);
        return;
      }
      await connectSelect(cloudOrigin, picked, ac.signal);
      await ensureProject(picked);
      if (ac.signal.aborted) return;
      onLaunched(picked);
    } catch (reason: unknown) {
      if (ac.signal.aborted) return;
      setError(message(reason));
      setBusy(false);
    } finally {
      if (inflight.current === ac) inflight.current = null;
    }
  }

  /** Cancel is always live: it aborts an in-flight launch, otherwise it leaves the screen. */
  function dismiss() {
    if (busy) {
      inflight.current?.abort();
      inflight.current = null;
      setBusy(false);
      return;
    }
    onDismiss();
  }

  function toggleService(id: LaunchServiceId) {
    setChosen((current) =>
      current.includes(id)
        ? current.filter((row) => row !== id)
        : [...current, id],
    );
  }

  function submit(event: FormEvent) {
    event.preventDefault();
    void launch();
  }

  function onFormKeyDown(event: KeyboardEvent<HTMLFormElement>) {
    if (event.key !== "Enter" || event.nativeEvent.isComposing || event.repeat)
      return;
    if (disabled) return;
    const target = event.target;
    if (!(target instanceof HTMLElement)) return;
    if (target.closest(".fp-launch-logout")) return;
    if (
      target.closest(".fp-launch-row") &&
      !target.closest(".fp-launch-row.is-on")
    )
      return;
    if (target instanceof HTMLInputElement) return;
    if (target instanceof HTMLButtonElement && target.type === "submit") return;
    event.preventDefault();
    void launch();
  }

  return (
    <form className="fp-launch" onSubmit={submit} onKeyDown={onFormKeyDown}>
      <div className="fp-start-copy">
        <p className="fp-start-eyebrow">
          {next ? (
            <PlusIcon weight="bold" />
          ) : (
            <CheckCircleIcon weight="fill" />
          )}
          {next ? "NEW PROJECT" : "LOADING DASHBOARD"} ·{" "}
          {accountLabel(status) || "account"}
        </p>
        <h1>{next ? "Launch a new project" : "Launch your first project"}</h1>
        <p>
          {next
            ? "Every project runs on a primary Worker. Pick one that isn't already in a project, or spin up a fresh one with the services it needs."
            : "Every project runs on a primary Worker. Pick one we found on your account, or spin up a fresh one with the services it needs."}
        </p>
      </div>

      <div className="fp-launch-options">
        <div className="fp-step">
          <StepHead n="01" title="Start from" />
          <div
            className="fp-launch-choices"
            role="radiogroup"
            aria-label="Start from"
          >
            <ChoiceTile
              on={option === "existing"}
              disabled={busy || noWorkers}
              icon={CpuIcon}
              title="Existing"
              desc={
                noWorkers
                  ? "None on this account"
                  : "Use a deployed one"
              }
              onClick={() => setOption("existing")}
            />
            <ChoiceTile
              on={option === "create"}
              disabled={busy}
              icon={PlusIcon}
              title="New worker"
              desc="Fresh, with services"
              onClick={() => setOption("create")}
            />
            <ChoiceTile
              on={option === "mcp"}
              disabled={busy}
              icon={TerminalWindowIcon}
              title="With MCP"
              desc="Your agent sets it up"
              onClick={() => setOption("mcp")}
            />
          </div>
        </div>

        {option === "existing" ? (
          <div className="fp-step">
            <StepHead
              n="02"
              title="Pick a worker"
              hint={available ? `${available.length} available` : undefined}
            />
            <div className="fp-launch-picker">
              {!listing && available && available.length > 5 ? (
                <label className="fp-launch-search">
                  <MagnifyingGlassIcon weight="bold" />
                  <input
                    value={query}
                    onChange={(event) => setQuery(event.target.value)}
                    placeholder="Find worker…"
                    aria-label="Filter workers"
                    spellCheck={false}
                    autoCapitalize="off"
                    autoCorrect="off"
                    disabled={busy}
                  />
                </label>
              ) : null}
              <div
                className="fp-launch-list"
                role="radiogroup"
                aria-label="Workers"
              >
                {listing ? (
                  <WorkerListSkeleton />
                ) : !available || available.length === 0 ? (
                  <p className="fp-launch-empty">
                    {next
                      ? "No unused Workers on this account."
                      : "No Workers on this account."}
                  </p>
                ) : !visible || visible.length === 0 ? (
                  <p className="fp-launch-empty">No Workers match that name.</p>
                ) : (
                  visible.map((worker) => {
                    const on = worker.name === picked;
                    const when = relativeModified(worker.modifiedOn);
                    return (
                      <button
                        key={worker.name}
                        type="button"
                        className={`fp-launch-row${on ? " is-on" : ""}`}
                        role="radio"
                        aria-checked={on}
                        disabled={busy}
                        onClick={() => setPicked(worker.name)}
                      >
                        <span
                          className={`fp-launch-radio${on ? " is-on" : ""}`}
                          aria-hidden
                        />
                        <CpuIcon className="fp-launch-cpu" weight="regular" />
                        <span className="fp-launch-name">{worker.name}</span>
                        {worker.previewOnly ? (
                          <span className="fp-launch-chip">Preview only</span>
                        ) : null}
                        {when ? (
                          <span className="fp-launch-when">{when}</span>
                        ) : null}
                      </button>
                    );
                  })
                )}
              </div>
            </div>
          </div>
        ) : option === "mcp" ? (
          <div className="fp-step">
            <StepHead n="02" title="Paste into your agent" />
            <p className="fp-step-desc">
              Your agent creates the Worker and its services through the
              Flarepunk MCP server. The project shows up here when it's done.
            </p>
            <div className="fp-launch-mcp-prompt">
              <code>{MCP_PROMPT}</code>
              <CopyButton text={MCP_PROMPT} />
            </div>
          </div>
        ) : (
          <>
            <div className="fp-step">
              <StepHead n="02" title="Name it" hint="a–z, 0–9, dashes" />
              <label className="fp-launch-input">
                <input
                  value={createdName}
                  onChange={(event) =>
                    setCreatedName(event.target.value.toLowerCase())
                  }
                  placeholder={next ? "my-next-project" : "my-first-project"}
                  aria-label="Worker name"
                  spellCheck={false}
                  autoCapitalize="off"
                  autoCorrect="off"
                  autoFocus
                  disabled={busy}
                />
                <span className="fp-launch-suffix">
                  {subdomain ? `.${subdomain}.workers.dev` : ".workers.dev"}
                </span>
              </label>
            </div>
            <div className="fp-step">
              <StepHead
                n="03"
                title="Add services"
                hint={
                  services.length
                    ? `${services.length} selected · named after the worker`
                    : "optional · named after the worker"
                }
              />
              <ul className="fp-launch-service-grid">
                {LAUNCH_SERVICE_DEFS.map((def) => (
                  <ServiceRow
                    key={def.id}
                    def={def}
                    on={chosen.includes(def.id)}
                    resourceName={serviceNameFor(name, def)}
                    busy={busy}
                    onToggle={() => toggleService(def.id)}
                  />
                ))}
              </ul>
            </div>
          </>
        )}
      </div>

      {error ? <p className="fp-start-error">{error}</p> : null}

      {option === "mcp" ? null : (
        <button type="submit" className="fp-start-primary" disabled={disabled}>
          <RocketLaunchIcon weight="fill" />
          {ctaName ? `Launch project on ${ctaName}` : "Launch project"}
          {option === "create" && services.length
            ? ` with ${services.length} ${services.length === 1 ? "service" : "services"}`
            : ""}
          <ArrowRightIcon />
        </button>
      )}
      <div className="fp-launch-meta">
        <p className="fp-launch-note">
          You can change your primary worker anytime in Settings.
        </p>
        <button
          type="button"
          className="fp-launch-logout"
          onClick={dismiss}
        >
          {busy || next ? "Cancel" : "Log out"}
        </button>
      </div>
      {launched ? (
        <WranglerModal
          scriptName={launched.scriptName}
          snippet={wranglerSnippet(launched)}
          count={launched.resources.length}
          onPrimary={() => onLaunched(launched.scriptName)}
          onClose={() => onLaunched(launched.scriptName)}
        />
      ) : null}
    </form>
  );
}

// Same pulse bars as the inspector pane (overview/parts Skeleton), shaped like worker rows.
const SKELETON_NAME_WIDTHS = ["w-24", "w-32", "w-20"];

function WorkerListSkeleton() {
  return (
    <div role="status" aria-label="Listing Workers">
      {SKELETON_NAME_WIDTHS.map((width) => (
        <div key={width} className="fp-launch-row" aria-hidden>
          <span className="fp-launch-radio" />
          <CpuIcon className="fp-launch-cpu" weight="regular" />
          <span className="fp-launch-name">
            <Skeleton className={`h-3 ${width}`} />
          </span>
          <Skeleton className="h-[11px] w-12" />
        </div>
      ))}
    </div>
  );
}

function StepHead({
  n,
  title,
  hint,
}: {
  n: string;
  title: string;
  hint?: string;
}) {
  return (
    <div className="fp-step-head">
      <span className="fp-step-num">{n}</span>
      <span className="fp-step-title">{title}</span>
      {hint ? <span className="fp-launch-hint">{hint}</span> : null}
    </div>
  );
}

function ChoiceTile({
  on,
  disabled,
  icon: Icon,
  title,
  desc,
  onClick,
}: {
  on: boolean;
  disabled: boolean;
  icon: Icon;
  title: string;
  desc: string;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      role="radio"
      aria-checked={on}
      className={`fp-launch-choice${on ? " is-on" : ""}`}
      disabled={disabled}
      onClick={onClick}
    >
      <span className={`fp-launch-radio${on ? " is-on" : ""}`} aria-hidden />
      <span className="fp-launch-choice-copy">
        <span className="fp-launch-choice-title">
          <Icon />
          {title}
        </span>
        <span className="fp-launch-choice-desc">{desc}</span>
      </span>
    </button>
  );
}

function ServiceRow({
  def,
  on,
  resourceName,
  busy,
  onToggle,
}: {
  def: LaunchServiceDef;
  on: boolean;
  resourceName: string;
  busy: boolean;
  onToggle: () => void;
}) {
  const Icon = SERVICE_ICONS[def.id];
  return (
    <li>
      <button
        type="button"
        role="checkbox"
        aria-checked={on}
        className={`fp-launch-service${on ? " is-on" : ""}`}
        disabled={busy}
        onClick={onToggle}
      >
        <span className={`fp-check${on ? " is-on" : ""}`} aria-hidden>
          {on ? <CheckIcon weight="bold" /> : null}
        </span>
        <Icon className="fp-launch-cpu" />
        <span className="fp-launch-service-copy">
          <span className="fp-launch-service-name">{def.name}</span>
          <span
            className={`fp-launch-service-tag${resourceName ? "" : " is-plain"}`}
          >
            {resourceName || def.tag}
          </span>
        </span>
        <span className="fp-entity-chip">{def.binding}</span>
      </button>
    </li>
  );
}


function message(reason: unknown): string {
  const code = reason instanceof Error ? reason.message : "worker_list_failed";
  const text = errors[code] ?? code;
  if (reason instanceof LaunchError && reason.names.length)
    return `${text} ${reason.names.join(", ")}`;
  return text;
}
