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
  buildKiroRequestTooLargeHint: typeof buildKiroRequestTooLargeHint === "function" ? buildKiroRequestTooLargeHint : undefined
};`, sandbox, { filename: path.join(repoRoot, "index.js") });

  return sandbox.module.exports;
}

test("builds a clear context-limit hint for huge malformed Kiro requests", () => {
  const { buildKiroRequestTooLargeHint } = loadProxyInternals();
  assert.equal(typeof buildKiroRequestTooLargeHint, "function");

  const hint = buildKiroRequestTooLargeHint(
    JSON.stringify({ message: "Improperly formed request" }),
    950 * 1024,
    42
  );

  assert.match(hint, /Kiro rejected the request as too large/);
  assert.match(hint, /history=42 messages/);
  assert.match(hint, /950KB/);
  assert.match(hint, /Start a new chat/);
});

test("does not rewrite normal validation errors as context-limit errors", () => {
  const { buildKiroRequestTooLargeHint } = loadProxyInternals();
  assert.equal(typeof buildKiroRequestTooLargeHint, "function");

  const hint = buildKiroRequestTooLargeHint(
    JSON.stringify({ message: "Some other validation error" }),
    100 * 1024,
    2
  );

  assert.equal(hint, null);
});
