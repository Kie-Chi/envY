import type { Component, TUI, TuiMouseEvent, TuiMouseEventResult } from "@earendil-works/pi-tui";
import { estimateTokens } from "@earendil-works/pi-coding-agent";
import type {
  ContextEditableContent,
  ExtensionAPI,
  ExtensionContext,
  ExtensionToolContext,
  ProjectedSessionEntry,
  SessionBoundaryDraft,
  SessionEntry,
  Theme,
} from "@earendil-works/pi-coding-agent";
import { truncateToWidth } from "@earendil-works/pi-tui";
import { Type } from "typebox";

const MAX_INSPECT_ENTRIES = 32;
const MAX_RESULT_CHARS = 12000;
const MAX_PREVIEW_CHARS = 240;
const CONTEXT_WIDGET_KEY = "envy-freehand-context";

type ContextPart = "system" | "tools" | "history" | "results" | "summaries" | "other";

type ContextBreakdown = {
  tokens: number | null;
  contextWindow: number | null;
  parts: Record<ContextPart, number>;
  free: number | null;
  toolCount: number;
};

type ContextWidgetState = {
  expanded: boolean;
  breakdown?: ContextBreakdown;
};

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
  if (entry.type === "message" && "content" in entry.message) return contentToText(entry.message.content);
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

function estimateTextTokens(text: string): number {
  return text.length === 0 ? 0 : Math.ceil(text.length / 4);
}

function estimateMessageTokens(message: Parameters<typeof estimateTokens>[0]): number {
  try {
    return estimateTokens(message);
  } catch {
    return 0;
  }
}

function activeToolStats(pi: ExtensionAPI): { tokens: number; count: number } {
  try {
    const active = new Set(pi.getActiveTools());
    const tools = pi.getAllTools().filter((tool) => active.has(tool.name));
    const tokens = tools.reduce((total, tool) => {
      const text = [
        tool.name,
        tool.description,
        JSON.stringify(tool.parameters),
      ].join("\n");
      return total + estimateTextTokens(text);
    }, 0);
    return { tokens, count: tools.length };
  } catch {
    return { tokens: 0, count: 0 };
  }
}

function buildContextBreakdown(ctx: ExtensionContext, pi: ExtensionAPI): ContextBreakdown {
  const usage = ctx.getContextUsage();
  const projection = ctx.sessionManager.buildSessionProjection();
  const toolStats = activeToolStats(pi);
  let systemPromptTokens = 0;
  try {
    systemPromptTokens = typeof ctx.getSystemPrompt === "function" ? estimateTextTokens(ctx.getSystemPrompt()) : 0;
  } catch {
    systemPromptTokens = 0;
  }
  const estimates: Record<ContextPart, number> = {
    system: systemPromptTokens,
    tools: toolStats.tokens,
    history: 0,
    results: 0,
    summaries: 0,
    other: 0,
  };

  for (const entry of projection.entries) {
    for (const message of entry.messages) {
      // The effective prompt and active declarations are already counted above.
      if (message.role === "system") continue;
      const tokens = estimateMessageTokens(message);
      if (message.role === "compactionSummary" || message.role === "branchSummary") estimates.summaries += tokens;
      else if (message.role === "toolResult" || message.role === "bashExecution") estimates.results += tokens;
      else estimates.history += tokens;
    }
  }

  const estimatedTotal = Object.values(estimates).reduce((total, value) => total + value, 0);
  const tokens = usage?.tokens ?? null;
  const total = tokens ?? estimatedTotal;
  const scale = tokens != null && estimatedTotal > tokens && estimatedTotal > 0
    ? tokens / estimatedTotal
    : 1;
  let measured = 0;
  let allocated = 0;
  const parts = { ...estimates };
  for (const key of Object.keys(estimates) as ContextPart[]) {
    measured += estimates[key];
    const next = Math.round(measured * scale);
    parts[key] = next - allocated;
    allocated = next;
  }
  parts.other += total - allocated;

  const contextWindow = usage?.contextWindow ?? ctx.model?.contextWindow ?? null;
  return {
    tokens,
    contextWindow,
    parts,
    free: contextWindow == null || tokens == null ? null : Math.max(0, contextWindow - tokens),
    toolCount: toolStats.count,
  };
}

function contextPercent(tokens: number | null, contextWindow: number | null): string {
  if (tokens == null || contextWindow == null || contextWindow <= 0) return "?";
  return Math.round((tokens / contextWindow) * 100) + "%";
}

function contextPartColor(part: ContextPart): "accent" | "warning" | "success" | "error" | "mdHeading" | "muted" {
  switch (part) {
    case "system": return "accent";
    case "tools": return "warning";
    case "history": return "success";
    case "results": return "error";
    case "summaries": return "mdHeading";
    case "other": return "muted";
  }
}

function allocateBarCells(values: number[], width: number): number[] {
  const total = values.reduce((sum, value) => sum + value, 0);
  if (total <= 0 || width <= 0) return values.map(() => 0);
  const raw = values.map((value) => (value / total) * width);
  const cells = raw.map(Math.floor);
  let remaining = width - cells.reduce((sum, value) => sum + value, 0);
  const order = raw.map((value, index) => ({ index, fraction: value - cells[index] }))
    .sort((a, b) => b.fraction - a.fraction);
  for (const item of order) {
    if (remaining <= 0) break;
    cells[item.index]++;
    remaining--;
  }
  return cells;
}

function renderContextBar(theme: Theme, breakdown: ContextBreakdown, width: number): string {
  const values = [
    breakdown.parts.system,
    breakdown.parts.tools,
    breakdown.parts.history,
    breakdown.parts.results,
    breakdown.parts.summaries,
    breakdown.parts.other,
    breakdown.free ?? 0,
  ];
  const barWidth = Math.max(8, Math.min(32, width));
  const cells = allocateBarCells(values, barWidth);
  const parts: ContextPart[] = ["system", "tools", "history", "results", "summaries", "other"];
  let bar = "";
  for (const [index, count] of cells.entries()) {
    if (count === 0) continue;
    const char = index === parts.length ? "░" : "█";
    const text = char.repeat(count);
    bar += index === parts.length ? theme.fg("dim", text) : theme.fg(contextPartColor(parts[index]), text);
  }
  return bar;
}

function fitWidgetLine(line: string, width: number): string {
  return truncateToWidth(line, Math.max(1, width - 2), "…");
}

function renderContextWidget(tui: TUI, theme: Theme, state: ContextWidgetState): Component {
  return {
    invalidate() {}, // The widget reads the current state on every render.
    render(width: number): readonly string[] {
      const breakdown = state.breakdown;
      if (!breakdown) return [];
      const used = breakdown.tokens == null ? "≈" + formatTokens(Object.values(breakdown.parts).reduce((sum, value) => sum + value, 0)) : formatTokens(breakdown.tokens);
      const window = formatTokens(breakdown.contextWindow);
      const header = "ctx " + contextPercent(breakdown.tokens, breakdown.contextWindow) + " " + used + "/" + window + " " + (state.expanded ? "· click to collapse" : "· click to expand");
      if (!state.expanded) {
        const bar = renderContextBar(theme, breakdown, Math.max(8, Math.floor(width * 0.3)));
        return [fitWidgetLine(header + " " + bar, width)];
      }

      const lines = [
        fitWidgetLine(header, width),
        fitWidgetLine(renderContextBar(theme, breakdown, Math.max(8, Math.min(48, width - 4))), width),
      ];
      const labels: Array<[ContextPart, string]> = [
        ["system", "system prompt"],
        ["tools", "tools (" + breakdown.toolCount + ")"],
        ["history", "history messages"],
        ["results", "tool results"],
        ["summaries", "compaction summaries"],
        ["other", "other context"],
      ];
      const usedTokens = breakdown.tokens ?? Object.values(breakdown.parts).reduce((sum, value) => sum + value, 0);
      for (const [part, label] of labels) {
        const tokens = breakdown.parts[part];
        const percent = usedTokens > 0 ? Math.round((tokens / usedTokens) * 100) + "% used" : "0% used";
        lines.push(fitWidgetLine("  " + theme.fg(contextPartColor(part), "●") + " " + label + " ≈" + formatTokens(tokens) + " · " + percent, width));
      }
      if (breakdown.free != null) {
        const freePercent = breakdown.contextWindow && breakdown.contextWindow > 0
          ? Math.round((breakdown.free / breakdown.contextWindow) * 100) + "% window"
          : "?";
        lines.push(fitWidgetLine("  " + theme.fg("dim", "○") + " free " + formatTokens(breakdown.free) + " · " + freePercent, width));
      }
      return lines;
    },
    handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
      const lineCount = state.expanded && state.breakdown?.free != null ? 9 : state.expanded ? 8 : 1;
      if (event.type !== "click" || event.button !== "left" || event.y < 0 || event.y >= lineCount) return undefined;
      state.expanded = !state.expanded;
      tui.requestRender();
      return { handled: true, render: true };
    },
  };
}

function usageLine(ctx: ExtensionContext, turn: number): string {
  const usage = ctx.getContextUsage();
  const tokens = usage?.tokens ?? null;
  const capacity = usage?.contextWindow ?? ctx.model?.contextWindow ?? null;
  const free = tokens == null || !capacity ? null : Math.max(0, capacity - tokens);
  return "[FreeHand] turn " + turn + " | context " + formatTokens(tokens) + "/" + formatTokens(capacity)
    + " (" + contextPercent(tokens, capacity) + ") | free " + formatTokens(free);
}

function statusText(ctx: ExtensionContext, autoCompact: boolean): string {
  const projection = ctx.sessionManager.buildSessionProjection();
  const usage = ctx.getContextUsage();
  const percent = usage?.percent == null ? "?" : Math.round(usage.percent) + "%";
  const tokens = usage?.tokens == null ? "?" : formatTokens(usage.tokens);
  const window = formatTokens(usage?.contextWindow ?? ctx.model?.contextWindow);
  const active = projection.entries.filter((entry) => entry.messages.length > 0).length;
  const history = ctx.sessionManager.getBranch().length;
  return "ctx " + percent + " " + tokens + "/" + window + " · active " + active + " · history " + history + " · auto-threshold=" + (autoCompact ? "on" : "off");
}

function refreshStatus(ctx: ExtensionContext, pi: ExtensionAPI, state: ContextWidgetState): string {
  const autoCompact = pi.getSettings().compaction?.enabled ?? true;
  const status = statusText(ctx, autoCompact);
  ctx.ui.setStatus("envy-freehand", status);
  if (!ctx.hasUI || (ctx.mode !== "tui" && ctx.mode !== "rpc")) return status;
  state.breakdown = buildContextBreakdown(ctx, pi);
  if (ctx.mode === "rpc") {
    const { tokens, contextWindow, parts, toolCount } = state.breakdown;
    ctx.ui.setWidget(CONTEXT_WIDGET_KEY, [JSON.stringify({ version: 1, tokens, contextWindow, parts, toolCount,
      active: ctx.sessionManager.buildSessionProjection().entries.filter(entry => entry.messages.length > 0).length,
      history: ctx.sessionManager.getBranch().length, autoCompact,
    })]);
  } else {
    ctx.ui.setWidget(CONTEXT_WIDGET_KEY, (tui, theme) => renderContextWidget(tui, theme, state), { placement: "aboveEditor" });
  }
  return status;
}

function result(text: string, details: unknown) {
  return {
    content: [{ type: "text" as const, text: truncate(text, MAX_RESULT_CHARS) }],
    details,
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

  // Outside the projection Pi replays the recall as user content, which only accepts text and images.
  const recalled = typeof content === "string" ? content : content.filter(block => block.type === "text" || block.type === "image");
  if (!recalled.length) throw new Error("Entry has no text or images to recall: " + entry.id);
  pending.push({
    type: "custom_message",
    customType: "envy-freehand-recall",
    content: recalled,
    display: false,
    details: { sourceEntryId: entry.id },
  });
  return "Queued recall of " + entry.id + " as a hidden native session message";
}

export default function (pi: ExtensionAPI) {
  const pending: SessionBoundaryDraft[] = [];
  const widgetState: ContextWidgetState = { expanded: false };

  let turn = 1;
  pi.on("turn_start", (event) => {
    turn = event.turnIndex + 1;
  });

  // Append only to the outgoing request, preserving Pi's prompt, tool patches and session history.
  pi.on("context_with_system", (event, ctx) => ({
    messages: [...event.messages, {
      role: "custom",
      customType: "envy-freehand-usage",
      content: usageLine(ctx, turn),
      display: false,
      timestamp: Date.now(),
    }],
  }));

  // Pi commits these drafts before evaluating the next turn's compaction threshold.
  pi.on("turn_end", (event, ctx) => {
    refreshStatus(ctx, pi, widgetState);
    if (pending.length === 0) return undefined;
    return { entries: [...event.entries, ...pending.splice(0)] };
  });

  const updateStatus = (_event: unknown, ctx: ExtensionContext) => {
    refreshStatus(ctx, pi, widgetState);
  };
  pi.on("session_start", updateStatus);
  pi.on("session_tree", updateStatus);
  pi.on("session_compact", updateStatus);
  pi.on("session_compact_failed", updateStatus);
  pi.on("agent_start", updateStatus);
  pi.on("model_select", updateStatus);
  pi.on("agent_settled", updateStatus);

  pi.registerTool({
    name: "context_freehand",
    label: "Context FreeHand",
    description: "Inspect and manage the model context using Pi's native session controls. Start with status or inspect. Use discard, shorten, recall, and checkpoint deliberately. Changes are appended to the session and applied before the next model request.",
    promptSnippet: "inspect and edit the active session context",
    parameters: ContextFreehandParams,

    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const status = refreshStatus(ctx, pi, widgetState);

      switch (params.operation) {
        case "status": {
          const projection = ctx.sessionManager.buildSessionProjection();
          const branch = ctx.sessionManager.getBranch();
          return result(
            [
              status,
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
