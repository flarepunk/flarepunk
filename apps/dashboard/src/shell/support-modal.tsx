import { useKumoToastManager } from "@cloudflare/kumo/components/toast";
import {
  BugIcon,
  CaretDownIcon,
  ChatCircleIcon,
  CheckIcon,
  CircleNotchIcon,
  LifebuoyIcon,
  LightbulbIcon,
  PaperPlaneTiltIcon,
  XIcon,
  type Icon,
} from "@phosphor-icons/react";
import { useEffect, useId, useRef, useState, type FormEvent, type KeyboardEvent } from "react";
import { connectSendFeedback, type FeedbackKind } from "../connect-api.ts";

// Support Modal — Pencil frames "Overview — G · Support Modal · Type Open / Filled".
const MAX = 2000;

type Kind = { id: FeedbackKind; label: string; desc: string; icon: Icon; tone: string; placeholder: string };

export const FEEDBACK_TYPES: Kind[] = [
  {
    id: "feature",
    label: "Feature request",
    desc: "Suggest something new or an improvement",
    icon: LightbulbIcon,
    tone: "text-hyper-warning",
    placeholder: "Describe what you'd like to see, and the problem it would solve for you…",
  },
  {
    id: "support",
    label: "Support request",
    desc: "Get help with a problem in your project",
    icon: LifebuoyIcon,
    tone: "text-hyper-info",
    placeholder: "What's going wrong? Include the service and what you've tried…",
  },
  {
    id: "bug",
    label: "Bug report",
    desc: "Something isn't working as expected",
    icon: BugIcon,
    tone: "text-hyper-danger",
    placeholder: "What happened, and what did you expect to happen?",
  },
  {
    id: "general",
    label: "General feedback",
    desc: "Anything else on your mind",
    icon: ChatCircleIcon,
    tone: "text-hyper-subtle",
    placeholder: "Tell us anything…",
  },
];

export function SupportModal({
  cloudOrigin,
  project,
  accountEmail = "",
  initialKind = "feature",
  onClose,
}: {
  cloudOrigin: string;
  project: string;
  /** The connected Cloudflare user's email. When known it is the reply address and the field is not shown. */
  accountEmail?: string;
  initialKind?: FeedbackKind;
  onClose: () => void;
}) {
  const titleId = useId();
  const listId = useId();
  const toasts = useKumoToastManager();
  const [kind, setKind] = useState<FeedbackKind>(initialKind);
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const [message, setMessage] = useState("");
  const known = accountEmail.trim();
  const [email, setEmail] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const selectRef = useRef<HTMLButtonElement>(null);
  const textRef = useRef<HTMLTextAreaElement>(null);
  const current = FEEDBACK_TYPES.find((type) => type.id === kind) ?? FEEDBACK_TYPES[0]!;
  const trimmed = message.trim();
  const address = known || email.trim();
  const blocked = busy || !trimmed || !address || message.length > MAX;

  useEffect(() => {
    textRef.current?.focus();
  }, []);

  useEffect(() => {
    function onKey(event: globalThis.KeyboardEvent) {
      if (event.key !== "Escape") return;
      event.stopPropagation();
      if (open) {
        setOpen(false);
        selectRef.current?.focus();
        return;
      }
      if (!busy) onClose();
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [busy, open, onClose]);

  function openList() {
    setActive(Math.max(0, FEEDBACK_TYPES.findIndex((type) => type.id === kind)));
    setOpen(true);
  }

  function choose(id: FeedbackKind) {
    setKind(id);
    setOpen(false);
    textRef.current?.focus();
  }

  function onSelectKey(event: KeyboardEvent<HTMLButtonElement>) {
    if (!open && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
      event.preventDefault();
      openList();
      return;
    }
    if (!open) return;
    if (event.key === "ArrowDown") {
      event.preventDefault();
      setActive((index) => (index + 1) % FEEDBACK_TYPES.length);
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      setActive((index) => (index - 1 + FEEDBACK_TYPES.length) % FEEDBACK_TYPES.length);
    } else if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      choose(FEEDBACK_TYPES[active]!.id);
    } else if (event.key === "Tab") {
      setOpen(false);
    }
  }

  async function submit() {
    if (blocked) return;
    setBusy(true);
    setError("");
    try {
      await connectSendFeedback(cloudOrigin, {
        kind,
        message: trimmed,
        email: address,
        context: {
          page: window.location.pathname + window.location.search,
          project,
          viewport: `${window.innerWidth}x${window.innerHeight}`,
        },
      });
      toasts.add({ title: "Thanks — sent to the team", description: "We'll reply by email, usually within a day.", timeout: 5000 });
      onClose();
    } catch (cause) {
      const code = cause instanceof Error ? cause.message : "";
      setError(
        code === "rate_limited"
          ? "You've sent a few already — please wait a few minutes and try again."
          : code === "invalid_input"
            ? "Check the email address and the message, then try again."
            : "Couldn’t save your message. Please try again in a moment.",
      );
      setBusy(false);
    }
  }

  const CurrentIcon = current.icon;
  const over = message.length > MAX;

  return (
    <div
      className="fp-scrim fp-support-scrim z-50 flex items-end justify-center sm:items-center sm:p-6"
      role="presentation"
      onClick={busy ? undefined : onClose}
    >
      <form
        role="dialog"
        aria-modal="true"
        aria-busy={busy || undefined}
        aria-labelledby={titleId}
        className="fp-support-modal flex max-h-[100svh] w-full flex-col border border-hyper-ring bg-hyper-sidebar shadow-[0_24px_64px_#00000099] sm:max-h-[calc(100svh-48px)] sm:max-w-[520px]"
        onClick={(event) => event.stopPropagation()}
        onSubmit={(event: FormEvent) => {
          event.preventDefault();
          void submit();
        }}
      >
        <div className="flex shrink-0 items-start gap-3 border-b border-hyper-line px-5 py-5 sm:px-6">
          <div className="flex min-w-0 flex-1 flex-col gap-1">
            <h2 id={titleId} className="text-[17px] font-semibold text-hyper-ink">
              Send feedback
            </h2>
            <p className="text-[13px] leading-[1.4] text-hyper-subtle">
              {known ? (
                <>
                  Goes straight to the team. We reply to <span className="text-hyper-soft">{known}</span>, usually within a day.
                </>
              ) : (
                "Goes straight to the team. We reply to the address you enter, usually within a day."
              )}
            </p>
          </div>
          <button
            type="button"
            className="-mr-1.5 -mt-1 flex size-8 shrink-0 items-center justify-center text-hyper-subtle hover:text-hyper-ink"
            aria-label="Close"
            disabled={busy}
            onClick={onClose}
          >
            <XIcon size={16} />
          </button>
        </div>

        <div className="flex min-h-0 flex-1 flex-col gap-[18px] overflow-y-auto p-5 sm:p-6">
          <div className="relative flex flex-col gap-2">
            <span id={`${listId}-label`} className="text-[12px] font-medium text-hyper-subtle">
              Type
            </span>
            <button
              ref={selectRef}
              type="button"
              role="combobox"
              aria-haspopup="listbox"
              aria-expanded={open}
              aria-controls={listId}
              aria-labelledby={`${listId}-label`}
              aria-activedescendant={open ? `${listId}-${FEEDBACK_TYPES[active]!.id}` : undefined}
              className={`flex h-[38px] w-full items-center gap-2 border bg-hyper-base px-3 text-left outline-none ${
                open ? "border-hyper-primary" : "border-hyper-line hover:border-hyper-ring focus-visible:border-hyper-primary"
              }`}
              disabled={busy}
              onClick={() => (open ? setOpen(false) : openList())}
              onKeyDown={onSelectKey}
            >
              <CurrentIcon size={14} className={current.tone} aria-hidden />
              <span className="min-w-0 flex-1 truncate text-[13px] text-hyper-soft">{current.label}</span>
              <CaretDownIcon size={14} className={`text-hyper-subtle transition-transform ${open ? "rotate-180" : ""}`} aria-hidden />
            </button>
            {open ? (
              <>
                <div className="fixed inset-0 z-10" aria-hidden onClick={() => setOpen(false)} />
                <ul
                  id={listId}
                  role="listbox"
                  aria-labelledby={`${listId}-label`}
                  className="absolute top-full right-0 left-0 z-20 mt-1 flex flex-col border border-hyper-ring bg-hyper-base p-1 shadow-[0_12px_32px_#00000099]"
                >
                  {FEEDBACK_TYPES.map((type, index) => {
                    const TypeIcon = type.icon;
                    const selected = type.id === kind;
                    return (
                      <li
                        key={type.id}
                        id={`${listId}-${type.id}`}
                        role="option"
                        aria-selected={selected}
                        className={`flex cursor-pointer items-center gap-2.5 px-2.5 py-2 ${index === active ? "bg-hyper-tint" : ""}`}
                        onMouseEnter={() => setActive(index)}
                        onMouseDown={(event) => event.preventDefault()}
                        onClick={() => choose(type.id)}
                      >
                        <TypeIcon size={14} className={`shrink-0 ${type.tone}`} aria-hidden />
                        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                          <span className="text-[13px] font-medium text-hyper-soft">{type.label}</span>
                          <span className="text-[11px] text-hyper-subtle">{type.desc}</span>
                        </span>
                        {selected ? <CheckIcon size={14} className="shrink-0 text-hyper-primary" aria-hidden /> : null}
                      </li>
                    );
                  })}
                </ul>
              </>
            ) : null}
          </div>

          {known ? null : (
            <label className="flex flex-col gap-2">
              <span className="text-[12px] font-medium text-hyper-subtle">Email</span>
              <input
                type="email"
                name="email"
                autoComplete="email"
                required
                value={email}
                disabled={busy}
                maxLength={254}
                placeholder="you@example.com"
                onChange={(event) => setEmail(event.target.value)}
                className="h-[38px] w-full border border-hyper-line bg-hyper-base px-3 text-[13px] text-hyper-soft outline-none placeholder:text-hyper-muted focus:border-hyper-primary"
              />
              <span className="text-[11px] text-hyper-muted">
                Flarepunk stores your message and email to reply. This is the only data Flarepunk keeps.
              </span>
            </label>
          )}

          <label className="flex flex-col gap-2">
            <span className="text-[12px] font-medium text-hyper-subtle">Message</span>
            <textarea
              ref={textRef}
              value={message}
              disabled={busy}
              maxLength={MAX + 200}
              placeholder={current.placeholder}
              aria-invalid={over || undefined}
              aria-describedby={`${listId}-meta`}
              onChange={(event) => setMessage(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
                  event.preventDefault();
                  void submit();
                }
              }}
              className="h-[150px] w-full resize-none border border-hyper-line bg-hyper-base p-3 text-[13px] leading-[1.5] text-hyper-soft outline-none placeholder:text-hyper-muted focus:border-hyper-primary max-sm:h-[180px]"
            />
            <span id={`${listId}-meta`} className="flex items-center justify-between gap-3 text-[11px] text-hyper-muted">
              <span>{known ? "Includes your email, project, page & viewport" : "Includes project, page & viewport"}</span>
              <span className={`font-mono tabular-nums ${over ? "text-hyper-danger" : ""}`}>
                {message.length} / {MAX}
              </span>
            </span>
          </label>

          {known ? (
            <p className="-mt-2 text-[11px] text-hyper-muted">
              Flarepunk stores your message and email to reply. This is the only data Flarepunk keeps.
            </p>
          ) : null}

          {error ? (
            <p role="alert" className="border border-hyper-danger/40 bg-hyper-danger/10 px-3 py-2 text-[12px] text-hyper-danger">
              {error}
            </p>
          ) : null}
        </div>

        <div className="flex shrink-0 items-center justify-end gap-2 border-t border-hyper-line bg-hyper-canvas px-5 py-4 pb-[max(16px,env(safe-area-inset-bottom))] sm:px-6">
          <button type="button" className="fp-btn fp-btn-secondary h-[36px] px-3.5 text-[13px] font-medium max-sm:flex-1" disabled={busy} onClick={onClose}>
            Cancel
          </button>
          <button
            type="submit"
            className="fp-btn fp-btn-primary h-[36px] px-3.5 text-[13px] max-sm:flex-1"
            disabled={blocked}
            aria-busy={busy || undefined}
          >
            {busy ? <CircleNotchIcon size={14} className="fp-connect-spin" aria-hidden /> : <PaperPlaneTiltIcon size={14} aria-hidden />}
            {busy ? "Sending…" : "Submit"}
          </button>
        </div>
      </form>
    </div>
  );
}
