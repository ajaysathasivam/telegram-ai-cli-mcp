import assert from "node:assert/strict";
import test from "node:test";
import {
  buildProviderCommand,
  normalizeProviderName,
  parseAntigravityOutput,
  parseClaudeOutput,
  parseCodexOutput,
  parseCustomOutput,
  splitCliArgs,
} from "../ai-providers.js";

test("normalizeProviderName resolves common aliases", () => {
  assert.equal(normalizeProviderName("agy"), "antigravity");
  assert.equal(normalizeProviderName("claude-code"), "claude");
  assert.equal(normalizeProviderName("openai-codex"), "codex");
  assert.equal(normalizeProviderName("CUSTOM"), "custom");
});

test("splitCliArgs splits quoted flags safely", () => {
  assert.deepEqual(
    splitCliArgs('--effort high --tag="hello world" \'single arg\''),
    ["--effort", "high", "--tag=hello world", "single arg"]
  );
});

test("buildProviderCommand builds args for antigravity, claude, codex, and custom", () => {
  const agy = buildProviderCommand({
    provider: "antigravity",
    model: "gemini-pro",
    prompt: "hi",
    sessionId: "conv-1",
    extraArgs: "--effort high",
  });
  assert.equal(agy.bin, "agy");
  assert.deepEqual(agy.args, [
    "-p",
    "hi",
    "--output-format",
    "json",
    "--sandbox",
    "--resume",
    "conv-1",
    "--model",
    "gemini-pro",
    "--effort",
    "high",
  ]);

  const claude = buildProviderCommand({
    provider: "claude",
    model: "claude-sonnet",
    sandboxMode: "acceptEdits",
    prompt: "fix bug",
    sessionId: "sess-9",
  });
  assert.equal(claude.bin, "claude");
  assert.deepEqual(claude.args, [
    "-p",
    "fix bug",
    "--output-format",
    "json",
    "--resume",
    "sess-9",
    "--model",
    "claude-sonnet",
    "--permission-mode",
    "acceptEdits",
  ]);

  const codexNew = buildProviderCommand({
    provider: "codex",
    workdir: "/repo",
    sandboxMode: "default",
    model: "o3",
    prompt: "test",
  });
  assert.equal(codexNew.bin, "codex");
  assert.deepEqual(codexNew.args, [
    "exec",
    "--json",
    "-C",
    "/repo",
    "--sandbox",
    "workspace-write",
    "-m",
    "o3",
    "test",
  ]);

  const codexResume = buildProviderCommand({
    provider: "codex",
    sessionId: "thr-1",
    prompt: "continue",
  });
  assert.deepEqual(codexResume.args, [
    "exec",
    "resume",
    "--json",
    "thr-1",
    "continue",
  ]);

  const customStdin = buildProviderCommand({
    provider: "custom",
    customCmd: "my-agent --cwd {workdir}",
    workdir: "/proj",
    prompt: "hello",
  });
  assert.equal(customStdin.bin, "my-agent");
  assert.deepEqual(customStdin.args, ["--cwd", "/proj"]);
  assert.equal(customStdin.stdinText, "hello");
});

test("output parsers extract session IDs and response text", () => {
  const agy = parseAntigravityOutput(
    'log line\n{"conversation_id":"c1","status":"DONE","response":"ok"}'
  );
  assert.deepEqual(agy, { sessionId: "c1", status: "DONE", response: "ok" });

  const claude = parseClaudeOutput(
    JSON.stringify({
      type: "result",
      subtype: "success",
      session_id: "s1",
      result: "Done!",
    })
  );
  assert.deepEqual(claude, {
    sessionId: "s1",
    status: "success",
    response: "Done!",
  });

  const codex = parseCodexOutput(
    [
      '{"type":"thread.started","thread_id":"t-42"}',
      '{"type":"item.completed","item":{"type":"agent_message","text":"Step 1"}}',
      '{"type":"item.completed","item":{"type":"agent_message","text":"Step 2"}}',
    ].join("\n")
  );
  assert.deepEqual(codex, {
    sessionId: "t-42",
    status: "OK",
    response: "Step 1\n\nStep 2",
  });

  const customPlain = parseCustomOutput("  plain answer  ", "prev-1");
  assert.deepEqual(customPlain, {
    sessionId: "prev-1",
    status: "OK",
    response: "plain answer",
  });
});
