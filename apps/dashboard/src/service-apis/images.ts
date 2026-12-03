import { cloudPost, origin } from "./transport.ts";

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

export async function connectImagesHealth(cloudOrigin: string, id: string, signal?: AbortSignal): Promise<ImagesHealth> {
  const response = await fetch(`${origin(cloudOrigin)}/cloud/v1/connect/services/images`, {
    method: "POST",
    credentials: "include",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ action: "health", id }),
    signal,
  });
  const data = (await response.json().catch(() => ({}))) as ImagesHealth & { error?: string };
  if (!response.ok) throw new Error(data.error || "request_failed");
  return data;
}

export function connectImagesFlexible(cloudOrigin: string, id: string, enabled: boolean): Promise<{ flexibleVariants: boolean }> {
  return cloudPost(cloudOrigin, "/cloud/v1/connect/services/images", { action: "flexible_variants", id, enabled });
}
