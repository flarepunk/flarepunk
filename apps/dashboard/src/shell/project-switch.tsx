import { Button } from "@cloudflare/kumo/components/button";
import { Combobox } from "@cloudflare/kumo/components/combobox";
import { Separator } from "@cloudflare/kumo/primitives/separator";
import { CaretUpDownIcon, PlusIcon } from "@phosphor-icons/react";
import type { MediaRequest } from "../authorized-media.ts";
import { Mark } from "./mark.tsx";

/** Show stored ids like `my-cool_app` as `My Cool App`. */
export function friendlyName(name: string): string {
  return name
    .replace(/[-_]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase()
    .replace(/\S+/g, (word) => word[0]!.toUpperCase() + word.slice(1));
}

export type ProjectOption = { id: string; name: string; workers: string[]; icon?: MediaRequest };

export function projectMeta(project: ProjectOption | null): string {
  if (!project) return "Select a project";
  const n = project.workers.length;
  if (n === 0) return "No workers";
  if (n === 1) return "1 worker";
  return `${n} workers`;
}

/** Animated status line shown under the project name until the project has loaded. */
function LoadingLine() {
  return (
    <span className="fp-status-checking truncate text-[12px] font-normal leading-4" role="status">
      Loading project…
    </span>
  );
}

export function ProjectSwitch({
  projects,
  project,
  loading = false,
  switching = false,
  open,
  onOpenChange,
  onProject,
  onCreate,
  onIcon,
}: {
  projects: ProjectOption[];
  project: ProjectOption | null;
  // The saved project is still being restored; show a placeholder, not a guess.
  loading?: boolean;
  // A different project was picked and its Worker is still loading.
  switching?: boolean;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onProject: (id: string) => void;
  onCreate: () => void;
  onIcon?: (id: string) => void;
}) {
  return (
    <Combobox
      items={projects}
      value={project}
      open={open}
      onOpenChange={onOpenChange}
      itemToStringLabel={(item) => `${item.name} ${friendlyName(item.name)}`}
      isItemEqualToValue={(item, selected) => item.id === selected.id}
      onValueChange={(next) => {
        if (next) onProject(next.id);
      }}
    >
      <Combobox.Trigger
        aria-label="Project"
        aria-busy={switching || undefined}
        className={`flex h-11 w-full min-w-0 max-w-full items-center gap-2.5 bg-hyper-base py-1.5 pr-3 pl-2 text-left outline outline-1 -outline-offset-[0.5px] ${open ? "outline-hyper-ring" : "outline-hyper-ring"}`}
      >
        {loading ? (
          <>
            <span className="fp-skeleton size-[30px] shrink-0 !rounded-[6px]" aria-hidden />
            <span className="flex min-w-0 flex-1 flex-col gap-1">
              <span className="fp-skeleton h-3.5 w-28" aria-hidden />
              <LoadingLine />
            </span>
          </>
        ) : (
          <>
            <Mark name={project?.name} icon={project?.icon} onReady={project && onIcon ? () => onIcon(project.id) : undefined} />
            <span className="flex min-w-0 flex-1 flex-col gap-0.5">
              <span className="truncate text-[14px] font-medium leading-[18px] text-hyper-ink" title={project?.name ? friendlyName(project.name) : undefined}>
                {project?.name ? friendlyName(project.name) : "Select project"}
              </span>
              {switching ? (
                <LoadingLine />
              ) : (
                <span className="truncate text-[12px] font-normal leading-4 text-hyper-subtle">{projectMeta(project)}</span>
              )}
            </span>
          </>
        )}
        <CaretUpDownIcon size={14} className="shrink-0 text-hyper-subtle" />
      </Combobox.Trigger>
      <Combobox.Content className="z-50 w-[232px]">
        <Combobox.Input placeholder="Find project…" aria-label="Find project" />
        <Combobox.Group items={projects}>
          <Combobox.GroupLabel>Projects</Combobox.GroupLabel>
          <Combobox.Empty>No projects</Combobox.Empty>
          <Combobox.List>
            {(item: ProjectOption) => {
              const label = friendlyName(item.name);
              return (
                <Combobox.Item key={item.id} value={item} className="grid-cols-[minmax(0,1fr)_16px]">
                  <span className="flex min-w-0 items-center gap-2">
                    <Mark name={item.name} icon={item.icon} />
                    <span className="min-w-0 truncate text-hyper-ink" title={label}>
                      {label}
                    </span>
                  </span>
                </Combobox.Item>
              );
            }}
          </Combobox.List>
        </Combobox.Group>
        <Separator className="my-1 h-px bg-hyper-line" />
        <Button
          variant="ghost"
          className="w-full justify-start"
          icon={<PlusIcon />}
          onClick={() => {
            onOpenChange(false);
            onCreate();
          }}
        >
          Create new project
        </Button>
      </Combobox.Content>
    </Combobox>
  );
}
