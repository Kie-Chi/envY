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

type ContextSource = { kind: ContextPart; label: string; tokens: number; file?: string };
type ContextSample = {
  at: number;
  tokens: number;
  contextWindow: number | null;
  parts: Record<ContextPart, number>;
  sources: ContextSource[];
};

const MAX_SOURCES = 32;
const MAX_SNAPSHOTS = 12;
const contextParts: ContextPart[] = ["system", "tools", "history", "results", "summaries", "other"];

type ContextWidgetState = {
  expanded: boolean;
  breakdown?: ContextBreakdown;
  systemSources: ContextSource[];
  hiddenTools: Set<string>;
  snapshots: ContextSample[];
  lastStatus?: string;
  lastUsage?: string;
  lastLeaf?: string | null;
  edited?: boolean;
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

// Only structured metadata can become a label. Never extract text from prompts or commands.
function safeName(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length > 48) return;
  if (!/^[\p{L}\p{N}_][\p{L}\p{N}_.-]{0,47}$/u.test(value) || Buffer.byteLength(value) > 48) return;
  if (/^(?:sk-|gh[pousr]_|github_pat_|xox[baprs]-|AKIA)|(?:secret|token|password|credential|id_rsa|id_ed25519)|\.(?:key|pem|p12)$|[a-z\d]{28}/i.test(value)) return;
  return value;
}

function fileName(path: unknown): string | undefined {
  if (typeof path !== "string" || /[?#\r\n]|:\/\//.test(path)) return;
  if (/[\\/]pi-freehand-[^\\/]+[\\/]transcript\.json$/.test(path)) return;
  return safeName(path.slice(Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\")) + 1));
}

function toolFile(call: { name: string; arguments?: ToolCall["arguments"] }): string | undefined {
  return ["read", "edit", "write"].includes(call.name) ? fileName(call.arguments?.path) : undefined;
}

// Keep the largest contributors per category while scanning, even on very long branches.
function keepSource(sources: ContextSource[], source: ContextSource) {
  if (source.tokens <= 0) return;
  if (sources.length === MAX_SOURCES && sources[MAX_SOURCES - 1].tokens >= source.tokens) return;
  const index = sources.findIndex(other => other.tokens < source.tokens);
  sources.splice(index < 0 ? sources.length : index, 0, source);
  if (sources.length > MAX_SOURCES) sources.pop();
}

function contextSources(groups: Record<ContextPart, ContextSource[]>, estimates: Record<ContextPart, number>,
  parts: Record<ContextPart, number>) {
  const sources: ContextSource[] = [];
  const remainder: Record<ContextPart, string> = {
    system: "Other instructions", tools: "Other tools", history: "Other messages",
    results: "Other results", summaries: "Other summaries", other: "Unattributed",
  };
  // Reserve one aggregate row per category so truncated and scaled rows still add up.
  const leaders = contextParts.flatMap(kind => groups[kind].slice(0, 1));
  const others = contextParts.flatMap(kind => groups[kind].slice(1)).sort((a, b) => b.tokens - a.tokens);
  const selected = new Set([...leaders, ...others].slice(0, MAX_SOURCES - contextParts.length));
  for (const kind of contextParts) {
    let measured = 0;
    let allocated = 0;
    for (const source of groups[kind]) {
      if (!selected.has(source)) break;
      measured += source.tokens;
      const next = Math.round(measured / estimates[kind] * parts[kind]);
      if (next > allocated) sources.push({ ...source, tokens: next - allocated });
      allocated = next;
    }
    if (parts[kind] > allocated) sources.push({ kind, label: remainder[kind], tokens: parts[kind] - allocated });
  }
  return sources.sort((a, b) => b.tokens - a.tokens);
}

function buildContextBreakdown(ctx: ExtensionContext, pi: ExtensionAPI, state: ContextWidgetState,
  projection: ReturnType<typeof buildSessionProjection>, tokens: number | null, contextWindow: number | null) {
  const estimates: Record<ContextPart, number> = { system: 0, tools: 0, history: 0, results: 0, summaries: 0, other: 0 };
  const groups: Record<ContextPart, ContextSource[]> = { system: [], tools: [], history: [], results: [], summaries: [], other: [] };
  const rpc = ctx.mode === "rpc";
  function add(kind: ContextPart, label: string, amount: number, file?: string) {
    estimates[kind] += amount;
    if (rpc) keepSource(groups[kind], { kind, label, tokens: amount, ...(file ? { file } : {}) });
  }
  let system = 0;
  try { system = estimateTextTokens(ctx.getSystemPrompt()); } catch { /* Not available during startup. */ }
  for (const source of state.systemSources) {
    const amount = Math.min(source.tokens, system);
    add("system", source.label, amount, source.file);
    system -= amount;
  }
  add("system", "System prompt", system);
  let toolCount = 0;
  try {
    const active = new Set(pi.getActiveTools());
    for (const tool of pi.getAllTools()) {
      if (!active.has(tool.name) || state.hiddenTools.has(tool.name)) continue;
      const size = estimateTextTokens([tool.name, tool.description, JSON.stringify(tool.parameters)].join("\n"));
      add("tools", safeName(tool.name) ?? "Tool", size);
      toolCount++;
    }
  } catch { /* The tool registry may not be bound yet. */ }

  const files = new Map<string, string>();
  let index = 0;
  for (const message of projection.messages) {
    if (message.role === "system") continue;
    const amount = estimateMessageTokens(message);
    const number = " #" + (++index);
    if (message.role === "compactionSummary" || message.role === "branchSummary") {
      add("summaries", (message.role === "compactionSummary" ? "Compaction" : "Branch summary") + number, amount);
    } else if (message.role === "bashExecution") {
      add("results", "Bash" + number, amount);
    } else if (!rpc) {
      add(message.role === "toolResult" ? "results" : "history", "", amount);
    } else if (message.role === "assistant") {
      files.clear();
      const calls = message.content.filter(block => block.type === "toolCall");
      for (const call of calls) {
        const file = toolFile(call);
        if (file && files.size < MAX_SOURCES) files.set(call.id, file);
      }
      const tool = calls.length > 1 ? calls.length + " calls" : calls.length ? safeName(calls[0].name) : undefined;
      add("history", "Assistant" + number + (tool ? " · " + tool : ""), amount,
        calls.length === 1 ? files.get(calls[0].id) : undefined);
    } else if (message.role === "toolResult" || message.role === "user" || message.role === "custom") {
      const result = message.role === "toolResult";
      const kind = result ? "results" : "history";
      const name = result ? safeName(message.toolName) ?? "Tool result" : message.role === "user" ? "User" : "Custom";
      const nested = result && message.nestedCalls?.complete && message.nestedCalls.calls.length === 1
        ? message.nestedCalls.calls[0] : undefined;
      const file = result ? files.get(message.toolCallId) ?? (nested && toolFile(nested)) : undefined;
      const images = typeof message.content === "string" ? [] : message.content.filter(block => block.type === "image");
      const attachmentTokens = images.length ? estimateMessageTokens({ role: "user", content: images, timestamp: 0 }) : 0;
      if (attachmentTokens) add(kind, name + number + " · " + images.length + (images.length === 1 ? " image" : " images"), attachmentTokens, file);
      add(kind, name + number, amount - attachmentTokens, file);
    } else {
      add("history", "Message" + number, amount);
    }
  }

  const estimatedTotal = Object.values(estimates).reduce((total, value) => total + value, 0);
  const total = tokens ?? estimatedTotal;
  const scale = tokens != null && estimatedTotal > tokens && estimatedTotal > 0
    ? tokens / estimatedTotal
    : 1;
  let measured = 0;
  let allocated = 0;
  const parts = { ...estimates };
  for (const key of contextParts) {
    measured += estimates[key];
    const next = Math.round(measured * scale);
    parts[key] = next - allocated;
    allocated = next;
  }
  parts.other += total - allocated;

  return {
    tokens,
    contextWindow,
    parts,
    free: contextWindow == null || tokens == null ? null : Math.max(0, contextWindow - tokens),
    toolCount,
    sources: rpc ? contextSources(groups, estimates, parts) : [],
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
  const parts = contextParts;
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

function refreshStatus(ctx: ExtensionContext, pi: ExtensionAPI, state: ContextWidgetState) {
  const autoCompact = pi.getSettings().compaction?.enabled ?? true;
  const projection = ctx.sessionManager.buildSessionProjection();
  const usage = ctx.getContextUsage();
  const tokens = usage?.tokens ?? null;
  const contextWindow = usage?.contextWindow ?? ctx.model?.contextWindow ?? null;
  const active = projection.entries.filter(entry => entry.messages.length > 0).length;
  const history = ctx.sessionManager.getBranch().length;
  const percent = usage?.percent == null ? "?" : Math.round(usage.percent) + "%";
  const status = "ctx " + percent + " " + formatTokens(tokens) + "/" + formatTokens(contextWindow)
    + " · active " + active + " · history " + history + " · auto-threshold=" + (autoCompact ? "on" : "off");
  if (ctx.mode !== "rpc" || status !== state.lastStatus) ctx.ui.setStatus("envy-freehand", status);
  if (!ctx.hasUI || (ctx.mode !== "tui" && ctx.mode !== "rpc")) return;
  const breakdown = buildContextBreakdown(ctx, pi, state, projection, tokens, contextWindow);
  state.breakdown = breakdown;
  if (ctx.mode === "rpc") {
    state.lastStatus = status;
    state.lastLeaf = ctx.sessionManager.getLeafId();
    state.edited = false;
    const { parts, toolCount, sources } = breakdown;
    const current = { version: 1, tokens, contextWindow, parts, toolCount, active, history, autoCompact, sources };
    const key = JSON.stringify(current);
    if (state.lastUsage === key) return;
    state.lastUsage = key;
    // Only completed samples travel in history. The current point already has full source detail.
    ctx.ui.setWidget(CONTEXT_WIDGET_KEY, [JSON.stringify({ ...current, snapshots: state.snapshots })]);
    if (!active) return;
    state.snapshots.push({
      at: Date.now(),
      tokens: tokens ?? Object.values(parts).reduce((sum, value) => sum + value, 0),
      contextWindow, parts, sources: sources.slice(0, 6),
    });
    if (state.snapshots.length > MAX_SNAPSHOTS) state.snapshots.shift();
  } else {
    ctx.ui.setWidget(CONTEXT_WIDGET_KEY, (tui, theme) => renderContextWidget(tui, theme, state), { placement: "aboveEditor" });
  }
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
  function newWidgetState(): ContextWidgetState {
    return { expanded: false, systemSources: [], hiddenTools: new Set(), snapshots: [] };
  }
  let widgetState = newWidgetState();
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
    if (ctx.mode === "rpc") {
      widgetState.edited = true;
      ctx.ui.notify(editLabel(summary), restored ? "warning" : "info");
    }
    return summary;
  }

  function path() {
    directory ??= mkdtempSync(join(tmpdir(), "pi-freehand-"));
    return join(directory, "transcript.json");
  }

  pi.on("before_agent_start", (event, ctx) => {
    if (ctx.mode === "rpc" && ctx.hasUI) {
      const options = event.systemPromptOptions;
      widgetState.hiddenTools = new Set(options.hiddenTools);
      const sources: ContextSource[] = [];
      if (options.forceSystemPrompt === undefined) {
        for (const { path, content } of options.contextFiles ?? []) {
          const file = fileName(path);
          keepSource(sources, { kind: "system", label: "Project instructions", tokens: estimateTextTokens(content),
            ...(file ? { file } : {}) });
        }
        if (options.selectedTools?.some(tool => tool === "read" || tool === "bash")) {
          for (const skill of options.skills ?? []) {
            if (skill.disableModelInvocation) continue;
            const name = safeName(skill.name);
            const file = fileName(skill.filePath);
            keepSource(sources, { kind: "system", label: name ? "Skill · " + name : "Skill",
              tokens: estimateTextTokens(skill.name + skill.description + skill.filePath), ...(file ? { file } : {}) });
          }
        }
      }
      widgetState.systemSources = sources;
    }
    event.systemPromptOptions.sections.freehand =
      'Your editable context is ' + JSON.stringify(path()) + ' (JSON {"items":[...]}). '
      + 'Each item has role user, assistant or toolResult and content (text or Pi blocks). '
      + 'You can remove, rewrite, insert or reorder items in one shell script via tools.bash. Keep tool calls paired with their results. '
      + 'Pi applies the file before the next request, retaining new messages, system instructions and tools.';
  });
  pi.on("turn_start", event => { turn = event.turnIndex + 1; });

  // Mirror the canonical branch, excluding transient request-only extension messages.
  pi.on("context_with_system", (event, ctx) => {
    // Pi commits turn_end drafts only after all handlers have returned.
    if (widgetState.edited) refreshStatus(ctx, pi, widgetState);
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
    widgetState = newWidgetState();
    if (watcher || editing) stopWatching(ctx);
    snapshot = undefined;
    notice = "";
    if (directory) rmSync(directory, { recursive: true, force: true });
    directory = undefined;
  });

  const updateStatus = (_event: unknown, ctx: ExtensionContext) => {
    refreshStatus(ctx, pi, widgetState);
  };
  const resetStatus = (_event: unknown, ctx: ExtensionContext) => {
    widgetState = newWidgetState();
    refreshStatus(ctx, pi, widgetState);
  };
  pi.on("session_start", resetStatus);
  pi.on("session_tree", resetStatus);
  // Pi clears run-specific instructions before settling. Reuse the measured turn
  // unless an edit, recovery, or queued message moved the branch after turn_end.
  const refreshBranch = (_event: unknown, ctx: ExtensionContext) => {
    if (ctx.mode === "rpc" && widgetState.lastLeaf === ctx.sessionManager.getLeafId()) return;
    refreshStatus(ctx, pi, widgetState);
  };
  pi.on("session_before_compact", (event, ctx) => {
    if (ctx.mode === "rpc" && ctx.hasUI) refreshBranch(event, ctx);
  });
  pi.on("session_compact", updateStatus);
  pi.on("session_compact_failed", updateStatus);
  pi.on("agent_start", updateStatus);
  pi.on("model_select", updateStatus);
  pi.on("agent_settled", refreshBranch);
}
