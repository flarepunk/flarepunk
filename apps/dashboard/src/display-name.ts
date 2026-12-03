export const DISPLAY_NAME_MAX = 32;

export function clampDisplayName(value: string): string {
  return value.replace(/[^A-Za-z0-9]/g, "").slice(0, DISPLAY_NAME_MAX);
}

export function isDisplayName(value: string): boolean {
  return /^[A-Za-z0-9]{1,32}$/.test(value);
}
