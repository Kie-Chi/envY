import { lstatSync, mkdtempSync, readFileSync, renameSync, rmSync, watch, writeFileSync, type FSWatcher } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isContextOverflow, type Message, type ToolCall } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { buildSessionProjection, convertToLlm, DEFAULT_COMPACTION_SETTINGS, estimateTokens } from "@earendil-works/pi-coding-agent";
import type { Component, TUI, TuiMouseEvent, TuiMouseEventResult } from "@earendil-works/pi-tui";
import { Text, truncateToWidth } from "@earendil-works/pi-tui";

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

function formatTokens(value: number | null | undefined): string {
  if (value == null) return "?";
  if (value < 1000) return String(value);
  if (value < 1_000_000) return (value / 1000).toFixed(value < 10_000 ? 1 : 0) + "k";
  return (value / 1_000_000).toFixed(1) + "m";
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

function usageLine(ctx: ExtensionContext, pi: ExtensionAPI, turn: number, items: Item[]): string {
  const usage = ctx.getContextUsage();
  const tokens = usage?.tokens ?? null;
  const model = ctx.model;
  const capacity = usage?.contextWindow ?? model?.contextWindow ?? null;
  const settings = pi.getSettings().compaction;
  const auto = settings?.enabled ?? DEFAULT_COMPACTION_SETTINGS.enabled;
  const override = model && settings?.modelOverrides?.[model.provider + "/" + model.id];
  const reserve = override?.reserveTokens ?? settings?.reserveTokens ?? DEFAULT_COMPACTION_SETTINGS.reserveTokens;
  const remaining = tokens == null || !capacity ? null : Math.max(0, capacity - tokens - (auto ? reserve : 0));
  const results = items.reduce((sum, item) => item.role === "toolResult" ? sum + estimateMessageTokens(item) : sum, 0);
  return "[FreeHand] turn " + turn + " | context " + formatTokens(tokens) + "/" + formatTokens(capacity)
    + " (" + contextPercent(tokens, capacity) + ") | " + (auto ? "until auto-compact " : "free ") + formatTokens(remaining)
    + (results ? " | tool results ~" + formatTokens(results) : "");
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

type Item = Exclude<Message, { role: "system" }>;
const transcriptType = "envy-freehand-transcript-v1";

// Only expose conversation content. Keep provider replay fields on unchanged
// messages without putting reasoning, usage or nested tool logs in the file.
function visibleItem(message: Item) {
  const content = typeof message.content === "string" ? message.content : message.content
    .filter(block => block.type !== "thinking")
    .map(block => {
      if (block.type === "toolCall") return { type: block.type, id: block.id, name: block.name, arguments: block.arguments };
      if (block.type === "text") return { type: block.type, text: block.text };
      return block;
    });
  if (message.role === "toolResult") {
    const { role, toolCallId, toolName, isError } = message;
    return { role, toolCallId, toolName, isError, content };
  }
  return { role: message.role, content };
}

function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function parseItem(value: unknown, ctx: ExtensionContext): Item {
  if (!object(value)) throw new Error("expected a message object");
  const { role, content } = value;
  const timestamp = Date.now();
  const blocks = typeof content === "string" ? [{ type: "text", text: content }] : content;
  if (!Array.isArray(blocks)) throw new Error("expected text or content blocks");
  const parts = blocks.map((part: unknown) => {
    if (!object(part)) throw new Error("invalid content block");
    if (part.type === "text" && typeof part.text === "string") return { type: "text" as const, text: part.text };
    if (role !== "assistant" && part.type === "image" && typeof part.data === "string"
      && typeof part.mimeType === "string" && part.mimeType.startsWith("image/")) {
      return { type: "image" as const, mimeType: part.mimeType, data: part.data };
    }
    if (role === "assistant" && part.type === "toolCall" && typeof part.id === "string" && part.id
      && typeof part.name === "string" && part.name && object(part.arguments)) {
      return { type: "toolCall" as const, id: part.id, name: part.name, arguments: part.arguments as ToolCall["arguments"] };
    }
    throw new Error("unsupported or malformed content block");
  });
  if (role === "assistant" && ctx.model) {
    const { api, provider, id: model } = ctx.model;
    const content = parts.filter(part => part.type !== "image");
    return { role, api, provider, model, content, timestamp,
      stopReason: content.some(part => part.type === "toolCall") ? "toolUse" : "stop",
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
  }
  const body = parts.filter(part => part.type !== "toolCall");
  if (role === "user") return { role, content: typeof content === "string" ? content : body, timestamp };
  if (role === "toolResult" && typeof value.toolCallId === "string" && typeof value.toolName === "string") {
    return { role, toolCallId: value.toolCallId, toolName: value.toolName, isError: value.isError === true, content: body, timestamp };
  }
  throw new Error("expected user, assistant or toolResult");
}

// Old context edits could hide a result while retaining its call. Repair only
// the exported baseline. New edits must still pass the strict pairing checks.
function editableItems(items: Item[]): Item[] {
  const result: Item[] = [];
  for (let i = 0; i < items.length; i++) {
    const message = items[i];
    if (message.role !== "assistant" || !message.content.some(part => part.type === "toolCall")) {
      result.push(message);
      continue;
    }
    const paired = new Map<string, string>();
    for (let j = i + 1; j < items.length; j++) {
      const next = items[j];
      if (next.role !== "toolResult") break;
      paired.set(next.toolCallId, next.toolName);
    }
    const content = message.content.filter(part => part.type !== "toolCall" || paired.get(part.id) === part.name);
    if (content.length === message.content.length) result.push(message);
    else if (content.some(part => part.type !== "thinking")) {
      result.push({ ...message, content, stopReason: content.some(part => part.type === "toolCall") ? "toolUse" : "stop" });
    }
  }
  return result;
}

function parseTranscript(raw: string, original: Item[], ctx: ExtensionContext): Item[] | undefined {
  let file: unknown;
  try { file = JSON.parse(raw); } catch { throw new Error("invalid JSON"); }
  if (!object(file) || !Array.isArray(file.items)) throw new Error("expected an items array");
  const originals = new Map<string, Item[]>();
  for (const message of original) {
    const key = JSON.stringify(visibleItem(message));
    const matches = originals.get(key) ?? [];
    matches.push(message);
    originals.set(key, matches);
  }
  const pending = new Map<string, string>();
  const items = file.items.map((value: unknown, index: number) => {
    try {
      const message = originals.get(JSON.stringify(value))?.shift() ?? parseItem(value, ctx);
      if (message.role === "toolResult") {
        if (pending.get(message.toolCallId) !== message.toolName) throw new Error("unmatched tool result");
        pending.delete(message.toolCallId);
      } else {
        if (pending.size) throw new Error("missing tool result");
        if (message.role === "assistant") for (const block of message.content) {
          if (block.type !== "toolCall") continue;
          if (pending.has(block.id)) throw new Error("duplicate tool call");
          pending.set(block.id, block.name);
        }
      }
      return message;
    } catch (error) {
      throw new Error("items[" + index + "]: " + (error as Error).message);
    }
  });
  if (pending.size) throw new Error("missing tool result");
  if (items.length === original.length && items.every((item, i) => item === original[i])) return;
  return items;
}

function conversation(messages: Parameters<typeof convertToLlm>[0]) {
  return convertToLlm(messages).filter((message): message is Item => message.role !== "system");
}

function readSnapshot(path: string) {
  if (!lstatSync(path).isFile()) throw new Error("expected a regular file");
  return readFileSync(path, "utf8");
}

function writeSnapshot(path: string, raw: string) {
  const tmp = path + ".tmp";
  try {
    writeFileSync(tmp, raw, { mode: 0o600, flag: "wx" });
    renameSync(tmp, path);
  } finally {
    rmSync(tmp, { force: true });
  }
}

type EditSummary = { before: number; after: number; restored?: boolean };

function editLabel({ before, after, restored }: EditSummary) {
  const title = restored ? "FreeHand · Restored" : "FreeHand";
  return title + " · " + formatTokens(before) + " → " + formatTokens(after);
}

function itemTokens(items: Item[]) {
  return items.reduce((total, message) => total + estimateMessageTokens(message), 0);
}

export default function (pi: ExtensionAPI) {
  const widgetState: ContextWidgetState = { expanded: false };
  let directory: string | undefined;
  let snapshot: { throughId: string; items: Item[]; raw: string; baseline: Item[] } | undefined;
  let notice = "";
  let turn = 1;
  let watcher: FSWatcher | undefined;
  let editing = false;

  pi.registerEntryRenderer<{ summary?: EditSummary }>(transcriptType, (entry, _options, theme) => {
    const summary = entry.data?.summary;
    if (!summary) return;
    return new Text(theme.fg(summary.restored ? "warning" : "accent", editLabel(summary)), 0, 0);
  });

  function showEditing(ctx: ExtensionContext, active: boolean) {
    editing = active;
    const text = active ? "FreeHand · Editing context…" : undefined;
    if (ctx.mode === "tui") ctx.ui.setWidget("envy-freehand-edit", text ? [text] : undefined);
    else ctx.ui.setStatus("envy-freehand-edit", text);
  }

  function stopWatching(ctx: ExtensionContext) {
    watcher?.close();
    watcher = undefined;
    if (editing) showEditing(ctx, false);
  }

  function watchEdits(ctx: ExtensionContext) {
    if (!directory || !ctx.hasUI || (ctx.mode !== "rpc" && ctx.mode !== "tui")) return;
    // Watch the directory so an atomic rename is visible too. The final read
    // at turn_end is authoritative even if the platform cannot watch files.
    try {
      const current = watch(directory, { persistent: false }, (_, name) => {
        if (current !== watcher || editing || name !== "transcript.json" || !snapshot) return;
        // macOS can deliver our own snapshot rename after the watcher starts.
        try {
          if (readSnapshot(path()) === snapshot.raw) return;
        } catch { return; } // The file may be mid-replacement. Retry at turn_end.
        showEditing(ctx, true);
      });
      watcher = current;
      current.on("error", () => { if (watcher === current) stopWatching(ctx); });
    } catch { /* File watching is optional. */ }
  }

  function report(ctx: ExtensionContext, before: number, items: Item[], restored = false): EditSummary {
    const summary = { before, after: itemTokens(items), restored };
    if (ctx.mode === "rpc") ctx.ui.notify(editLabel(summary), restored ? "warning" : "info");
    return summary;
  }

  function path() {
    directory ??= mkdtempSync(join(tmpdir(), "pi-freehand-"));
    return join(directory, "transcript.json");
  }

  pi.on("before_agent_start", event => {
    event.systemPromptOptions.sections.freehand =
      'Your editable context is ' + JSON.stringify(path()) + ' (JSON {"items":[...]}). '
      + 'Each item has role user, assistant or toolResult and content (text or Pi blocks). '
      + 'You can remove, rewrite, insert or reorder items in one shell script via tools.bash. Keep tool calls paired with their results. '
      + 'Pi applies the file before the next request, retaining new messages, system instructions and tools.';
  });
  pi.on("turn_start", event => { turn = event.turnIndex + 1; });

  // Mirror the canonical branch, excluding transient request-only extension messages.
  pi.on("context_with_system", (event, ctx) => {
    stopWatching(ctx);
    snapshot = undefined;
    const throughId = ctx.sessionManager.getLeafId();
    if (throughId) {
      const baseline = conversation(ctx.sessionManager.buildSessionProjection().messages);
      const items = editableItems(baseline);
      const raw = JSON.stringify({ items: items.map(visibleItem) }) + "\n";
      try {
        writeSnapshot(path(), raw);
        snapshot = { throughId, items, raw, baseline };
        watchEdits(ctx);
      } catch {
        notice = "transcript unavailable this turn";
      }
    }
    const content = usageLine(ctx, pi, turn, snapshot?.items ?? []) + (notice ? " | " + notice : "");
    notice = "";
    return { messages: [...event.messages, {
      role: "custom", customType: "envy-freehand-usage", content, display: false, timestamp: Date.now(),
    }] };
  });

  pi.on("turn_end", (event, ctx) => {
    refreshStatus(ctx, pi, widgetState);
    stopWatching(ctx);
    const before = snapshot;
    snapshot = undefined;
    if (!before) return;
    // Undo only an immediately rejected transcript. Leave transport retries,
    // cancellation and context overflow recovery to Pi.
    if (event.outcome === "error" && event.message.role === "assistant" && !isContextOverflow(event.message)
      && /\b(?:400|422|invalid_request_error|invalid_argument)\b/i.test(event.message.errorMessage ?? "")) {
      const branch = ctx.sessionManager.getBranch();
      const latest = branch.slice(0, branch.findIndex(entry => entry.id === before.throughId) + 1)
        .findLast(entry => entry.type === "compaction" || entry.type === "message" && entry.message.role === "assistant"
          || entry.type === "custom" && entry.customType === transcriptType);
      if (latest?.type === "custom" && object(latest.data) && typeof latest.data.throughId === "string") {
        const throughId = latest.data.throughId;
        const items = conversation(buildSessionProjection(branch, throughId).messages);
        notice = "provider rejected edit, previous context restored";
        const edited = Array.isArray(latest.data.items) ? latest.data.items : before.baseline;
        const summary = report(ctx, itemTokens(edited), items, true);
        return { entries: [...event.entries,
          { type: "custom", customType: transcriptType, data: { throughId, items, summary } },
          { type: "context_edit", targetId: event.messageEntryId, replacement: null },
        ] };
      }
    }
    if (event.outcome !== "completed") return;
    const file = path();
    try {
      const raw = readSnapshot(file);
      if (raw === before.raw) return;
      const items = parseTranscript(raw, before.items, ctx);
      if (!items) return;
      const summary = report(ctx, itemTokens(before.baseline), items);
      notice = "edited " + before.items.length + " -> " + items.length + " items (~"
        + formatTokens(summary.before) + " -> " + formatTokens(summary.after) + " tokens)";
      return { entries: [...event.entries, {
        type: "custom", customType: transcriptType, data: { throughId: before.throughId, items, summary },
      }] };
    } catch (error) {
      const reason = error instanceof Error && !("code" in error) ? error.message : "file unavailable";
      notice = "edit ignored: " + reason;
      if (ctx.hasUI) ctx.ui.notify("FreeHand · Edit rejected · " + reason, "warning");
      try { writeSnapshot(file, before.raw); } catch { /* The next request retries from the active branch. */ }
    }
  });

  pi.on("session_shutdown", (_event, ctx) => {
    if (watcher || editing) stopWatching(ctx);
    snapshot = undefined;
    notice = "";
    if (directory) rmSync(directory, { recursive: true, force: true });
    directory = undefined;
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
}
