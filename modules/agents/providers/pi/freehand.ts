import type {
  ContextEditableContent,
  ExtensionAPI,
  ExtensionContext,
  ExtensionToolContext,
  ProjectedSessionEntry,
  SessionBoundaryDraft,
  SessionEntry,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

const MAX_INSPECT_ENTRIES = 32;
const MAX_RESULT_CHARS = 12000;
const MAX_PREVIEW_CHARS = 240;

const ContextFreehandParams = Type.Object({
  operation: Type.Union([
    Type.Literal("status"),
    Type.Literal("inspect"),
    Type.Literal("recall"),
    Type.Literal("shorten"),
    Type.Literal("discard"),
    Type.Literal("checkpoint"),
  ]),
  entryId: Type.Optional(Type.String({ description: "Session entry ID returned by status or inspect." })),
  content: Type.Optional(Type.String({ description: "Replacement text for shorten, or checkpoint summary." })),
  firstKeptEntryId: Type.Optional(Type.Union([
    Type.String({ description: "Entry ID to retain after a checkpoint." }),
    Type.Null(),
  ])),
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: MAX_INSPECT_ENTRIES })),
  includeContent: Type.Optional(Type.Boolean()),
});

type ContextFreehandParams = {
  operation: "status" | "inspect" | "recall" | "shorten" | "discard" | "checkpoint";
  entryId?: string;
  content?: string;
  firstKeptEntryId?: string | null;
  limit?: number;
  includeContent?: boolean;
};

type ContextToolContent = ContextEditableContent;

type SessionProjection = ReturnType<ExtensionContext["sessionManager"]["buildSessionProjection"]>;

function truncate(value: string, limit: number): string {
  if (value.length <= limit) return value;
  return value.slice(0, Math.max(0, limit - 32)) + "\n... [truncated, " + value.length + " chars total]";
}

function preview(value: string, limit = MAX_PREVIEW_CHARS): string {
  return truncate(value.replace(/\s+/g, " ").trim(), limit);
}

function formatTokens(value: number | null | undefined): string {
  if (value == null) return "?";
  if (value < 1000) return String(value);
  if (value < 1_000_000) return (value / 1000).toFixed(value < 10_000 ? 1 : 0) + "k";
  return (value / 1_000_000).toFixed(1) + "m";
}

function contentToText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";

  return content.map((block) => {
    if (!block || typeof block !== "object") return "";
    const value = block as Record<string, unknown>;
    switch (value.type) {
      case "text":
        return typeof value.text === "string" ? value.text : "";
      case "thinking":
        return typeof value.thinking === "string" ? value.thinking : "";
      case "image":
        return "[image" + (typeof value.mimeType === "string" ? " " + value.mimeType : "") + "]";
      case "toolCall":
        return "[tool call " + (typeof value.name === "string" ? value.name : "unknown") + "]";
      default:
        return typeof value.text === "string" ? value.text : "[" + String(value.type ?? "content") + "]";
    }
  }).filter(Boolean).join("\n");
}

function entryRole(entry: SessionEntry): string {
  if (entry.type === "message") return entry.message.role;
  if (entry.type === "custom_message") return "custom_message:" + entry.customType;
  if (entry.type === "compaction") return "compaction";
  if (entry.type === "branch_summary") return "branch_summary";
  if (entry.type === "context_edit") return "context_edit";
  return entry.type;
}

function editableContent(entry: SessionEntry): ContextToolContent | undefined {
  if (entry.type === "custom_message") return entry.content;
  if (entry.type !== "message") return undefined;

  const message = entry.message;
  if (message.role === "user" || message.role === "assistant" || message.role === "toolResult") {
    return message.content;
  }
  return undefined;
}

function entryText(entry: SessionEntry): string {
  if (entry.type === "message") return contentToText(entry.message.content);
  if (entry.type === "custom_message") return contentToText(entry.content);
  if (entry.type === "compaction" || entry.type === "branch_summary") return entry.summary;
  if (entry.type === "context_edit") return contentToText(entry.replacement?.content);
  return "";
}

function projectionEntry(projection: SessionProjection, id: string): ProjectedSessionEntry | undefined {
  return projection.entries.find((entry) => entry.sourceEntry.id === id);
}

function entryState(projection: SessionProjection, entry: SessionEntry): string {
  const projected = projectionEntry(projection, entry.id);
  if (!projected) return "outside-active-context";
  if (projected.messages.length > 0) return "active";
  return editableContent(entry) ? "omitted" : "state-only";
}

function statusText(ctx: ExtensionContext, autoCompact = false): string {
  const projection = ctx.sessionManager.buildSessionProjection();
  const usage = ctx.getContextUsage();
  const percent = usage?.percent == null ? "?" : Math.round(usage.percent) + "%";
  const tokens = usage?.tokens == null ? "?" : formatTokens(usage.tokens);
  const window = formatTokens(usage?.contextWindow ?? ctx.model?.contextWindow);
  const active = projection.entries.filter((entry) => entry.messages.length > 0).length;
  const history = ctx.sessionManager.getBranch().length;
  return "ctx " + percent + " " + tokens + "/" + window + " · active " + active + " · history " + history + " · auto-threshold=" + (autoCompact ? "on" : "off");
}

function refreshStatus(ctx: ExtensionContext, autoCompact = false): void {
  ctx.ui.setStatus("envy-freehand", statusText(ctx, autoCompact));
}

function result(text: string, details?: unknown) {
  return {
    content: [{ type: "text" as const, text: truncate(text, MAX_RESULT_CHARS) }],
    ...(details === undefined ? {} : { details }),
  };
}

function branchEntry(ctx: ExtensionToolContext, entryId: string | undefined): SessionEntry | undefined {
  if (!entryId) return undefined;
  return ctx.sessionManager.getBranch().find((entry) => entry.id === entryId);
}

function requireEntry(ctx: ExtensionToolContext, entryId: string | undefined): SessionEntry {
  if (!entryId) throw new Error("entryId is required for this operation");
  const entry = branchEntry(ctx, entryId);
  if (!entry) throw new Error("Entry not found on the active branch: " + entryId);
  return entry;
}

function inspectEntries(ctx: ExtensionToolContext, params: ContextFreehandParams) {
  const branch = ctx.sessionManager.getBranch();
  const projection = ctx.sessionManager.buildSessionProjection();
  const limit = Math.min(params.limit ?? 16, MAX_INSPECT_ENTRIES);
  const selected = params.entryId ? [requireEntry(ctx, params.entryId)] : branch.slice(-limit);
  const includeContent = params.includeContent ?? Boolean(params.entryId);
  const lines = selected.map((entry) => {
    const text = entryText(entry);
    const header = entry.id + " | " + entryRole(entry) + " | " + entryState(projection, entry) + " | " + text.length + " chars";
    if (!includeContent) return text ? header + " | " + preview(text) : header;
    return text ? header + "\n" + truncate(text, 4000) : header;
  });

  return result(
    [
      "Active context entries: " + projection.entries.filter((entry) => entry.messages.length > 0).length,
      "Showing " + selected.length + " of " + branch.length + " active-branch entries.",
      ...lines,
    ].join("\n"),
    { operation: "inspect", entryIds: selected.map((entry) => entry.id) },
  );
}

function scheduleEdit(pending: SessionBoundaryDraft[], targetId: string, content: ContextToolContent | null): void {
  pending.push({
    type: "context_edit",
    targetId,
    replacement: content === null ? null : { content },
  });
}

function scheduleRecall(ctx: ExtensionToolContext, pending: SessionBoundaryDraft[], entry: SessionEntry): string {
  const content = editableContent(entry);
  if (content === undefined) throw new Error("Entry cannot be recalled into context: " + entry.id);

  const projection = ctx.sessionManager.buildSessionProjection();
  const projected = projectionEntry(projection, entry.id);
  if (projected?.messages.length) return "Entry is already active in context";

  if (projected) {
    scheduleEdit(pending, entry.id, content);
    return "Queued recall of " + entry.id + " using a native context edit";
  }

  pending.push({
    type: "custom_message",
    customType: "envy-freehand-recall",
    content,
    display: false,
    details: { sourceEntryId: entry.id },
  });
  return "Queued recall of " + entry.id + " as a hidden native session message";
}

export default function (pi: ExtensionAPI) {
  const pending: SessionBoundaryDraft[] = [];

  pi.registerFlag("freehand-auto-compact", {
    type: "boolean",
    description: "Allow Pi to compact automatically when the context threshold is reached.",
    default: false,
  });

  pi.on("session_before_compact", async (event, ctx) => {
    if (event.reason === "threshold" && pi.getFlag("freehand-auto-compact") !== true) {
      refreshStatus(ctx, pi.getFlag("freehand-auto-compact") === true);
      if (ctx.mode === "tui") {
        ctx.ui.notify("Automatic compaction is paused. Use context_freehand to manage context.", "warning");
      }
      return { cancel: true };
    }
    return undefined;
  });

  pi.on("agent_before_settle", async (event) => {
    if (pending.length === 0) return undefined;
    const entries = pending.splice(0, pending.length);
    return { entries, continue: event.context.canContinue };
  });

  const updateStatus = async (_event: unknown, ctx: ExtensionContext) =>
    refreshStatus(ctx, pi.getFlag("freehand-auto-compact") === true);
  pi.on("session_start", updateStatus);
  pi.on("session_tree", updateStatus);
  pi.on("session_compact", updateStatus);
  pi.on("session_compact_failed", updateStatus);
  pi.on("agent_start", updateStatus);
  pi.on("agent_settled", updateStatus);

  pi.registerTool({
    name: "context_freehand",
    label: "Context FreeHand",
    description: "Inspect and manage the model context using Pi's native session controls. Start with status or inspect. Use discard, shorten, recall, and checkpoint deliberately. Changes are appended to the session and applied before the next model request.",
    promptSnippet: "inspect and edit the active session context",
    parameters: ContextFreehandParams,

    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      refreshStatus(ctx, pi.getFlag("freehand-auto-compact") === true);

      switch (params.operation) {
        case "status": {
          const projection = ctx.sessionManager.buildSessionProjection();
          const branch = ctx.sessionManager.getBranch();
          return result(
            [
              statusText(ctx, pi.getFlag("freehand-auto-compact") === true),
              "Leaf: " + (ctx.sessionManager.getLeafId() ?? "none"),
              "Active projection messages: " + projection.messages.length,
              "Active branch entries: " + branch.length,
              "Recent active IDs: " + (projection.entries.filter((entry) => entry.messages.length > 0).slice(-12).map((entry) => entry.sourceEntry.id).join(", ") || "none"),
            ].join("\n"),
            { operation: "status", activeEntryCount: projection.entries.filter((entry) => entry.messages.length > 0).length },
          );
        }

        case "inspect":
          return inspectEntries(ctx, params);

        case "recall": {
          const entry = requireEntry(ctx, params.entryId);
          const message = scheduleRecall(ctx, pending, entry);
          return result(message, { operation: "recall", entryId: entry.id });
        }

        case "shorten": {
          const entry = requireEntry(ctx, params.entryId);
          const replacement = params.content?.trim();
          if (!replacement) throw new Error("content is required for shorten");
          if (editableContent(entry) === undefined) throw new Error("Entry cannot be shortened: " + entry.id);
          const projection = ctx.sessionManager.buildSessionProjection();
          if (!projectionEntry(projection, entry.id)?.messages.length) {
            throw new Error("Entry is not active and cannot be shortened: " + entry.id);
          }
          scheduleEdit(pending, entry.id, replacement);
          return result("Queued shortening of " + entry.id, { operation: "shorten", entryId: entry.id });
        }

        case "discard": {
          const entry = requireEntry(ctx, params.entryId);
          if (editableContent(entry) === undefined) throw new Error("Entry cannot be discarded: " + entry.id);
          const projection = ctx.sessionManager.buildSessionProjection();
          if (!projectionEntry(projection, entry.id)?.messages.length) {
            return result("Entry is already omitted from context: " + entry.id, { operation: "discard", entryId: entry.id });
          }
          scheduleEdit(pending, entry.id, null);
          return result("Queued discard of " + entry.id, { operation: "discard", entryId: entry.id });
        }

        case "checkpoint": {
          const summary = params.content?.trim();
          if (!summary) throw new Error("content is required for checkpoint");
          const firstKeptEntryId = params.firstKeptEntryId ?? null;
          if (firstKeptEntryId !== null && !branchEntry(ctx, firstKeptEntryId)) {
            throw new Error("firstKeptEntryId is not on the active branch: " + firstKeptEntryId);
          }
          pending.push({
            type: "compaction",
            summary,
            firstKeptEntryId,
            details: { source: "envy-freehand", kind: "checkpoint" },
          });
          return result(
            "Queued checkpoint with " + (firstKeptEntryId === null ? "no preceding entries retained" : "entries retained from " + firstKeptEntryId),
            { operation: "checkpoint", firstKeptEntryId },
          );
        }
      }
    },
  });
}
