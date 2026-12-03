import { MagnifyingGlassIcon } from "@phosphor-icons/react";
import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { filterJumpItems, JUMP_GROUPS, type CanvasSelection, type JumpItem } from "../screens/overview/selection.ts";

const MIN_QUERY = 2;

export function ServiceJump({
  items,
  open,
  onOpenChange,
  onJump,
}: {
  items: JumpItem[];
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onJump: (selection: CanvasSelection) => void;
}) {
  const boxRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const listId = useId();
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const needle = query.trim();
  const ready = needle.length >= MIN_QUERY;
  const matches = useMemo(() => (ready ? filterJumpItems(items, needle) : []), [items, needle, ready]);
  const groups = useMemo(
    () =>
      JUMP_GROUPS.map((group) => ({
        group,
        items: matches.filter((item) => item.group === group),
      })).filter((entry) => entry.items.length > 0),
    [matches],
  );
  const showList = open && ready;
  const activeIndex = matches.length === 0 ? 0 : Math.min(active, matches.length - 1);
  const activeItem = matches[activeIndex] ?? null;

  useEffect(() => {
    setActive(0);
  }, [needle]);

  useEffect(() => {
    if (!open) return;
    inputRef.current?.focus();
  }, [open]);

  useEffect(() => {
    function onKey(event: globalThis.KeyboardEvent) {
      if (event.key !== "k" && event.key !== "K") return;
      if (!(event.metaKey || event.ctrlKey)) return;
      if (event.defaultPrevented) return;
      if (document.querySelector("[role='dialog']")) return;
      event.preventDefault();
      onOpenChange(!open);
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, onOpenChange]);

  useEffect(() => {
    if (open) return;
    setQuery("");
    setActive(0);
  }, [open]);

  useEffect(() => {
    if (!showList || !activeItem) return;
    const option = listRef.current?.querySelector(`[data-jump-id="${CSS.escape(activeItem.id)}"]`);
    if (option instanceof HTMLElement) option.scrollIntoView({ block: "nearest" });
  }, [showList, activeItem]);

  function choose(item: JumpItem) {
    onJump(item.selection);
    setQuery("");
    setActive(0);
    onOpenChange(false);
  }

  function moveActive(delta: number) {
    if (matches.length === 0) return;
    setActive((index) => Math.max(0, Math.min(matches.length - 1, index + delta)));
  }

  function onKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (event.key === "Escape") {
      event.preventDefault();
      setQuery("");
      onOpenChange(false);
      inputRef.current?.blur();
      return;
    }
    if (!ready || matches.length === 0) return;
    if (event.key === "ArrowDown") {
      event.preventDefault();
      if (!open) onOpenChange(true);
      moveActive(1);
      return;
    }
    if (event.key === "ArrowUp") {
      event.preventDefault();
      if (!open) onOpenChange(true);
      moveActive(-1);
      return;
    }
    if (event.key === "Home") {
      event.preventDefault();
      setActive(0);
      return;
    }
    if (event.key === "End") {
      event.preventDefault();
      setActive(matches.length - 1);
      return;
    }
    if (event.key === "Enter") {
      if (!activeItem) return;
      event.preventDefault();
      choose(activeItem);
    }
  }

  return (
    <div ref={boxRef} className="relative hidden sm:block">
      <div
        className={`flex h-[34px] w-[260px] items-center gap-2 bg-hyper-base px-2.5 outline outline-1 -outline-offset-[0.5px] ${open ? "outline-hyper-ring" : "outline-hyper-line"}`}
      >
        <MagnifyingGlassIcon size={14} className="shrink-0 text-hyper-muted" />
        <input
          ref={inputRef}
          value={query}
          onChange={(event) => {
            setQuery(event.target.value);
            if (!open) onOpenChange(true);
          }}
          onFocus={() => onOpenChange(true)}
          onBlur={(event) => {
            if (boxRef.current?.contains(event.relatedTarget as Node)) return;
            onOpenChange(false);
          }}
          onKeyDown={onKeyDown}
          placeholder="Jump to a service…"
          aria-label="Jump to a service"
          aria-expanded={showList}
          aria-controls={listId}
          aria-activedescendant={showList && activeItem ? `${listId}-${activeItem.id}` : undefined}
          aria-autocomplete="list"
          role="combobox"
          autoComplete="off"
          spellCheck={false}
          className="min-w-0 flex-1 bg-transparent text-[13px] text-hyper-ink outline-none placeholder:text-hyper-muted"
        />
        <kbd className="bg-hyper-tint px-1.5 py-px font-mono text-[10px] font-normal text-hyper-subtle">⌘K</kbd>
      </div>
      {showList ? (
        <div
          ref={listRef}
          id={listId}
          role="listbox"
          aria-label="Services"
          onMouseDown={(event) => event.preventDefault()}
          className="absolute top-[calc(100%+6px)] right-0 z-50 w-[320px] overflow-hidden bg-hyper-base shadow-[0_12px_40px_#00000080] outline outline-1 -outline-offset-[0.5px] outline-hyper-line"
        >
          <div className="max-h-64 overflow-y-auto overscroll-contain bg-hyper-base py-1">
            {matches.length === 0 ? (
              <p className="px-3 py-2 text-[13px] text-hyper-subtle">No services match</p>
            ) : (
              groups.map((entry) => (
                <div key={entry.group}>
                  <p className="px-3 py-1.5 text-[11px] font-semibold tracking-[0.08em] text-hyper-subtle uppercase">{entry.group}</p>
                  {entry.items.map((item) => {
                    const index = matches.indexOf(item);
                    const current = index === activeIndex;
                    return (
                      <button
                        key={item.id}
                        id={`${listId}-${item.id}`}
                        data-jump-id={item.id}
                        type="button"
                        role="option"
                        aria-selected={current}
                        onMouseEnter={() => setActive(index)}
                        onClick={() => choose(item)}
                        className={`flex w-full flex-col gap-0.5 px-3 py-1.5 text-left ${current ? "bg-hyper-tint outline outline-1 -outline-offset-[-1px] outline-hyper-ring" : ""}`}
                      >
                        <span className="truncate text-[13px] text-hyper-ink">{item.label}</span>
                        <span className="truncate text-[11px] text-hyper-subtle">{item.hint}</span>
                      </button>
                    );
                  })}
                </div>
              ))
            )}
          </div>
        </div>
      ) : null}
    </div>
  );
}
