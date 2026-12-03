import { useEffect, useRef } from "react";
import markSvg from "./fpunk-mark.svg?raw";
import wordSvg from "./fpunk-word.svg?raw";

const kinds = ["jitter", "split", "slice", "tear", "combo"] as const;
type Kind = (typeof kinds)[number];

function inlineSvg(markup: string) {
  return markup.replace(/<svg\b([^>]*)>/, (_match, attrs: string) => {
    const cleaned = String(attrs).replace(/\s(width|height)="[^"]*"/g, "");
    return `<svg${cleaned} width="100%" height="100%" aria-hidden="true">`;
  });
}

function MarkFace({ className }: { className?: string }) {
  return (
    <div
      className={className}
      aria-hidden
      dangerouslySetInnerHTML={{ __html: inlineSvg(markSvg) }}
    />
  );
}

export function BrandMark({ className }: { className?: string }) {
  return (
    <div
      className={className}
      role="img"
      aria-label="Flarepunk"
      dangerouslySetInnerHTML={{ __html: inlineSvg(markSvg) }}
    />
  );
}

export function Wordmark({ className }: { className?: string }) {
  return (
    <div
      className={className}
      role="img"
      aria-label="Flarepunk"
      dangerouslySetInnerHTML={{ __html: inlineSvg(wordSvg) }}
    />
  );
}

export function GlitchMark() {
  const rootRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const root = rootRef.current;
    if (!root) return;
    const el = root;

    const motion = window.matchMedia("(prefers-reduced-motion: reduce)");
    let timer = 0;
    let lastKind: Kind | "" = "";
    let chain = 0;
    let unmounted = false;
    let paused = motion.matches;

    function clear() {
      el.classList.remove("is-burst");
      el.removeAttribute("data-kind");
    }

    function between(min: number, max: number) {
      return min + Math.random() * (max - min);
    }

    function ms(min: number, max: number) {
      return Math.round(between(min, max));
    }

    function gap() {
      const roll = Math.random();
      if (roll < 0.55) return ms(90, 380);
      if (roll < 0.85) return ms(380, 900);
      return ms(1100, 2100);
    }

    function paint() {
      const hard = Math.random() < 0.45;
      const split = (Math.random() < 0.5 ? -1 : 1) * between(hard ? 14 : 8, hard ? 28 : 16);
      el.style.setProperty("--glitch-x", `${between(hard ? -16 : -8, hard ? 16 : 8).toFixed(1)}px`);
      el.style.setProperty("--glitch-y", `${between(hard ? -12 : -6, hard ? 12 : 6).toFixed(1)}px`);
      el.style.setProperty("--glitch-split", `${split.toFixed(1)}px`);
      el.style.setProperty("--glitch-skew", `${between(hard ? -22 : -12, hard ? 22 : 12).toFixed(1)}deg`);
      el.style.setProperty("--glitch-scale", between(hard ? 0.92 : 0.97, hard ? 1.12 : 1.04).toFixed(3));
      el.style.setProperty("--glitch-slice-top", `${between(4, 62).toFixed(1)}%`);
      el.style.setProperty("--glitch-slice-height", `${between(hard ? 14 : 10, hard ? 32 : 20).toFixed(1)}%`);
      el.style.setProperty("--glitch-slice-b-top", `${between(16, 78).toFixed(1)}%`);
      el.style.setProperty("--glitch-slice-b-height", `${between(hard ? 10 : 7, hard ? 24 : 14).toFixed(1)}%`);
      el.style.setProperty("--glitch-tear-top", `${between(10, 66).toFixed(1)}%`);
      el.style.setProperty("--glitch-tear-height", `${between(hard ? 12 : 8, hard ? 26 : 16).toFixed(1)}%`);
    }

    function pickKind(): Kind {
      const bag: Kind[] = ["split", "split", "slice", "slice", "tear", "tear", "combo", "combo", "combo", "jitter"];
      let next = bag[Math.floor(Math.random() * bag.length)]!;
      if (next === lastKind) next = kinds[(kinds.indexOf(next) + 1) % kinds.length]!;
      lastKind = next;
      return next;
    }

    function burst() {
      if (unmounted || paused || motion.matches) return;
      el.dataset.kind = pickKind();
      el.classList.add("is-burst");
      const hits = 2 + Math.floor(Math.random() * 3);
      let i = 0;
      function frame() {
        if (unmounted || paused) return;
        paint();
        if (Math.random() < 0.4) el.dataset.kind = pickKind();
        i += 1;
        if (i >= hits) {
          timer = window.setTimeout(end, ms(36, 70));
          return;
        }
        timer = window.setTimeout(frame, ms(24, 52));
      }
      frame();
    }

    function end() {
      if (unmounted || paused) return;
      clear();
      if (chain < 2 && Math.random() < (chain === 0 ? 0.5 : 0.32)) {
        chain += 1;
        timer = window.setTimeout(burst, ms(28, 80));
        return;
      }
      chain = 0;
      timer = window.setTimeout(burst, gap());
    }

    function onMotion() {
      window.clearTimeout(timer);
      if (motion.matches) {
        paused = true;
        clear();
        return;
      }
      paused = false;
      chain = 0;
      timer = window.setTimeout(burst, ms(160, 480));
    }

    motion.addEventListener("change", onMotion);
    if (!paused) timer = window.setTimeout(burst, ms(160, 480));

    return () => {
      unmounted = true;
      window.clearTimeout(timer);
      clear();
      motion.removeEventListener("change", onMotion);
    };
  }, []);

  return (
    <div ref={rootRef} className="fp-start-glitch" role="img" aria-label="Flarepunk">
      <MarkFace className="fp-start-glitch-face fp-start-glitch-base" />
      <MarkFace className="fp-start-glitch-face fp-start-glitch-layer is-magenta" />
      <MarkFace className="fp-start-glitch-face fp-start-glitch-layer is-cyan" />
    </div>
  );
}
