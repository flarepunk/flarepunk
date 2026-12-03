import { type ReactNode } from "react";

export function Markdown({ source }: { source: string }) {
  return <div className="flex flex-col gap-3">{blocks(source)}</div>;
}

function blocks(source: string): ReactNode[] {
  const lines = source.replaceAll("\r\n", "\n").split("\n");
  const nodes: ReactNode[] = [];
  let index = 0;
  let key = 0;
  while (index < lines.length) {
    const line = lines[index] ?? "";
    if (!line.trim()) {
      index += 1;
      continue;
    }
    if (line.startsWith("```")) {
      const fence: string[] = [];
      index += 1;
      while (index < lines.length && !(lines[index] ?? "").startsWith("```")) {
        fence.push(lines[index] ?? "");
        index += 1;
      }
      if (index < lines.length) index += 1;
      nodes.push(
        <pre key={key} className="overflow-x-auto rounded-lg border border-kumo-line bg-kumo-recessed p-3.5 font-mono text-xs text-kumo-primary">
          <code>
            {fence.map((row, rowIndex) => (
              <span key={rowIndex} className="block">
                {row}
              </span>
            ))}
          </code>
        </pre>,
      );
      key += 1;
      continue;
    }
    const heading = /^(#{1,3})\s+(.+)$/.exec(line);
    if (heading) {
      const level = heading[1]?.length ?? 1;
      const Tag = level === 1 ? "h1" : level === 2 ? "h2" : "h3";
      const className =
        level === 1
          ? "border-b border-kumo-line pb-1.5 text-xl font-semibold text-kumo-primary"
          : level === 2
            ? "border-b border-kumo-line pb-1.5 text-lg font-semibold text-kumo-primary"
            : "text-base font-semibold text-kumo-primary";
      nodes.push(
        <Tag key={key} className={className}>
          {inline(heading[2] ?? "")}
        </Tag>,
      );
      key += 1;
      index += 1;
      continue;
    }
    if (/^\s*[-*]\s+/.test(line) || /^\s*\d+\.\s+/.test(line)) {
      const items: string[] = [];
      const ordered = /^\s*\d+\.\s+/.test(line);
      while (index < lines.length && (ordered ? /^\s*\d+\.\s+/.test(lines[index] ?? "") : /^\s*[-*]\s+/.test(lines[index] ?? ""))) {
        items.push((lines[index] ?? "").replace(/^\s*(?:[-*]|\d+\.)\s+/, ""));
        index += 1;
      }
      const List = ordered ? "ol" : "ul";
      nodes.push(
        <List key={key} className={`flex flex-col gap-1.5 ${ordered ? "list-decimal pl-5" : ""}`}>
          {items.map((item, itemIndex) => (
            <li key={itemIndex} className="flex gap-2.5 text-sm leading-[23px] text-kumo-secondary">
              {ordered ? null : <span className="text-kumo-subtle">•</span>}
              <span className="min-w-0">{inline(item)}</span>
            </li>
          ))}
        </List>,
      );
      key += 1;
      continue;
    }
    const paragraph: string[] = [line];
    index += 1;
    while (index < lines.length) {
      const next = lines[index] ?? "";
      if (!next.trim() || next.startsWith("```") || /^(#{1,3})\s+/.test(next) || /^\s*[-*]\s+/.test(next) || /^\s*\d+\.\s+/.test(next)) break;
      paragraph.push(next);
      index += 1;
    }
    nodes.push(
      <p key={key} className="text-sm leading-[23px] text-kumo-secondary">
        {inline(paragraph.join(" "))}
      </p>,
    );
    key += 1;
  }
  return nodes;
}

function inline(value: string): ReactNode[] {
  const nodes: ReactNode[] = [];
  const pattern = /(\*\*[^*]+\*\*|\*[^*]+\*|`[^`]+`|\[[^\]]+\]\(https:\/\/[^)\s]+\))/g;
  let last = 0;
  let match: RegExpExecArray | null;
  let key = 0;
  while ((match = pattern.exec(value))) {
    if (match.index > last) {
      nodes.push(value.slice(last, match.index));
      key += 1;
    }
    const token = match[0];
    if (token.startsWith("**")) {
      nodes.push(
        <strong key={key} className="font-semibold text-kumo-primary">
          {token.slice(2, -2)}
        </strong>,
      );
    } else if (token.startsWith("*")) {
      nodes.push(
        <em key={key} className="italic">
          {token.slice(1, -1)}
        </em>,
      );
    } else if (token.startsWith("`")) {
      nodes.push(
        <code key={key} className="rounded bg-kumo-fill px-1.5 py-px font-mono text-xs text-kumo-primary">
          {token.slice(1, -1)}
        </code>,
      );
    } else {
      const link = /^\[([^\]]+)\]\((https:\/\/[^)\s]+)\)$/.exec(token);
      const href = link?.[2] ?? "";
      nodes.push(
        <a key={key} href={href} target="_blank" rel="noreferrer" className="font-medium text-[#5491F6]">
          {link?.[1] ?? href}
        </a>,
      );
    }
    key += 1;
    last = match.index + token.length;
  }
  if (last < value.length) nodes.push(value.slice(last));
  return nodes;
}
