import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { after, test } from "node:test";

const [extensionPath, nodeModules] = process.argv.slice(2);
assert.ok(extensionPath && nodeModules, "Usage: node pi-freehand.mjs <extension> <Pi node_modules>");

const root = fs.mkdtempSync(path.join(os.tmpdir(), "envy-pi-freehand-"));
const agentDir = path.join(root, "agent");
const cwd = path.join(root, "project");
fs.mkdirSync(path.join(agentDir, "extensions"), { recursive: true });
fs.mkdirSync(cwd, { recursive: true });
for (const key of Object.keys(process.env)) delete process.env[key];
Object.assign(process.env, {
  HOME: path.join(root, "home"),
  TMPDIR: path.join(root, "tmp"),
  PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
  PI_CODING_AGENT_DIR: agentDir,
  PI_OFFLINE: "1",
});
fs.mkdirSync(process.env.HOME, { recursive: true });
fs.mkdirSync(process.env.TMPDIR, { recursive: true });
fs.symlinkSync(fs.realpathSync(extensionPath), path.join(agentDir, "extensions/envy-freehand.ts"));
fs.writeFileSync(path.join(agentDir, "settings.json"), JSON.stringify({
  retry: { enabled: false },
  compaction: { enabled: false },
}));
globalThis.fetch = () => { throw new Error("Network access is forbidden in FreeHand tests"); };

const hostPath = path.join(nodeModules, "@earendil-works/pi-coding-agent/dist");
const host = await import(pathToFileURL(path.join(hostPath, "index.js")));
const ai = await import(pathToFileURL(path.join(nodeModules, "@earendil-works/pi-ai/dist/index.js")));
const loaded = await host.discoverAndLoadExtensions([], cwd, agentDir);
assert.deepEqual(loaded.errors, []);
const extension = loaded.extensions.find(candidate => candidate.tools.has("context_freehand"));
assert.ok(extension, "the FreeHand extension must be discovered");
const tool = extension.tools.get("context_freehand");
assert.ok(tool, "context_freehand must be registered");

const manager = host.SessionManager.inMemory(cwd);
const statuses = [];
loaded.runtime.getSettings = () => ({});
const rpcWidgets = [];
const context = {
  cwd,
  mode: "rpc",
  hasUI: true,
  model: { contextWindow: 10000 },
  sessionManager: manager,
  getContextUsage: () => ({ tokens: 1200, contextWindow: 10000, percent: 12 }),
  ui: {
    setStatus: (key, text) => statuses.push({ key, text }),
    setWidget: (key, lines) => rpcWidgets.push({ key, lines }),
  },
};

const applyBoundary = (boundary) => {
  for (const draft of boundary?.entries ?? []) {
    switch (draft.type) {
      case "context_edit":
        manager.appendContextEdit(draft.targetId, draft.replacement);
        break;
      case "custom_message":
        manager.appendCustomMessageEntry(draft.customType, draft.content, draft.display, draft.details);
        break;
      case "compaction":
        manager.appendCompaction(draft.summary, draft.firstKeptEntryId, 1200, draft.details, true, draft.usage);
        break;
      default:
        throw new Error("Unexpected boundary draft " + draft.type);
    }
  }
};

const runTool = (params) => tool.definition.execute("test-call", params, undefined, undefined, context);
const finishTurn = async () => {
  const handlers = extension.handlers.get("turn_end") ?? [];
  assert.equal(handlers.length, 1);
  const prior = { type: "custom", customType: "other-extension" };
  const boundary = await handlers[0]({
    type: "turn_end",
    outcome: "completed",
    entries: [prior],
    context: { canContinue: true },
  }, context);
  assert.equal(boundary.entries[0], prior, "preserve earlier extensions' drafts");
  assert.equal(boundary.continue, undefined, "leave continuation to Pi");
  applyBoundary({ entries: boundary.entries.slice(1) });
};

const firstId = manager.appendMessage({ role: "user", content: "A long historical request that can be recalled.", timestamp: Date.now() });
const secondId = manager.appendMessage({ role: "user", content: "The active task needs a concise replacement.", timestamp: Date.now() + 1 });

const cleanup = async () => {
  fs.rmSync(root, { recursive: true, force: true });
};
after(cleanup);

test("status and inspect expose bounded native session state", async () => {
  const status = await runTool({ operation: "status" });
  assert.match(status.content[0].text, /ctx 12% 1\.2k\/10k/);
  assert.match(status.content[0].text, new RegExp(firstId));
  assert.ok(statuses.some(statusUpdate => statusUpdate.key === "envy-freehand"));

  const widget = rpcWidgets.at(-1);
  assert.equal(widget.key, "envy-freehand-context");
  const snapshot = JSON.parse(widget.lines[0]);
  assert.equal(snapshot.version, 1);
  assert.equal(snapshot.autoCompact, true);
  assert.equal(snapshot.tokens, 1200);
  assert.equal(snapshot.contextWindow, 10000);
  assert.equal(Object.values(snapshot.parts).reduce((sum, n) => sum + n, 0), 1200);
  assert.doesNotMatch(widget.lines[0], /historical request/);

  const inspect = await runTool({ operation: "inspect", entryId: firstId });
  assert.match(inspect.content[0].text, new RegExp(firstId));
  assert.match(inspect.content[0].text, /historical request/);
});

test("context widget defaults narrow and expands on click", async () => {
  const widgetManager = host.SessionManager.inMemory(cwd);
  widgetManager.appendMessage({ role: "user", content: "A request for the context widget.", timestamp: Date.now() });
  widgetManager.appendMessage({
    role: "assistant",
    content: [{ type: "toolCall", id: "widget-tool", name: "bash", arguments: { command: "true" } }],
    api: "envy-offline-api",
    provider: "envy-offline",
    model: "offline",
    usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    stopReason: "toolUse",
    timestamp: Date.now() + 1,
  });
  widgetManager.appendMessage({
    role: "toolResult",
    toolCallId: "widget-tool",
    toolName: "bash",
    content: [{ type: "text", text: "tool result" }],
    isError: false,
    timestamp: Date.now() + 2,
  });

  const widgets = [];
  let renderRequests = 0;
  const widgetContext = {
    ...context,
    mode: "tui",
    sessionManager: widgetManager,
    getSystemPrompt: () => "A system prompt for the context widget.",
    ui: {
      ...context.ui,
      setWidget: (key, content, options) => widgets.push({ key, content, options }),
    },
  };
  const handler = extension.handlers.get("session_start")?.[0];
  assert.ok(handler);
  await handler({ type: "session_start" }, widgetContext);
  assert.equal(widgets.length, 1);
  assert.equal(widgets[0].key, "envy-freehand-context");
  assert.equal(widgets[0].options.placement, "aboveEditor");

  const tui = { requestRender: () => { renderRequests++; } };
  const theme = { fg: (_color, text) => text };
  const widget = widgets[0].content(tui, theme);
  const narrowLines = widget.render(120);
  assert.equal(narrowLines.length, 1);
  const narrow = narrowLines.join("\n");
  assert.match(narrow, /click to expand/);
  assert.doesNotMatch(narrow, /system prompt/);

  const click = widget.handleMouse({ type: "click", button: "left", x: 0, y: 0 });
  assert.deepEqual(click, { handled: true, render: true });
  assert.equal(renderRequests, 1);
  const expandedLines = widget.render(120);
  assert.ok(expandedLines.length <= 10);
  const expanded = expandedLines.join("\n");
  assert.match(expanded, /click to collapse/);
  assert.match(expanded, /system prompt/);
  assert.match(expanded, /tools/);
  assert.match(expanded, /history messages/);
  assert.match(expanded, /tool results/);
  assert.match(expanded, /compaction summaries/);
  assert.match(expanded, /free/);

  widget.handleMouse({ type: "click", button: "left", x: 0, y: 0 });
  assert.match(widget.render(120).join("\n"), /click to expand/);
});

test("discard, recall, and shorten use append-only context edits", async () => {
  await runTool({ operation: "discard", entryId: firstId });
  await finishTurn();
  assert.equal(manager.buildSessionProjection().messages.some(message => JSON.stringify(message).includes("historical request")), false);
  assert.ok(manager.getEntry(firstId), "discard must preserve the original entry");

  await runTool({ operation: "recall", entryId: firstId });
  await finishTurn();
  assert.equal(manager.buildSessionProjection().messages.filter(message => JSON.stringify(message).includes("historical request")).length, 1);

  await runTool({ operation: "shorten", entryId: secondId, content: "Concise active task summary." });
  await finishTurn();
  const projection = manager.buildSessionProjection();
  assert.match(JSON.stringify(projection.messages), /Concise active task summary/);
  assert.doesNotMatch(JSON.stringify(projection.messages), /active task needs a concise replacement/);
});

test("checkpoint and recall preserve native compaction semantics", async () => {
  await runTool({ operation: "checkpoint", content: "Checkpoint for the next turn." });
  await finishTurn();
  const compaction = manager.getBranch().findLast(entry => entry.type === "compaction");
  assert.ok(compaction);
  assert.equal(compaction.summary, "Checkpoint for the next turn.");
  assert.ok(manager.getEntry(firstId), "checkpoint must preserve raw historical entries");

  await runTool({ operation: "recall", entryId: firstId });
  await finishTurn();
  assert.match(JSON.stringify(manager.buildSessionProjection().messages), /historical request/);
});

async function offlineSession(t, respond, compaction = { enabled: false }) {
  const realCwd = fs.mkdtempSync(path.join(root, "session-project-"));
  const loader = new host.DefaultResourceLoader({
    cwd: realCwd,
    agentDir,
    extensionFactories: [
      { name: "codemode", builtin: true, replaceable: true, factory: host.createCodemodeExtension() },
      pi => pi.registerProvider("envy-offline", {
        baseUrl: "http://invalid.test",
        apiKey: "offline-test-only",
        api: "envy-offline-api",
        streamSimple: (model, request) => {
          const { content, input = 1 } = respond(request.messages);
          const message = {
            role: "assistant",
            api: model.api,
            provider: model.provider,
            model: model.id,
            timestamp: Date.now(),
            stopReason: content[0].type === "toolCall" ? "toolUse" : "stop",
            usage: {
              input,
              output: 1,
              cacheRead: 0,
              cacheWrite: 0,
              totalTokens: input + 1,
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
            },
            content,
          };
          const output = ai.createAssistantMessageEventStream();
          output.push({ type: "start", partial: message });
          output.push({ type: "done", reason: message.stopReason, message });
          output.end();
          return output;
        },
        models: [{
          id: "offline",
          name: "offline",
          reasoning: false,
          input: ["text"],
          contextWindow: 200000,
          maxTokens: 4096,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        }],
      }),
    ],
  });
  await loader.reload();
  assert.deepEqual(loader.getExtensions().errors, []);
  const runtime = await host.ModelRuntime.create({
    authPath: path.join(agentDir, "auth.json"),
    modelsPath: path.join(agentDir, "models.json"),
  });
  const { session } = await host.createAgentSession({
    cwd: realCwd,
    agentDir,
    resourceLoader: loader,
    modelRuntime: runtime,
    settingsManager: host.SettingsManager.inMemory({
      defaultTools: ["+codemode"], codemode: { mode: "only" }, retry: { enabled: false }, compaction,
    }),
    sessionManager: host.SessionManager.inMemory(realCwd),
  });
  t.after(async () => {
    await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
    session.dispose();
  });
  await session.bindExtensions({});
  const model = new host.ModelRegistry(runtime).find("envy-offline", "offline");
  assert.ok(model);
  await session.setModel(model);
  return session;
}

const reply = text => ({ content: [{ type: "text", text }] });
const callFreehand = params => ({
  content: [{ type: "toolCall", id: "freehand-call", name: "codemode",
    arguments: { code: "return await tools.context_freehand(" + JSON.stringify(params) + ");" } }],
});

test("codemode edits reach the very next request with one transient usage line", { timeout: 60000 }, async t => {
  const requests = [];
  const session = await offlineSession(t, messages => {
    requests.push(JSON.stringify(messages));
    if (requests.length > 1) return reply("Offline FreeHand reply");
    const entry = session.sessionManager.getBranch().findLast(e => e.type === "message" && e.message.role === "user");
    return callFreehand({ operation: "discard", entryId: entry.id });
  });
  await session.prompt("Discard this prompt from the next context.");
  assert.equal(requests.length, 2);
  assert.match(requests[0], /Discard this prompt/);
  assert.doesNotMatch(requests[1], /Discard this prompt/);
  for (const [index, request] of requests.entries()) {
    assert.equal(request.split("[FreeHand]").length, 2);
    assert.ok(request.includes("[FreeHand] turn " + (index + 1) + " | context "));
    assert.match(request, /[0-9.]+k?\/200k \(\d+%\) \| free [0-9.]+k?/);
  }
  const branch = session.sessionManager.getBranch();
  const edit = branch.findLast(e => e.type === "context_edit");
  assert.ok(edit);
  assert.equal(edit.replacement, null);
  assert.equal(session.sessionManager.getEntry(edit.targetId).message.role, "user");
  assert.doesNotMatch(JSON.stringify(branch), /\[FreeHand\]/);
});

test("Pi compacts at its native threshold and continues the tool loop", { timeout: 60000 }, async t => {
  const requests = [];
  const session = await offlineSession(t, messages => {
    if (!ai.getCurrentTools(messages).length) return reply("Offline compaction summary");
    requests.push(JSON.stringify(messages));
    if (requests.length === 2) return { ...callFreehand({ operation: "status" }), input: 175000 };
    return reply("Offline normal reply");
  }, { enabled: true, reserveTokens: 40960, keepRecentTokens: 1 });
  const ends = [];
  session.subscribe(event => { if (event.type === "compaction_end") ends.push(event); });
  await session.prompt("First task with older history.");
  await session.prompt("Check status and continue.");
  assert.equal(ends.length, 1);
  assert.equal(ends[0].reason, "threshold");
  assert.equal(ends[0].aborted, false);
  assert.ok(ends[0].result);
  assert.equal(requests.length, 3);
  assert.match(requests[2], /Offline compaction summary/);
  assert.match(requests[2], /\[FreeHand\].*context \?\/200k .*free \?/);
});

test("recall across a checkpoint keeps text without replaying native tool calls", async () => {
  const text = { type: "text", text: "A finding from an earlier turn." };
  const call = { type: "toolCall", id: "old-call", name: "read", arguments: { path: "example" } };
  const append = content => manager.appendMessage({ role: "assistant", content, timestamp: Date.now() });
  const mixed = append([text, call]);
  const onlyCall = append([call]);
  await runTool({ operation: "checkpoint", content: "Progress so far." });
  await finishTurn();
  await runTool({ operation: "recall", entryId: mixed });
  await finishTurn();
  const recalled = manager.getBranch().at(-1);
  assert.equal(recalled.type, "custom_message");
  assert.deepEqual(recalled.content, [text]);
  await assert.rejects(runTool({ operation: "recall", entryId: onlyCall }), /no text or images/);
});

test("legacy session entries remain readable after resume", async () => {
  const legacyFile = path.join(root, "legacy-session.jsonl");
  const timestamp = new Date().toISOString();
  fs.writeFileSync(legacyFile, [
    JSON.stringify({ type: "session", version: 1, id: "legacy-session", timestamp, cwd }),
    JSON.stringify({
      type: "message",
      id: "legacy-message",
      parentId: null,
      timestamp,
      message: { role: "user", content: "Legacy session request" },
    }),
  ].join("\n") + "\n");

  const legacyManager = host.SessionManager.open(legacyFile, root, cwd);
  const legacyContext = { ...context, sessionManager: legacyManager };
  const legacyEntry = legacyManager.getBranch()[0];
  assert.ok(legacyEntry);
  const status = await tool.definition.execute("legacy-status", { operation: "status" }, undefined, undefined, legacyContext);
  assert.match(status.content[0].text, /Active projection messages: 1/);
  assert.match(status.content[0].text, new RegExp(legacyEntry.id));
  const inspect = await tool.definition.execute("legacy-inspect", { operation: "inspect", entryId: legacyEntry.id }, undefined, undefined, legacyContext);
  assert.match(inspect.content[0].text, /Legacy session request/);
});

test("FreeHand reports Pi's compaction settings without intercepting compaction", async () => {
  assert.equal(extension.flags.has("freehand-auto-compact"), false);
  assert.equal(extension.handlers.has("session_before_compact"), false);
  loaded.runtime.getSettings = () => ({ compaction: { enabled: false } });
  const status = await runTool({ operation: "status" });
  assert.match(status.content[0].text, /auto-threshold=off/);
  assert.equal(JSON.parse(rpcWidgets.at(-1).lines[0]).autoCompact, false);
});
