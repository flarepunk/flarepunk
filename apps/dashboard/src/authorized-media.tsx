import { useEffect, useRef, useState } from "react";
import { createMediaSlot, IDLE_MEDIA, type MediaRequest, type MediaSlot, type MediaState } from "./authorized-media.ts";

/**
 * The URL for a dashboard image or object. Runtime mode hands back a blob URL that carries the bearer, revoked when the
 * request changes or the component unmounts; legacy mode hands back the direct URL unchanged.
 */
export function useAuthorizedObjectUrl(
  media: MediaRequest | null,
  { timeoutMs = 0, remember = false }: { timeoutMs?: number; remember?: boolean } = {},
): MediaState {
  const [state, setState] = useState<MediaState>(IDLE_MEDIA);
  const slot = useRef<MediaSlot | null>(null);
  if (!slot.current) slot.current = createMediaSlot(setState, timeoutMs, undefined, remember);
  const latest = useRef<MediaRequest | null>(media);
  latest.current = media;
  // Keyed by the connect path: callers rebuild the request object on every render.
  const key = media?.path ?? "";
  useEffect(() => {
    slot.current?.load(latest.current);
  }, [key]);
  useEffect(() => () => slot.current?.dispose(), []);
  return state;
}
