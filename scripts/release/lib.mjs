// Shared helpers for scripts/release/*.mjs. Three scripts, one shape of argument parsing and one way to reach the
// canonical manifest form, so signing, building and verification can never disagree about what was signed.
import { createHash } from "node:crypto";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

/**
 * `--key value`, `--key=value` and bare `--flag` (true). These scripts take no positional arguments, so one is a typo
 * worth failing on rather than ignoring (`build.mjs 0.1.0` would otherwise release whatever version the tag says).
 */
export function parseArgs(argv) {
  const flags = {};
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (!arg.startsWith("--")) throw new Error(`release_unexpected_argument: ${arg}`);
    const [name, inline] = arg.slice(2).split(/=(.*)/s);
    if (inline !== undefined) {
      flags[name] = inline;
    } else if (argv[index + 1] !== undefined && !argv[index + 1].startsWith("--")) {
      flags[name] = argv[index + 1];
      index += 1;
    } else {
      flags[name] = true;
    }
  }
  return flags;
}

export function sha256Hex(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

/**
 * The shared release contract, imported from TypeScript source so the tooling signs and verifies exactly the bytes the
 * Worker verifies. Node strips the types; a Node old enough to refuse that gets a clear message instead of a stack trace.
 */
export async function loadReleaseModule() {
  try {
    return await import("../../packages/core/src/release.ts");
  } catch (error) {
    const message = String(error?.message ?? error);
    if (error?.code === "ERR_UNKNOWN_FILE_EXTENSION" || /strip.?types|Unknown file extension/i.test(message)) {
      throw new Error(
        "release_node_too_old: these scripts import TypeScript sources; use Node >= 22.18 (type stripping on by default) or pass --experimental-strip-types",
      );
    }
    throw error;
  }
}

/** Run a script body, printing only its message on failure (never a stack trace of a key or a token). */
export function run(main) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
}
