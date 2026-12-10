import { useState } from "react";
import type { MediaRequest } from "../authorized-media.ts";
import { useAuthorizedObjectUrl } from "../authorized-media.tsx";

const tones = ["bg-hyper-warning", "bg-hyper-info", "bg-hyper-success", "bg-hyper-secondary"] as const;

export function initials(name: string): string {
  const parts = name.split(/[\s@._-]+/).filter(Boolean);
  return parts
    .slice(0, 2)
    .map((part) => part[0]?.toUpperCase() ?? "")
    .join("");
}

export function Mark({ name, icon, onReady }: { name?: string; icon?: MediaRequest; onReady?: () => void }) {
  return (
    <span className="relative flex size-[30px] shrink-0 items-center justify-center overflow-hidden rounded-[6px] bg-[linear-gradient(135deg,var(--hyper-primary)_15%,var(--hyper-secondary)_85%)] text-[13px] font-semibold text-hyper-on-primary">
      {name ? initials(name) : ""}
      {/* Keyed by the request: a new icon never inherits the previous image while it loads. */}
      {icon ? <MarkImage key={icon.path} media={icon} onReady={onReady} /> : null}
    </span>
  );
}

/** Hidden over the initials until it has loaded; removed if it fails. */
function MarkImage({ media, onReady }: { media: MediaRequest; onReady?: () => void }) {
  const { url } = useAuthorizedObjectUrl(media);
  const [state, setState] = useState<"loading" | "ready" | "failed">("loading");
  if (!url || state === "failed") return null;
  return (
    <img
      src={url}
      alt=""
      className={`absolute inset-0 size-full object-cover transition-opacity duration-150 ${state === "ready" ? "opacity-100" : "opacity-0"}`}
      onLoad={() => {
        setState("ready");
        onReady?.();
      }}
      onError={() => setState("failed")}
    />
  );
}

export function Swatch({ index }: { index: number }) {
  return <span className={`size-2 shrink-0 rounded-full ${tones[index % tones.length]}`} />;
}
