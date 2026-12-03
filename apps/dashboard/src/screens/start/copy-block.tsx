import { CheckIcon, CopyIcon } from "@phosphor-icons/react";
import { useEffect, useState } from "react";

// Style guide code block: canvas bg, line hairline, mono 12, Copy top-right in the header.
export function CopyButton({ text, label = "Copy" }: { text: string; label?: string }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const id = window.setTimeout(() => setCopied(false), 1500);
    return () => window.clearTimeout(id);
  }, [copied]);
  return (
    <button
      type="button"
      className="fp-copy-btn"
      onClick={() => {
        void navigator.clipboard
          .writeText(text)
          .then(() => setCopied(true))
          .catch(() => setCopied(false));
      }}
    >
      {copied ? <CheckIcon weight="bold" className="is-done" /> : <CopyIcon />}
      <span aria-live="polite">{copied ? "Copied" : label}</span>
    </button>
  );
}

export function CopyBlock({ lang, text, prompt = false }: { lang: string; text: string; prompt?: boolean }) {
  return (
    <div className="fp-code-block">
      <div className="fp-code-head">
        <span className="fp-code-lang">{lang}</span>
        <CopyButton text={text} />
      </div>
      <pre className="fp-code-body">
        {prompt ? <span className="fp-code-prompt">› </span> : null}
        {text}
      </pre>
    </div>
  );
}
