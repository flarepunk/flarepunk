import { Text } from "@cloudflare/kumo/components/text";
import {
  ArchiveIcon,
  ArrowElbowDownRightIcon,
  ArrowRightIcon,
  BrowserIcon,
  CaretUpDownIcon,
  ChartBarIcon,
  CheckCircleIcon,
  CheckIcon,
  CloudIcon,
  CodeIcon,
  CubeIcon,
  DatabaseIcon,
  EnvelopeIcon,
  FlowArrowIcon,
  GlobeIcon,
  GraphIcon,
  ImageIcon,
  KeyIcon,
  LightningIcon,
  MagnifyingGlassIcon,
  QueueIcon,
  SparkleIcon,
  SquaresFourIcon,
  TimerIcon,
  WavesIcon,
  XIcon,
  type Icon,
} from "@phosphor-icons/react";
import { useEffect, useMemo, useRef, useState } from "react";
import { connectCreateService, connectLogin, connectServiceCheck, type ServiceId } from "../../connect-api.ts";
import {
  CATALOG,
  SERVICE_CATEGORIES,
  bindingVariable,
  categoryCount,
  filterCatalog,
  type CatalogService,
  type CreatedService,
  type ServiceCategory,
} from "./add-service-catalog.ts";
import type { Worker } from "./model.ts";

const TILE_ACCENT: Record<ServiceId, string> = {
  d1: "#C6FF00",
  kv: "#3DF5FF",
  r2: "#A64DFF",
  durable_objects: "#FF4D4D",
  hyperdrive: "#FF9F1C",
  analytics_engine: "#8FD6E0",
  queues: "#FFE600",
  workflows: "#FF6B9A",
  pipelines: "#00FFC6",
  workers_ai: "#FF2BD6",
  ai_gateway: "#4D7CFF",
  vectorize: "#B98CFF",
  browser: "#3DF5FF",
  email: "#4D7CFF",
  images: "#FF6B9A",
};

const TILE_ICON: Record<ServiceId, Icon> = {
  d1: DatabaseIcon,
  kv: KeyIcon,
  r2: ArchiveIcon,
  durable_objects: CubeIcon,
  hyperdrive: LightningIcon,
  analytics_engine: ChartBarIcon,
  queues: QueueIcon,
  workflows: FlowArrowIcon,
  pipelines: WavesIcon,
  workers_ai: SparkleIcon,
  ai_gateway: CloudIcon,
  vectorize: GraphIcon,
  browser: BrowserIcon,
  email: EnvelopeIcon,
  images: ImageIcon,
};

const CATEGORY_ICON: Record<ServiceCategory | "all", Icon> = {
  all: SquaresFourIcon,
  store: DatabaseIcon,
  background: TimerIcon,
  ai: SparkleIcon,
  web: GlobeIcon,
};

export function AddServiceModal({
  cloudOrigin,
  workers,
  primary,
  previewName,
  onClose,
  onCreated,
}: {
  cloudOrigin: string;
  workers: Worker[];
  primary: string;
  previewName: string;
  onClose: () => void;
  onCreated: (created: CreatedService) => void;
}) {
  const defaultWorker = workers.some((worker) => worker.script === primary) ? primary : workers[0]?.script ?? "";
  const searchRef = useRef<HTMLInputElement>(null);
  const leavingRef = useRef(false);
  const [leaving, setLeaving] = useState(false);
  const [query, setQuery] = useState("");
  const [category, setCategory] = useState<ServiceCategory | "all">("all");
  const [selectedId, setSelectedId] = useState<ServiceId | "">("");
  const [name, setName] = useState("");
  const [connected, setConnected] = useState<string[]>(defaultWorker ? [defaultWorker] : []);
  const [picker, setPicker] = useState(false);
  const [origin, setOrigin] = useState("");
  const [className, setClassName] = useState("");
  const [destination, setDestination] = useState("");
  const [workflowName, setWorkflowName] = useState("");
  const [pipeline, setPipeline] = useState("");
  const [dimensions, setDimensions] = useState("768");
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const [available, setAvailable] = useState<"unknown" | "yes" | "no">("unknown");

  const selected = CATALOG.find((row) => row.id === selectedId) ?? null;
  const rows = useMemo(() => filterCatalog(query, category), [query, category]);
  const grouped = useMemo(() => {
    const order: ServiceCategory[] = ["store", "background", "ai", "web"];
    return order
      .map((id) => ({ id, label: SERVICE_CATEGORIES.find((item) => item.id === id)?.label ?? id, items: rows.filter((row) => row.category === id) }))
      .filter((group) => group.items.length > 0);
  }, [rows]);
  const binding = bindingVariable(name);
  const extraReady = extraComplete(selected, { origin, className, destination, workflowName, pipeline, dimensions });
  const canCreate = Boolean(selected && name.trim() && connected.length > 0 && extraReady && !busy);

  function requestClose() {
    if (leavingRef.current) return;
    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (reduced) {
      onClose();
      return;
    }
    leavingRef.current = true;
    setLeaving(true);
    window.setTimeout(onClose, 80);
  }

  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      if (event.key === "Escape") {
        event.preventDefault();
        requestClose();
        return;
      }
      if (event.key !== "/" || event.metaKey || event.ctrlKey || event.altKey) return;
      const target = event.target;
      if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) return;
      event.preventDefault();
      searchRef.current?.focus();
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  useEffect(() => {
    if (!selected || !name.trim() || !cloudOrigin) {
      setAvailable("unknown");
      return;
    }
    const controller = new AbortController();
    const timer = setTimeout(() => {
      void connectServiceCheck(cloudOrigin, selected.id, name.trim(), controller.signal)
        .then((next) => {
          if (!controller.signal.aborted) setAvailable(next.available ? "yes" : "no");
        })
        .catch(() => {
          if (!controller.signal.aborted) setAvailable("unknown");
        });
    }, 280);
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [cloudOrigin, selected, name]);

  async function create() {
    if (!selected || !canCreate) return;
    setBusy(true);
    setNotice("");
    try {
      const created = await connectCreateService(cloudOrigin, {
        type: selected.id,
        name: name.trim(),
        workers: connected,
        previewName: previewName || null,
        origin: origin.trim() || undefined,
        className: className.trim() || undefined,
        destination: destination.trim() || undefined,
        workflowName: workflowName.trim() || undefined,
        pipeline: pipeline.trim() || undefined,
        dimensions: selected.extra === "vector" ? Number(dimensions) || 768 : undefined,
      });
      onCreated({
        type: selected.id,
        name: name.trim(),
        binding: created.binding || binding,
        resourceId: created.resourceId || name.trim(),
        workers: connected,
      });
      requestClose();
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "create_failed");
    } finally {
      setBusy(false);
    }
  }

  const accent = selected ? TILE_ACCENT[selected.id] : "#A64DFF";
  const ChipIcon = selected ? TILE_ICON[selected.id] : CloudIcon;

  return (
    <div
      className={`fp-scrim fp-add-scrim z-50 flex items-start justify-center p-4 sm:p-8 ${leaving ? "is-leaving" : ""}`}
      role="presentation"
      onClick={requestClose}
    >
      <div
        className="fp-modal fp-add-modal mt-8 flex max-h-[calc(100vh-4rem)] w-full max-w-[940px] flex-col overflow-hidden"
        role="dialog"
        aria-label="Add a service"
        onClick={(event) => event.stopPropagation()}
      >
        <header
          className="flex flex-col gap-[18px] border-b border-hyper-line px-6 pt-6 pb-5"
          style={{ backgroundImage: "radial-gradient(ellipse 45% 110% at 8% 0%, #FF2BD624 0%, #FF2BD600 100%)" }}
        >
          <div className="flex items-start gap-[14px]">
            <span
              className="flex size-10 shrink-0 items-center justify-center"
              style={{ background: "#F6821F1F", outline: "1px solid #F6821F66", outlineOffset: "-0.5px" }}
            >
              <CloudIcon size={20} color="#F6821F" />
            </span>
            <div className="flex min-w-0 flex-1 flex-col gap-1">
              <h2 className="text-[20px] font-semibold text-hyper-ink">Add a service</h2>
              <p className="text-[13px] leading-[19px] text-hyper-subtle">
                Pick a Cloudflare service, give it a name, and it’s ready for your Workers to use. You can share it with other Workers later.
              </p>
            </div>
            <button
              type="button"
              className="flex size-8 shrink-0 cursor-pointer items-center justify-center text-hyper-subtle"
              style={{ outline: "1px solid var(--hyper-line)", outlineOffset: "-0.5px" }}
              aria-label="Close"
              onClick={requestClose}
            >
              <XIcon size={16} />
            </button>
          </div>
          <label className="flex h-[38px] items-center gap-2.5 bg-hyper-sidebar px-3" style={{ outline: "1px solid var(--hyper-ring)", outlineOffset: "-0.5px" }}>
            <MagnifyingGlassIcon size={15} className="shrink-0 text-hyper-subtle" />
            <input
              ref={searchRef}
              value={query}
              placeholder={'Search services — try “files”, “sql”, “embeddings”'}
              aria-label="Search services"
              className="min-w-0 flex-1 bg-transparent text-[13px] text-hyper-ink outline-none placeholder:text-hyper-muted"
              onChange={(event) => setQuery(event.target.value)}
            />
            <span className="bg-hyper-tint px-1.5 py-0.5 font-mono text-[11px] text-hyper-subtle">/</span>
          </label>
        </header>
        <div className="flex min-h-0 flex-1 overflow-hidden">
          <nav className="hidden w-[200px] shrink-0 flex-col gap-0.5 overflow-auto border-r border-hyper-line bg-hyper-sidebar px-3 py-4 sm:flex" aria-label="Service categories">
            {SERVICE_CATEGORIES.map((item) => {
              const on = category === item.id;
              const Icon = CATEGORY_ICON[item.id];
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => setCategory(item.id)}
                  className={`flex h-8 w-full cursor-pointer items-center gap-2.5 px-2.5 text-left text-[13px] ${
                    on ? "bg-hyper-tint font-semibold text-hyper-ink" : "font-medium text-hyper-soft hover:bg-hyper-tint/60"
                  }`}
                  style={on ? { borderLeft: "2px solid var(--hyper-primary)", marginLeft: -1 } : undefined}
                >
                  <Icon size={15} className={on ? "text-hyper-primary" : "text-hyper-subtle"} />
                  <span className="min-w-0 flex-1 truncate">{item.label}</span>
                  <span className="font-mono text-[11px] font-normal text-hyper-muted tabular-nums">{categoryCount(item.id)}</span>
                </button>
              );
            })}
          </nav>
          <div className="min-w-0 flex-1 overflow-auto px-5 pt-[18px] pb-5">
            {grouped.length === 0 ? (
              <Text variant="secondary" size="sm">
                No services match that search.
              </Text>
            ) : (
              grouped.map((group) => (
                <section key={group.id} className="mb-3">
                  <div className="mb-3 flex items-center gap-2.5 pt-1.5">
                    <p className="font-mono text-[10px] tracking-[1.2px] text-hyper-subtle uppercase">{group.label}</p>
                    <span className="h-px min-w-0 flex-1 bg-hyper-line" />
                  </div>
                  <div className="grid gap-2.5 sm:grid-cols-2 xl:grid-cols-3">
                    {group.items.map((row) => (
                      <ServiceTile
                        key={row.id}
                        row={row}
                        selected={selectedId === row.id}
                        inUse={inUseCount(workers, row)}
                        onSelect={() => {
                          setSelectedId(row.id);
                          setNotice("");
                        }}
                      />
                    ))}
                  </div>
                </section>
              ))
            )}
          </div>
        </div>
        {selected ? (
          <form
            className="flex flex-col gap-3.5 border-t border-hyper-line bg-hyper-sidebar px-6 pt-[18px] pb-5"
            onSubmit={(event) => {
              event.preventDefault();
              void create();
            }}
          >
            {notice === "reconnect" ? (
              <div className="flex flex-col gap-2">
                <Text variant="secondary" size="sm">
                  Reconnect Cloudflare so the grant includes write access for this service.
                </Text>
                <button type="button" className="fp-btn fp-btn-secondary w-fit" onClick={() => window.location.assign(connectLogin(cloudOrigin))}>
                  Reconnect Cloudflare
                </button>
              </div>
            ) : notice ? (
              <Text variant="error">{createError(notice)}</Text>
            ) : null}
            <div className="flex items-center gap-2">
              <span className="text-xs text-hyper-subtle">Name your new</span>
              <span
                className="inline-flex items-center gap-[5px] px-[7px] py-0.5 text-[11px] font-semibold"
                style={{ background: `${accent}1F`, outline: `1px solid ${accent}59`, outlineOffset: "-0.5px", color: accent }}
              >
                <ChipIcon size={11} />
                {selected.noun}
              </span>
            </div>
            <div className="flex flex-col gap-3 lg:flex-row lg:items-end">
              <label className="flex min-w-0 flex-1 flex-col gap-1.5">
                <span className="text-xs font-medium text-hyper-soft">Name</span>
                <span className="relative">
                  <input
                    value={name}
                    placeholder="product-images"
                    aria-label="Name"
                    className="fp-add-input pr-24"
                    onChange={(event) => setName(event.target.value)}
                  />
                  {available === "yes" && name.trim() ? (
                    <span className="pointer-events-none absolute top-1/2 right-3 flex -translate-y-1/2 items-center gap-1 text-[11px] text-hyper-success">
                      <CheckCircleIcon size={12} />
                      Available
                    </span>
                  ) : null}
                  {available === "no" && name.trim() ? (
                    <span className="pointer-events-none absolute top-1/2 right-3 -translate-y-1/2 text-[11px] text-hyper-danger">Taken</span>
                  ) : null}
                </span>
              </label>
              <ConnectTo workers={workers} selected={connected} open={picker} onOpen={setPicker} onChange={setConnected} />
            </div>
            <ExtraFields selected={selected} origin={origin} className={className} destination={destination} workflowName={workflowName} pipeline={pipeline} dimensions={dimensions} onOrigin={setOrigin} onClassName={setClassName} onDestination={setDestination} onWorkflowName={setWorkflowName} onPipeline={setPipeline} onDimensions={setDimensions} />
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex min-w-0 flex-1 items-center gap-1.5 text-xs text-hyper-subtle">
                <ArrowElbowDownRightIcon size={12} className="shrink-0 text-hyper-muted" />
                <span>Your code reaches it as</span>
                <span className="bg-hyper-tint px-1.5 py-0.5 font-mono text-[11.5px] text-hyper-success">{binding ? `env.${binding}` : "env.…"}</span>
                {selected.hint ? <span className="text-hyper-muted">· {selected.hint}</span> : null}
              </div>
              <div className="flex gap-3">
                <button type="button" className="fp-btn fp-btn-secondary" onClick={requestClose}>
                  Cancel
                </button>
                <button type="submit" className="fp-btn fp-btn-primary" disabled={!canCreate || available === "no"}>
                  {busy ? "Creating…" : selected.action}
                  {busy ? null : <ArrowRightIcon size={14} weight="bold" />}
                </button>
              </div>
            </div>
          </form>
        ) : null}
      </div>
    </div>
  );
}

function ServiceTile({
  row,
  selected,
  inUse,
  onSelect,
}: {
  row: CatalogService;
  selected: boolean;
  inUse: number;
  onSelect: () => void;
}) {
  const accent = TILE_ACCENT[row.id];
  const Icon = TILE_ICON[row.id];
  return (
    <button
      type="button"
      onClick={onSelect}
      className="flex min-h-[150px] cursor-pointer flex-col gap-3 p-3.5 text-left"
      style={
        selected
          ? {
              backgroundImage: `linear-gradient(180deg, ${accent}33 0%, ${accent}0A 100%)`,
              backgroundColor: "var(--hyper-sidebar)",
              outline: `1.5px solid ${accent}`,
              outlineOffset: "-0.75px",
            }
          : {
              backgroundColor: "var(--hyper-sidebar)",
              outline: "1px solid var(--hyper-line)",
              outlineOffset: "-0.5px",
            }
      }
    >
      <span className="flex items-center gap-2.5">
        <span
          className="flex size-9 shrink-0 items-center justify-center"
          style={{
            backgroundImage: `linear-gradient(180deg, ${accent}33 0%, ${accent}0D 100%)`,
            outline: `1px solid ${accent}4D`,
            outlineOffset: "-0.5px",
            color: accent,
          }}
        >
          <Icon size={18} />
        </span>
        <span className="flex min-w-0 flex-1 flex-col gap-px">
          <span className="text-sm font-semibold text-hyper-ink">{row.name}</span>
          <span className="font-mono text-[10.5px]" style={{ color: accent }}>
            {row.tag}
          </span>
        </span>
        <span
          className="flex size-4 shrink-0 items-center justify-center rounded-full"
          style={
            selected
              ? { background: accent, color: "#0A0710" }
              : { outline: "1.5px solid var(--hyper-ring)", outlineOffset: "-0.75px" }
          }
        >
          {selected ? <CheckIcon size={10} weight="bold" /> : null}
        </span>
      </span>
      <span className="text-xs leading-[17px] text-hyper-subtle">{row.blurb}</span>
      {inUse > 0 ? (
        <span className="mt-auto flex items-center gap-1.5 text-[11px] text-hyper-muted">
          <span className="size-[5px] rounded-full" style={{ background: "#C6FF00" }} />
          In use · {inUse}
        </span>
      ) : null}
    </button>
  );
}

function ConnectTo({
  workers,
  selected,
  open,
  onOpen,
  onChange,
}: {
  workers: Worker[];
  selected: string[];
  open: boolean;
  onOpen: (open: boolean) => void;
  onChange: (next: string[]) => void;
}) {
  const labels = new Map(workers.map((worker) => [worker.script, worker.name || worker.script]));
  const first = selected[0] ? labels.get(selected[0]) ?? selected[0] : "Select a Worker";
  const extra = selected.length > 1 ? selected.length - 1 : 0;
  return (
    <div className="relative w-full shrink-0 lg:w-[220px]">
      <p className="text-xs font-medium text-hyper-soft">Connect To</p>
      <button
        type="button"
        className="mt-1.5 flex h-[38px] w-full cursor-pointer items-center gap-2 bg-hyper-canvas px-2.5 text-left text-[13px] text-hyper-ink"
        style={{ outline: "1px solid var(--hyper-ring)", outlineOffset: "-0.5px" }}
        aria-haspopup="listbox"
        aria-expanded={open}
        onClick={() => onOpen(!open)}
      >
        <span className="flex size-5 shrink-0 items-center justify-center bg-hyper-primary/10 text-hyper-primary">
          <CodeIcon size={12} />
        </span>
        <span className="min-w-0 flex-1 truncate">{first}</span>
        {extra > 0 ? <span className="font-mono text-[11px] text-hyper-subtle">+{extra}</span> : null}
        <CaretUpDownIcon size={14} className="text-hyper-subtle" />
      </button>
      {open ? (
        <div className="absolute right-0 z-10 mt-1 w-full border border-hyper-ring bg-hyper-base py-1 shadow-lg" role="listbox" aria-multiselectable>
          {workers.map((worker) => {
            const on = selected.includes(worker.script);
            return (
              <button
                key={worker.script}
                type="button"
                role="option"
                aria-selected={on}
                className="flex w-full cursor-pointer items-center gap-2 px-3 py-1.5 text-left text-sm hover:bg-hyper-tint"
                onClick={() =>
                  onChange(on ? selected.filter((script) => script !== worker.script) : [...selected, worker.script])
                }
              >
                <span className={`flex size-3.5 items-center justify-center rounded-[3px] border ${on ? "border-hyper-primary bg-hyper-primary" : "border-hyper-line"}`}>
                  {on ? <CheckIcon size={9} className="text-hyper-on-primary" /> : null}
                </span>
                <span className="min-w-0 truncate">{worker.name || worker.script}</span>
              </button>
            );
          })}
        </div>
      ) : null}
    </div>
  );
}

function ExtraFields({
  selected,
  origin,
  className,
  destination,
  workflowName,
  pipeline,
  dimensions,
  onOrigin,
  onClassName,
  onDestination,
  onWorkflowName,
  onPipeline,
  onDimensions,
}: {
  selected: CatalogService;
  origin: string;
  className: string;
  destination: string;
  workflowName: string;
  pipeline: string;
  dimensions: string;
  onOrigin: (value: string) => void;
  onClassName: (value: string) => void;
  onDestination: (value: string) => void;
  onWorkflowName: (value: string) => void;
  onPipeline: (value: string) => void;
  onDimensions: (value: string) => void;
}) {
  if (!selected.extra) return null;
  if (selected.extra === "origin") {
    return (
      <label className="flex flex-col gap-1.5">
        <span className="text-xs font-medium text-hyper-soft">Origin connection string</span>
        <input value={origin} placeholder="postgres://user:pass@host:5432/db" aria-label="Origin connection string" className="fp-add-input" onChange={(event) => onOrigin(event.target.value)} />
      </label>
    );
  }
  if (selected.extra === "class") {
    return (
      <label className="flex flex-col gap-1.5">
        <span className="text-xs font-medium text-hyper-soft">Class name</span>
        <input value={className} placeholder="Counter" aria-label="Class name" className="fp-add-input" onChange={(event) => onClassName(event.target.value)} />
      </label>
    );
  }
  if (selected.extra === "destination") {
    return (
      <label className="flex flex-col gap-1.5">
        <span className="text-xs font-medium text-hyper-soft">Destination email (optional)</span>
        <input value={destination} placeholder="hello@example.com" aria-label="Destination email" className="fp-add-input" onChange={(event) => onDestination(event.target.value)} />
      </label>
    );
  }
  if (selected.extra === "workflow") {
    return (
      <label className="flex flex-col gap-1.5">
        <span className="text-xs font-medium text-hyper-soft">Workflow name</span>
        <input value={workflowName} placeholder="thumbnails" aria-label="Workflow name" className="fp-add-input" onChange={(event) => onWorkflowName(event.target.value)} />
      </label>
    );
  }
  if (selected.extra === "pipeline") {
    return (
      <label className="flex flex-col gap-1.5">
        <span className="text-xs font-medium text-hyper-soft">Pipeline id</span>
        <input value={pipeline} placeholder="events" aria-label="Pipeline id" className="fp-add-input" onChange={(event) => onPipeline(event.target.value)} />
      </label>
    );
  }
  return (
    <label className="flex max-w-xs flex-col gap-1.5">
      <span className="text-xs font-medium text-hyper-soft">Dimensions</span>
      <input value={dimensions} inputMode="numeric" aria-label="Dimensions" className="fp-add-input" onChange={(event) => onDimensions(event.target.value)} />
    </label>
  );
}

function extraComplete(
  selected: CatalogService | null,
  fields: { origin: string; className: string; destination: string; workflowName: string; pipeline: string; dimensions: string },
): boolean {
  if (!selected?.extra) return true;
  if (selected.extra === "origin") return fields.origin.trim().includes("://");
  if (selected.extra === "class") return Boolean(fields.className.trim());
  if (selected.extra === "workflow") return Boolean(fields.workflowName.trim());
  if (selected.extra === "pipeline") return Boolean(fields.pipeline.trim());
  if (selected.extra === "vector") {
    const value = Number(fields.dimensions);
    return Number.isInteger(value) && value >= 2 && value <= 1536;
  }
  return true;
}

function inUseCount(workers: Worker[], row: CatalogService): number {
  if (!row.kind) return 0;
  const ids = new Set<string>();
  for (const worker of workers) {
    for (const resource of worker.resources) {
      if (resource.kind !== row.kind) continue;
      ids.add(resource.resourceId || resource.detail || resource.name);
    }
  }
  return ids.size;
}

function createError(code: string): string {
  if (code === "name_taken") return "That name is already in use on this account.";
  if (code === "binding_exists") return "A Worker already has a binding with that name.";
  if (code === "worker_not_in_project") return "Connect To only includes Workers in this project.";
  if (code === "preview_missing") return "That preview is not on one of the selected Workers.";
  if (code === "preview_bind_unavailable") return "This preview cannot take a new binding from here. Use a Wrangler preview, or bind on production.";
  if (code === "invalid_input") return "Check the name and extra fields, then try again.";
  return "Could not create that service.";
}
