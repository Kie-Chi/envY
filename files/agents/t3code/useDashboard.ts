import { useRef, useState } from "react";
import * as Equal from "effect/Equal";
import { AuthFilesystemReadScope, AuthOrchestrationReadScope, AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import { type BoardCard, type BoardSource, type DashboardChange, type DashboardResult } from "@t3tools/contracts/projectDashboard";
import { type EnvironmentId, type ProjectId } from "@t3tools/contracts/baseSchemas";
import { type ScopedThreadRef } from "@t3tools/contracts/environment";
import { useServerConfigs, useThreadShell } from "./state/entities";
import { useEnvironmentScope } from "./state/session";
import { serverEnvironment } from "./state/server";
import { useAtomCommand } from "./state/use-atom-command";
import { useEnvironmentQuery } from "./state/query";

export type { BoardCard, BoardContent, BoardSource } from "@t3tools/contracts/projectDashboard";
export type BoardProject = { readonly environmentId: EnvironmentId; readonly projectId: ProjectId };
type Action = DashboardChange["action"];
const empty: readonly BoardCard[] = [];

export function useDashboardAccess(environmentId: EnvironmentId | null) {
  const configs = useServerConfigs();
  const read = useEnvironmentScope(environmentId, AuthOrchestrationReadScope);
  const write = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const files = useEnvironmentScope(environmentId, AuthFilesystemReadScope);
  return (
    !!environmentId &&
    configs.get(environmentId)?.environment.capabilities.projectDashboard === true &&
    read &&
    write &&
    files
  );
}

function add(title: string, source: BoardSource): Action {
  return { _tag: "add", title: title.trim().slice(0, 120).trim(), source };
}

// Pinning from the timeline must not subscribe each preview to the full project board.
export function usePinDashboard(ref: ScopedThreadRef | null) {
  const access = useDashboardAccess(ref?.environmentId ?? null);
  const shell = useThreadShell(access ? ref : null);
  const change = useAtomCommand(serverEnvironment.changeDashboard, { reportFailure: false });
  const pending = useRef(false);
  if (!access || !shell) return null;
  return async (title: string, source: BoardSource) => {
    if (pending.current) return false;
    pending.current = true;
    const result = await change({
      environmentId: shell.environmentId,
      input: { projectId: shell.projectId, action: add(title, source) },
    })
      .catch(() => null)
      .finally(() => {
        pending.current = false;
      });
    return result?._tag === "Success" && result.value === "ok";
  };
}

export function useDashboard({ environmentId, projectId }: BoardProject) {
  const access = useDashboardAccess(environmentId);
  const query = useEnvironmentQuery(
    access ? serverEnvironment.subscribeDashboard({ environmentId, input: { projectId } }) : null,
  );
  const change = useAtomCommand(serverEnvironment.changeDashboard, { reportFailure: false });
  const pending = useRef(false);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<Exclude<DashboardResult, "ok"> | null>(null);
  const snapshot = access && query.isSuccess ? query.data : null;
  const version = snapshot?.version ?? 0;
  const loading = access && !query.error && !query.isSuccess;
  const error = !loading && !snapshot ? ("unavailable" as const) : failure;
  async function submit(action: Action) {
    if (!snapshot || pending.current) return false;
    pending.current = true;
    const background = action._tag === "syncFiles";
    if (!background) {
      setBusy(true);
      setFailure(null);
    }
    const result = await change({ environmentId, input: { projectId, action } })
      .catch(() => null)
      .finally(() => {
        pending.current = false;
        if (!background) setBusy(false);
      });
    const status = result?._tag === "Success" ? result.value : "unavailable";
    if (status === "ok") return true;
    if (!background || status !== "conflict") setFailure(status);
    if (status === "conflict") query.refresh();
    return false;
  }
  return {
    cards: snapshot?.cards ?? empty,
    loading,
    busy,
    error,
    add: (title: string, source: BoardSource) => submit(add(title, source)),
    replace: async (original: BoardCard, title: string, source: BoardSource) => {
      // Data refreshes can advance the version while a form is open. Protect edits to the source itself.
      const current = snapshot?.cards.find((card) => card.id === original.id);
      if (
        !current ||
        current.title !== original.title ||
        !Equal.equals(current.source, original.source)
      ) {
        setFailure("conflict");
        return false;
      }
      return submit({ _tag: "replace", version, id: original.id, title: title.trim(), source });
    },
    syncFiles: () => submit({ _tag: "syncFiles" }),
    remove: (id: string) => submit({ _tag: "remove", version, id }),
    move: (id: string, to: number) => submit({ _tag: "move", version, id, to }),
    resize: (id: string, width: BoardCard["width"], height: BoardCard["height"]) =>
      submit({ _tag: "resize", version, id, width, height }),
    refresh: async (id?: string) => {
      if (!snapshot) {
        if (access) query.refresh();
        return false;
      }
      return submit({ _tag: "refresh", ...(id === undefined ? {} : { id }) });
    },
  };
}
