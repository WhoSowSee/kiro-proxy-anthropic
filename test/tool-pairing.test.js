// Regression tests for the AWS CodeWhisperer "Improperly formed request"
// hardening (patches 1–4 in index.js).
//
// AWS rejects any GenerateAssistantResponse body where:
//   - an assistantResponseMessage declares toolUses[] without matching
//     toolResults in the next userInputMessage,
//   - a toolResult content[] is empty / has null .json,
//   - a toolResult references a toolUseId that was never declared.
//
// These tests load the proxy via the same vm sandbox as the existing
// vision/token tests, exercise anthropicToKiro, and assert the outgoing
// payload is well-formed even when the input history is broken.

const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

const repoRoot = path.resolve(__dirname, "..");

function loadProxyInternals() {
  const source = fs.readFileSync(path.join(repoRoot, "index.js"), "utf8");
  const fakeHttp = {
    ...http,
    createServer() {
      return { listen() {} };
    }
  };
  const sandbox = {
    Buffer,
    URL,
    __dirname: repoRoot,
    __filename: path.join(repoRoot, "index.js"),
    console,
    exports: {},
    module: { exports: {} },
    process: {
      ...process,
      cwd: () => repoRoot,
      env: { ...process.env, KIRO_IMAGE_FETCH: "0" }
    },
    require(request) {
      if (request === "http") return fakeHttp;
      if (request === "better-sqlite3") return function Database() {};
      if (request === "./system-instructions") {
        return {
          apply(prompt) { return prompt; },
          reload() {},
          status() { return {}; }
        };
      }
      return require(request);
    }
  };

  vm.runInNewContext(`${source}
module.exports = {
  anthropicToKiro,
  flattenAnthropicContent,
  safeToolResultContent,
  reconcileToolPairs,
  diagnoseImproperlyFormed,
  synthesizeMissingToolResult,
  mergeAdjacentUsers,
  mergeLastUserIntoCurrent,
  dedupeToolResults
};`, sandbox, { filename: path.join(repoRoot, "index.js") });

  return sandbox.module.exports;
}

function plain(value) {
  return JSON.parse(JSON.stringify(value));
}

function findToolResults(uim) {
  return (uim && uim.userInputMessageContext && uim.userInputMessageContext.toolResults) || [];
}

// ─────────────────────────────────────────────────────────────
// Patch 2: empty / weird tool_result content is normalized
// ─────────────────────────────────────────────────────────────

test("safeToolResultContent: empty string becomes (no output) placeholder", () => {
  const { safeToolResultContent } = loadProxyInternals();
  assert.deepEqual(plain(safeToolResultContent("")), [{ json: { result: "(no output)" } }]);
  assert.deepEqual(plain(safeToolResultContent(null)), [{ json: { result: "(no output)" } }]);
  assert.deepEqual(plain(safeToolResultContent(undefined)), [{ json: { result: "(no output)" } }]);
});

test("safeToolResultContent: object content is preserved without undefined keys", () => {
  const { safeToolResultContent } = loadProxyInternals();
  // tryParseJson on a JSON-encoded string produces an object.
  const out = plain(safeToolResultContent('{"ok":true,"value":42}'));
  assert.deepEqual(out, [{ json: { ok: true, value: 42 } }]);
});

test("safeToolResultContent: plain non-JSON string is wrapped in { result }", () => {
  const { safeToolResultContent } = loadProxyInternals();
  const out = plain(safeToolResultContent("hello world"));
  assert.deepEqual(out, [{ json: { result: "hello world" } }]);
});

test("flattenAnthropicContent: empty tool_result content -> (no output)", () => {
  const { flattenAnthropicContent } = loadProxyInternals();
  const flat = flattenAnthropicContent([
    { type: "tool_result", tool_use_id: "tooluse_a", content: "" }
  ]);
  assert.equal(flat.toolResults.length, 1);
  assert.equal(flat.toolResults[0].content, "(no output)");
});

test("flattenAnthropicContent: empty array tool_result -> (no output)", () => {
  const { flattenAnthropicContent } = loadProxyInternals();
  const flat = flattenAnthropicContent([
    { type: "tool_result", tool_use_id: "tooluse_a", content: [] }
  ]);
  assert.equal(flat.toolResults.length, 1);
  assert.equal(flat.toolResults[0].content, "(no output)");
});

test("flattenAnthropicContent: array of {type:text} tool_result is joined", () => {
  const { flattenAnthropicContent } = loadProxyInternals();
  const flat = flattenAnthropicContent([
    {
      type: "tool_result",
      tool_use_id: "tooluse_a",
      content: [{ type: "text", text: "line1" }, { type: "text", text: "line2" }]
    }
  ]);
  assert.equal(flat.toolResults[0].content, "line1\nline2");
});

// ─────────────────────────────────────────────────────────────
// Patch 1+3: orphan tool_use is paired with a synthetic stub
// ─────────────────────────────────────────────────────────────

test("anthropicToKiro: orphan assistant tool_use gets a synthetic tool_result stub", () => {
  const { anthropicToKiro } = loadProxyInternals();
  const req = anthropicToKiro({
    model: "claude-sonnet-4.6",
    messages: [
      { role: "user", content: "list files" },
      {
        role: "assistant",
        content: [
          { type: "text", text: "running ls" },
          { type: "tool_use", id: "toolu_abc", name: "Bash", input: { cmd: "ls" } }
        ]
      },
      // User did NOT send a tool_result for toolu_abc — this is the bug case.
      { role: "user", content: "actually never mind, do something else" }
    ]
  }, "claude-sonnet-4.6");

  const cs = req.conversationState;
  const asstIdx = cs.history.findIndex(h => h.assistantResponseMessage && h.assistantResponseMessage.toolUses);
  assert.ok(asstIdx >= 0, "expected assistant turn with toolUses in history");
  const declaredId = cs.history[asstIdx].assistantResponseMessage.toolUses[0].toolUseId;

  // The stub may live in the next history user OR in currentMessage (if the
  // last history user was merged into currentMessage by mergeLastUserIntoCurrent).
  const downstream = [];
  for (let i = asstIdx + 1; i < cs.history.length; i++) {
    if (cs.history[i].userInputMessage) downstream.push(cs.history[i].userInputMessage);
  }
  if (cs.currentMessage && cs.currentMessage.userInputMessage) downstream.push(cs.currentMessage.userInputMessage);

  let stub = null;
  for (const uim of downstream) {
    const found = findToolResults(uim).find(t => t.toolUseId === declaredId);
    if (found) { stub = found; break; }
  }
  assert.ok(stub, `expected a synthesized tool_result for ${declaredId}`);
  assert.equal(stub.status, "error");
  assert.equal(stub.content[0].json.result, "(no result: tool call was interrupted)");
});

test("anthropicToKiro: orphan tool_use whose pair lives in currentMessage is healed", () => {
  const { anthropicToKiro } = loadProxyInternals();
  // Assistant ended a turn with a tool_use but the next user turn has no
  // tool_result. Without patch 1, AWS rejects. The healing stub must show up
  // somewhere between the orphan assistant and the next user turn — either
  // injected into history right after the assistant, or attached to the next
  // userInputMessage (which may end up as currentMessage). We accept either.
  const req = anthropicToKiro({
    model: "claude-sonnet-4.6",
    messages: [
      { role: "user", content: "do thing" },
      {
        role: "assistant",
        content: [
          { type: "tool_use", id: "toolu_xyz", name: "Bash", input: { cmd: "true" } }
        ]
      },
      { role: "user", content: "scrap it, talk to me instead" }
    ]
  }, "claude-sonnet-4.6");

  const cs = req.conversationState;
  const asstIdx = cs.history.findIndex(h => h.assistantResponseMessage && h.assistantResponseMessage.toolUses);
  assert.ok(asstIdx >= 0);

  // Look for tooluse_xyz stub anywhere downstream of the orphan assistant.
  const downstreamUims = [];
  for (let i = asstIdx + 1; i < cs.history.length; i++) {
    if (cs.history[i].userInputMessage) downstreamUims.push(cs.history[i].userInputMessage);
  }
  if (cs.currentMessage && cs.currentMessage.userInputMessage) downstreamUims.push(cs.currentMessage.userInputMessage);

  let found = null;
  for (const uim of downstreamUims) {
    const stub = findToolResults(uim).find(t => t.toolUseId === "tooluse_xyz");
    if (stub) { found = stub; break; }
  }
  assert.ok(found, "expected synthetic tool_result for tooluse_xyz somewhere after the orphan assistant");
  assert.equal(found.status, "error");
});

test("anthropicToKiro: orphan tool_use with NO following user turn gets a synthetic user turn appended", () => {
  const { anthropicToKiro } = loadProxyInternals();
  // Conversation ends mid-tool-call. Should not crash. The stub must live
  // either in an injected history entry right after the assistant, or on
  // currentMessage — anywhere AWS will see it as the pair.
  const req = anthropicToKiro({
    model: "claude-sonnet-4.6",
    messages: [
      { role: "user", content: "go" },
      {
        role: "assistant",
        content: [
          { type: "tool_use", id: "toolu_end", name: "Bash", input: {} }
        ]
      }
    ]
  }, "claude-sonnet-4.6");

  const cs = req.conversationState;
  const asstIdx = cs.history.findIndex(h => h.assistantResponseMessage && h.assistantResponseMessage.toolUses);
  assert.ok(asstIdx >= 0);

  const downstreamUims = [];
  for (let i = asstIdx + 1; i < cs.history.length; i++) {
    if (cs.history[i].userInputMessage) downstreamUims.push(cs.history[i].userInputMessage);
  }
  if (cs.currentMessage && cs.currentMessage.userInputMessage) downstreamUims.push(cs.currentMessage.userInputMessage);

  let found = null;
  for (const uim of downstreamUims) {
    const stub = findToolResults(uim).find(t => t.toolUseId === "tooluse_end");
    if (stub) { found = stub; break; }
  }
  assert.ok(found, "expected synthetic tool_result for trailing assistant tool_use");
});

test("anthropicToKiro: existing tool_result is preserved, only missing ids are stubbed", () => {
  const { anthropicToKiro } = loadProxyInternals();
  const req = anthropicToKiro({
    model: "claude-sonnet-4.6",
    messages: [
      { role: "user", content: "two tools please" },
      {
        role: "assistant",
        content: [
          { type: "tool_use", id: "toolu_one", name: "A", input: {} },
          { type: "tool_use", id: "toolu_two", name: "B", input: {} }
        ]
      },
      {
        role: "user",
        content: [
          { type: "tool_result", tool_use_id: "toolu_one", content: "first done" }
          // toolu_two intentionally missing
        ]
      },
      { role: "user", content: "ok next" }
    ]
  }, "claude-sonnet-4.6");

  const cs = req.conversationState;
  // The pair of tool_results may live in the next history user OR be merged
  // into currentMessage by mergeAdjacentUsers/mergeLastUserIntoCurrent.
  const asstIdx = cs.history.findIndex(h => h.assistantResponseMessage && h.assistantResponseMessage.toolUses);
  const downstream = [];
  for (let i = asstIdx + 1; i < cs.history.length; i++) {
    if (cs.history[i].userInputMessage) downstream.push(cs.history[i].userInputMessage);
  }
  if (cs.currentMessage && cs.currentMessage.userInputMessage) downstream.push(cs.currentMessage.userInputMessage);

  let first = null, second = null;
  for (const uim of downstream) {
    const trs = findToolResults(uim);
    if (!first) first = trs.find(t => t.toolUseId === "tooluse_one");
    if (!second) second = trs.find(t => t.toolUseId === "tooluse_two");
    if (first && second) break;
  }
  assert.ok(first, "real tool_result should survive");
  assert.equal(first.status, "success");
  // First tool_result content is plain text → wrapped as { result: "first done" }
  assert.equal(first.content[0].json.result, "first done");
  assert.ok(second, "missing tool_result should be stubbed");
  assert.equal(second.status, "error");
});

// ─────────────────────────────────────────────────────────────
// Patch 4: diagnose detects structural problems we know about
// ─────────────────────────────────────────────────────────────

test("diagnoseImproperlyFormed: flags unpaired assistant tool_use", () => {
  const { diagnoseImproperlyFormed } = loadProxyInternals();
  const kiroReq = {
    conversationState: {
      history: [
        {
          assistantResponseMessage: {
            messageId: "m1",
            content: "",
            toolUses: [{ toolUseId: "tooluse_orphan", name: "X", input: {} }]
          }
        },
        {
          userInputMessage: {
            content: "next user turn without toolResults",
            userInputMessageContext: {},
            origin: "KIRO_CLI",
            modelId: "auto"
          }
        }
      ],
      currentMessage: {
        userInputMessage: {
          content: "now",
          userInputMessageContext: {},
          origin: "KIRO_CLI",
          modelId: "auto"
        }
      }
    }
  };
  const issues = diagnoseImproperlyFormed(kiroReq);
  assert.ok(
    issues.some(i => i.includes("tooluse_orphan")),
    `expected an issue mentioning tooluse_orphan, got:\n${issues.join("\n")}`
  );
});

test("diagnoseImproperlyFormed: clean payload returns no issues", () => {
  const { anthropicToKiro, diagnoseImproperlyFormed } = loadProxyInternals();
  const req = anthropicToKiro({
    model: "claude-sonnet-4.6",
    messages: [
      { role: "user", content: "hi" },
      { role: "assistant", content: [{ type: "text", text: "hello" }] },
      { role: "user", content: "thanks" }
    ]
  }, "claude-sonnet-4.6");
  const issues = diagnoseImproperlyFormed(req);
  assert.deepEqual(plain(issues), [], `clean conversion should diagnose cleanly, got:\n${issues.join("\n")}`);
});

test("diagnoseImproperlyFormed: a fully patched orphan-tool-use payload also diagnoses cleanly", () => {
  // Round-trip: anthropicToKiro fixes the orphan, so a diagnose on the
  // resulting payload must come back empty.
  const { anthropicToKiro, diagnoseImproperlyFormed } = loadProxyInternals();
  const req = anthropicToKiro({
    model: "claude-sonnet-4.6",
    messages: [
      { role: "user", content: "go" },
      {
        role: "assistant",
        content: [
          { type: "tool_use", id: "toolu_q", name: "Q", input: {} }
        ]
      },
      { role: "user", content: "abort, talk instead" }
    ]
  }, "claude-sonnet-4.6");
  const issues = diagnoseImproperlyFormed(req);
  assert.deepEqual(plain(issues), [], `patched payload should diagnose cleanly, got:\n${issues.join("\n")}`);
});

// ─────────────────────────────────────────────────────────────
// Patch 5: consecutive user messages are merged
// ─────────────────────────────────────────────────────────────

test("anthropicToKiro: consecutive user messages in history are merged (no UU)", () => {
  const { anthropicToKiro } = loadProxyInternals();
  // Claude Code sometimes sends system-reminder as a separate user message
  // before the real user message. AWS rejects U U in history.
  const req = anthropicToKiro({
    model: "claude-sonnet-4.6",
    messages: [
      { role: "user", content: "system context here" },
      { role: "user", content: "actual question" },
      { role: "assistant", content: [{ type: "text", text: "answer" }] },
      { role: "user", content: "thanks" }
    ]
  }, "claude-sonnet-4.6");

  const history = req.conversationState.history;
  // No two consecutive user entries should exist
  for (let i = 0; i < history.length - 1; i++) {
    assert.ok(
      !(history[i].userInputMessage && history[i + 1].userInputMessage),
      `consecutive users at history[${i}] and history[${i + 1}]`
    );
  }
  // The merged user should contain both texts
  const firstUser = history.find(h => h.userInputMessage);
  assert.ok(firstUser.userInputMessage.content.includes("system context here"));
  assert.ok(firstUser.userInputMessage.content.includes("actual question"));
});

// ─────────────────────────────────────────────────────────────
// Patch 6: last history user + currentMessage user are merged
// ─────────────────────────────────────────────────────────────

test("anthropicToKiro: last history entry user + currentMessage user are merged", () => {
  const { anthropicToKiro } = loadProxyInternals();
  // When the last history entry is user and currentMessage is also user,
  // AWS rejects. The proxy should merge them.
  const req = anthropicToKiro({
    model: "claude-sonnet-4.6",
    messages: [
      { role: "user", content: "first" },
      { role: "assistant", content: [{ type: "text", text: "ok" }] },
      { role: "user", content: "context reminder" },
      { role: "user", content: "real question" }
    ]
  }, "claude-sonnet-4.6");

  const history = req.conversationState.history;
  const cm = req.conversationState.currentMessage;
  // Last history entry should NOT be user if currentMessage is user
  if (cm && cm.userInputMessage) {
    const last = history[history.length - 1];
    assert.ok(
      !last || !last.userInputMessage,
      "last history entry should not be user when currentMessage is user"
    );
  }
  // currentMessage should contain both user texts
  assert.ok(cm.userInputMessage.content.includes("context reminder"));
  assert.ok(cm.userInputMessage.content.includes("real question"));
});

// ─────────────────────────────────────────────────────────────
// Patch 7: duplicate toolUseIds in toolResults are deduped
// ─────────────────────────────────────────────────────────────

test("dedupeToolResults: duplicate toolUseId is collapsed, success preferred over error", () => {
  const { dedupeToolResults } = loadProxyInternals();
  const uim = {
    userInputMessageContext: {
      toolResults: [
        { toolUseId: "tooluse_dup", status: "error",   content: [{ json: { result: "first" } }] },
        { toolUseId: "tooluse_dup", status: "success", content: [{ json: { result: "second" } }] },
        { toolUseId: "tooluse_other", status: "success", content: [{ json: { result: "ok" } }] }
      ]
    }
  };
  dedupeToolResults(uim);
  const trs = uim.userInputMessageContext.toolResults;
  assert.equal(trs.length, 2, "two unique ids should remain");
  const dup = trs.find(t => t.toolUseId === "tooluse_dup");
  assert.equal(dup.status, "success", "success should win over error");
  assert.equal(plain(dup.content)[0].json.result, "second");
});

test("dedupeToolResults: empty / single-entry toolResults is unchanged", () => {
  const { dedupeToolResults } = loadProxyInternals();
  const a = { userInputMessageContext: {} };
  dedupeToolResults(a);
  assert.equal(a.userInputMessageContext.toolResults, undefined);

  const b = {
    userInputMessageContext: {
      toolResults: [{ toolUseId: "tooluse_x", status: "success", content: [{ json: { result: "ok" } }] }]
    }
  };
  dedupeToolResults(b);
  assert.equal(b.userInputMessageContext.toolResults.length, 1);
});

test("anthropicToKiro: duplicate tool_result for the same tool_use_id is deduped end-to-end", () => {
  const { anthropicToKiro } = loadProxyInternals();
  // Claude Code sometimes sends the same tool_result twice (retry, error+success).
  // AWS rejects this. The proxy should collapse them before sending.
  const req = anthropicToKiro({
    model: "claude-sonnet-4.6",
    messages: [
      { role: "user", content: "do it" },
      {
        role: "assistant",
        content: [{ type: "tool_use", id: "toolu_dup", name: "Bash", input: { cmd: "true" } }]
      },
      {
        role: "user",
        content: [
          { type: "tool_result", tool_use_id: "toolu_dup", content: "boom", is_error: true },
          { type: "tool_result", tool_use_id: "toolu_dup", content: "ok",   is_error: false }
        ]
      },
      { role: "user", content: "next" }
    ]
  }, "claude-sonnet-4.6");

  const cs = req.conversationState;
  // Look at every userInputMessage and verify no duplicate ids in toolResults.
  const allUims = [];
  for (const h of cs.history) if (h.userInputMessage) allUims.push(h.userInputMessage);
  if (cs.currentMessage && cs.currentMessage.userInputMessage) allUims.push(cs.currentMessage.userInputMessage);

  for (const uim of allUims) {
    const trs = (uim.userInputMessageContext && uim.userInputMessageContext.toolResults) || [];
    const ids = trs.map(t => t.toolUseId);
    const seen = new Set();
    for (const id of ids) {
      assert.ok(!seen.has(id), `duplicate toolUseId ${id} survived in outgoing payload`);
      seen.add(id);
    }
  }
});
