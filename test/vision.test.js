const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

const repoRoot = path.resolve(__dirname, "..");
const ONE_BY_ONE_PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=";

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
      env: { ...process.env, KIRO_IMAGE_FETCH: "1" }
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
  resolveImageSources: typeof resolveImageSources === "function" ? resolveImageSources : undefined
};`, sandbox, { filename: path.join(repoRoot, "index.js") });

  return sandbox.module.exports;
}

function plain(value) {
  return JSON.parse(JSON.stringify(value));
}

test("converts Anthropic base64 image blocks into Kiro images", () => {
  const { anthropicToKiro } = loadProxyInternals();
  const req = anthropicToKiro({
    model: "claude-sonnet-4.6",
    messages: [{
      role: "user",
      content: [
        { type: "text", text: "Describe this image." },
        { type: "image", source: { type: "base64", media_type: "image/png", data: ONE_BY_ONE_PNG } }
      ]
    }]
  }, "claude-sonnet-4.6");

  const userInput = req.conversationState.currentMessage.userInputMessage;
  assert.equal(userInput.content, "Describe this image.");
  assert.deepEqual(plain(userInput.images), [
    { format: "png", source: { bytes: ONE_BY_ONE_PNG } }
  ]);
});

test("keeps image-only user messages instead of replacing them with a text placeholder", () => {
  const { anthropicToKiro } = loadProxyInternals();
  const req = anthropicToKiro({
    model: "claude-sonnet-4.6",
    messages: [{
      role: "user",
      content: [
        { type: "image", source: { type: "base64", media_type: "image/png", data: ONE_BY_ONE_PNG } }
      ]
    }]
  }, "claude-sonnet-4.6");

  const userInput = req.conversationState.currentMessage.userInputMessage;
  assert.equal(userInput.content, "");
  assert.deepEqual(plain(userInput.images), [
    { format: "png", source: { bytes: ONE_BY_ONE_PNG } }
  ]);
});

test("preserves images when a prior user message is moved into history", () => {
  const { anthropicToKiro } = loadProxyInternals();
  const req = anthropicToKiro({
    model: "claude-sonnet-4.6",
    messages: [
      {
        role: "user",
        content: [
          { type: "text", text: "What is here?" },
          { type: "image", source: { type: "base64", media_type: "image/png", data: ONE_BY_ONE_PNG } }
        ]
      },
      { role: "assistant", content: [{ type: "text", text: "A small test image." }] },
      { role: "user", content: [{ type: "text", text: "Thanks." }] }
    ]
  }, "claude-sonnet-4.6");

  const firstHistoryUser = req.conversationState.history[0].userInputMessage;
  assert.deepEqual(plain(firstHistoryUser.images), [
    { format: "png", source: { bytes: ONE_BY_ONE_PNG } }
  ]);
});

test("resolves remote Anthropic image URLs before Kiro conversion", async () => {
  const { anthropicToKiro, resolveImageSources } = loadProxyInternals();
  assert.equal(typeof resolveImageSources, "function");

  const server = http.createServer((req, res) => {
    res.writeHead(200, { "Content-Type": "image/png" });
    res.end(Buffer.from(ONE_BY_ONE_PNG, "base64"));
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));

  try {
    const { port } = server.address();
    const messages = [{
      role: "user",
      content: [
        { type: "text", text: "Describe remote image." },
        { type: "image", source: { type: "url", url: `http://127.0.0.1:${port}/image.png` } }
      ]
    }];

    await resolveImageSources(messages);
    assert.deepEqual(messages[0].content[1].source, {
      type: "base64",
      media_type: "image/png",
      data: ONE_BY_ONE_PNG
    });

    const req = anthropicToKiro({ model: "claude-sonnet-4.6", messages }, "claude-sonnet-4.6");
    assert.deepEqual(plain(req.conversationState.currentMessage.userInputMessage.images), [
      { format: "png", source: { bytes: ONE_BY_ONE_PNG } }
    ]);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});
