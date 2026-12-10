import assert from "node:assert/strict";
import { test } from "node:test";
import {
  createMediaSlot,
  downloadMedia,
  iconMedia,
  loadMedia,
  previewMedia,
  r2ObjectMedia,
  type MediaState,
} from "./authorized-media.ts";
import { setRuntimeSession } from "./runtime-session.ts";
import { forgetScreenshots, rememberedCount, rememberedScreenshot } from "./screenshot-memory.ts";

const BACKEND = "https://flarepunk-runtime.example.workers.dev";
const LIVE_BEARER = () => new Date(Date.now() + 3_600_000).toISOString();

function memoryStore(): Storage {
  const values = new Map<string, string>();
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => void values.set(key, value),
    removeItem: (key: string) => void values.delete(key),
  } as unknown as Storage;
}

/** The stored backend URL and an in-memory bearer, as after a sign-in. */
function harness(): void {
  const local = memoryStore();
  (globalThis as unknown as { localStorage: Storage }).localStorage = local;
  (globalThis as unknown as { sessionStorage: Storage }).sessionStorage = memoryStore();
  local.setItem("fp-runtime-url", BACKEND);
  setRuntimeSession({ token: "bearer-1", expiresAt: LIVE_BEARER() });
}

function blobUrls(): { created: string[]; revoked: string[] } {
  const created: string[] = [];
  const revoked: string[] = [];
  URL.createObjectURL = (blob: Blob): string => {
    const url = `blob:media/${created.length}`;
    created.push(url);
    assert.ok(blob.size >= 0);
    return url;
  };
  URL.revokeObjectURL = (url: string): void => {
    revoked.push(url);
  };
  return { created, revoked };
}

function recordFetch(response: () => Response): { calls: { url: string; init: RequestInit }[] } {
  const calls: { url: string; init: RequestInit }[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
    calls.push({ url: String(input), init });
    return response();
  }) as typeof fetch;
  return { calls };
}

function image(): Response {
  return new Response(new Blob([new Uint8Array([0xff, 0xd8, 0xff])], { type: "image/jpeg" }), {
    headers: { "content-type": "image/jpeg" },
  });
}

/** The browser APIs `downloadMedia` drives, reduced to what it touches. */
function fakeDocument(): { clicks: string[]; filenames: string[] } {
  const clicks: string[] = [];
  const filenames: string[] = [];
  (globalThis as unknown as { document: Document }).document = {
    createElement: () => {
      const anchor = {
        href: "",
        download: "",
        rel: "",
        click: () => {
          clicks.push(anchor.href);
          filenames.push(anchor.download);
        },
        remove: () => {},
      };
      return anchor;
    },
    body: { append: () => {} },
  } as unknown as Document;
  return { clicks, filenames };
}

test("a preview, an icon and an R2 object each carry their runtime connect path", () => {
  assert.deepEqual(previewMedia("feature-login"), { path: "/connect/preview?preview=feature-login" });
  assert.deepEqual(previewMedia(""), { path: "/connect/preview" });
  assert.deepEqual(previewMedia("", "shop"), { path: "/connect/preview?script=shop" });
  assert.deepEqual(previewMedia("feature-login", "shop web"), { path: "/connect/preview?script=shop+web&preview=feature-login" });
  assert.notEqual(previewMedia("", "a").path, previewMedia("", "b").path, "switching projects changes the path, so the frame reloads");
  assert.deepEqual(iconMedia("acme web"), { path: "/connect/icon?script=acme%20web" });
  assert.equal(iconMedia(""), undefined);
  assert.deepEqual(r2ObjectMedia("assets", "img/logo.png", true, "eu"), {
    path: "/connect/r2/object?bucket=assets&key=img%2Flogo.png&jurisdiction=eu&download=1",
  });
});

test("a stored backend fetches the bytes with the bearer and hands back a blob URL", async () => {
  harness();
  const { created, revoked } = blobUrls();
  const { calls } = recordFetch(image);

  const load = await loadMedia(previewMedia("feature-login"));

  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.url, `${BACKEND}/connect/preview?preview=feature-login`);
  assert.equal(new Headers(calls[0]!.init.headers).get("authorization"), "Bearer bearer-1");
  assert.equal(calls[0]!.init.credentials, "omit");
  assert.equal(load.url, "blob:media/0");
  assert.equal(load.type, "image/jpeg");
  assert.deepEqual(created, ["blob:media/0"]);
  load.release();
  assert.deepEqual(revoked, ["blob:media/0"]);
});

test("a 404 no_screenshot is reported, not thrown", async () => {
  harness();
  blobUrls();
  recordFetch(() => Response.json({ error: "no_screenshot" }, { status: 404 }));

  const load = await loadMedia(previewMedia(""));

  assert.equal(load.url, "");
  assert.equal(load.status, 404);
  assert.equal(load.error, "no_screenshot");
  load.release();
});

test("an object path keeps the bucket, key and download flag", async () => {
  harness();
  blobUrls();
  const { calls } = recordFetch(image);

  await loadMedia(r2ObjectMedia("assets", "img/logo.png", true, "default"));

  assert.equal(calls[0]!.url, `${BACKEND}/connect/r2/object?bucket=assets&key=img%2Flogo.png&download=1`);
});

test("a slot revokes the previous blob URL when it is replaced or disposed", async () => {
  harness();
  const { revoked } = blobUrls();
  recordFetch(image);
  const states: MediaState[] = [];
  const slot = createMediaSlot((state) => states.push(state));

  slot.load(previewMedia("one"));
  await waitFor(() => states.at(-1)?.url === "blob:media/0");

  slot.load(previewMedia("two"));
  await waitFor(() => states.at(-1)?.url === "blob:media/1");
  assert.deepEqual(revoked, ["blob:media/0"], "the replaced screenshot is given back");

  slot.dispose();
  assert.deepEqual(revoked, ["blob:media/0", "blob:media/1"]);
});

test("a load that a newer one superseded never becomes the current URL", async () => {
  harness();
  const { revoked } = blobUrls();
  // A fetch that only answers when the test opens the gate, so the slot can be cleared while it is in flight.
  const gate: { open: (() => void) | null } = { open: null };
  globalThis.fetch = (async () => {
    await new Promise<void>((resolve) => {
      gate.open = resolve;
    });
    return image();
  }) as typeof fetch;
  const states: MediaState[] = [];
  const slot = createMediaSlot((state) => states.push(state));

  slot.load(previewMedia("slow"));
  await waitFor(() => gate.open !== null);
  slot.load(null);
  assert.equal(states.at(-1)?.loading, false, "clearing the slot goes idle at once");
  gate.open?.();
  await waitFor(() => revoked.length === 1);

  assert.deepEqual(revoked, ["blob:media/0"], "the late blob URL is released as soon as it arrives");
  assert.equal(states.at(-1)?.url, "", "and it never becomes the URL on screen");
});

test("a 409 worker_changed retries until the runtime's selection catches up", async () => {
  harness();
  blobUrls();
  let calls = 0;
  globalThis.fetch = (async () => {
    calls += 1;
    return calls < 3 ? Response.json({ error: "worker_changed" }, { status: 409 }) : image();
  }) as typeof fetch;
  const states: MediaState[] = [];
  const slot = createMediaSlot((state) => states.push(state), 0, 1);

  slot.load(previewMedia("", "shop"));
  await waitFor(() => states.at(-1)?.url === "blob:media/0");
  assert.equal(calls, 3);
  assert.equal(states.some((state) => state.status === 409), false, "the 409 is never drawn");
  slot.dispose();
});

test("a remembering slot keeps the last frame per path past dispose, and replaces it on reload", async () => {
  harness();
  forgetScreenshots();
  const { revoked } = blobUrls();
  recordFetch(image);
  const states: MediaState[] = [];
  const media = previewMedia("", "shop");
  const first = createMediaSlot((state) => states.push(state), 0, 1, true);

  first.load(media);
  await waitFor(() => states.at(-1)?.url === "blob:media/0");
  first.dispose();
  assert.deepEqual(revoked, [], "the frame outlives the hero that loaded it");
  assert.equal(rememberedScreenshot(media.path), "blob:media/0", "and is there to draw on the next visit");

  const second = createMediaSlot((state) => states.push(state), 0, 1, true);
  second.load(media);
  await waitFor(() => states.at(-1)?.url === "blob:media/1");
  assert.equal(rememberedScreenshot(media.path), "blob:media/1", "the fresh copy replaces it");
  assert.deepEqual(revoked, ["blob:media/0"], "and the old one is given back");
  second.dispose();

  setRuntimeSession(null);
  assert.equal(rememberedCount(), 0, "signing out forgets every frame");
  assert.deepEqual(revoked, ["blob:media/0", "blob:media/1"]);
});

test("a failed load is not remembered", async () => {
  harness();
  forgetScreenshots();
  blobUrls();
  recordFetch(() => Response.json({ error: "no_screenshot" }, { status: 404 }));
  const states: MediaState[] = [];
  const slot = createMediaSlot((state) => states.push(state), 0, 1, true);
  slot.load(previewMedia("", "empty"));
  await waitFor(() => states.at(-1)?.status === 404);
  assert.equal(rememberedScreenshot(previewMedia("", "empty").path), "");
  slot.dispose();
});

test("downloads fetch a blob and click a temporary download link", async () => {
  harness();
  const { revoked } = blobUrls();
  const { calls } = recordFetch(image);
  const { clicks, filenames } = fakeDocument();

  await downloadMedia(r2ObjectMedia("assets", "img/logo.png", true), "logo.png");

  assert.equal(calls[0]!.url, `${BACKEND}/connect/r2/object?bucket=assets&key=img%2Flogo.png&download=1`);
  assert.equal(new Headers(calls[0]!.init.headers).get("authorization"), "Bearer bearer-1");
  assert.deepEqual(clicks, ["blob:media/0"]);
  assert.deepEqual(filenames, ["logo.png"]);
  await waitFor(() => revoked.length === 1);
  assert.deepEqual(revoked, ["blob:media/0"], "the blob URL is given back after the click");
});

/** Loads finish across more than one task (`Response.blob()` is not a microtask), so poll instead of guessing. */
async function waitFor(check: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("timed out waiting for the media load");
}
