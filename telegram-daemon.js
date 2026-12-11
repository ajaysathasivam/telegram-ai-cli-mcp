#!/usr/bin/env node

import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  SUPPORTED_PROVIDERS,
  invokeAi,
  normalizeProviderName,
} from "./ai-providers.js";
import {
  evaluatePermission,
  normalizePermissionMode,
} from "./permission-policy.js";
import {
  answerCallbackQuery,
  assertConfigured,
  createUpdatePoller,
  loadTelegramConfig,
  redactToken,
  sendTelegramMessage,
  telegramRequest,
} from "./telegram-client.js";

const initialConfig = loadTelegramConfig({ fallbackToMcpConfig: true });
const STATE_FILE = initialConfig.daemon.stateFile;
const PID_FILE = initialConfig.daemon.pidFile;
const LOG_FILE = initialConfig.daemon.logFile;
const POLL_TIMEOUT_SECONDS = initialConfig.daemon.pollTimeoutSeconds;

function sleep(ms, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        resolve();
      },
      { once: true }
    );
  });
}

function log(level, message, botToken = "") {
  const timestamp = new Date().toISOString();
  const safe = redactToken(message, botToken);
  const line = `[${timestamp}] [${level}] ${safe}`;
  if (level === "ERROR") {
    console.error(line);
  } else {
    console.log(line);
  }
}

function sessionKey(provider, workdir) {
  return `${normalizeProviderName(provider)}:${path.resolve(workdir)}`;
}

function loadState(filePath, defaultProvider, defaultWorkdir) {
  try {
    const raw = fs.readFileSync(filePath, "utf8");
    const parsed = JSON.parse(raw);
    const sessions =
      parsed?.sessions && typeof parsed.sessions === "object"
        ? { ...parsed.sessions }
        : {};

    // Migrate legacy single conversationId into the new per-provider/workdir map.
    if (
      typeof parsed?.conversationId === "string" &&
      parsed.conversationId.trim()
    ) {
      const legacyKey = sessionKey(defaultProvider, defaultWorkdir);
      if (!sessions[legacyKey]) {
        sessions[legacyKey] = parsed.conversationId.trim();
      }
    }

    const workspacePermissions =
      parsed?.workspacePermissions && typeof parsed.workspacePermissions === "object"
        ? { ...parsed.workspacePermissions }
        : {};

    return {
      nextOffset:
        Number.isInteger(parsed?.nextOffset) && parsed.nextOffset > 0
          ? parsed.nextOffset
          : 0,
      sessions,
      workspacePermissions,
      commandMode: normalizePermissionMode(parsed?.commandMode || "ask"),
    };
  } catch {
    return { nextOffset: 0, sessions: {}, workspacePermissions: {}, commandMode: "ask" };
  }
}

function saveState(filePath, state) {
  const tempPath = `${filePath}.tmp`;
  fs.writeFileSync(tempPath, `${JSON.stringify(state, null, 2)}\n`, "utf8");
  fs.renameSync(tempPath, filePath);
}

function readPid(pidPath) {
  try {
    const raw = fs.readFileSync(pidPath, "utf8").trim();
    const pid = Number.parseInt(raw, 10);
    return Number.isInteger(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

function isProcessAlive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

function acquirePidFile(pidPath) {
  const existingPid = readPid(pidPath);
  if (existingPid && existingPid !== process.pid && isProcessAlive(existingPid)) {
    throw new Error(`Telegram daemon is already running (PID ${existingPid}).`);
  }
  fs.writeFileSync(pidPath, `${process.pid}\n`, "utf8");
}

function releasePidFile(pidPath) {
  try {
    if (readPid(pidPath) === process.pid) {
      fs.unlinkSync(pidPath);
    }
  } catch {
    // Best-effort cleanup on exit.
  }
}

function startTypingIndicator(config, chatId, signal) {
  let stopped = false;

  const sendTyping = () => {
    if (stopped || signal?.aborted) return;
    void telegramRequest(
      config,
      "sendChatAction",
      { chat_id: chatId, action: "typing" },
      signal
    ).catch(() => {});
  };

  sendTyping();
  const interval = setInterval(sendTyping, 4000);

  return () => {
    stopped = true;
    clearInterval(interval);
  };
}

function buildBridgePrompt(userText, isNewConversation) {
  if (!isNewConversation) {
    return userText;
  }
  return [
    "[Telegram Auto-Reply Bridge] Respond directly with your answer in text.",
    "Do not call telegram-bot MCP tools (get_updates, ask_user, wait_for_instruction, send_message) because your response is automatically sent back to Telegram.",
    "Format replies cleanly for Telegram mobile reading: keep paragraphs concise, avoid wide Markdown tables, and use fenced code blocks (```lang) for code snippets.",
    "",
    userText,
  ].join("\n");
}

function resolveBinForProvider(config, provider) {
  const normalized = normalizeProviderName(provider);
  if (normalized === normalizeProviderName(config.ai.provider) && config.ai.bin) {
    return config.ai.bin;
  }
  return "";
}

async function handleCommand({ config, runtime, state, msg, text, signal }) {
  const parts = text.trim().split(/\s+/);
  const cmd = parts[0].toLowerCase().replace(/@.+$/, "");
  const arg = text.trim().slice(parts[0].length).trim();
  const chatId = msg.chat_id || config.authorizedChatId;
  const activeKey = sessionKey(runtime.provider, runtime.workdir);

  switch (cmd) {
    case "/new":
    case "/reset": {
      delete state.sessions[activeKey];
      runtime.conversationAllowed = false;
      saveState(STATE_FILE, state);
      await sendTelegramMessage(
        config,
        `Started a new ${runtime.provider} conversation in ${runtime.workdir}.`,
        { chatId, signal }
      );
      return true;
    }

    case "/stop":
    case "/cancel": {
      if (!runtime.activeTask) {
        await sendTelegramMessage(config, "No AI task is currently running.", {
          chatId,
          signal,
        });
        return true;
      }
      runtime.activeTask.cancelledByUser = true;
      runtime.activeTask.controller.abort();
      await sendTelegramMessage(
        config,
        `Stopping active ${runtime.activeTask.provider} task...`,
        { chatId, signal }
      );
      return true;
    }

    case "/provider": {
      if (!arg) {
        await sendTelegramMessage(
          config,
          [
            `Active provider: ${runtime.provider}`,
            `Supported: ${SUPPORTED_PROVIDERS.join(", ")}`,
            "Usage: /provider <name>",
          ].join("\n"),
          { chatId, signal }
        );
        return true;
      }

      const nextProvider = normalizeProviderName(arg);
      if (!SUPPORTED_PROVIDERS.includes(nextProvider)) {
        await sendTelegramMessage(
          config,
          `Unknown provider '${arg}'. Choose one of: ${SUPPORTED_PROVIDERS.join(", ")}`,
          { chatId, signal }
        );
        return true;
      }

      runtime.provider = nextProvider;
      runtime.bin = resolveBinForProvider(config, nextProvider);
      const nextSession = state.sessions[sessionKey(runtime.provider, runtime.workdir)];
      await sendTelegramMessage(
        config,
        `Switched AI provider to ${runtime.provider} (session: ${nextSession || "fresh"}).`,
        { chatId, signal }
      );
      return true;
    }

    case "/model": {
      if (!arg) {
        await sendTelegramMessage(
          config,
          `Active model: ${runtime.model || "(CLI default)"}\nUsage: /model <name> or /model default`,
          { chatId, signal }
        );
        return true;
      }

      runtime.model =
        arg.toLowerCase() === "default" || arg.toLowerCase() === "clear"
          ? ""
          : arg;
      await sendTelegramMessage(
        config,
        `Active model set to: ${runtime.model || "(CLI default)"}`,
        { chatId, signal }
      );
      return true;
    }

    case "/workspace":
    case "/cd": {
      const workspaceEntries = Object.entries(config.workspaces || {});
      if (!arg) {
        const list =
          workspaceEntries.length > 0
            ? workspaceEntries.map(([name, dir]) => `• ${name}: ${dir}`).join("\n")
            : "(none configured in WORKSPACES)";
        await sendTelegramMessage(
          config,
          [
            `Current workdir: ${runtime.workdir}`,
            "",
            "Configured workspaces:",
            list,
            "",
            "Usage: /workspace <name-or-path>",
          ].join("\n"),
          { chatId, signal }
        );
        return true;
      }

      const targetDir = config.workspaces?.[arg] || path.resolve(runtime.workdir, arg);
      if (!fs.existsSync(targetDir) || !fs.statSync(targetDir).isDirectory()) {
        await sendTelegramMessage(
          config,
          `Directory not found: ${targetDir}`,
          { chatId, signal }
        );
        return true;
      }

      runtime.workdir = targetDir;
      const nextSession = state.sessions[sessionKey(runtime.provider, runtime.workdir)];
      await sendTelegramMessage(
        config,
        `Working directory set to: ${runtime.workdir}\nSession (${runtime.provider}): ${nextSession || "fresh"}`,
        { chatId, signal }
      );
      if (!state.workspacePermissions?.[path.resolve(targetDir)]) {
        await requestWorkspacePermission({
          config,
          runtime,
          chatId,
          workdir: targetDir,
          pendingPrompt: null,
          signal,
        });
      }
      return true;
    }

    case "/mode": {
      if (!arg) {
        const current = state.commandMode || "ask";
        await sendTelegramMessage(
          config,
          `Current permission mode: ${current}${runtime.conversationAllowed ? " (allowed this conversation)" : ""}\n\nChoose a mode:`,
          {
            chatId,
            signal,
            replyMarkup: {
              inline_keyboard: [
                [
                  { text: "Full Control (Guarded)", callback_data: "cmd_mode:full" },
                  { text: "Ask Me", callback_data: "cmd_mode:ask" },
                ],
                [{ text: "Allow This Conversation", callback_data: "cmd_mode:conversation" }],
              ],
            },
          }
        );
        return true;
      }
      const nextMode = normalizePermissionMode(arg);
      state.commandMode = nextMode;
      runtime.conversationAllowed = nextMode === "conversation";
      saveState(STATE_FILE, state);
      await sendTelegramMessage(config, `Permission mode set to: ${nextMode}`, {
        chatId,
        signal,
      });
      return true;
    }

    case "/status": {
      const currentSession = state.sessions[activeKey] || "(none — next message starts fresh)";
      const lines = [
        "Telegram AI Bridge Daemon: active",
        `Provider: ${runtime.provider}${runtime.bin ? ` (${runtime.bin})` : ""}`,
        `Model: ${runtime.model || "(CLI default)"}`,
        `Sandbox mode: ${runtime.sandboxMode}`,
        `Permission mode: ${state.commandMode || "ask"}${runtime.conversationAllowed ? " (allowed this conversation)" : ""}`,
        `Working dir: ${runtime.workdir}`,
        `Session ID: ${currentSession}`,
        `Running task: ${runtime.activeTask ? `${runtime.activeTask.provider} (msg ${runtime.activeTask.messageId})` : "idle"}`,
      ];
      await sendTelegramMessage(config, lines.join("\n"), { chatId, signal });
      return true;
    }

    case "/help": {
      const helpText = [
        "Available commands:",
        "/new or /reset — Start a fresh conversation for the active provider & workspace",
        "/provider [name] — View or switch AI provider (antigravity, claude, codex, custom)",
        "/model [name|default] — View or switch model override",
        "/workspace [name|path] — View or switch working directory (/cd alias)",
        "/mode [full|ask|conversation] — Set command permission mode",
        "/stop or /cancel — Abort the currently running AI task",
        "/status — Show daemon, provider, workspace, and session status",
        "/help — Show this help message",
        "",
        "Any other message is sent to the active AI CLI and replied to automatically.",
      ].join("\n");
      await sendTelegramMessage(config, helpText, { chatId, signal });
      return true;
    }

    default:
      return false;
  }
}

function getEffectiveSandboxMode(runtime, state, workdir) {
  const perm = state.workspacePermissions?.[path.resolve(workdir)];
  if (perm === "rw") {
    if (runtime.provider === "claude") return "acceptEdits";
    if (runtime.provider === "codex") return "workspace-write";
    return "none";
  }
  if (perm === "ro") {
    if (runtime.provider === "codex") return "read-only";
    return "default";
  }
  return runtime.sandboxMode;
}

async function requestWorkspacePermission({
  config,
  runtime,
  chatId,
  workdir,
  pendingPrompt = null,
  signal,
}) {
  const resolved = path.resolve(workdir);
  const id = String(++runtime.permissionSeq);
  runtime.pendingPermissions.set(id, { workdir: resolved, pendingPrompt });

  await sendTelegramMessage(
    config,
    `Workspace permission required for:\n${resolved}\n\nAllow ${runtime.provider} to read and write files in this workspace?`,
    {
      chatId,
      signal,
      replyMarkup: {
        inline_keyboard: [
          [
            { text: "Allow Read/Write", callback_data: `ws_perm:${id}:rw` },
            { text: "Read-Only (Sandbox)", callback_data: `ws_perm:${id}:ro` },
          ],
          [{ text: "Cancel", callback_data: `ws_perm:${id}:cancel` }],
        ],
      },
    }
  );
}

function startPromptTask({
  config,
  runtime,
  state,
  msg,
  text,
  autoApprove = false,
  shutdownSignal,
}) {
  const taskController = new AbortController();
  const onShutdown = () => taskController.abort();
  shutdownSignal.addEventListener("abort", onShutdown, { once: true });

  runtime.activeTask = {
    controller: taskController,
    provider: runtime.provider,
    workdir: runtime.workdir,
    messageId: msg.message_id,
    cancelledByUser: false,
  };

  void runPromptTask({
    config,
    runtime,
    state,
    msg,
    text,
    autoApprove,
    taskController,
    shutdownSignal,
  }).finally(() => {
    shutdownSignal.removeEventListener("abort", onShutdown);
  });
}

async function handleCallbackQuery({ config, runtime, state, msg, shutdownSignal }) {
  const chatId = msg.chat_id || config.authorizedChatId;
  const modeMatch = /^cmd_mode:(full|ask|conversation)$/.exec(msg.data || "");
  if (modeMatch) {
    const nextMode = modeMatch[1];
    state.commandMode = nextMode;
    runtime.conversationAllowed = nextMode === "conversation";
    saveState(STATE_FILE, state);
    await answerCallbackQuery(config, msg.callback_query_id, {
      text: `Mode: ${nextMode}`,
      signal: shutdownSignal,
    }).catch(() => {});
    await sendTelegramMessage(config, `Permission mode set to: ${nextMode}`, {
      chatId,
      signal: shutdownSignal,
    }).catch(() => {});
    return;
  }

  const cmdMatch = /^cmd_perm:([^:]+):(once|conv|deny)$/.exec(msg.data || "");
  if (cmdMatch) {
    const [, id, action] = cmdMatch;
    const pending = runtime.pendingPermissions.get(id);
    runtime.pendingPermissions.delete(id);

    if (!pending) {
      await answerCallbackQuery(config, msg.callback_query_id, {
        text: "This permission request has expired.",
        signal: shutdownSignal,
      }).catch(() => {});
      return;
    }

    if (action === "deny") {
      await answerCallbackQuery(config, msg.callback_query_id, {
        text: "Denied",
        signal: shutdownSignal,
      }).catch(() => {});
      await sendTelegramMessage(config, "Command execution denied.", {
        chatId,
        signal: shutdownSignal,
      }).catch(() => {});
      return;
    }

    if (action === "conv") {
      runtime.conversationAllowed = true;
    }

    const label = action === "conv" ? "Allowed for this conversation" : "Allowed once";
    await answerCallbackQuery(config, msg.callback_query_id, {
      text: label,
      signal: shutdownSignal,
    }).catch(() => {});

    if (runtime.activeTask) {
      await sendTelegramMessage(
        config,
        `Busy running ${runtime.activeTask.provider} (message ${runtime.activeTask.messageId}). Send /stop to cancel it first.`,
        { chatId, signal: shutdownSignal }
      ).catch(() => {});
      return;
    }

    startPromptTask({
      config,
      runtime,
      state,
      msg: pending.msg,
      text: pending.text,
      autoApprove: true,
      shutdownSignal,
    });
    return;
  }

  const match = /^ws_perm:([^:]+):(rw|ro|cancel)$/.exec(msg.data || "");
  if (!match) {
    await answerCallbackQuery(config, msg.callback_query_id, {
      signal: shutdownSignal,
    }).catch(() => {});
    return;
  }

  const [, id, action] = match;
  const pending = runtime.pendingPermissions.get(id);
  runtime.pendingPermissions.delete(id);

  if (!pending) {
    await answerCallbackQuery(config, msg.callback_query_id, {
      text: "This permission request has expired.",
      signal: shutdownSignal,
    }).catch(() => {});
    return;
  }

  if (action === "cancel") {
    await answerCallbackQuery(config, msg.callback_query_id, {
      text: "Cancelled",
      signal: shutdownSignal,
    }).catch(() => {});
    await sendTelegramMessage(config, `Cancelled workspace access for ${pending.workdir}.`, {
      chatId,
      signal: shutdownSignal,
    }).catch(() => {});
    return;
  }

  state.workspacePermissions[pending.workdir] = action;
  saveState(STATE_FILE, state);

  const label = action === "rw" ? "Read/Write allowed" : "Read-Only (Sandbox)";
  await answerCallbackQuery(config, msg.callback_query_id, {
    text: label,
    signal: shutdownSignal,
  }).catch(() => {});
  await sendTelegramMessage(config, `${label} for:\n${pending.workdir}`, {
    chatId,
    signal: shutdownSignal,
  }).catch(() => {});

  if (pending.pendingPrompt) {
    if (runtime.activeTask) {
      await sendTelegramMessage(
        config,
        `Busy running ${runtime.activeTask.provider} (message ${runtime.activeTask.messageId}). Send /stop to cancel it first.`,
        { chatId, signal: shutdownSignal }
      ).catch(() => {});
      return;
    }
    startPromptTask({
      config,
      runtime,
      state,
      msg: pending.pendingPrompt.msg,
      text: pending.pendingPrompt.text,
      shutdownSignal,
    });
  }
}

async function runPromptTask({
  config,
  runtime,
  state,
  msg,
  text,
  autoApprove = false,
  taskController,
  shutdownSignal,
}) {
  const chatId = msg.chat_id || config.authorizedChatId;
  const provider = runtime.provider;
  const workdir = runtime.workdir;
  const key = sessionKey(provider, workdir);
  const existingSessionId = state.sessions[key] || null;
  const isNew = !existingSessionId;

  const stopTyping = startTypingIndicator(config, chatId, taskController.signal);
  try {
    let result;
    try {
      result = await invokeAi({
        provider,
        bin: runtime.bin,
        model: runtime.model,
        workdir,
        timeoutMs: runtime.timeoutMs,
        sandboxMode: getEffectiveSandboxMode(runtime, state, workdir),
        autoApprove,
        extraArgs: runtime.extraArgs,
        customCmd: runtime.customCmd,
        prompt: buildBridgePrompt(text, isNew),
        sessionId: existingSessionId,
        signal: taskController.signal,
      });
    } catch (error) {
      if (!existingSessionId || taskController.signal.aborted || shutdownSignal.aborted) {
        throw error;
      }
      log(
        "WARN",
        `Resume failed for ${provider} (${error.message}); starting a fresh session.`,
        config.botToken
      );
      delete state.sessions[key];
      saveState(STATE_FILE, state);
      result = await invokeAi({
        provider,
        bin: runtime.bin,
        model: runtime.model,
        workdir,
        timeoutMs: runtime.timeoutMs,
        sandboxMode: getEffectiveSandboxMode(runtime, state, workdir),
        autoApprove,
        extraArgs: runtime.extraArgs,
        customCmd: runtime.customCmd,
        prompt: buildBridgePrompt(text, true),
        sessionId: null,
        signal: taskController.signal,
      });
    }

    if (result.sessionId) {
      state.sessions[key] = result.sessionId;
      saveState(STATE_FILE, state);
    }

    const replyText =
      result.response ||
      `${provider} finished with status ${result.status} and no text output.`;
    await sendTelegramMessage(config, replyText, {
      chatId,
      formatMarkdown: true,
      signal: shutdownSignal,
    });
    log(
      "INFO",
      `Replied to message ${msg.message_id} via ${provider} (session ${state.sessions[key] || "none"}).`,
      config.botToken
    );
  } catch (error) {
    if (shutdownSignal.aborted) return;
    if (error?.isAborted && runtime.activeTask?.cancelledByUser) {
      await sendTelegramMessage(config, `Stopped ${provider} task.`, {
        chatId,
        signal: shutdownSignal,
      }).catch(() => {});
      return;
    }
    const safeErr = redactToken(error.message || String(error), config.botToken);
    log(
      "ERROR",
      `Failed handling message ${msg.message_id}: ${safeErr}`,
      config.botToken
    );
    await sendTelegramMessage(config, `Error generating reply: ${safeErr}`, {
      chatId,
      signal: shutdownSignal,
    }).catch(() => {});
  } finally {
    stopTyping();
    if (runtime.activeTask?.controller === taskController) {
      runtime.activeTask = null;
    }
  }
}

async function handleIncomingMessage({ config, runtime, state, msg, shutdownSignal }) {
  if (msg.type === "callback_query") {
    await handleCallbackQuery({ config, runtime, state, msg, shutdownSignal });
    return;
  }

  const text = (msg.text || "").trim();
  if (!text) return;
  const chatId = msg.chat_id || config.authorizedChatId;

  log(
    "INFO",
    `Incoming message ${msg.message_id} from ${msg.from}: ${text.slice(0, 120)}`,
    config.botToken
  );

  if (text.startsWith("/")) {
    const handled = await handleCommand({
      config,
      runtime,
      state,
      msg,
      text,
      signal: shutdownSignal,
    });
    if (handled) return;
  }

  if (runtime.activeTask) {
    await sendTelegramMessage(
      config,
      `Busy running ${runtime.activeTask.provider} (message ${runtime.activeTask.messageId}). Send /stop to cancel it first.`,
      { chatId, signal: shutdownSignal }
    ).catch(() => {});
    return;
  }

  if (!state.workspacePermissions?.[path.resolve(runtime.workdir)]) {
    await requestWorkspacePermission({
      config,
      runtime,
      chatId,
      workdir: runtime.workdir,
      pendingPrompt: { msg, text },
      signal: shutdownSignal,
    });
    return;
  }

  const perm = evaluatePermission({
    mode: state.commandMode || "ask",
    conversationAllowed: runtime.conversationAllowed,
    prompt: text,
  });

  if (perm.action === "ask_dangerous" || perm.action === "ask") {
    const stopTyping = startTypingIndicator(config, chatId, shutdownSignal);
    let proposed = text;
    try {
      const previewResult = await invokeAi({
        provider: runtime.provider,
        bin: runtime.bin,
        model: runtime.model,
        workdir: runtime.workdir,
        timeoutMs: runtime.timeoutMs,
        sandboxMode: "default",
        autoApprove: false,
        extraArgs: runtime.extraArgs,
        customCmd: runtime.customCmd,
        prompt: `Propose the exact shell command(s) you would run for this request, without executing them. Reply concisely with the command(s) only.\n\nRequest: ${text}`,
        sessionId: null,
        signal: shutdownSignal,
      });
      if (previewResult?.response?.trim()) {
        proposed = previewResult.response.trim();
      }
    } catch {
      // Fall back to showing the user's request if preview fails.
    } finally {
      stopTyping();
    }

    const postCheck = evaluatePermission({
      mode: state.commandMode || "ask",
      conversationAllowed: runtime.conversationAllowed,
      prompt: `${text}\n${proposed}`,
    });

    const id = String(++runtime.permissionSeq);
    runtime.pendingPermissions.set(id, { msg, text });
    const isDangerous = postCheck.action === "ask_dangerous";
    const preview = proposed.length > 500 ? `${proposed.slice(0, 500)}...` : proposed;
    const promptMsg = isDangerous
      ? `⚠️ Advanced/destructive command detected (${postCheck.matched}).\n\nI will run:\n${preview}\n\nDo you approve?`
      : `I will run:\n${preview}\n\nDo you approve?`;

    const buttons = isDangerous
      ? [
          [
            { text: "Allow Once", callback_data: `cmd_perm:${id}:once` },
            { text: "Deny", callback_data: `cmd_perm:${id}:deny` },
          ],
        ]
      : [
          [
            { text: "Allow Once", callback_data: `cmd_perm:${id}:once` },
            { text: "Allow This Conversation", callback_data: `cmd_perm:${id}:conv` },
          ],
          [{ text: "Deny", callback_data: `cmd_perm:${id}:deny` }],
        ];

    await sendTelegramMessage(config, promptMsg, {
      chatId,
      signal: shutdownSignal,
      replyMarkup: { inline_keyboard: buttons },
    });
    return;
  }

  startPromptTask({
    config,
    runtime,
    state,
    msg,
    text,
    autoApprove: perm.autoApprove,
    shutdownSignal,
  });
}

async function runDaemon() {
  const config = loadTelegramConfig({ fallbackToMcpConfig: true });
  assertConfigured(config);
  acquirePidFile(PID_FILE);

  const runtime = {
    provider: normalizeProviderName(config.ai.provider),
    bin: config.ai.bin,
    model: config.ai.model,
    workdir: config.ai.workdir,
    timeoutMs: config.ai.timeoutMs,
    sandboxMode: config.ai.sandboxMode,
    conversationAllowed: false,
    extraArgs: config.ai.extraArgs,
    customCmd: config.ai.customCmd,
    activeTask: null,
    permissionSeq: 0,
    pendingPermissions: new Map(),
  };

  const state = loadState(STATE_FILE, runtime.provider, runtime.workdir);
  const poller = createUpdatePoller(config, state.nextOffset);
  const controller = new AbortController();

  const shutdown = (sig) => {
    log("INFO", `Received ${sig}; shutting down...`, config.botToken);
    controller.abort();
  };
  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("exit", () => releasePidFile(PID_FILE));

  const me = await telegramRequest(config, "getMe", undefined, controller.signal);
  log(
    "INFO",
    `Polling started for @${me.username} (provider ${runtime.provider}, chat ${config.authorizedChatIds.join(",")}, workdir ${runtime.workdir}).`,
    config.botToken
  );

  let backoffMs = 2000;
  while (!controller.signal.aborted) {
    try {
      const messages = await poller.poll({
        limit: 50,
        timeout: POLL_TIMEOUT_SECONDS,
        acknowledge: true,
        signal: controller.signal,
      });

      const updatedOffset = poller.getOffset();
      if (updatedOffset !== state.nextOffset) {
        state.nextOffset = updatedOffset;
        saveState(STATE_FILE, state);
      }

      backoffMs = 2000;

      for (const msg of messages) {
        if (controller.signal.aborted) break;
        await handleIncomingMessage({
          config,
          runtime,
          state,
          msg,
          shutdownSignal: controller.signal,
        });
      }
    } catch (error) {
      if (controller.signal.aborted) break;
      log(
        "ERROR",
        `Polling error: ${error.message}. Retrying in ${backoffMs / 1000}s...`,
        config.botToken
      );
      await sleep(backoffMs, controller.signal);
      backoffMs = Math.min(backoffMs * 2, 30_000);
    }
  }

  saveState(STATE_FILE, state);
  releasePidFile(PID_FILE);
}

function startBackground() {
  const existingPid = readPid(PID_FILE);
  if (existingPid && isProcessAlive(existingPid)) {
    console.log(`Telegram daemon is already running (PID ${existingPid}).`);
    return;
  }

  const config = loadTelegramConfig({ fallbackToMcpConfig: true });
  assertConfigured(config);

  const logFd = fs.openSync(LOG_FILE, "a");
  const child = spawn(process.execPath, [fileURLToPath(import.meta.url), "run"], {
    cwd: config.ai.workdir,
    detached: true,
    stdio: ["ignore", logFd, logFd],
    env: process.env,
  });
  child.unref();
  fs.closeSync(logFd);

  console.log(`Started Telegram background daemon (PID ${child.pid}).`);
  console.log(`Provider: ${config.ai.provider} | Workdir: ${config.ai.workdir}`);
  console.log(`Logs: ${LOG_FILE}`);
}

function stopBackground() {
  const pid = readPid(PID_FILE);
  if (!pid || !isProcessAlive(pid)) {
    console.log("Telegram daemon is not running.");
    try {
      fs.unlinkSync(PID_FILE);
    } catch {
      // Ignore if absent.
    }
    return;
  }

  process.kill(pid, "SIGTERM");
  console.log(`Sent SIGTERM to Telegram daemon (PID ${pid}).`);
}

function showStatus() {
  const config = loadTelegramConfig({ fallbackToMcpConfig: true });
  const pid = readPid(PID_FILE);
  const state = loadState(STATE_FILE, config.ai.provider, config.ai.workdir);
  const key = sessionKey(config.ai.provider, config.ai.workdir);

  if (pid && isProcessAlive(pid)) {
    console.log(`Telegram daemon is running (PID ${pid}).`);
  } else {
    console.log("Telegram daemon is stopped.");
  }
  console.log(`Provider: ${config.ai.provider} | Workdir: ${config.ai.workdir}`);
  console.log(`Session ID (${key}): ${state.sessions[key] || "(none)"}`);
  console.log(`Next Telegram offset: ${state.nextOffset}`);
  console.log(`Log file: ${LOG_FILE}`);
}

const command = (process.argv[2] || "run").toLowerCase();

switch (command) {
  case "start":
    startBackground();
    break;
  case "stop":
    stopBackground();
    break;
  case "status":
    showStatus();
    break;
  case "run":
    runDaemon().catch((error) => {
      console.error(`[FATAL] ${error.message}`);
      releasePidFile(PID_FILE);
      process.exit(1);
    });
    break;
  default:
    console.error("Usage: node telegram-daemon.js [run|start|stop|status]");
    process.exit(1);
}
