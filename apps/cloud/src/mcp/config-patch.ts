import { applyEdits, findNodeAtLocation, parseTree, type Edit, type Node, type ParseError } from "jsonc-parser";

export type BindingAction = "patched" | "unchanged" | "missing" | "by_name" | "skipped";
export type ConfigBinding = { binding: string; name: string; cloudflare_id: string | null; action: BindingAction };
export type PatchResult = { ok: true; text: string; bindings: ConfigBinding[]; warnings: string[] } | { ok: false; error: string };

function stringAt(node: Node, key: string): string | null {
  const found = findNodeAtLocation(node, [key]);
  return found?.type === "string" && typeof found.value === "string" ? found.value : null;
}

/**
 * Sets `database_id` on each `d1_databases` entry whose `database_name` has an id in `idsByName`, in the top-level
 * block or in `previews` (preview Projects). Only the value tokens are replaced, so comments and formatting survive
 * byte-for-byte. Bindings are never added or removed; an entry with no id is reported `missing` and left alone.
 * Works on JSON and JSONC (comments and trailing commas are accepted).
 */
export function patchWranglerJson(text: string, preview: boolean, idsByName: ReadonlyMap<string, string>): PatchResult {
  const errors: ParseError[] = [];
  const root = parseTree(text, errors, { allowTrailingComma: true });
  if (!root || errors.length > 0 || root.type !== "object") return { ok: false, error: "The config file is not valid JSON or JSONC" };
  const base = preview ? ["previews", "d1_databases"] : ["d1_databases"];
  const block = findNodeAtLocation(root, base);
  const where = preview ? "previews.d1_databases" : "d1_databases";
  const bindings: ConfigBinding[] = [];
  const warnings: string[] = [];
  if (preview && (!block || block.type !== "array" || !block.children?.length)) {
    const top = findNodeAtLocation(root, ["d1_databases"]);
    const entries = top?.type === "array" ? (top.children ?? []) : [];
    if (entries.length) {
      for (const entry of entries) {
        const name = entry.type === "object" ? stringAt(entry, "database_name") : null;
        if (!name) continue;
        bindings.push({ binding: stringAt(entry, "binding") ?? "", name, cloudflare_id: idsByName.get(name) ?? null, action: "skipped" });
      }
      warnings.push("Preview Projects bind only the previews block; add a previews block with these bindings");
      return { ok: true, text, bindings, warnings };
    }
  }
  if (!block || block.type !== "array" || !block.children?.length) {
    return { ok: true, text, bindings, warnings: [`The config has no ${where} entries`] };
  }
  const edits: Edit[] = [];
  block.children.forEach((entry, index) => {
    const name = entry.type === "object" ? stringAt(entry, "database_name") : null;
    if (!name) {
      warnings.push(`${where}[${index}] has no database_name and was left unchanged`);
      return;
    }
    const binding = stringAt(entry, "binding") ?? "";
    const id = idsByName.get(name) ?? null;
    if (!id) {
      bindings.push({ binding, name, cloudflare_id: null, action: "missing" });
      warnings.push(`No attached D1 database named "${name}" (binding ${binding || "?"}); run resources.provision`);
      return;
    }
    if (stringAt(entry, "database_id") === id) {
      bindings.push({ binding, name, cloudflare_id: id, action: "unchanged" });
      return;
    }
    const existing = findNodeAtLocation(entry, ["database_id"]);
    if (existing) {
      edits.push({ offset: existing.offset, length: existing.length, content: JSON.stringify(id) });
    } else {
      // Append after the last property so the rest of the entry is not reformatted.
      const last = entry.children?.[entry.children.length - 1];
      if (!last) return;
      edits.push({ offset: last.offset + last.length, length: 0, content: `, "database_id": ${JSON.stringify(id)}` });
    }
    bindings.push({ binding, name, cloudflare_id: id, action: "patched" });
  });
  return { ok: true, text: edits.length ? applyEdits(text, edits) : text, bindings, warnings };
}

/** The `cf` config format has no known filename (decision 5): it is recognized by `bindings.d1(` and binds by name. */
export const CF_MARKER = "bindings.d1(";

/** Names passed to `bindings.d1({ name: "..." })` calls, in file order. */
export function cfD1BindingNames(text: string): string[] {
  const names: string[] = [];
  for (const match of text.matchAll(/bindings\.d1\(\s*\{[^}]*?\bname\s*:\s*(["'`])([^"'`]+)\1/g)) names.push(match[2]!);
  return names;
}
