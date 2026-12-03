export const themes = ["flarepunk"] as const;
export type ThemeId = (typeof themes)[number];
export type ColorMode = "light" | "dark";

export function applyAppearance(theme: ThemeId, mode: ColorMode): void {
  document.documentElement.dataset.theme = theme;
  document.documentElement.dataset.mode = mode;
}

export function readMode(): ColorMode {
  if (document.documentElement.dataset.mode === "light") return "light";
  if (document.documentElement.dataset.mode === "dark") return "dark";
  return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}
