import { ChatCenteredTextIcon } from "@phosphor-icons/react";
import { useEffect, useState, type ReactNode } from "react";
import type { OrgSummary } from "../connect-api.ts";
import type { CanvasSelection, JumpItem } from "../screens/overview/selection.ts";
import { VersionBanner } from "../live/version-banner.tsx";
import { UpdateBanner } from "../live/update-banner.tsx";
import { UpdateModal } from "../live/update-modal.tsx";
import { CrumbProvider, useCrumb } from "./crumb.tsx";
import { AppLink } from "./link.tsx";
import { storageBucket, titleFor } from "./nav.ts";
import { OrgSwitch } from "./org-switch.tsx";
import { ProjectSwitch, type ProjectOption } from "./project-switch.tsx";
import { ServiceJump } from "./service-jump.tsx";
import { accountFrom, UserMenu } from "./user-menu.tsx";

export function Shell({
  path,
  projects,
  project,
  projectLoading = false,
  projectSwitching = false,
  members,
  userName,
  accountId,
  services,
  orgs,
  onOrg,
  onOrganization,
  onProject,
  onCreate,
  onIcon,
  onSupport,
  onFeedback,
  onLogout,
  onJump,
  repoUrl,
  children,
}: {
  path: string;
  projects: ProjectOption[];
  project: ProjectOption | null;
  projectLoading?: boolean;
  projectSwitching?: boolean;
  members: { subject: string; role: string }[];
  userName?: string;
  /** The signed-in Cloudflare account's id, shown short in the menu's detail line. */
  accountId?: string;
  services: JumpItem[];
  orgs: OrgSummary[];
  /** Absent when the installation has no orgs to switch between. */
  onOrg?: (orgId: string) => void;
  onOrganization: () => void;
  onProject: (id: string) => void;
  onCreate: () => void;
  onIcon?: (id: string) => void;
  onSupport: () => void;
  onFeedback: () => void;
  onLogout: () => void;
  onJump: (selection: CanvasSelection) => void;
  repoUrl?: string;
  children: ReactNode;
}) {
  const [menu, setMenu] = useState<null | "project" | "account" | "search" | "org">(null);

  useEffect(() => {
    setMenu(null);
  }, [path]);

  useEffect(() => {
    if (!menu) return;
    function onKey(event: KeyboardEvent) {
      if (event.key === "Escape") setMenu(null);
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [menu]);

  function toggle(id: "project" | "account" | "search" | "org") {
    return (open: boolean) => {
      setMenu((current) => (open ? id : current === id ? null : current));
    };
  }

  const sheet = path.startsWith("/databases/") && path.length > "/databases/".length;
  const home = path === "/";
  const fill = sheet || home;

  return (
    <CrumbProvider>
      <div className={`flex flex-col bg-hyper-canvas text-hyper-ink ${fill ? "h-svh overflow-hidden" : "min-h-svh"}`}>
        <VersionBanner />
        <UpdateBanner />
        <header className="relative z-20 flex h-16 shrink-0 items-center justify-between gap-4 border-b border-hyper-line px-5">
          <div className="flex min-w-0 items-center gap-4">
            <div className="w-[248px] shrink-0">
              <ProjectSwitch
                projects={projects}
                project={project}
                loading={projectLoading}
                switching={projectSwitching}
                open={menu === "project"}
                onOpenChange={toggle("project")}
                onProject={onProject}
                onIcon={onIcon}
                onCreate={() => {
                  setMenu(null);
                  onCreate();
                }}
              />
            </div>
            {home ? null : <RecordCrumbs path={path} sheet={sheet} />}
          </div>
          <div className="flex shrink-0 items-center gap-2 sm:gap-3">
            <button
              type="button"
              className="fp-btn fp-btn-secondary h-[34px] gap-1.5 px-2.5 text-[13px] font-medium max-md:w-[34px] max-md:px-0"
              aria-label="Send feedback"
              title="Send feedback"
              onClick={() => {
                setMenu(null);
                onFeedback();
              }}
            >
              <ChatCenteredTextIcon size={14} className="text-hyper-primary" aria-hidden />
              <span className="max-md:hidden">Feedback</span>
            </button>
            <ServiceJump items={services} open={menu === "search"} onOpenChange={toggle("search")} onJump={onJump} />
            <OrgSwitch
              orgs={orgs}
              open={menu === "org"}
              onOpenChange={toggle("org")}
              onSwitch={(id) => {
                setMenu(null);
                onOrg?.(id);
              }}
            />
            <UserMenu
              account={accountFrom(members, userName, accountId)}
              repoUrl={repoUrl}
              open={menu === "account"}
              onOpenChange={toggle("account")}
              onOrganization={() => {
                setMenu(null);
                onOrganization();
              }}
              onSupport={() => {
                setMenu(null);
                onSupport();
              }}
              onLogout={() => {
                setMenu(null);
                onLogout();
              }}
            />
          </div>
        </header>
        <div
          className={
            fill
              ? "fp-main flex h-full min-h-0 flex-1 flex-col overflow-hidden"
              : "fp-main flex flex-1 flex-col gap-6 p-8"
          }
        >
          {children}
        </div>
        {menu && menu !== "search" ? <MenuScrim onClose={() => setMenu(null)} /> : null}
        <UpdateModal onSupport={onSupport} />
      </div>
    </CrumbProvider>
  );
}

function RecordCrumbs({ path, sheet }: { path: string; sheet: boolean }) {
  const record = useCrumb();
  const bucket = storageBucket(path);
  const current = sheet && record ? record : bucket ? bucket : titleFor(path);
  const trail: { href: string; label: string }[] = [];
  if (sheet && record) trail.push({ href: "/databases", label: "Databases" });
  else if (bucket) trail.push({ href: "/storage", label: "Storage" });

  return (
    <nav aria-label="Breadcrumb" className="flex min-w-0 items-center gap-1.5 text-[14px] leading-none">
      {trail.map((part) => (
        <span key={part.href} className="flex min-w-0 items-center gap-1.5">
          <AppLink href={part.href} className="truncate text-hyper-subtle no-underline hover:text-hyper-ink">
            {part.label}
          </AppLink>
          <span className="text-hyper-muted">/</span>
        </span>
      ))}
      <span className="truncate font-medium text-hyper-ink">{current}</span>
    </nav>
  );
}

function MenuScrim({ onClose }: { onClose: () => void }) {
  return (
    <button type="button" aria-label="Close menu" className="fp-scrim" onClick={onClose} />
  );
}
