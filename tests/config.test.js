import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  loadLayeredEnv,
  parseAuthorizedChatIds,
  parseEnvContent,
  parseWorkspaces,
} from "../config.js";

test("parseEnvContent handles quotes, exports, and inline comments", () => {
  const parsed = parseEnvContent(`
# leading comment
TELEGRAM_BOT_TOKEN=123:abc # inline comment
export AUTHORIZED_CHAT_ID="111,222"
QUOTED_ESCAPES="line1\\nline2\\t\\"#kept"
SINGLE_QUOTED='literal\\n#kept'
EMPTY=
`);

  assert.equal(parsed.TELEGRAM_BOT_TOKEN, "123:abc");
  assert.equal(parsed.AUTHORIZED_CHAT_ID, "111,222");
  assert.equal(parsed.QUOTED_ESCAPES, 'line1\nline2\t"#kept');
  assert.equal(parsed.SINGLE_QUOTED, "literal\\n#kept");
  assert.equal(parsed.EMPTY, "");
});

test("loadLayeredEnv preserves process.env priority over layered .env files", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tg-env-test-"));
  const localEnv = path.join(tmpDir, ".env.local");
  const baseEnv = path.join(tmpDir, ".env");

  fs.writeFileSync(baseEnv, "AI_PROVIDER=claude\nAI_MODEL=sonnet\n", "utf8");
  fs.writeFileSync(localEnv, "AI_PROVIDER=codex\n", "utf8");

  const { env, loadedFiles } = loadLayeredEnv({
    paths: [localEnv, baseEnv],
    env: { AI_MODEL: "opus" },
  });

  assert.deepEqual(loadedFiles, [localEnv, baseEnv]);
  assert.equal(env.AI_PROVIDER, "codex");
  assert.equal(env.AI_MODEL, "opus");

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test("parseAuthorizedChatIds deduplicates and drops placeholder", () => {
  assert.deepEqual(parseAuthorizedChatIds("123, 456, 123, your-chat-id"), [
    "123",
    "456",
  ]);
  assert.deepEqual(parseAuthorizedChatIds("your-chat-id"), []);
});

test("parseWorkspaces parses name=path, name:path, and bare paths", () => {
  const map = parseWorkspaces(
    "app=/tmp/app,api:/tmp/api,/tmp/bare",
    "/tmp/default"
  );
  assert.equal(map.app, path.resolve("/tmp/app"));
  assert.equal(map.api, path.resolve("/tmp/api"));
  assert.equal(map.bare, path.resolve("/tmp/bare"));
});
