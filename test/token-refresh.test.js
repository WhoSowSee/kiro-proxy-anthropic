const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const { PassThrough } = require("node:stream");
const test = require("node:test");
const vm = require("node:vm");

const repoRoot = path.resolve(__dirname, "..");

function loadProxyWithTokenDb(initialToken, refreshReply) {
  const source = fs.readFileSync(path.join(repoRoot, "index.js"), "utf8");
  const writes = [];
  const refreshRequests = [];
  let storedToken = { ...initialToken };

  class FakeDatabase {
    constructor() {}
    prepare(sql) {
      return {
        get() {
          assert.match(sql, /SELECT value FROM auth_kv/);
          return { value: JSON.stringify(storedToken) };
        },
        run(value) {
          assert.match(sql, /UPDATE auth_kv SET value/);
          storedToken = JSON.parse(value);
          writes.push(storedToken);
        }
      };
    }
    close() {}
  }

  const fakeHttp = {
    ...http,
    createServer() {
      return { listen() {} };
    }
  };
  const fakeHttps = {
    request(opts, callback) {
      let body = "";
      const req = new PassThrough();
      req.setTimeout = () => req;
      req.write = chunk => { body += chunk; };
      req.end = () => {
        refreshRequests.push({ opts, body: JSON.parse(body || "{}") });
        const res = new PassThrough();
        res.statusCode = 200;
        process.nextTick(() => {
          callback(res);
          res.end(JSON.stringify(refreshReply));
        });
      };
      req.destroy = err => req.emit("error", err);
      return req;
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
      env: {
        ...process.env,
        KIRO_DB_PATH: "fake.sqlite3",
        KIRO_REFRESH_SKEW_MS: "300000"
      }
    },
    require(request) {
      if (request === "http") return fakeHttp;
      if (request === "https") return fakeHttps;
      if (request === "better-sqlite3") return FakeDatabase;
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
module.exports = { getToken, classifyError };`, sandbox, { filename: path.join(repoRoot, "index.js") });
  return { api: sandbox.module.exports, writes, refreshRequests };
}

function loadProxyDbPathWithFs(existingPaths) {
  const source = fs.readFileSync(path.join(repoRoot, "index.js"), "utf8");
  const fakeHttp = {
    ...http,
    createServer() {
      return { listen() {} };
    }
  };
  const fakeFs = {
    ...fs,
    existsSync(filePath) {
      return existingPaths.has(filePath);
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
      platform: "win32",
      cwd: () => repoRoot,
      env: {
        LOCALAPPDATA: "C:\\Users\\test\\AppData\\Local",
        APPDATA: "C:\\Users\\test\\AppData\\Roaming"
      }
    },
    require(request) {
      if (request === "http") return fakeHttp;
      if (request === "fs") return fakeFs;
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
module.exports = { DB_PATH };`, sandbox, { filename: path.join(repoRoot, "index.js") });
  return sandbox.module.exports.DB_PATH;
}

function plain(value) {
  return JSON.parse(JSON.stringify(value));
}

test("refreshes an access token before expiry and persists it to the Kiro DB", async () => {
  const { api, writes, refreshRequests } = loadProxyWithTokenDb({
    access_token: "old_access",
    refresh_token: "old_refresh",
    profile_arn: "arn:aws:codewhisperer:us-east-1:123:profile/test",
    provider: "social",
    expires_at: new Date(Date.now() + 30_000).toISOString()
  }, {
    accessToken: "new_access",
    refreshToken: "new_refresh",
    expiresIn: 3600
  });

  const token = await api.getToken();

  assert.equal(token.access_token, "new_access");
  assert.equal(token.refresh_token, "new_refresh");
  assert.equal(token.profile_arn, "arn:aws:codewhisperer:us-east-1:123:profile/test");
  assert.equal(refreshRequests.length, 1);
  assert.equal(refreshRequests[0].opts.hostname, "prod.us-east-1.auth.desktop.kiro.dev");
  assert.deepEqual(refreshRequests[0].body, { refreshToken: "old_refresh" });
  assert.equal(writes.length, 1);
  assert.equal(writes[0].access_token, "new_access");
});

test("classifies upstream auth failures as retryable auth errors", () => {
  const { api } = loadProxyWithTokenDb({
    access_token: "access",
    refresh_token: "refresh",
    profile_arn: "profile",
    expires_at: new Date(Date.now() + 3600_000).toISOString()
  }, {});

  assert.deepEqual(plain(api.classifyError(401, "")), { retryable: true, capacity: false, auth: true, reason: "401" });
  assert.deepEqual(plain(api.classifyError(403, "")), { retryable: true, capacity: false, auth: true, reason: "403" });
});

test("prefers the newer LOCALAPPDATA Kiro-Cli SQLite path on Windows", () => {
  const localDb = "C:\\Users\\test\\AppData\\Local\\Kiro-Cli\\data.sqlite3";
  const selected = loadProxyDbPathWithFs(new Set([localDb]));

  assert.equal(selected, localDb);
});
