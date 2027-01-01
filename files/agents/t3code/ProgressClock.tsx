import { createContext, useState, type ReactNode } from "react";
import { toServerClock } from "@t3tools/client-runtime/clock";
import { activityStart, progressClock } from "@t3tools/client-runtime/progress";
import type { EnvironmentId, RunId } from "@t3tools/contracts/baseSchemas";
import type { ThreadStructure } from "@t3tools/client-runtime/state/models";

export const ProgressClock = createContext<{
  environmentId: EnvironmentId;
  startedAt: string;
} | null>(null);

export function ProgressClockProvider(props: {
  children: ReactNode;
  environmentId: EnvironmentId;
  runId: RunId | null;
  projection: ThreadStructure | null;
  since: string | null;
}) {
  const event = activityStart(props.projection?.visibleTurnItems ?? [], props.runId, props.since);
  const [saved, setSaved] = useState<ReturnType<typeof progressClock>>(null);
  const clock = progressClock(saved, event, toServerClock(props.environmentId, Date.now()));
  if (clock !== saved) setSaved(clock);
  const startedAt = clock ? new Date(clock.start).toISOString() : props.since;
  return (
    <ProgressClock value={startedAt ? { environmentId: props.environmentId, startedAt } : null}>
      {props.children}
    </ProgressClock>
  );
}
