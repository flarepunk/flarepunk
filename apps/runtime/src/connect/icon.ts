import { sha256, sha256Bytes } from "../crypto.ts";
import type { Env } from "../env.ts";
import { primaryProductionUrl, publicHttps } from "./previews.ts";
import type { InfraDocument } from "./infra-cache.ts";

const MAX_HTML = 500_000;
const MAX_IMAGE = 500_000;
const FETCH_MS = 8000;
const ICON_TTL_SECONDS = 86_400;

const SKIP_HREF = /^(data|javascript|mailto|file):/i;
const LINK_TAG = /<link\b[^>]*>/gi;
const META_TAG = /<meta\b[^>]*>/gi;
const ATTR = /([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/gi;

export type SiteIcon = { bytes: ArrayBuffer; type: string };

type IconMetadata = { capturedAt: string; sha256: string; href: string; type: string };

/**
 * The site icon, cached in KV for a day per Worker: the dashboard asks once per card and the fetch reads the site's HTML
 * plus an image, so an uncached read would be the most expensive call in the dashboard.
 */
export async function loadSiteIcon(env: Env, scriptName: string, site: string): Promise<SiteIcon | null> {
  const key = `icon:${await sha256(scriptName)}`;
  const cached = await env.CACHE.getWithMetadata<IconMetadata>(key, "arrayBuffer");
  if (cached.value && cached.value.byteLength > 0) return { bytes: cached.value, type: cached.metadata?.type ?? "image/png" };
  const icon = await fetchSiteIcon(site);
  if (!icon) return null;
  const metadata: IconMetadata = {
    capturedAt: new Date().toISOString(),
    sha256: await sha256Bytes(icon.bytes),
    href: site,
    type: icon.type,
  };
  await env.CACHE.put(key, icon.bytes, { expirationTtl: ICON_TTL_SECONDS, metadata });
  return icon;
}

export function iconCandidates(html: string, pageUrl: string): string[] {
  const ranked: { href: string; score: number }[] = [];
  const seen = new Set<string>();

  function add(raw: string | undefined, score: number) {
    const href = resolveIconUrl(raw ?? "", pageUrl);
    if (!href || seen.has(href)) return;
    seen.add(href);
    ranked.push({ href, score });
  }

  LINK_TAG.lastIndex = 0;
  for (const tag of html.match(LINK_TAG) ?? []) {
    const attrs = tagAttrs(tag);
    const rels = (attrs.rel ?? "").toLowerCase().split(/\s+/).filter(Boolean);
    if (rels.length === 0) continue;
    const size = iconSize(attrs.sizes ?? "");
    const type = (attrs.type ?? "").toLowerCase();
    if (rels.some((rel) => rel === "apple-touch-icon" || rel === "apple-touch-icon-precomposed")) {
      add(attrs.href, 2000 + size);
    } else if (rels.includes("icon")) {
      let base = 800;
      if (type.includes("svg")) base = 1200;
      else if (type === "image/png" || type === "image/webp" || type.endsWith("/png") || type.endsWith("/webp")) base = 1000;
      else if (type.includes("icon")) base = 600;
      add(attrs.href, base + size);
    }
  }

  META_TAG.lastIndex = 0;
  for (const tag of html.match(META_TAG) ?? []) {
    const attrs = tagAttrs(tag);
    const key = (attrs.property || attrs.name || "").toLowerCase();
    if (key === "og:image" || key === "og:image:url") add(attrs.content, 100);
    else if (key === "twitter:image" || key === "twitter:image:src") add(attrs.content, 80);
  }

  ranked.sort((a, b) => b.score - a.score);
  const fallback = originFavicon(pageUrl);
  if (fallback && !seen.has(fallback)) ranked.push({ href: fallback, score: 0 });
  return ranked.map((item) => item.href);
}

export function pickIconHref(html: string, pageUrl: string): string | null {
  return iconCandidates(html, pageUrl)[0] ?? null;
}

export function resolveIconUrl(href: string, pageUrl: string): string | null {
  const raw = href.trim();
  if (!raw || SKIP_HREF.test(raw)) return null;
  try {
    return publicHttps(new URL(raw, pageUrl).toString());
  } catch {
    return null;
  }
}

export function productionSiteUrl(document: InfraDocument, scriptName: string): string | null {
  return primaryProductionUrl(document.urls, scriptName);
}

export async function fetchSiteIcon(pageHref: string): Promise<SiteIcon | null> {
  const page = publicHttps(pageHref);
  if (!page) return null;
  const html = await readHtml(page);
  if (!html) return null;
  const pageUrl = html.url;
  const candidates = html.body ? iconCandidates(html.body, pageUrl) : [];
  const fallback = originFavicon(pageUrl);
  if (fallback && !candidates.includes(fallback)) candidates.push(fallback);
  for (const href of candidates) {
    const icon = await readImage(href);
    if (icon) return icon;
  }
  return null;
}

async function readHtml(page: string): Promise<{ body: string; url: string } | null> {
  try {
    const response = await fetch(page, {
      redirect: "follow",
      signal: AbortSignal.timeout(FETCH_MS),
      headers: { accept: "text/html,application/xhtml+xml;q=0.9,*/*;q=0.1" },
    });
    if (response.status === 401 || response.status === 403) {
      await response.body?.cancel();
      return null;
    }
    const finalUrl = publicHttps(response.url) ?? page;
    const type = (response.headers.get("content-type") ?? "").toLowerCase();
    if (!type.includes("text/html") && !type.includes("application/xhtml")) {
      await response.body?.cancel();
      return { body: "", url: finalUrl };
    }
    const bytes = await response.arrayBuffer();
    const slice = bytes.byteLength > MAX_HTML ? bytes.slice(0, MAX_HTML) : bytes;
    return { body: new TextDecoder().decode(slice), url: finalUrl };
  } catch {
    return null;
  }
}

async function readImage(href: string): Promise<SiteIcon | null> {
  const url = publicHttps(href);
  if (!url) return null;
  try {
    const response = await fetch(url, { redirect: "follow", signal: AbortSignal.timeout(FETCH_MS) });
    if (!response.ok) {
      await response.body?.cancel();
      return null;
    }
    if (!publicHttps(response.url)) {
      await response.body?.cancel();
      return null;
    }
    const type = imageType(response.headers.get("content-type") ?? "");
    if (!type) {
      await response.body?.cancel();
      return null;
    }
    const bytes = await response.arrayBuffer();
    if (bytes.byteLength === 0 || bytes.byteLength > MAX_IMAGE) return null;
    return { bytes, type };
  } catch {
    return null;
  }
}

function originFavicon(pageUrl: string): string | null {
  try {
    return publicHttps(new URL("/favicon.ico", pageUrl).toString());
  } catch {
    return null;
  }
}

function imageType(value: string): string | null {
  const type = value.split(";")[0]?.trim().toLowerCase() ?? "";
  if (type === "image/svg+xml" || type === "image/x-icon" || type === "image/vnd.microsoft.icon") return type;
  if (type.startsWith("image/")) return type;
  return null;
}

function iconSize(sizes: string): number {
  const raw = sizes.trim();
  if (!raw) return 0;
  if (raw.toLowerCase() === "any") return 512;
  let max = 0;
  for (const part of raw.split(/\s+/)) {
    const match = /^(\d+)x(\d+)$/i.exec(part);
    if (!match) continue;
    max = Math.max(max, Math.min(Number(match[1]), Number(match[2])));
  }
  return max;
}

function tagAttrs(tag: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  ATTR.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = ATTR.exec(tag))) {
    const name = match[1]?.toLowerCase();
    if (!name || name === "link" || name === "meta") continue;
    attrs[name] = match[2] ?? match[3] ?? match[4] ?? "";
  }
  return attrs;
}
