import {
  ChartLineIcon,
  CodeIcon,
  DatabaseIcon,
  GearIcon,
  HardDrivesIcon,
  PulseIcon,
  SparkleIcon,
  SquaresFourIcon,
  type Icon,
} from "@phosphor-icons/react";

export const nav = [
  { href: "/", label: "Dashboard", icon: SquaresFourIcon },
  { href: "/code", label: "Code", icon: CodeIcon },
  { href: "/databases", label: "Databases", icon: DatabaseIcon },
  { href: "/storage", label: "Storage", icon: HardDrivesIcon },
  { href: "/ai", label: "AI", icon: SparkleIcon },
  { href: "/activity", label: "Activity", icon: PulseIcon },
  { href: "/logs", label: "Monitoring", icon: ChartLineIcon },
  { href: "/settings", label: "Settings", icon: GearIcon },
] as const satisfies readonly { href: string; label: string; icon: Icon }[];

const titles: Record<string, string> = {
  "/new": "New project",
  "/queues": "Queues",
  "/organization": "Organization",
};

export function titleFor(path: string): string {
  if (path === "/databases" || path.startsWith("/databases/")) return "Databases";
  if (path === "/storage" || path.startsWith("/storage/")) return "Storage";
  if (path === "/ai" || path.startsWith("/ai/")) return "AI";
  if (path === "/connect") return "Connect Cloudflare";
  return nav.find((item) => item.href === path)?.label ?? titles[path] ?? "Not found";
}

export function storageBucket(path: string): string | null {
  const prefix = "/storage/r2/";
  if (!path.startsWith(prefix)) return null;
  try {
    const name = decodeURIComponent(path.slice(prefix.length)).replace(/\/$/, "");
    if (!name || name.includes("/")) return null;
    return name;
  } catch {
    return null;
  }
}
