import { Badge } from "@cloudflare/kumo/components/badge";
import { Tooltip } from "@cloudflare/kumo/components/tooltip";
import { useLive } from "./live-context.tsx";
import { presenceDoneSummary, presenceLines, presenceSummary } from "./presence-chip-lines.ts";

/** Shows who is writing right now, then "done" for a few seconds. Labels are React text only. */
export function PresenceChip() {
  const { presenceDisplay, chip, projects, motion } = useLive();
  if (chip === "hidden") return null;
  const working = chip === "working";
  const shown = working ? presenceDisplay.filter((call) => call.endedAt === null) : presenceDisplay;
  const lines = presenceLines(shown, projects.projects);
  const summary = working ? presenceSummary(shown.length) : presenceDoneSummary(shown.length);
  return (
    <Tooltip
      content={
        <span className="block max-w-80 text-left">
          {lines.map((line, index) => (
            <span key={`${shown[index]?.call_id ?? index}`} className="block">
              {line}
            </span>
          ))}
        </span>
      }
      render={<span className={`inline-flex ${chip === "leaving" ? motion.chipOut : motion.chipIn}`} />}
    >
      <Badge variant="secondary" aria-label={summary}>
        <span className={`${working ? motion.dot : "fp-presence-dot"} mr-1.5 inline-block size-2 rounded-full`} aria-hidden />
        {summary}
      </Badge>
    </Tooltip>
  );
}
