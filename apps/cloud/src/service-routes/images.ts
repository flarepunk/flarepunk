import { cfStatus } from "../cf.ts";
import { accountJson } from "../cf-account.ts";
import type { Env } from "../env.ts";
import { dataError, openBound } from "./helpers.ts";

const ID = /^[A-Za-z0-9_-]+$/;
const VARIANT_CAP = 100;
const UPLOAD_LIMIT_BYTES = 10 * 1024 * 1024;

export type ImagesAccess = "public" | "signed";

export type ImagesVariant = {
  id: string;
  width: number | null;
  height: number | null;
  fit: string | null;
  access: ImagesAccess;
};

export type ImagesKey = {
  name: string;
};

export type ImagesHealth = {
  name: string;
  id: string;
  accountHash: string | null;
  stored: number | null;
  storedAllowed: number | null;
  variantCount: number | null;
  variantCap: number;
  uploadLimitBytes: number;
  flexibleVariants: boolean | null;
  variants: ImagesVariant[] | null;
  keys: ImagesKey[] | null;
};

export function imagesBindingId(value: unknown): string | null {
  if (typeof value !== "string" || !ID.test(value) || value.includes("/") || value.includes("?")) return null;
  return value;
}

export function hashFromDeliveryUrl(value: unknown): string | null {
  if (typeof value !== "string" || !value) return null;
  try {
    const url = new URL(value);
    if (url.hostname.toLowerCase() !== "imagedelivery.net") return null;
    const hash = url.pathname.split("/").filter(Boolean)[0] ?? "";
    return hash || null;
  } catch {
    return null;
  }
}

export function accountHashOf(value: unknown): string | null {
  if (!value || typeof value !== "object") return null;
  const row = value as Record<string, unknown>;
  for (const key of ["encrypted_id", "hash", "account_hash", "images_account_hash"]) {
    if (typeof row[key] === "string" && row[key]) return row[key];
  }
  return null;
}

export function variantAccess(neverRequireSignedURLs: unknown): ImagesAccess {
  return neverRequireSignedURLs === true ? "public" : "signed";
}

export function parseVariants(value: unknown): ImagesVariant[] {
  const root =
    value && typeof value === "object" && "variants" in value && (value as { variants?: unknown }).variants != null
      ? (value as { variants: unknown }).variants
      : value;
  if (!root || typeof root !== "object" || Array.isArray(root)) return [];
  const rows: ImagesVariant[] = [];
  for (const [key, item] of Object.entries(root as Record<string, unknown>)) {
    const row = item && typeof item === "object" ? (item as Record<string, unknown>) : {};
    const options = row.options && typeof row.options === "object" ? (row.options as Record<string, unknown>) : {};
    const id = typeof row.id === "string" && row.id ? row.id : key;
    if (!id) continue;
    rows.push({
      id,
      width: finiteOrNull(options.width),
      height: finiteOrNull(options.height),
      fit: typeof options.fit === "string" && options.fit ? options.fit : null,
      access: variantAccess(row.neverRequireSignedURLs),
    });
  }
  return rows;
}

export function parseKeys(value: unknown): ImagesKey[] {
  const list = Array.isArray(value)
    ? value
    : value && typeof value === "object" && Array.isArray((value as { keys?: unknown }).keys)
      ? (value as { keys: unknown[] }).keys
      : [];
  const rows: ImagesKey[] = [];
  for (const item of list) {
    const name = item && typeof item === "object" && typeof (item as { name?: unknown }).name === "string" ? (item as { name: string }).name.trim() : "";
    if (!name) continue;
    rows.push({ name });
  }
  return rows;
}

export function flexibleFlag(value: unknown): boolean | null {
  if (value === true || value === false) return value;
  if (!value || typeof value !== "object") return null;
  const row = value as Record<string, unknown>;
  if (row.flexible_variants === true || row.flexible_variants === false) return row.flexible_variants;
  if (row.flexibleVariants === true || row.flexibleVariants === false) return row.flexibleVariants;
  return null;
}

export async function route(request: Request, env: Env, body: Record<string, unknown>): Promise<Response> {
  const action = typeof body.action === "string" ? body.action : request.method === "GET" ? "health" : "";
  const id = imagesBindingId(body.id) ?? imagesBindingId(new URL(request.url).searchParams.get("id"));
  if (!action || !id) return Response.json({ error: "invalid_input" }, { status: 400 });
  const open = await openBound(request, env, "images", id);
  if (open instanceof Response) return open;
  try {
    if (action === "health") return Response.json(await readHealth(open.token, open.accountId, open.resource));
    if (action === "flexible_variants") {
      const enabled = body.enabled === true ? true : body.enabled === false ? false : null;
      if (enabled == null) return Response.json({ error: "invalid_input" }, { status: 400 });
      const result = await accountJson<Record<string, unknown>>(
        open.token,
        "PATCH",
        `/accounts/${open.accountId}/images/v1/config`,
        { flexible_variants: enabled },
        "images_write_unauthorized",
      );
      return Response.json({ flexibleVariants: flexibleFlag(result) ?? enabled });
    }
    return Response.json({ error: "invalid_input" }, { status: 400 });
  } catch (error) {
    return dataError(error, action === "health" ? "images_unauthorized" : "images_write_unauthorized");
  }
}

async function readHealth(token: string, accountId: string, resource: { id: string; name: string }): Promise<ImagesHealth> {
  const base = `/accounts/${accountId}`;
  const [variantsBody, statsBody, keysBody, configBody, accountBody, listed] = await Promise.all([
    imagesGet<unknown>(token, `${base}/images/v1/variants`, true),
    imagesGet<{ count?: { allowed?: number; current?: number } }>(token, `${base}/images/v1/stats`, true),
    imagesGet<{ keys?: unknown[] }>(token, `${base}/images/v1/keys`),
    imagesGet<Record<string, unknown>>(token, `${base}/images/v1/config`),
    imagesGet<Record<string, unknown>>(token, `${base}/images/v1/account`),
    imagesGet<{ images?: { variants?: string[] }[] }>(token, `${base}/images/v1?per_page=10`),
  ]);
  const variants = variantsBody == null ? null : parseVariants(variantsBody);
  const keys = keysBody == null ? null : parseKeys(keysBody);
  const accountHash =
    accountHashOf(accountBody) ??
    accountHashOf(configBody) ??
    hashFromListed(listed?.images) ??
    null;
  return {
    name: resource.name,
    id: resource.id,
    accountHash,
    stored: finiteOrNull(statsBody?.count?.current),
    storedAllowed: finiteOrNull(statsBody?.count?.allowed),
    variantCount: variants == null ? null : variants.length,
    variantCap: VARIANT_CAP,
    uploadLimitBytes: UPLOAD_LIMIT_BYTES,
    flexibleVariants: flexibleFlag(configBody),
    variants,
    keys,
  };
}

async function imagesGet<T>(token: string, path: string, required = false): Promise<T | null> {
  const response = await cfStatus<{ success?: boolean; result?: T }>(token, "GET", path);
  if ((response.status === 401 || response.status === 403) && required) throw new Error("images_unauthorized");
  if (response.status !== 200 || response.body?.success === false) return null;
  return response.body?.result ?? null;
}

function hashFromListed(images: { variants?: string[] }[] | undefined): string | null {
  if (!Array.isArray(images)) return null;
  for (const image of images) {
    for (const url of image.variants ?? []) {
      const hash = hashFromDeliveryUrl(url);
      if (hash) return hash;
    }
  }
  return null;
}

function finiteOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}
