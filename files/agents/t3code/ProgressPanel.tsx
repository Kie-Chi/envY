import {
  Fragment,
  type ReactNode,
  createContext,
  useEffect,
  useContext,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import {
  AuthFilesystemReadScope,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthSettingsWriteScope,
  defaultProgressPreferences,
  type EnvironmentId,
  type MessageId,
  type ProgressLocation,
  type ProgressPreferences,
  type ProgressRequest,
  type ProgressResponse,
  type ProgressTransfer,
  type RunId,
  type ScopedThreadRef,
  type ThreadId,
} from "@t3tools/contracts";
import { activityCommandLabel } from "@t3tools/client-runtime/work-log/turn-activity";
import { toServerClock } from "@t3tools/client-runtime/clock";
import { replaceComposerContextReferences } from "@t3tools/shared/composerContextReferences";
import {
  catchUpPage,
  needsInput,
  catchUpSummary,
  duration,
  elapsed,
  report,
  reportRuns,
  receiveTransfer,
  appendHandoff,
  createDraftSync,
  type DraftSource,
  type DraftStatus,
  type DraftChoice,
  resultVisit,
  inProgress,
  sessionDuration,
  type ReportHistory,
  silentTurn,
  watchesTurn,
  threadLabel,
} from "@t3tools/client-runtime/progress";
import type { EnvironmentThreadShell, ThreadStructure } from "@t3tools/client-runtime/state/models";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  deriveTurnRepositoryChanges,
  repositoryFilePath,
  turnChanges,
} from "@t3tools/client-runtime/state/thread-repositories";
import type { ChangeProps, Status } from "./ProgressTypes";
import { useServerConfigs } from "./state/entities";
import { serverEnvironment } from "./state/server";
import { useEnvironmentScope } from "./state/session";
import { turnItemOutputText, turnItemDetailRevision } from "@t3tools/client-runtime/work-log/item-detail";
import { orchestrationEnvironment } from "./state/orchestration";
import { useEnvironmentQuery } from "./state/query";
import { RegistryContext } from "@effect/atom-react";
import { environmentThreadDetails, threadEnvironment } from "./state/threads";
import { useAtomCommand } from "./state/use-atom-command";
import {
  Action,
  Block,
  Line,
  Label,
  Panel,
  Menu,
  Output,
  Metric,
  ChangeRow,
  CommandDetail,
  Options,
  Toggle,
  Shelf,
  Result,
  device,
  jump,
  useGT,
  useViewing,
  useTick,
  notify,
} from "./ProgressUI";

function useAccess(environmentId: EnvironmentId | null) {
  const configs = useServerConfigs();
  const read = useEnvironmentScope(environmentId, AuthOrchestrationReadScope);
  const write = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const operate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const files = useEnvironmentScope(environmentId, AuthFilesystemReadScope);
  const config = environmentId ? configs.get(environmentId) : null;
  const supported = config?.environment.capabilities.progressExchange === true;
  return {
    supported,
    settings: supported && write,
    shared: config?.environment.capabilities.sharedDrafts === true,
    attachments: config?.environment.capabilities.draftAttachments === true,
    handoffFiles: config?.environment.capabilities.handoffAttachments === true,
    auto:
      config?.environment.capabilities.sharedDrafts === true &&
      config.settings.autoSyncDraft === true,
    transfer: supported && read && write && operate && files,
    preferences: config?.settings.progressPreferences ?? defaultProgressPreferences,
  };
}

export function useSendProgress(ref: ScopedThreadRef | null) {
  const gt = useGT();
  const access = useAccess(ref?.environmentId ?? null);
  const exchange = useAtomCommand(serverEnvironment.progressExchange, { reportFailure: false });
  const sending = useRef(false);
  return !ref || !access.transfer
    ? null
    : async (transfer: ProgressTransfer) => {
        if (sending.current) return;
        sending.current = true;
        const result = await exchange({
          environmentId: ref.environmentId,
          input: {
            device,
            threadId: ref.threadId,
            action: { _tag: "send", transfer, automatic: false },
          },
        }).finally(() => { sending.current = false; });
        if (result._tag === "Success" && result.value.full) {
          notify(gt`Handoff full (8/8). Open or dismiss an item on the receiving device.`);
          return;
        }
        notify(result._tag === "Success" && result.value.accepted ? gt`Sent` : gt`Could not send`);
      };
}

type ProgressProps = {
  thread: EnvironmentThreadShell;
  projection: ThreadStructure;
  connected: boolean;
  history: ReportHistory | undefined;
  position: () => MessageId | null | undefined;
  getDraft: () => string | null;
  setDraft: (text: string) => void;
  location?: ProgressLocation | null;
  openFile: (location: ProgressLocation) => void;
  openDiff: (id: RunId, turn: number, path?: string) => void;
};

type DraftContextValue = {
  editor: DraftSource;
  status: DraftStatus;
  resolve: (choice: DraftChoice) => void;
};
const SharedComposer = createContext<DraftContextValue | null>(null);

// Mounted with the conversation, outside the virtualized footer and its popover.
export function DraftSyncProvider(props: {
  children: ReactNode;
  thread: EnvironmentThreadShell | null | undefined;
  source: DraftSource;
  connected: boolean;
  blocked: boolean;
}) {
  const { thread, source, blocked } = props;
  const environmentId = thread?.environmentId;
  const threadId = thread?.id;
  const access = useAccess(environmentId ?? null);
  const viewing = useViewing();
  const enabled = access.transfer && access.shared && access.auto;
  const includeAttachments = access.attachments;
  const live = enabled && (viewing || device === "desktop") && props.connected;
  const paused =
    blocked ||
    thread?.hasPendingApprovals ||
    thread?.hasPendingUserInput ||
    !!thread?.pendingSubagentRequest;
  const stream = useEnvironmentQuery(
    live && environmentId && threadId
      ? serverEnvironment.subscribeDraft({ environmentId, input: { threadId, includeAttachments } })
      : null,
  );
  const write = useAtomCommand(serverEnvironment.writeDraft, { reportFailure: false });
  const [status, setStatus] = useState<DraftStatus>({ state: "syncing" });
  const controller = useRef<ReturnType<typeof createDraftSync> | null>(null);
  const current = useRef({ source, paused, write, enabled });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keep subscription callbacks on the committed editor and its live guards
  useLayoutEffect(() => {
    current.current = { source, paused, write, enabled };
    controller.current?.refresh();
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- owns exactly one composer listener and debounce for the visible thread
  useLayoutEffect(() => {
    if (!live || !environmentId || !threadId) return;
    const session = createDraftSync(
      threadId,
      {
        ...current.current.source,
        read: () => {
          if (current.current.paused) return null;
          const local = current.current.source.read();
          if (!includeAttachments && (local?.attachments?.length || local?.stamp?.hasAttachments)) return null;
          return local;
        },
      },
      async (input) => {
        if (!current.current.enabled || current.current.paused) return null;
        const result = await current.current.write({ environmentId, input });
        return result._tag === "Success" ? result.value : null;
      },
      setStatus,
    );
    controller.current = session;
    setStatus({ state: "syncing" });
    const stop = session.start();
    return () => {
      stop();
      controller.current = null;
    };
  }, [live, environmentId, threadId, includeAttachments]);
  const snapshot = stream.isSuccess ? stream.data : null;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reconcile only committed snapshots from the authenticated subscription
  useLayoutEffect(() => {
    if (snapshot && (includeAttachments || !snapshot.attachments?.length)) controller.current?.receive(snapshot);
  }, [snapshot, live, environmentId, threadId, includeAttachments]);
  const unavailable = stream.error || (stream.isSuccess && !snapshot);
  const value: DraftContextValue = {
    editor: {
      ...source,
      read: () => current.current.paused ? null : current.current.source.read(),
    },
    status: !props.connected || unavailable ? { state: "offline" } : status,
    resolve: (choice) => controller.current?.resolve(choice, status),
  };
  return <SharedComposer value={value}>{props.children}</SharedComposer>;
}

function Handoff(props: ProgressProps & { viewing: boolean }) {
  const gt = useGT();
  const { thread, getDraft, position, location } = props;
  const { environmentId, id: threadId } = thread;
  const exchange = useAtomCommand(serverEnvironment.progressExchange, { reportFailure: false });
  const [inbox, setInbox] = useState<ProgressResponse | null>(null);
  const { shared, auto, handoffFiles } = useAccess(environmentId);
  const sync = useContext(SharedComposer);
  const status = sync?.status;
  const conflict = auto && status?.state === "conflict" && props.connected ? status : null;
  const [saving, setSaving] = useState(false);
  const saveSettings = useAtomCommand(serverEnvironment.updateSettings, { reportFailure: false });
  const [note, setNote] = useState("");

  const syncing = useRef(false);
  const queue = useRef(Promise.resolve());
  const [expanded, setExpanded] = useState(false);
  const [opening, setOpening] = useState<string | null>(null);
  const openingRef = useRef(false);
  const [sending, setSending] = useState(false);
  const sendingRef = useRef(false);
  const download = useRef<AbortController | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- discard staged bytes when the receiving thread is no longer active
  useLayoutEffect(() => () => download.current?.abort(), [environmentId, threadId, props.connected, props.viewing, auto]);
  const latest = useRef<(typeof props & { auto: boolean }) | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- queued exchanges must read the latest composer and view, and stop at unmount
  useLayoutEffect(() => {
    latest.current = { ...props, auto };
    return () => {
      latest.current = null;
    };
  }, [props, auto]);
  const request = (action: ProgressRequest["action"]) => {
    const run = async () => {
      if (!latest.current?.connected || !latest.current.viewing) return null;
      const result = await exchange({ environmentId, input: { threadId, device, action, ...(handoffFiles ? {includeAttachments: true} : {}) } });
      if (!latest.current?.connected || !latest.current.viewing) return null;
      if (result._tag === "Failure" || !result.value.accepted) {
        if (action._tag !== "send") setInbox(null);
        if (action._tag !== "view") {
          setNote(result._tag === "Success" && result.value.full
            ? gt`Handoff full (8/8). Open or dismiss an item on the receiving device.`
            : gt`Sync failed`);
        }
        return null;
      }
      setInbox(result.value);
      return result.value;
    };
    // Keep manual transfers, read positions and dismissals in order.
    const pending = queue.current.then(run);
    queue.current = pending.then(
      () => undefined,
      () => undefined,
    );
    return pending;
  };
  const poll = async () => {
    const messageId = position();
    await request(messageId === undefined ? { _tag: "read" } : { _tag: "view", messageId });
  };
  const tick = useEffectEvent(() => {
    if (syncing.current || !props.viewing || !props.connected) return;
    syncing.current = true;
    void poll().finally(() => {
      syncing.current = false;
    });
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- poll the remote device only while the connected thread is visible
  useEffect(() => {
    if (!props.viewing || !props.connected) return;
    void tick();
    const interval = setInterval(() => void tick(), 8000);
    return () => clearInterval(interval);
  }, [props.viewing, props.connected, expanded]);
  const send = async (transfer: ProgressTransfer) => {
    if (sendingRef.current) return;
    sendingRef.current = true;
    setSending(true);
    setNote(gt`Sending…`);
    const sent = await request({ _tag: "send", transfer, automatic: false }).finally(() => {
      sendingRef.current = false;
      setSending(false);
    });
    if (sent) {
      setNote(transfer._tag === "draft" && transfer.attachments?.length ? gt`Sent · Requires updated app` : gt`Sent`);
    }
  };
  const sendDraft = () => {
    const local = sync?.editor.read();
    if (local === null) return setNote(gt`Check uploads or pending requests`);
    const text = thread.hasPendingApprovals || thread.hasPendingUserInput ? null : (local?.text ?? getDraft());
    const files = local?.attachments;
    if (files?.length && !handoffFiles) return setNote(gt`Update server for attachments`);
    if (text == null || (!text.trim() && !files?.length)) {
      setNote(gt`No editable draft`);
      return;
    }
    if (text.length > 32768) {
      setNote(gt`Draft exceeds 32,768 characters`);
      return;
    }
    void send({ _tag: "draft", text, ...(files?.length ? { attachments: files } : {}) });
  };
  const shown = props.connected && props.viewing ? inbox : null;
  const remote = shown?.messageId;
  const incoming = shown?.incoming.filter((row) => !auto || row.transfer._tag !== "draft");
  const count = incoming?.filter((row) => !row.received).length ?? 0;
  return (
    <Menu
      title={auto ? gt`Handoff` : device === "desktop" ? gt`Send to mobile` : gt`Send to desktop`}
      {...(conflict ? { state: gt`Conflict`, alert: gt`Conflict` } : {})}
      count={count}
      open={expanded}
      onOpen={(open) => {
        setExpanded(open);
        if (!open) setNote("");
      }}
    >
      <Block>
        {shared && (
          <Toggle
            icon="sync"
            selected={auto}
            disabled={!props.connected || saving}
            onPress={() => {
              setNote("");
              setSaving(true);
              void saveSettings({ environmentId, input: { patch: { autoSyncDraft: !auto } } })
                .then((result) => {
                  if (result._tag === "Failure") setNote(gt`Could not save settings`);
                })
                .finally(() => setSaving(false));
            }}
          >
            {gt`Auto-sync draft`}
          </Toggle>
        )}
        {shared && <Label>{gt`Applies to all chats in this environment`}</Label>}
        {auto && (
          <Label>
            {!props.connected || status?.state === "offline"
              ? gt`Offline`
              : status?.state === "synced"
                ? gt`Synced`
                : status?.state === "paused"
                  ? gt`Paused`
                  : status?.state === "limit"
                    ? gt`Draft exceeds 32,768 characters`
                    : conflict
                      ? gt`Draft conflict`
                      : gt`Syncing…`}
          </Label>
        )}
        {conflict && (
          <>
            <Label>
              {gt`This device`} · {conflict.local.text.length} {gt`chars`}
              {!!conflict.local.attachments?.length && ` · ${conflict.local.attachments.length} ${gt`attachments`}`}
            </Label>
            <Output>{[
              replaceComposerContextReferences(conflict.local.text, ({ label }) => label),
              ...(conflict.local.attachments ?? []).map((file) => file.name),
            ].filter(Boolean).join("\n").slice(0, 280) || gt`Empty draft`}</Output>
            <Label>
              {gt`Other device`} · {conflict.remote.text.length} {gt`chars`}
              {!!conflict.remote.attachments?.length && ` · ${conflict.remote.attachments.length} ${gt`attachments`}`}
            </Label>
            <Output>{[
              replaceComposerContextReferences(conflict.remote.text, ({ label }) => label),
              ...(conflict.remote.attachments ?? []).map((file) => file.name),
            ].filter(Boolean).join("\n").slice(0, 280) || gt`Empty draft`}</Output>
            <Line>
              <Action icon="draft" onPress={() => sync?.resolve("local")}>{gt`Keep local`}</Action>
              <Action icon="sync" onPress={() => sync?.resolve("remote")}>{gt`Use remote`}</Action>
              <Action
                icon="add"
                disabled={!conflict.canCombine}
                onPress={() => sync?.resolve("both")}
              >{gt`Keep both`}</Action>
            </Line>
          </>
        )}
        <Line>
          {!auto && (
            <Action icon="draft" disabled={!props.connected || sending} onPress={sendDraft}>
              {gt`Send draft`}
            </Action>
          )}
          {auto && (
            <Action
              icon="read"
              disabled={!props.connected}
              onPress={() => {
                const messageId = position();
                if (messageId == null) {
                  setNote(gt`No reading position`);
                  return;
                }
                void request({ _tag: "view", messageId }).then((reply) => {
                  if (reply) setNote(gt`Sent`);
                });
              }}
            >{gt`Send read position`}</Action>
          )}
          {location && (
            <Action
              icon={location.runId ? "diff" : "file"}
              disabled={!props.connected || sending}
              onPress={() => void send({ _tag: "location", location })}
            >
              {location.runId ? gt`Send diff` : gt`Send file location`}
            </Action>
          )}
        </Line>
        {remote && (
          <Action
            icon="open"
            onPress={() => {
              setExpanded(false);
              jump({ environmentId, threadId }, remote);
            }}
          >
            {gt`Resume reading`}
          </Action>
        )}
        {((!props.connected && !auto) || note) && (
          <Label>{props.connected ? note : gt`Offline`}</Label>
        )}
      </Block>
      {incoming?.map(({ id, transfer, at, received }) => {
        const acknowledge = () => {
          if (!received) void request({ _tag: "read", receivedId: id });
        };
        const dismiss = () => void request({ _tag: "dismiss", id });
        const receive = async () => {
          // Re-read before using an item that may have expired or been dismissed.
          const fresh = await request({ _tag: "read" });
          const current = latest.current;
          if (!fresh || !current?.connected || !current.viewing) return;
          const incoming = fresh.incoming.find((row) => row.id === id)?.transfer;
          if (incoming?._tag === "draft" && current.auto) return;
          const local =
            incoming &&
            incoming._tag !== "location" &&
            !current.thread.hasPendingUserInput &&
            !current.thread.hasPendingApprovals
              ? current.getDraft()
              : null;
          if (incoming?._tag === "draft" && incoming.attachments?.length) {
            if (local === null || !sync || !handoffFiles) return setNote(gt`Draft unavailable`);
            const controller = new AbortController();
            download.current = controller;
            const status = await appendHandoff(sync.editor, incoming, controller);
            download.current = null;
            if (!latest.current) return;
            if (status === "added" || status === "duplicate") acknowledge();
            const messages = {
              busy: gt`Draft changed. Retry`,
              duplicate: gt`Already in the composer`,
              tooLong: gt`Combined draft exceeds 32,768 characters`,
              invalid: gt`Check attachment limits`,
              expired: gt`Attachment unavailable`,
              added: gt`Added to composer`,
            };
            setNote(messages[status]);
            return;
          }
          const result = receiveTransfer(local, incoming);
          if (result.error !== undefined) {
            const errors = {
              expired: gt`Item no longer available`,
              busy: gt`Finish editing the current request first`,
              duplicate: gt`Already in the composer`,
              tooLong: gt`Combined draft exceeds 32,768 characters`,
            };
            if (result.error === "duplicate") acknowledge();
            setNote(errors[result.error]);
          } else if (result.location) {
            const loc = result.location;
            if (loc.runId && loc.turn) {
              if (
                !current.projection.checkpoints.some(
                  (c) =>
                    c.runId === loc.runId && c.appRunOrdinal === loc.turn && c.status === "ready",
                )
              ) {
                setNote(gt`This diff is no longer available`);
                return;
              }
              acknowledge();
              setExpanded(false);
              current.openDiff(loc.runId, loc.turn, loc.path);
            } else {
              acknowledge();
              setExpanded(false);
              current.openFile(loc);
            }
          } else {
            current.setDraft(result.text);
            acknowledge();
            setNote(gt`Added to composer`);
          }
        };
        const open = async () => {
          if (openingRef.current) return;
          openingRef.current = true;
          setOpening(id);
          await receive().finally(() => {
            openingRef.current = false;
            setOpening(null);
          });
        };
        return (
          <Block key={id}>
            <Line>
              <Metric
                icon={
                  transfer._tag === "location"
                    ? transfer.location.runId
                      ? "diff"
                      : "file"
                    : transfer._tag
                }
                label={new Date(at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}
              />
              <Action
                iconOnly
                icon={transfer._tag === "location" ? "open" : "add"}
                disabled={opening !== null}
                onPress={() => void open()}
              >
                {transfer._tag === "location" ? gt`Open` : gt`Append to composer`}
              </Action>
              <Action iconOnly icon="dismiss" disabled={opening !== null} onPress={dismiss}>
                {gt`Dismiss`}
              </Action>
            </Line>
            {opening === id && transfer._tag === "draft" && !!transfer.attachments?.length ? (
              <Label>{gt`Downloading attachments…`} · {transfer.attachments.length}</Label>
            ) : received ? (
              <Label>{transfer._tag === "location" ? gt`Opened` : gt`Added to composer`}</Label>
            ) : null}
            {(transfer._tag === "location" || transfer.text) && <Output>
              {transfer._tag === "location"
                ? transfer.location.path
                : replaceComposerContextReferences(transfer.text, ({ label }) => label).slice(0, 280) + (transfer.text.length > 280 ? "…" : "")}
            </Output>}
            {transfer._tag === "draft" && transfer.attachments?.map((file) => (
              <Metric key={file.id} icon={file.type === "image" ? "image" : "file"} label={file.name} />
            ))}
          </Block>
        );
      })}
    </Menu>
  );
}

function Preferences({
  environmentId,
  threadId,
  preferences,
}: {
  environmentId: EnvironmentId;
  threadId: ThreadId;
  preferences: ProgressPreferences;
}) {
  const gt = useGT();
  const capabilities = useServerConfigs().get(environmentId)?.environment.capabilities;
  const mobileCompletion = capabilities?.mobileCompletion;
  const limited = preferences.attentionOnlyThreads ?? [];
  const attentionOnly = limited.includes(threadId);
  const save = useAtomCommand(serverEnvironment.updateSettings, { reportFailure: false });
  const [open, setOpen] = useState(false);
  const change = async (patch: Partial<ProgressPreferences>) => {
    const result = await save({
      environmentId,
      input: { patch: { progressPreferences: { ...preferences, ...patch } } },
    });
    if (result._tag === "Failure") notify(gt`Could not save settings`);
  };
  return (
    <Block>
      <Action icon="alerts" expanded={open} onPress={() => setOpen(!open)}>
        {gt`Alerts`}
      </Action>
      {open && (
        <>
          {capabilities?.threadAlerts && (
            <Toggle
              icon="alerts"
              selected={attentionOnly}
              onPress={() => void change({ attentionOnlyThreads: attentionOnly
                ? limited.filter((id) => id !== threadId) : [...limited, threadId] })}
            >{gt`This chat · Needs attention only`}</Toggle>
          )}
          <Options
            label={gt`No output`}
            values={[0, 2, 5, 10, 15, 30] as const}
            unit="m"
            selected={preferences.idleMinutes}
            onSelect={(idleMinutes) => void change({ idleMinutes })}
          />
          {mobileCompletion && (
            <Options
              label={gt`Mobile completion notifications`}
              values={["optimized", "always", "off"] as const}
              labels={{ optimized: gt`Optimized`, always: gt`Always`, off: gt`Off` }}
              selected={preferences.mobileCompletion ?? "optimized"}
              onSelect={(mobileCompletion) => void change({ mobileCompletion })}
            />
          )}
          <Options
            label={gt`Completion delay`}
            values={[5, 15, 30, 60] as const}
            unit="s"
            selected={preferences.delaySeconds}
            onSelect={(delaySeconds) => void change({ delaySeconds })}
          />
          <Toggle
            icon="moon"
            selected={preferences.quietNights}
            onPress={() =>
              void change({
                quietNights: !preferences.quietNights,
                utcOffsetMinutes: -new Date().getTimezoneOffset(),
              })
            }
          >
            {"22:00–08:00" +
              (preferences.quietNights
                ? " UTC" +
                  (preferences.utcOffsetMinutes >= 0 ? "+" : "") +
                  preferences.utcOffsetMinutes / 60
                : "")}
          </Toggle>
          <Toggle
            icon="chats"
            selected={preferences.groupSideChats}
            onPress={() => void change({ groupSideChats: !preferences.groupSideChats })}
          >
            {gt`Group side chats`}
          </Toggle>
        </>
      )}
    </Block>
  );
}

function CommandLog({
  command,
  environmentId,
  now,
}: {
  now: number;
  command: ReturnType<typeof report>["log"][number];
  environmentId: EnvironmentId;
}) {
  const gt = useGT();
  const [open, toggle] = useState(false);
  const detail = useEnvironmentQuery(
    open && command.outputOmitted
      ? orchestrationEnvironment.turnItem({
          environmentId,
          input: {
            threadId: command.threadId,
            itemId: command.id,
            revision: turnItemDetailRevision(command),
          },
        })
      : null,
  );
  const fetched = detail.data?.item;
  const output = command.outputOmitted
    ? fetched?.type === "command_execution"
      ? turnItemOutputText(fetched)
      : null
    : turnItemOutputText(command);
  const status =
    command.exitCode != null
      ? command.exitCode === 0
        ? "done"
        : "failed"
      : progressStatus(command.status);
  return (
    <Block>
      <Action
        icon={status}
        status={status}
        detail={
          command.exitCode == null
            ? status === "working" && command.startedAt
              ? duration(Math.max(0, now - command.startedAt.epochMilliseconds))
              : status === "done" ? "" : command.status
            : "exit " + command.exitCode
        }
        expanded={open}
        onPress={() => toggle(!open)}
      >
        {activityCommandLabel(command.input)}
      </Action>
      {open && (
        <CommandDetail
          command={command.input}
          text={output ?? ""}
          fallback={command.outputOmitted && detail.isPending
            ? gt`Loading output…`
            : detail.error ? gt`Could not load output` : gt`No output available`}
        />
      )}
    </Block>
  );
}

function progressStatus(state: string): Status {
  if (state === "completed") return "done";
  if (["failed", "interrupted", "cancelled"].includes(state)) return "failed";
  if (state === "Reconnecting" || state.toLowerCase().startsWith("waiting")) return "waiting";
  return "working";
}

type Edit = Extract<ThreadStructure["turnItems"][number], { type: "file_change" }>;

function EditDetail({ edit, environmentId }: { edit: Edit; environmentId: EnvironmentId }) {
  const gt = useGT();
  const needsDetail =
    edit.status !== "failed" &&
    !edit.diffStr?.trim() &&
    edit.oldStr === undefined &&
    edit.newStr === undefined;
  const detail = useEnvironmentQuery(
    needsDetail
      ? orchestrationEnvironment.turnItem({
          environmentId,
          input: {
            threadId: edit.threadId,
            itemId: edit.id,
            revision: turnItemDetailRevision(edit),
          },
        })
      : null,
  );
  if (needsDetail && detail.isPending) return <Label>{gt`Loading diff…`}</Label>;
  if (needsDetail && detail.error) return <Label>{gt`Could not load diff`}</Label>;
  const item = needsDetail ? detail.data?.item : edit;
  if (item?.type !== "file_change" || item.id !== edit.id)
    return <Label>{gt`No diff available`}</Label>;
  if (item.status === "failed") return <Label>{gt`Edit failed`}</Label>;
  if (item.diffStr?.trim()) return <Output>{item.diffStr}</Output>;
  if (item.oldStr === undefined && item.newStr === undefined)
    return <Label>{gt`No diff available`}</Label>;
  return (
    <>
      {item.oldStr !== undefined && (
        <>
          <Label>{gt`Before`}</Label>
          <Output>{item.oldStr || gt`Empty`}</Output>
        </>
      )}
      {item.newStr !== undefined && (
        <>
          <Label>{gt`After`}</Label>
          <Output>{item.newStr || gt`Empty`}</Output>
        </>
      )}
    </>
  );
}

function EditHistory({
  projection,
  environmentId,
  runId,
  path,
}: {
  projection: ThreadStructure;
  environmentId: EnvironmentId;
  runId: RunId;
  path: string | null;
}) {
  const gt = useGT();
  const [selected, select] = useState<Edit["id"] | null>(null);
  const edits = projection.turnItems
    .filter(
      (item): item is Edit =>
        item.type === "file_change" &&
        item.runId === runId &&
        !item.toolNonExecutionKind &&
        (path === null || item.fileName === path),
    )
    .sort((a, b) => a.ordinal - b.ordinal);
  const selectedIndex = edits.findIndex((item) => item.id === selected);
  const index = selectedIndex < 0 ? 0 : selectedIndex;
  const edit = edits[index];
  if (!edit) return <Label>{gt`No diff available`}</Label>;
  const prev = edits[index - 1];
  const next = edits[index + 1];
  return (
    <>
      <Label>{gt`Edit` + " " + (index + 1) + "/" + edits.length + " · " + edit.fileName}</Label>
      {edits.length > 1 && (
        <Line>
          <Action
            icon="prev"
            disabled={!prev}
            onPress={() => prev && select(prev.id)}
          >{gt`Previous edit`}</Action>
          <Action
            icon="next"
            disabled={!next}
            onPress={() => next && select(next.id)}
          >{gt`Next edit`}</Action>
        </Line>
      )}
      <EditDetail key={edit.id} edit={edit} environmentId={environmentId} />
    </>
  );
}

function ReportChanges({
  result,
  projection,
  environmentId,
  openDiff,
}: {
  result: ReturnType<typeof report>;
  projection: ThreadStructure;
  environmentId: EnvironmentId;
  openDiff: ProgressProps["openDiff"];
}) {
  const gt = useGT();
  const [more, setMore] = useState(false);
  // null selects all edits. A path selects only that file's edits.
  const [history, setHistory] = useState<string | null | undefined>();
  const runId = result.run.id;
  const mobile = device === "mobile";
  // Review also covers tracked repositories inside a folder without a Git snapshot.
  const repositories =
    mobile && projection.checkpointScopes.length
      ? deriveTurnRepositoryChanges(projection).get(runId)
      : undefined;
  const checkpoint =
    result.checkpoint ??
    (repositories &&
      projection.checkpoints.findLast(
        (entry) =>
          entry.runId === runId && entry.status === "missing" && entry.appRunOrdinal !== null,
      ));
  const turn = checkpoint?.appRunOrdinal;
  const changes = checkpoint && repositories ? turnChanges({ ...checkpoint, repositories }) : null;
  const files = changes
    ? [
        ...changes.rootFiles,
        ...changes.repositories.flatMap((repo) =>
          repo.files.map((file) => ({
            ...file,
            path: repositoryFilePath(repo.relativePath ?? "", file.path),
          })),
        ),
      ]
    : result.files;
  if (!turn && !files.length) return null;
  const inline = mobile && !turn;
  const row = (
    path: string | null,
    stats: Pick<ChangeProps, "count" | "additions" | "deletions">,
  ) => {
    const expanded = inline && history === path;
    return (
      <Fragment key={path ?? ""}>
        <ChangeRow
          {...(stats.count === undefined ? {} : { count: stats.count })}
          additions={stats.additions}
          deletions={stats.deletions}
          {...(path === null ? {} : { path })}
          {...(inline ? { expanded } : {})}
          onPress={
            turn
              ? () => openDiff(runId, turn, path ?? undefined)
              : inline
                ? () => setHistory(expanded ? undefined : path)
                : undefined
          }
        />
        {expanded && (
          <EditHistory
            projection={projection}
            environmentId={environmentId}
            runId={runId}
            path={path}
          />
        )}
      </Fragment>
    );
  };
  return (
    <Block>
      {row(null, changes?.totals ?? result.totals ?? { count: files.length })}
      {files.slice(0, more ? undefined : 5).map((file) => row(file.path, file))}
      {files.length > 5 && (
        <Action icon={more ? "less" : "more"} onPress={() => setMore(!more)}>
          {more ? gt`Show less` : gt`Show all files`}
        </Action>
      )}
    </Block>
  );
}

const warned = new Set<string>();
function Report(
  props: ProgressProps & { viewing: boolean; preferences: ProgressPreferences; settings: boolean },
) {
  const gt = useGT();
  const { thread, projection, preferences, openDiff, viewing } = props;
  const runs = reportRuns(projection);
  const loadHistory = useAtomCommand(threadEnvironment.loadEarlierHistory, {
    reportFailure: false,
  });
  const [loading, setLoading] = useState(false);
  const [selected, select] = useState<RunId | null>(null);
  const [expanded, setExpanded] = useState(false);
  const [log, showLog] = useState(false);
  const index = selected ? runs.findIndex((run) => run.id === selected) : -1;
  const current = index < 0 ? runs.length - 1 : index;
  const run = runs[current];
  const latest = runs.at(-1);
  const live = latest && inProgress(latest) ? report(projection, latest, props.history) : null;
  const now = toServerClock(thread.environmentId, useTick(viewing && !!live));
  const waiting =
    thread.hasPendingApprovals || thread.hasPendingUserInput || !!thread.pendingSubagentRequest;
  const registry = useContext(RegistryContext);
  // The quiet projection intentionally drops streaming timestamps. Sample the
  // live items on our existing clock without re-rendering for every token.
  const items =
    live && viewing && props.connected && preferences.idleMinutes && watchesTurn(thread, live.run)
      ? registry.get(
          environmentThreadDetails.threadAtom({
            environmentId: thread.environmentId,
            threadId: thread.id,
          }),
        )?.projection.turnItems
      : undefined;
  const silent = live && items && silentTurn(live.run, items, now, preferences);
  const warningKey = device === "mobile" && silent
    ? JSON.stringify([thread.environmentId, thread.id, silent.id, silent.since])
    : null;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- deliver each idle notification once to the platform alert service
  useEffect(() => {
    if (!warningKey || warned.has(warningKey)) return;
    warned.add(warningKey);
    if (warned.size > 512) warned.delete(warned.values().next().value!);
    notify("No output for " + preferences.idleMinutes + "m · still running");
  }, [warningKey, preferences.idleMinutes]);
  if (!run) return null;
  const result = run === latest && live ? live : report(projection, run, props.history);
  const loadPage = async () => {
    if (!result.page || loading) return;
    setLoading(true);
    const response = await loadHistory({
      environmentId: thread.environmentId,
      input: { threadId: thread.id, ...result.page },
    });
    setLoading(false);
    if (response._tag === "Failure" || response.value._tag !== "loaded")
      notify("Could not load more activity. Try again in the timeline.");
  };
  const prev = runs[current - 1];
  const next = runs[current + 1];
  const state =
    run !== latest || !inProgress(run)
      ? run.status
      : !props.connected
        ? "Reconnecting"
        : waiting
          ? "Waiting for input"
          : thread.blockedOnThreadWait
            ? "Waiting on agent"
            : result.state;
  const change = (id: RunId) => {
    select(id === latest?.id ? null : id);
    showLog(false);
  };
  const time = elapsed(run, now);
  const status = state.replaceAll("_", " ");
  const session = sessionDuration(runs, now);
  return (
    <Menu
      title={gt`Turn` + " " + run.ordinal}
      state={status.charAt(0).toUpperCase() + status.slice(1)}
      status={progressStatus(state)}
      time={time === null ? undefined : duration(time)}
      alert={silent ? "No output for " + duration(now - silent.since) : null}
      open={expanded}
      onOpen={setExpanded}
      actions={
        <>
          {prev && (
            <Action iconOnly icon="prev" onPress={() => change(prev.id)}>
              {gt`Previous turn`}
            </Action>
          )}
          <Action
            iconOnly
            icon="open"
            onPress={() => {
              setExpanded(false);
              jump({ environmentId: thread.environmentId, threadId: thread.id }, run.userMessageId);
            }}
          >
            {gt`Go to turn`}
          </Action>
          {next && (
            <Action iconOnly icon="next" onPress={() => change(next.id)}>
              {gt`Next turn`}
            </Action>
          )}
        </>
      }
    >
      <Block>
        {runs.length > 1 && session && <Metric icon="clock" label={gt`Session`} value={session} />}
        {result.tools && <Metric icon="tools" label={gt`Tools`} value={result.tools} />}
        {result.tokens !== null && (
          <Metric icon="tokens" label={gt`Tokens`} value={result.tokens.toLocaleString()} />
        )}
        {result.tests.map(({ id, summary: test }) => (
          <Metric
            key={id}
            icon="tests"
            label={gt`Tests`}
            status={
              /\b[1-9]\d* failed/.test(test)
                ? "failed"
                : /\b[1-9]\d* passed/.test(test)
                  ? "done"
                  : undefined
            }
            value={test}
          />
        ))}
        {result.commits.map(({ id, sha }) => (
          <Metric key={id} icon="commit" label={gt`Commit`} value={sha} />
        ))}
        {result.partial && (
          <Action icon="more" disabled={loading} onPress={() => void loadPage()}>
            {loading ? gt`Loading…` : gt`Load more activity`}
          </Action>
        )}
      </Block>
      <ReportChanges
        key={run.id}
        result={result}
        projection={projection}
        environmentId={thread.environmentId}
        openDiff={(id, turn, path) => {
          setExpanded(false);
          openDiff(id, turn, path);
        }}
      />
      {result.log.length > 0 && (
        <Block>
          <Action
            icon="terminal"
            detail={result.commands ?? ""}
            expanded={log}
            onPress={() => showLog(!log)}
          >
            {gt`Commands`}
          </Action>
          {log &&
            result.log.map((command) => (
              <CommandLog now={now} key={command.id} command={command} environmentId={thread.environmentId} />
            ))}
        </Block>
      )}
      {props.settings && (
        <Preferences preferences={preferences} threadId={thread.id} environmentId={thread.environmentId} />
      )}
    </Menu>
  );
}

export function ProgressPanel(props: ProgressProps) {
  const access = useAccess(props.thread.environmentId);
  const viewing = useViewing();
  return (
    <Panel>
      <Report
        {...props}
        viewing={viewing}
        settings={access.settings}
        preferences={access.preferences}
      />
      {access.transfer && (
        <Handoff
          key={scopedThreadKey({
            environmentId: props.thread.environmentId,
            threadId: props.thread.id,
          })}
          {...props}
          viewing={viewing}
        />
      )}
    </Panel>
  );
}

function previewKey(row: EnvironmentThreadShell) {
  return scopedThreadKey({ environmentId: row.environmentId, threadId: row.id });
}

export function useCatchUp(threads: readonly EnvironmentThreadShell[]) {
  const [expanded, setExpanded] = useState(false);
  const [limit, setLimit] = useState(5);
  // Freeze positions while the shelf is open. Keep fresh shells and append new arrivals.
  const [order, setOrder] = useState<readonly string[]>([]);
  const page = catchUpPage(threads, limit, new Map(order.map((key, index) => [key, index])));
  const eligible = expanded ? page.groups.flatMap((group) => group.rows) : [];
  const pending = new Map(eligible.map((row) => [previewKey(row), row]));
  const rows: EnvironmentThreadShell[] = [];
  for (const key of order) {
    const row = pending.get(key);
    if (row) rows.push(row);
    pending.delete(key);
  }
  rows.push(...pending.values());
  const next = rows.map(previewKey);
  if (next.length !== order.length || next.some((key, i) => key !== order[i])) setOrder(next);
  const keys = new Set(next);
  return {
    ...page,
    rows,
    keys,
    expanded,
    onToggle: () => {
      if (expanded) setLimit(5);
      setExpanded(!expanded);
    },
    showMore: () => setLimit(limit + 5),
  };
}

function Preview({
  thread,
  open,
  onRead,
}: {
  thread: EnvironmentThreadShell;
  open: () => void;
  onRead: (() => void) | undefined;
}) {
  const gt = useGT();
  const waiting = needsInput(thread);
  const configs = useServerConfigs();
  const get = useAtomCommand(serverEnvironment.progressPreview, { reportFailure: false });
  const [answer, setAnswer] = useState<{ text: string; messageId: MessageId | null } | null>(null);
  const enabled =
    thread.connectionPhase === "connected" &&
    (!waiting || thread.hasPendingUserInput) &&
    configs.get(thread.environmentId)?.environment.capabilities.progressExchange === true;
  const { environmentId, id: threadId } = thread;
  const runId = thread.latestRun?.runId ?? null;
  const loadPreview = useEffectEvent(
    (ref: ScopedThreadRef, run: RunId | null, signal: AbortSignal) =>
      get(
        { environmentId: ref.environmentId, input: { threadId: ref.threadId, runId: run } },
        { signal },
      ),
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- cancel the preview RPC when its result leaves the open page or the device disconnects
  useEffect(() => {
    if (!enabled) return;
    const controller = new AbortController();
    void loadPreview({ environmentId, threadId }, runId, controller.signal).then((result) => {
      if (!controller.signal.aborted && result._tag === "Success") setAnswer(result.value);
    });
    return () => controller.abort();
  }, [enabled, environmentId, threadId, runId]);
  const view = () => {
    const messageId = waiting ? null : answer?.messageId ?? thread.latestRun?.assistantMessageId;
    if (messageId) jump({ environmentId, threadId }, messageId);
    open();
  };
  const fallback = thread.hasPendingApprovals || thread.pendingSubagentRequest === "approval"
    ? gt`Approval required`
    : thread.hasActionableProposedPlan ? gt`Review plan` : gt`Needs input`;
  const text = (answer && (!waiting || !answer.messageId) && catchUpSummary(answer.text)) ||
    (waiting ? fallback : undefined);
  return text || onRead ? (
    <Result title={threadLabel(thread)} text={text || undefined} waiting={waiting} onPress={view} onRead={onRead} />
  ) : null;
}

export function CatchUp({
  inbox,
  renderRow,
  open,
}: {
  inbox: ReturnType<typeof useCatchUp>;
  renderRow: (thread: EnvironmentThreadShell, preview: ReactNode) => ReactNode;
  open: (thread: EnvironmentThreadShell) => void;
}) {
  const gt = useGT();
  const visit = useAtomCommand(threadEnvironment.visit, { reportFailure: false });
  const [busy, setBusy] = useState(false);
  const { rows, count, unread, more, expanded, onToggle, showMore } = inbox;
  if (!count) return null;
  const mark = async (rows: readonly EnvironmentThreadShell[]) => {
    setBusy(true);
    let failed = false;
    for (const row of rows) {
      const target = resultVisit(row);
      if (!target) continue;
      const result = await visit(target);
      if (result._tag === "Failure") failed = true;
    }
    setBusy(false);
    if (failed) notify(gt`Could not mark all as read`);
  };
  return (
    <Shelf
      count={count}
      expanded={expanded}
      onToggle={onToggle}
      footer={
        (unread.length > 1 || more) && (
          <Line>
            {unread.length > 1 && (
              <Action icon="read" disabled={busy} onPress={() => void mark(unread)}>
                {gt`Mark read` + " (" + unread.length + ")"}
              </Action>
            )}
            {more && (
              <Action icon="more" onPress={showMore}>
                {gt`Show more`}
              </Action>
            )}
          </Line>
        )
      }
    >
      {rows.map((row) =>
        renderRow(
          row,
          needsInput(row) || (row.latestRun ?? row.nativeProgress)?.completedAt ? (
            <Preview
              key={needsInput(row) ? "pending/" + (row.pendingUserInputAt ?? row.id) : row.latestRun?.runId ?? row.nativeProgress?.completedAt ?? row.id}
              thread={row}
              open={() => open(row)}
              onRead={!busy && resultVisit(row) ? () => void mark([row]) : undefined}
            />
          ) : null,
        ),
      )}
    </Shelf>
  );
}
