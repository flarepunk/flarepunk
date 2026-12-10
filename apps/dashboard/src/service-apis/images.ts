import { connectPost } from "./transport.ts";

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

export function connectImagesHealth(id: string, signal?: AbortSignal): Promise<ImagesHealth> {
  return connectPost<ImagesHealth>("/connect/services/images", { action: "health", id }, signal);
}

export function connectImagesFlexible(id: string, enabled: boolean): Promise<{ flexibleVariants: boolean }> {
  return connectPost("/connect/services/images", { action: "flexible_variants", id, enabled });
}
