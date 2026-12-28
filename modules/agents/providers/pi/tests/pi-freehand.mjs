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
const shellPath = process.env.PATH;
for (const key of Object.keys(process.env)) delete process.env[key];
Object.assign(process.env, {
  HOME: path.join(root, "home"),
  TMPDIR: path.join(root, "tmp"),
  PATH: shellPath,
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
const extension = loaded.extensions.find(candidate => candidate.path.endsWith("envy-freehand.ts"));
assert.ok(extension);
assert.equal(extension.tools.has("context_freehand"), false);
const hook = name => extension.handlers.get(name)[0];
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

after(() => fs.rmSync(root, { recursive: true, force: true }));

test("RPC reports aggregate usage without disclosing messages", async () => {
  manager.appendMessage({ role: "user", content: "historical request", timestamp: Date.now() });
  await hook("session_start")({}, context);
  assert.match(statuses.at(-1).text, /ctx 12% 1\.2k\/10k/);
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

});

test("RPC attributes only safe metadata and bounds scaled source rows and snapshots", async t => {
  const sessionManager = host.SessionManager.inMemory(cwd);
  const timestamp = Date.now();
  const image = { type: "image", data: "private-image-data", mimeType: "image/png" };
  const content = [{ type: "text", text: "private result ".repeat(12) }];
  sessionManager.appendMessage({ role: "user", content: [...content, image], timestamp });
  const call = (id, path) => ({ type: "toolCall", name: "read", id, arguments: { path } });
  const calls = [call("ok", "C:\\private-dir\\example.ts"), call("bad", "/private-dir/.env"),
    call("query", "https://private-host/filename?x=private"), call("key", "/private-dir/sk-private.key")];
  sessionManager.appendMessage({ role: "assistant", content: calls, timestamp });
  for (const { id } of calls) sessionManager.appendMessage({ role: "toolResult", toolName: "read",
    toolCallId: id, content, timestamp, isError: false });
  sessionManager.appendMessage({ role: "toolResult", toolName: "codemode", toolCallId: "nested", content,
    nestedCalls: { complete: true, calls: [call("inner", "/private-dir/nested.ts")] }, timestamp, isError: false });
  sessionManager.appendMessage({ role: "toolResult", toolName: "sk-private", toolCallId: "redact",
    content, timestamp, isError: false });
  const { getActiveTools, getAllTools } = loaded.runtime;
  loaded.runtime.getActiveTools = () => ["read", "hidden", "bad/name"];
  loaded.runtime.getAllTools = () => ["read", "hidden", "inactive", "bad/name"].map(name => ({
    name, description: "private tool description", parameters: { example: "private argument" },
  }));
  let tokens = 1000;
  const ctx = { ...context, sessionManager, getSystemPrompt: () => "private prompt ".repeat(100),
    getContextUsage: () => ({ tokens, contextWindow: 10000 }) };
  t.after(async () => {
    Object.assign(loaded.runtime, { getActiveTools, getAllTools });
    await hook("session_shutdown")({}, ctx);
  });
  await hook("session_start")({}, ctx);
  const options = { sections: {}, hiddenTools: ["hidden"], selectedTools: ["read"],
    contextFiles: [{ path: "/private-dir/AGENTS.md", content: "private instruction" }],
    skills: [{ name: "example", description: "private skill", filePath: "/private-dir/example/SKILL.md" },
      { name: "hidden", disableModelInvocation: true }],
  };
  await hook("before_agent_start")({ systemPromptOptions: options }, ctx);
  await hook("agent_start")({}, ctx);
  const current = () => JSON.parse(rpcWidgets.at(-1).lines[0]);
  const usage = current();
  const { sources } = usage;
  assert.equal(usage.toolCount, 2);
  assert.ok(sources.some(s => s.kind === "tools" && s.label === "read"));
  assert.ok(sources.some(s => s.kind === "system" && s.file === "AGENTS.md"));
  assert.ok(sources.some(s => s.kind === "system" && s.label.includes("example") && s.file === "SKILL.md"));
  assert.ok(sources.some(s => s.kind === "history" && /User #1.*image/.test(s.label)));
  assert.ok(sources.some(s => s.kind === "history" && /Assistant #2/.test(s.label)));
  assert.ok(sources.some(s => s.kind === "results" && s.file === "example.ts" && /read #3/.test(s.label)));
  assert.ok(sources.some(s => s.kind === "results" && s.file === "nested.ts"));
  assert.doesNotMatch(JSON.stringify(usage), /private|hidden|inactive|bad\/name|\.env|filename/);
  const count = rpcWidgets.length;
  await hook("agent_settled")({}, ctx);
  assert.equal(rpcWidgets.length, count);
  for (let i = 0; i < 150; i++) sessionManager.appendMessage({ role: "user", content, timestamp });
  for (tokens = 1201; tokens <= 1220; tokens++) await hook("turn_end")({ outcome: "completed" }, ctx);
  const latest = current();
  assert.deepEqual(latest.snapshots.map(s => s.tokens), Array.from({ length: 12 }, (_, i) => 1208 + i));
  assert.ok(latest.snapshots.every(s => s.sources.length <= 6 && s.at >= timestamp && s.at <= Date.now()));
  assert.ok(Buffer.byteLength(rpcWidgets.at(-1).lines[0]) <= 24 * 1024);
  for (const data of [usage, latest]) {
    assert.ok(data.sources.length <= 32);
    for (const [kind, total] of Object.entries(data.parts)) {
      assert.equal(data.sources.filter(s => s.kind === kind).reduce((n, s) => n + s.tokens, 0), total);
    }
  }
  await hook("session_tree")({}, ctx);
  assert.deepEqual(current().snapshots, []);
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

async function offlineSession(t, respond, compaction = { enabled: false }, widgets) {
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
          const { content, input = 1, errorMessage } = respond(request.messages);
          const message = {
            role: "assistant",
            api: model.api,
            provider: model.provider,
            model: model.id,
            timestamp: Date.now(),
            stopReason: errorMessage ? "error" : content[0].type === "toolCall" ? "toolUse" : "stop",
            ...(errorMessage ? { errorMessage } : {}),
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
          if (errorMessage) output.push({ type: "error", reason: "error", error: message });
          else output.push({ type: "done", reason: message.stopReason, message });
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
    sessionManager: host.SessionManager.create(realCwd, root),
  });
  t.after(async () => {
    await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
    session.dispose();
  });
  await session.bindExtensions(widgets ? {
    mode: "rpc",
    uiContext: {
      setStatus() {}, notify() {},
      setWidget(key, lines) {
        if (key === "envy-freehand-context") widgets.push(JSON.parse(lines[0]));
      },
    },
  } : {});
  const model = new host.ModelRegistry(runtime).find("envy-offline", "offline");
  assert.ok(model);
  await session.setModel(model);
  return session;
}

const reply = text => ({ content: [{ type: "text", text }] });
const callScript = (code, id = "edit-call") => ({
  content: [{ type: "toolCall", id, name: "codemode", arguments: { code } }],
});
const transcriptPath = prompt => JSON.parse(prompt.match(/editable context is ("[^"\n]+transcript\.json")/)[1]);
const readItems = file => JSON.parse(fs.readFileSync(file, "utf8")).items;
const writeItems = (file, items) => callScript("return await tools.write({path:" + JSON.stringify(file)
  + ", content:" + JSON.stringify(JSON.stringify({ items })) + "})");

test("one codemode call edits the next request and preserves the live tail and raw history", async t => {
  const requests = [];
  let file;
  let before;
  const session = await offlineSession(t, messages => {
    requests.push(messages);
    if (requests.length > 1) return reply("Offline FreeHand reply");
    file = transcriptPath(ai.getCurrentSystemPrompt(messages));
    before = session.sessionManager.getLeafId();
    return callScript([
      "const path=" + JSON.stringify(file),
      "const {items}=JSON.parse(await tools.read({path}))",
      "items.pop()",
      'items.push({role:"user",content:"new summary"},{role:"user",content:"first item"})',
      "items.reverse()",
      "await tools.write({path,content:JSON.stringify({items})})",
      'return "kept result"',
    ].join(";"));
  });
  await session.prompt("Discard this prompt from the next context.");
  assert.equal(requests.length, 2);
  assert.match(JSON.stringify(requests[0]), /Discard this prompt/);
  assert.doesNotMatch(JSON.stringify(requests[1]), /Discard this prompt/);
  const next = requests[1].filter(message => message.role !== "system");
  assert.deepEqual(next.slice(0, 2).map(m => m.content), ["first item", "new summary"]);
  assert.equal(next[2].content[0].id, "edit-call");
  assert.equal(next[3].toolCallId, "edit-call");
  assert.match(JSON.stringify(next[3]), /kept result/);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.equal(fs.statSync(path.dirname(file)).mode & 0o777, 0o700);
  assert.deepEqual(readItems(file).map(m => m.role), ["user", "user", "assistant", "toolResult"]);
  for (const [index, messages] of requests.entries()) {
    const request = JSON.stringify(messages);
    assert.equal(request.split("[FreeHand]").length, 2);
    assert.ok(request.includes("[FreeHand] turn " + (index + 1) + " | context "));
    assert.match(request, /[0-9.]+k?\/200k \(\d+%\) \| free [0-9.]+k?/);
    assert.equal(transcriptPath(ai.getCurrentSystemPrompt(messages)), file);
    assert.ok(ai.getCurrentTools(messages).some(tool => tool.name === "codemode"));
  }
  const manager = session.sessionManager;
  assert.match(JSON.stringify(manager.getBranch()), /Discard this prompt/);
  assert.doesNotMatch(JSON.stringify(manager.getBranch()), /\[FreeHand\]/);
  const resumed = host.SessionManager.open(manager.getSessionFile(), root);
  assert.deepEqual(resumed.buildSessionProjection().messages, JSON.parse(JSON.stringify(manager.buildSessionProjection().messages)));
  assert.match(JSON.stringify(host.buildSessionProjection(resumed.getEntries(), before).messages), /Discard this prompt/);
  const kept = resumed.buildSessionProjection().entries.find(entry => entry.messages[0]?.content === "new summary");
  resumed.appendCompaction("Condensed", kept.sourceEntry.id, 1000);
  const compacted = resumed.buildSessionProjection().messages;
  assert.equal(compacted[0].role, "system");
  assert.equal(compacted[1].role, "compactionSummary");
  assert.equal(compacted[2].content, "new summary");
  assert.ok(!compacted.some(message => message.content === "first item"));
});

test("a shell script edits a large transcript without returning it to the model", async t => {
  const requests = [];
  const session = await offlineSession(t, messages => {
    requests.push(messages);
    if (requests.length > 1) return reply("done");
    const file = transcriptPath(ai.getCurrentSystemPrompt(messages));
    const command = [
      JSON.stringify(process.execPath) + " - " + JSON.stringify(file) + " <<'JS'",
      'const fs = require("node:fs"), file = process.argv[2]',
      'const doc = JSON.parse(fs.readFileSync(file, "utf8"))',
      'doc.items[0].content = "condensed"',
      'fs.writeFileSync(file, JSON.stringify(doc))',
      'console.log("finished work")',
      'JS',
    ].join("\n");
    return callScript('const result = await tools.bash({command:' + JSON.stringify(command)
      + '}); if (result.exit_code !== 0) throw Error(result.output); return result.output');
  });
  await session.prompt("Long material ".repeat(9000));
  assert.equal(requests.length, 2);
  assert.ok(requests[1].some(message => message.content === "condensed"));
  const result = requests[1].find(message => message.role === "toolResult");
  assert.match(JSON.stringify(result.content), /finished work/);
  assert.doesNotMatch(JSON.stringify(requests[1]), /Long material/);
  assert.match(JSON.stringify(requests[1]), /edited 1 -> 1 items \(~32k -> 3 tokens\)/);
});

test("invalid JSON and unpaired calls retain the previous context with one notice", async t => {
  const requests = [];
  let file;
  const session = await offlineSession(t, messages => {
    requests.push(messages);
    if (requests.length === 1) {
      file = transcriptPath(ai.getCurrentSystemPrompt(messages));
      return callScript('return await tools.write({path:' + JSON.stringify(file) + ',content:"{"})');
    }
    if (requests.length === 2) return writeItems(file, readItems(file).slice(0, -1));
    return reply("done");
  });
  await session.prompt("Preserve this original task");
  assert.equal(requests.length, 3);
  assert.match(JSON.stringify(requests[1]), /edit ignored: invalid JSON/);
  assert.match(JSON.stringify(requests[2]), /edit ignored: missing tool result/);
  assert.match(JSON.stringify(requests[2]), /Preserve this original task/);
  assert.equal(readItems(file).length, 5);
  assert.ok(!session.sessionManager.getBranch().some(entry => entry.customType === "envy-freehand-transcript-v1"));
});

test("provider input rejection restores the prefix without losing the editing turn", async t => {
  const requests = [];
  const widgets = [];
  const session = await offlineSession(t, messages => {
    requests.push(messages);
    if (requests.length === 1) return writeItems(transcriptPath(ai.getCurrentSystemPrompt(messages)), [{ role: "user", content: "bad edit" }]);
    if (requests.length === 2) return { content: [], errorMessage: "400 invalid_request_error" };
    return reply("done");
  }, undefined, widgets);
  await session.prompt("Original content");
  const recovered = widgets.at(-1);
  assert.ok(recovered.snapshots.length >= 2);
  assert.ok(recovered.parts.history > recovered.snapshots.at(-1).parts.history);
  assert.doesNotMatch(JSON.stringify(widgets), /Original content|bad edit|invalid_request_error/);
  assert.equal(requests.length, 2);
  assert.ok(requests[1].some(m => m.content === "bad edit"));
  await session.prompt("Continue");
  assert.match(JSON.stringify(requests[2].filter(m => m.role === "user")), /Original content/);
  assert.ok(!requests[2].some(m => m.content === "bad edit" || m.stopReason === "error"));
  assert.ok(requests[2].some(m => m.toolCallId === "edit-call"));
  assert.match(JSON.stringify(requests[2]), /previous context restored/);
  const restored = session.sessionManager.getBranch().findLast(entry => entry.customType === "envy-freehand-transcript-v1");
  assert.equal(restored.data.summary.restored, true);
  assert.match(extension.entryRenderers.get(restored.customType)(restored, {}, { fg: (_, text) => text })
    .render(120).join("").trim(), /^FreeHand · Restored · [\d.km]+ → [\d.km]+$/);
});

test("successive edits see current messages and stay on their own branch", async t => {
  const requests = [];
  let file;
  const session = await offlineSession(t, messages => {
    requests.push(messages);
    if (requests.length === 1) {
      file = transcriptPath(ai.getCurrentSystemPrompt(messages));
      return writeItems(file, [{ role: "user", content: "First revision" }]);
    }
    if (requests.length === 2) {
      const items = readItems(file);
      items[0].content += " and second";
      items[2].content = "short result";
      return { content: [{ ...writeItems(file, items).content[0], id: "second-call" }] };
    }
    return reply("done");
  });
  await session.prompt("Original request");
  assert.equal(requests.length, 3);
  const current = readItems(file);
  assert.equal(current[0].content, "First revision and second");
  assert.deepEqual(current[2].content, [{ type: "text", text: "short result" }]);
  assert.deepEqual(current.filter(m => m.role === "toolResult").map(m => m.toolCallId), ["edit-call", "second-call"]);
  const manager = session.sessionManager;
  const leaf = manager.getLeafId();
  manager.branch(manager.getBranch().find(e => e.customType === "envy-freehand-transcript-v1").id);
  manager.appendMessage({ role: "user", content: "Other branch", timestamp: Date.now() });
  assert.ok(manager.buildSessionProjection().messages.some(m => m.content === "First revision"));
  manager.branch(leaf);
  assert.ok(!manager.buildSessionProjection().messages.some(m => m.content === "Other branch"));
});

test("editing invalidates stale usage before threshold compaction", async t => {
  const requests = [];
  const widgets = [];
  const session = await offlineSession(t, messages => {
    requests.push(messages);
    if (requests.length === 1) return { ...writeItems(transcriptPath(ai.getCurrentSystemPrompt(messages)), []), input: 175000 };
    return { ...reply("done"), input: 5000 };
  }, { enabled: true, reserveTokens: 40960, keepRecentTokens: 1 }, widgets);
  await session.prompt("Large input to drop");
  assert.equal(widgets.filter(usage => usage.tokens === 5001).length, 1);
  const before = widgets.findIndex(usage => usage.tokens >= 175000);
  assert.notEqual(before, -1);
  const after = widgets[before + 1];
  assert.ok(after.tokens > 2 && after.tokens < 175000);
  assert.equal(after.snapshots.at(-1).tokens, widgets[before].tokens);
  assert.deepEqual(after.snapshots.at(-1).parts, widgets[before].parts);
  assert.ok(widgets.at(-1).snapshots.some(sample => sample.tokens === after.tokens));
  assert.doesNotMatch(JSON.stringify(widgets), /Large input|transcript\.json|freehand-|edit-call/);
  assert.equal(requests.length, 2);
  assert.doesNotMatch(JSON.stringify(requests[1]), /Large input to drop/);
  assert.match(JSON.stringify(requests[1]), /edited 1 -> 0/);
  assert.ok(!session.sessionManager.getBranch().some(entry => entry.type === "compaction"));
});

test("Pi compacts at its native threshold and continues the tool loop", { timeout: 60000 }, async t => {
  const requests = [];
  const widgets = [];
  const session = await offlineSession(t, messages => {
    if (!ai.getCurrentTools(messages).length) return reply("Offline compaction summary");
    requests.push(JSON.stringify(messages));
    if (requests.length === 2) return { ...callScript("return 1"), input: 175000 };
    return reply("Offline normal reply");
  }, { enabled: true, reserveTokens: 40960, keepRecentTokens: 1 }, widgets);
  const ends = [];
  session.subscribe(event => { if (event.type === "compaction_end") ends.push(event); });
  await session.prompt("First task with older history.");
  await session.prompt("Use a tool and continue.");
  const compacted = widgets.find(usage => usage.tokens === null && usage.parts.summaries > 0);
  assert.ok(compacted);
  assert.ok(compacted.snapshots.at(-1).tokens >= 175000);
  assert.ok(compacted.sources.some(s => s.kind === "summaries" && s.label.startsWith("Compaction")));
  const after = widgets.at(-1).snapshots.find(s => s.parts.summaries > 0);
  assert.equal(after.tokens, Object.values(compacted.parts).reduce((sum, value) => sum + value, 0));
  assert.doesNotMatch(JSON.stringify(widgets), /Offline compaction summary|older history/);
  assert.equal(ends.length, 1);
  assert.equal(ends[0].reason, "threshold");
  assert.equal(ends[0].aborted, false);
  assert.ok(ends[0].result);
  assert.equal(requests.length, 3);
  assert.match(requests[2], /Offline compaction summary/);
  assert.match(requests[2], /\[FreeHand\].*context \?\/200k .*until auto-compact \?/);
});

test("live RPC status and the native renderer describe a same-size edit without leaking content", async t => {
  const events = [];
  const sessionManager = host.SessionManager.inMemory(cwd);
  sessionManager.appendMessage({ role: "user", content: "private input ".repeat(500), timestamp: Date.now() });
  const ctx = { ...context, sessionManager, ui: {
    ...context.ui,
    setStatus: (key, text) => { if (key === "envy-freehand-edit") events.push({ key, text }); },
    notify: (text, level) => events.push({ text, level }),
  } };
  t.after(() => hook("session_shutdown")({}, ctx));
  const options = { sections: {} };
  await hook("before_agent_start")({ systemPromptOptions: options }, ctx);
  const file = transcriptPath(options.sections.freehand);
  const start = () => hook("context_with_system")({ messages: [] }, ctx);
  const finish = () => hook("turn_end")({ outcome: "completed", entries: [] }, ctx);
  await start();
  const raw = fs.readFileSync(file, "utf8");
  // Replay the delayed rename event macOS can deliver for FreeHand's own snapshot.
  fs.writeFileSync(file + ".new", raw);
  fs.renameSync(file + ".new", file);
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(await finish(), undefined);
  assert.deepEqual(events, []);
  await start();
  fs.appendFileSync(file, " ");
  assert.equal(await finish(), undefined);
  assert.ok(!events.some(event => event.level));
  events.length = 0;
  await start();
  fs.writeFileSync(file + ".new", raw.replace("private input", "private draft"));
  fs.renameSync(file + ".new", file);
  for (let i = 0; i < 100 && !events.length; i++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.deepEqual(events, [{ key: "envy-freehand-edit", text: "FreeHand · Editing context…" }]);
  const { entries: [entry] } = await finish();
  assert.equal(events.length, 3);
  assert.deepEqual(events[1], { key: "envy-freehand-edit", text: undefined });
  assert.equal(events[2].level, "info");
  assert.match(events[2].text, /^FreeHand · [\d.km]+ → [\d.km]+$/);
  assert.doesNotMatch(JSON.stringify(events), /private|transcript\.json/);
  const renderer = extension.entryRenderers.get(entry.customType);
  const component = renderer(entry, {}, { fg: (_, text) => text });
  assert.equal(component.render(120).join("").trim(), events[2].text);
  const sample = { data: { summary: { before: 220000, after: 13420 } } };
  assert.equal(renderer(sample, {}, { fg: (_, text) => text }).render(120).join("").trim(), "FreeHand · 220k → 13k");
  assert.equal(renderer({ data: {} }, {}, {}), undefined);
  await start();
  fs.writeFileSync(file, "{private invalid");
  assert.equal(await finish(), undefined);
  assert.deepEqual(events.at(-1), { level: "warning", text: "FreeHand · Edit rejected · invalid JSON" });
  assert.match(readItems(file)[0].content, /private input/);
});

test("legacy missing results do not block edits or weaken new tool pairing checks", async t => {
  const sessionManager = host.SessionManager.inMemory(cwd);
  const call = id => ({ type: "toolCall", id, name: "bash", arguments: { command: "true" } });
  sessionManager.appendMessage({ role: "assistant", content: [call("old")], timestamp: Date.now() });
  sessionManager.appendMessage({ role: "assistant", content: [{ type: "text", text: "keep" }, call("missing"), call("valid")], timestamp: Date.now() });
  sessionManager.appendMessage({ role: "toolResult", toolCallId: "valid", toolName: "bash", isError: false,
    content: [{ type: "text", text: "out" }], timestamp: Date.now() });
  sessionManager.appendMessage({ role: "user", content: "new request", timestamp: Date.now() });
  const warnings = [];
  const ctx = { ...context, mode: "tui", sessionManager, ui: { ...context.ui, notify: text => warnings.push(text) } };
  t.after(() => hook("session_shutdown")({}, ctx));
  const options = { sections: {} };
  await hook("before_agent_start")({ systemPromptOptions: options }, ctx);
  const file = transcriptPath(options.sections.freehand);
  for (const valid of [true, false]) {
    await hook("context_with_system")({ messages: [] }, ctx);
    const items = readItems(file);
    assert.equal(items.length, 3);
    assert.deepEqual(items[0].content, [{ type: "text", text: "keep" }, call("valid")]);
    if (valid) items[2].content = "revised";
    else items.splice(1, 1);
    fs.writeFileSync(file, JSON.stringify({ items }));
    const result = await hook("turn_end")({ outcome: "completed", entries: [] }, ctx);
    if (valid) assert.equal(result.entries[0].data.items[2].content, "revised");
    else assert.equal(result, undefined);
  }
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /missing tool result/);
  assert.deepEqual(sessionManager.getBranch()[0].message.content, [call("old")]);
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
  const options = { sections: {} };
  await hook("before_agent_start")({ systemPromptOptions: options }, legacyContext);
  await hook("context_with_system")({ messages: [] }, legacyContext);
  const file = transcriptPath(options.sections.freehand);
  assert.match(fs.readFileSync(file, "utf8"), /Legacy session request/);
  await hook("session_shutdown")({}, legacyContext);
  assert.equal(fs.existsSync(path.dirname(file)), false);
});

test("model feedback follows Pi's compaction budget and reports only aggregate tool usage", async t => {
  const sessionManager = host.SessionManager.inMemory(cwd);
  sessionManager.appendMessage({ role: "toolResult", toolCallId: "read", toolName: "read", isError: false,
    content: [{ type: "text", text: "private ".repeat(1000) }], timestamp: Date.now() });
  const ctx = { ...context, hasUI: false, sessionManager,
    model: { provider: "test", id: "large", contextWindow: 272000 },
    getContextUsage: () => ({ tokens: 242000, contextWindow: 272000 }),
  };
  const original = loaded.runtime.getSettings;
  t.after(async () => {
    loaded.runtime.getSettings = original;
    await hook("session_shutdown")({}, ctx);
  });
  const feedback = async compaction => {
    loaded.runtime.getSettings = () => ({ compaction });
    const result = await hook("context_with_system")({ messages: [] }, ctx);
    return result.messages.at(-1).content;
  };
  const ordinary = { reserveTokens: 27200 };
  const line = await feedback(ordinary);
  assert.match(line, /until auto-compact 2\.8k \| tool results ~2\.0k/);
  assert.doesNotMatch(line, /private|free 30k/);
  const modelOverrides = { "test/large": { reserveTokens: 25000 } };
  assert.match(await feedback({ ...ordinary, modelOverrides }), /until auto-compact 5\.0k/);
  assert.match(await feedback({ reserveTokens: 32000 }), /until auto-compact 0 /);
  assert.match(await feedback(undefined), /until auto-compact 14k/);
  assert.match(await feedback({ ...ordinary, enabled: false }), /free 30k/);
});

test("FreeHand reports Pi's compaction settings without intercepting compaction", async () => {
  assert.equal(extension.flags.has("freehand-auto-compact"), false);
  assert.equal(await hook("session_before_compact")({ reason: "manual" }, context), undefined);
  loaded.runtime.getSettings = () => ({ compaction: { enabled: false } });
  await hook("session_start")({}, context);
  assert.match(statuses.at(-1).text, /auto-threshold=off/);
  assert.equal(JSON.parse(rpcWidgets.at(-1).lines[0]).autoCompact, false);
});
