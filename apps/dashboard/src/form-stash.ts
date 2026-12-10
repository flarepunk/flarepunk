// Unsaved form state across an update reload.
//
// A form registers a reader. Right before the page reloads, `stashRegisteredForms` snapshots every registered form into
// the one sessionStorage key the dashboard may use for this (`fp-form-stash`, allowlisted in
// scripts/boundary-rules.mjs). After the reload each form calls `takeStashedForm` once and gets its values back; the key
// is read and removed on the first restore, and the rest of the snapshot lives in memory for the other forms on the page.
//
// What never goes in: the runtime bearer, an OAuth verifier or code, and any field whose name looks like a credential.
// Only what the user typed into a registered form is kept, and only for the reload that follows an update.

/** Field names that are never stashed, whatever a form reads. */
const SENSITIVE_NAME = /token|secret|password|passphrase|credential|authorization|bearer|verifier|nonce/i;

export type StashField = { name: string; value: string };
export type StashSnapshot = Record<string, Record<string, string>>;

type Reader = () => StashField[];

const readers = new Map<string, Reader>();
let restored: StashSnapshot | null = null;

/** Registers a form's reader. The returned function unregisters it (an unmounted form is not stashed). */
export function registerFormStash(id: string, read: Reader): () => void {
  readers.set(id, read);
  return () => {
    if (readers.get(id) === read) readers.delete(id);
  };
}

/** Snapshots every registered form into `fp-form-stash`. Called right before an update reloads the page. */
export function stashRegisteredForms(): void {
  const snapshot: StashSnapshot = {};
  for (const [id, read] of readers) {
    const fields: Record<string, string> = {};
    let list: StashField[] = [];
    try {
      list = read();
    } catch {
      list = [];
    }
    for (const field of list) {
      if (!field.name || typeof field.value !== "string" || SENSITIVE_NAME.test(field.name)) continue;
      fields[field.name] = field.value;
    }
    if (Object.keys(fields).length > 0) snapshot[id] = fields;
  }
  try {
    if (Object.keys(snapshot).length > 0) sessionStorage.setItem("fp-form-stash", JSON.stringify(snapshot));
    else sessionStorage.removeItem("fp-form-stash");
  } catch {
    /* storage blocked: the reload loses the drafts, exactly as it would without the stash */
  }
}

/**
 * One form's stashed values, or null. The first call on a page load reads and removes the key; a form that asks twice
 * gets its values once, so a re-render cannot re-apply a stale draft over what the user typed since.
 */
export function takeStashedForm(id: string): Record<string, string> | null {
  if (!restored) restored = readSnapshot();
  const values = restored[id];
  if (!values) return null;
  delete restored[id];
  return values;
}

/** Forgets the registry and the in-memory snapshot (tests; a page load starts the same way). */
export function resetFormStash(): void {
  readers.clear();
  restored = null;
}

function readSnapshot(): StashSnapshot {
  let raw: string | null = null;
  try {
    raw = sessionStorage.getItem("fp-form-stash");
    if (raw !== null) sessionStorage.removeItem("fp-form-stash");
  } catch {
    raw = null;
  }
  if (!raw) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return {};
  }
  if (!parsed || typeof parsed !== "object") return {};
  const snapshot: StashSnapshot = {};
  for (const [id, fields] of Object.entries(parsed as Record<string, unknown>)) {
    if (!fields || typeof fields !== "object") continue;
    const values: Record<string, string> = {};
    for (const [name, value] of Object.entries(fields as Record<string, unknown>)) {
      if (typeof value !== "string" || SENSITIVE_NAME.test(name)) continue;
      values[name] = value;
    }
    if (Object.keys(values).length > 0) snapshot[id] = values;
  }
  return snapshot;
}
