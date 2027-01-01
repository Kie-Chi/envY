import { RegistryContext } from "@effect/atom-react";
import { completionVisit } from "@t3tools/client-runtime/progress";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useContext } from "react";
import { environmentThreadShells, threadEnvironment } from "./state/threads";

// Only call from direct user actions. Restoring a route, regaining focus and
// streaming into a visible pane must not silence a phone notification.
export function useAcknowledgeCompletion() {
  const registry = useContext(RegistryContext);
  return (ref: ScopedThreadRef) => {
    const thread = registry.get(environmentThreadShells.threadShellAtom(ref));
    const visit = thread && completionVisit(thread);
    if (visit) void runAtomCommand(registry, threadEnvironment.visit, visit, { reportFailure: false });
  };
}
