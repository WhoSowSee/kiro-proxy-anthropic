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
      env: { ...process.env }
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
  flattenAnthropicContent,
  thinkingCompatibilityNotice: typeof thinkingCompatibilityNotice === "function" ? thinkingCompatibilityNotice : undefined
};`, sandbox, { filename: path.join(repoRoot, "index.js") });

  return sandbox.module.exports;
}

function plain(value) {
  return JSON.parse(JSON.stringify(value));
}

test("detects Anthropic extended thinking requests as compatibility mode", () => {
  const { thinkingCompatibilityNotice } = loadProxyInternals();
  assert.equal(typeof thinkingCompatibilityNotice, "function");

  const notice = thinkingCompatibilityNotice({ thinking: { type: "enabled", budget_tokens: 1024 } });

  assert.match(notice, /does not expose Anthropic thinking blocks/);
});

test("does not warn when extended thinking is not requested", () => {
  const { thinkingCompatibilityNotice } = loadProxyInternals();
  assert.equal(typeof thinkingCompatibilityNotice, "function");

  assert.equal(thinkingCompatibilityNotice({}), null);
  assert.equal(thinkingCompatibilityNotice({ thinking: { type: "disabled" } }), null);
});

test("drops prior thinking blocks from history while preserving visible content", () => {
  const { flattenAnthropicContent } = loadProxyInternals();

  const result = flattenAnthropicContent([
    { type: "thinking", thinking: "private reasoning", signature: "sig" },
    { type: "redacted_thinking", data: "opaque" },
    { type: "text", text: "visible answer" }
  ]);

  assert.equal(result.text, "visible answer");
  assert.deepEqual(plain(result.toolUses), []);
  assert.deepEqual(plain(result.toolResults), []);
});
