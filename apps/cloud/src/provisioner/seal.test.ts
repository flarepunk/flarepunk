// The sealed continuation is the only thing that survives between the provisioner's interactive steps, and it survives
// in the browser's memory. These tests pin the three ways it must fail closed: a tampered blob, another key, and expiry.
import { CONTINUATION_TTL_SECONDS, openContinuation, sealContinuation } from "./seal.ts";
import type { Continuation } from "./types.ts";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}
function assertEqual<T>(actual: T, expected: T, message: string): void {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) throw new Error(`${message}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
}

const KEY = "test-seal-key-0123456789abcdef";
const NOW = Date.parse("2026-12-09T12:00:00.000Z");

function continuation(): Continuation {
  return {
    accessToken: "ACCESS-TOKEN",
    refreshToken: "REFRESH-TOKEN",
    accessExpiresAt: "2026-12-09T13:00:00.000Z",
    cfUserId: "cf-user-1",
    scopes: "d1.write offline_access",
    exp: Math.floor(NOW / 1000) + CONTINUATION_TTL_SECONDS,
  };
}

const cases: [string, () => Promise<void>][] = [];
const test = (name: string, fn: () => Promise<void>) => void cases.push([name, fn]);

test("a sealed continuation round-trips and the browser cannot read it", async () => {
  const value = continuation();
  const sealed = await sealContinuation(KEY, value);
  assert(!sealed.includes("ACCESS-TOKEN") && !sealed.includes("REFRESH-TOKEN"), "tokens are not readable in the blob");
  assertEqual(sealed.split(".")[0], "v1", "versioned blob");
  assertEqual(await openContinuation(KEY, sealed, NOW), value, "opens back to the same continuation");
});

test("a tampered or truncated blob opens as null", async () => {
  const sealed = await sealContinuation(KEY, continuation());
  const [version, iv, body] = sealed.split(".") as [string, string, string];
  const flipped = body.startsWith("A") ? `B${body.slice(1)}` : `A${body.slice(1)}`;
  assertEqual(await openContinuation(KEY, `${version}.${iv}.${flipped}`, NOW), null, "flipped ciphertext");
  assertEqual(await openContinuation(KEY, `${version}.${iv}`, NOW), null, "truncated blob");
  assertEqual(await openContinuation(KEY, "v2.a.b", NOW), null, "unknown version");
  assertEqual(await openContinuation(KEY, "", NOW), null, "empty blob");
});

test("another seal key cannot open it", async () => {
  const sealed = await sealContinuation(KEY, continuation());
  assertEqual(await openContinuation("a-different-key-0123456789abcdef", sealed, NOW), null, "wrong key");
});

test("an expired continuation opens as null", async () => {
  const sealed = await sealContinuation(KEY, continuation());
  assert((await openContinuation(KEY, sealed, NOW)) !== null, "still valid inside the window");
  assertEqual(await openContinuation(KEY, sealed, NOW + CONTINUATION_TTL_SECONDS * 1000), null, "expired");
});

for (const [name, fn] of cases) {
  await fn();
  console.log(`ok - ${name}`);
}
console.log("provisioner seal tests passed");
