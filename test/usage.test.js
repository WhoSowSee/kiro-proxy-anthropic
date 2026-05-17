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
  buildAnthropicUsage: typeof buildAnthropicUsage === "function" ? buildAnthropicUsage : undefined,
  estimateAnthropicPromptTokens: typeof estimateAnthropicPromptTokens === "function" ? estimateAnthropicPromptTokens : undefined
};`, sandbox, { filename: path.join(repoRoot, "index.js") });

  return sandbox.module.exports;
}

test("estimates Anthropic prompt tokens from text, tools, tool results, and images", () => {
  const { estimateAnthropicPromptTokens } = loadProxyInternals();
  assert.equal(typeof estimateAnthropicPromptTokens, "function");

  const tokens = estimateAnthropicPromptTokens({
    system: "You are concise.",
    tools: [{ name: "lookup", description: "Find data", input_schema: { type: "object", properties: { q: { type: "string" } } } }],
    messages: [
      {
        role: "user",
        content: [
          { type: "text", text: "Describe this." },
          { type: "image", source: { type: "base64", media_type: "image/png", data: "abc" } }
        ]
      },
      { role: "assistant", content: [{ type: "tool_use", id: "toolu_1", name: "lookup", input: { q: "abc" } }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_1", content: "result text" }] }
    ]
  });

  assert(tokens >= 256, `expected image placeholder and text/tool tokens, got ${tokens}`);
});

test("builds Anthropic usage from Kiro context percentage and output text", () => {
  const { buildAnthropicUsage } = loadProxyInternals();
  assert.equal(typeof buildAnthropicUsage, "function");

  const usage = buildAnthropicUsage(
    "claude-sonnet-4.5",
    { messages: [{ role: "user", content: "Hello" }] },
    "This is a generated response.",
    10,
    0.25
  );

  assert.equal(usage.input_tokens, 19992);
  assert.equal(usage.output_tokens, 8);
});

test("falls back to local estimates when Kiro context usage is absent", () => {
  const { buildAnthropicUsage } = loadProxyInternals();
  assert.equal(typeof buildAnthropicUsage, "function");

  const usage = buildAnthropicUsage(
    "claude-haiku-4.5",
    { messages: [{ role: "user", content: "12345678" }] },
    "1234",
    null,
    null
  );

  assert.equal(usage.input_tokens, 2);
  assert.equal(usage.output_tokens, 1);
});
