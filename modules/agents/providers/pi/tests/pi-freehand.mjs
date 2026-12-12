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
const notifications = [];
const context = {
  cwd,
  mode: "rpc",
  hasUI: true,
  model: { contextWindow: 10000 },
  sessionManager: manager,
  getContextUsage: () => ({ tokens: 1200, contextWindow: 10000, percent: 12 }),
  ui: {
    setStatus: (key, text) => statuses.push({ key, text }),
    notify: (message, level) => notifications.push({ message, level }),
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
const settle = async () => {
  const handlers = extension.handlers.get("agent_before_settle") ?? [];
  assert.equal(handlers.length, 1);
  const boundary = await handlers[0]({
    type: "agent_before_settle",
    outcome: "completed",
    context: { canContinue: true },
  }, context);
  applyBoundary(boundary);
  return boundary;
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

  const inspect = await runTool({ operation: "inspect", entryId: firstId });
  assert.match(inspect.content[0].text, new RegExp(firstId));
  assert.match(inspect.content[0].text, /historical request/);
});

test("discard, recall, and shorten use append-only context edits", async () => {
  await runTool({ operation: "discard", entryId: firstId });
  const discardBoundary = await settle();
  assert.equal(discardBoundary.continue, true);
  assert.equal(manager.buildSessionProjection().messages.some(message => JSON.stringify(message).includes("historical request")), false);
  assert.ok(manager.getEntry(firstId), "discard must preserve the original entry");

  await runTool({ operation: "recall", entryId: firstId });
  await settle();
  assert.equal(manager.buildSessionProjection().messages.filter(message => JSON.stringify(message).includes("historical request")).length, 1);

  await runTool({ operation: "shorten", entryId: secondId, content: "Concise active task summary." });
  await settle();
  const projection = manager.buildSessionProjection();
  assert.match(JSON.stringify(projection.messages), /Concise active task summary/);
  assert.doesNotMatch(JSON.stringify(projection.messages), /active task needs a concise replacement/);
});

test("checkpoint and recall preserve native compaction semantics", async () => {
  await runTool({ operation: "checkpoint", content: "Checkpoint for the next turn." });
  const boundary = await settle();
  assert.equal(boundary.continue, true);
  const compaction = manager.getBranch().findLast(entry => entry.type === "compaction");
  assert.ok(compaction);
  assert.equal(compaction.summary, "Checkpoint for the next turn.");
  assert.ok(manager.getEntry(firstId), "checkpoint must preserve raw historical entries");

  await runTool({ operation: "recall", entryId: firstId });
  await settle();
  assert.match(JSON.stringify(manager.buildSessionProjection().messages), /historical request/);
});

test("a real AgentSession commits a tool-requested context edit", { timeout: 60000 }, async () => {
  const realCwd = path.join(root, "session-project");
  fs.mkdirSync(realCwd, { recursive: true });
  let activeSession;
  let requests = 0;
  const loader = new host.DefaultResourceLoader({
    cwd: realCwd,
    agentDir,
    extensionFactories: [pi => pi.registerProvider("envy-offline", {
      baseUrl: "http://invalid.test",
      apiKey: "offline-test-only",
      api: "envy-offline-api",
      streamSimple: model => {
        requests++;
        const userEntry = activeSession.sessionManager.getBranch().findLast(entry => entry.type === "message" && entry.message.role === "user");
        const message = {
          role: "assistant",
          api: model.api,
          provider: model.provider,
          model: model.id,
          timestamp: Date.now(),
          stopReason: requests === 1 ? "toolUse" : "stop",
          usage: {
            input: 1,
            output: 1,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 2,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
          },
          content: requests === 1
            ? [{ type: "toolCall", id: "freehand-call", name: "context_freehand", arguments: {
              operation: "discard",
              entryId: userEntry.id,
            } }]
            : [{ type: "text", text: "Offline FreeHand reply" }],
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
    })],
  });
  await loader.reload();
  assert.deepEqual(loader.getExtensions().errors, []);
  const runtime = await host.ModelRuntime.create({
    authPath: path.join(agentDir, "auth.json"),
    modelsPath: path.join(agentDir, "models.json"),
  });
  ({ session: activeSession } = await host.createAgentSession({
    cwd: realCwd,
    agentDir,
    resourceLoader: loader,
    modelRuntime: runtime,
    settingsManager: host.SettingsManager.inMemory({ retry: { enabled: false }, compaction: { enabled: false } }),
    sessionManager: host.SessionManager.inMemory(realCwd),
  }));

  try {
    await activeSession.bindExtensions({});
    const model = new host.ModelRegistry(runtime).find("envy-offline", "offline");
    assert.ok(model);
    await activeSession.setModel(model);
    await activeSession.prompt("Discard this prompt from the next context.");
    assert.equal(requests, 2, "the tool call must be followed by one normal model request");
    const userEntry = activeSession.sessionManager.getBranch().findLast(entry => entry.type === "message" && entry.message.role === "user");
    assert.ok(userEntry);
    const edit = activeSession.sessionManager.getBranch().findLast(entry => entry.type === "context_edit");
    assert.ok(edit);
    assert.equal(edit.targetId, userEntry.id);
    assert.equal(edit.replacement, null);
    assert.doesNotMatch(JSON.stringify(activeSession.sessionManager.buildSessionProjection().messages), /Discard this prompt/);
  } finally {
    await activeSession.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
    activeSession.dispose();
  }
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

test("threshold compaction is paused unless explicitly enabled", async () => {
  const handlers = extension.handlers.get("session_before_compact") ?? [];
  assert.equal(handlers.length, 1);
  const flag = extension.flags.get("freehand-auto-compact");
  assert.ok(flag);
  assert.equal(flag.type, "boolean");
  assert.equal(flag.default, false);

  const blocked = await handlers[0]({ type: "session_before_compact", reason: "threshold" }, context);
  assert.deepEqual(blocked, { cancel: true });
  const manual = await handlers[0]({ type: "session_before_compact", reason: "manual" }, context);
  assert.equal(manual, undefined);
  const overflow = await handlers[0]({ type: "session_before_compact", reason: "overflow" }, context);
  assert.equal(overflow, undefined);

  loaded.runtime.flagValues.set("freehand-auto-compact", true);
  const enabled = await handlers[0]({ type: "session_before_compact", reason: "threshold" }, context);
  assert.equal(enabled, undefined);
  const status = await runTool({ operation: "status" });
  assert.match(status.content[0].text, /auto-threshold=on/);
  assert.deepEqual(notifications, []);
});
