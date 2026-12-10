#!/usr/bin/env node

import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  assertConfigured,
  createUpdatePoller,
  loadTelegramConfig,
  redactToken,
  sendTelegramMessage,
  telegramRequest,
} from "./telegram-client.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const STATE_FILE =
  process.env.TELEGRAM_STATE_FILE ||
  path.join(__dirname, ".telegram-daemon-state.json");
const PID_FILE = path.join(__dirname, ".telegram-daemon.pid");
const LOG_FILE = path.join(__dirname, "telegram-daemon.log");

const AGY_BIN = process.env.AGY_BIN || "agy";
const AGY_WORKDIR = process.env.AGY_WORKDIR || __dirname;
const AGY_MODEL = process.env.AGY_MODEL?.trim() || "";
const AGY_TIMEOUT_MS = parsePositiveInt(process.env.AGY_TIMEOUT_MS, 300_000);
const POLL_TIMEOUT_SECONDS = clampInt(
  parsePositiveInt(process.env.TELEGRAM_POLL_TIMEOUT, 25),
  1,
  50
);

function parsePositiveInt(value, fallback) {
  const parsed = Number.parseInt(String(value ?? ""), 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function clampInt(value, min, max) {
  return Math.min(Math.max(value, min), max);
}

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

function loadState(filePath) {
  try {
    const raw = fs.readFileSync(filePath, "utf8");
    const parsed = JSON.parse(raw);
    return {
      nextOffset:
        Number.isInteger(parsed?.nextOffset) && parsed.nextOffset > 0
          ? parsed.nextOffset
          : 0,
      conversationId:
        typeof parsed?.conversationId === "string" &&
        parsed.conversationId.trim()
          ? parsed.conversationId.trim()
          : null,
    };
  } catch {
    return { nextOffset: 0, conversationId: null };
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

/**
 * Periodically sends Telegram's `typing` chat action until stopped.
 */
function startTypingIndicator(config, signal) {
  let stopped = false;

  const sendTyping = () => {
    if (stopped || signal?.aborted) return;
    void telegramRequest(
      config,
      "sendChatAction",
      { chat_id: config.authorizedChatId, action: "typing" },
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

/**
 * Parses the JSON response emitted by `agy -p --output-format json`.
 */
function parseAgyJsonOutput(stdout) {
  const trimmed = stdout.trim();
  if (!trimmed) {
    throw new Error("Antigravity CLI returned empty output.");
  }

  try {
    return JSON.parse(trimmed);
  } catch {
    // Fallback: look for the last JSON object line if extra log lines exist.
    const lines = trimmed.split(/\r?\n/).reverse();
    for (const line of lines) {
      const candidate = line.trim();
      if (candidate.startsWith("{") && candidate.endsWith("}")) {
        return JSON.parse(candidate);
      }
    }
    throw new Error("Failed to parse JSON output from Antigravity CLI.");
  }
}

/**
 * Invokes `agy -p` in sandboxed mode and returns `{ conversationId, response }`.
 */
function invokeAgy({ prompt, conversationId = null, signal = undefined }) {
  const args = ["-p", prompt, "--output-format", "json", "--sandbox"];
  if (conversationId) {
    args.push("--resume", conversationId);
  }
  if (AGY_MODEL) {
    args.push("--model", AGY_MODEL);
  }

  return new Promise((resolve, reject) => {
    const child = spawn(AGY_BIN, args, {
      cwd: AGY_WORKDIR,
      stdio: ["ignore", "pipe", "pipe"],
      env: process.env,
    });

    let stdout = "";
    let stderr = "";
    let settled = false;

    const finishError = (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutTimer);
      signal?.removeEventListener("abort", onAbort);
      reject(err);
    };

    const onAbort = () => {
      child.kill("SIGTERM");
      finishError(new Error("Antigravity request aborted."));
    };

    if (signal?.aborted) {
      onAbort();
      return;
    }
    signal?.addEventListener("abort", onAbort, { once: true });

    const timeoutTimer = setTimeout(() => {
      child.kill("SIGTERM");
      setTimeout(() => child.kill("SIGKILL"), 3000).unref();
      finishError(
        new Error(`Antigravity CLI timed out after ${AGY_TIMEOUT_MS / 1000}s.`)
      );
    }, AGY_TIMEOUT_MS);

    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString();
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString();
    });

    child.on("error", (err) => {
      finishError(new Error(`Failed to launch ${AGY_BIN}: ${err.message}`));
    });

    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutTimer);
      signal?.removeEventListener("abort", onAbort);

      if (code !== 0) {
        const detail = (stderr || stdout).trim().slice(0, 500);
        reject(
          new Error(
            `Antigravity CLI exited with code ${code}${detail ? `: ${detail}` : ""}`
          )
        );
        return;
      }

      try {
        const data = parseAgyJsonOutput(stdout);
        resolve({
          conversationId: data.conversation_id || conversationId,
          status: data.status || "UNKNOWN",
          response: typeof data.response === "string" ? data.response.trim() : "",
        });
      } catch (parseErr) {
        reject(parseErr);
      }
    });
  });
}

function buildBridgePrompt(userText, isNewConversation) {
  if (!isNewConversation) {
    return userText;
  }
  return [
    "[Telegram Auto-Reply Bridge] Respond directly with your answer in text.",
    "Do not call telegram-bot tools (get_updates, ask_user, send_message) because your response is automatically sent back to Telegram.",
    "Format replies cleanly for Telegram mobile reading: keep paragraphs concise, avoid wide Markdown tables, and use fenced code blocks (```lang) for code snippets.",
    "",
    userText,
  ].join("\n");
}

async function handleCommand({ config, state, text, signal }) {
  const cmd = text.trim().split(/\s+/)[0].toLowerCase();

  switch (cmd) {
    case "/new":
    case "/reset": {
      state.conversationId = null;
      saveState(STATE_FILE, state);
      await sendTelegramMessage(
        config,
        "Started a new Antigravity conversation.",
        { signal }
      );
      return true;
    }

    case "/status": {
      const lines = [
        "Telegram Auto-Reply Daemon: active",
        `Working dir: ${AGY_WORKDIR}`,
        "Mode: --sandbox",
        `Conversation ID: ${state.conversationId || "(none — next message starts fresh)"}`,
      ];
      await sendTelegramMessage(config, lines.join("\n"), { signal });
      return true;
    }

    case "/help": {
      const helpText = [
        "Available commands:",
        "/new or /reset — Start a fresh Antigravity conversation",
        "/status — Show current daemon and conversation status",
        "/help — Show this help message",
        "",
        "Any other message is sent to Antigravity (sandboxed) and replied to automatically.",
      ].join("\n");
      await sendTelegramMessage(config, helpText, { signal });
      return true;
    }

    default:
      return false;
  }
}

async function handleIncomingMessage({ config, state, msg, signal }) {
  const text = (msg.text || "").trim();
  if (!text) return;

  log(
    "INFO",
    `Incoming message ${msg.message_id} from ${msg.from}: ${text.slice(0, 120)}`,
    config.botToken
  );

  if (text.startsWith("/")) {
    const handled = await handleCommand({ config, state, text, signal });
    if (handled) return;
  }

  const stopTyping = startTypingIndicator(config, signal);
  try {
    let result;
    const isNew = !state.conversationId;

    try {
      result = await invokeAgy({
        prompt: buildBridgePrompt(text, isNew),
        conversationId: state.conversationId,
        signal,
      });
    } catch (error) {
      if (!state.conversationId || signal?.aborted) {
        throw error;
      }
      // Retry once as a fresh conversation if resuming the previous one failed.
      log(
        "WARN",
        `Resume failed (${error.message}); starting a fresh conversation.`,
        config.botToken
      );
      state.conversationId = null;
      saveState(STATE_FILE, state);
      result = await invokeAgy({
        prompt: buildBridgePrompt(text, true),
        conversationId: null,
        signal,
      });
    }

    if (result.conversationId) {
      state.conversationId = result.conversationId;
      saveState(STATE_FILE, state);
    }

    const replyText =
      result.response ||
      `Antigravity finished with status ${result.status} and no text output.`;
    await sendTelegramMessage(config, replyText, {
      formatMarkdown: true,
      signal,
    });
    log(
      "INFO",
      `Replied to message ${msg.message_id} (conversation ${state.conversationId || "none"}).`,
      config.botToken
    );
  } catch (error) {
    if (signal?.aborted) return;
    const safeErr = redactToken(error.message || String(error), config.botToken);
    log("ERROR", `Failed handling message ${msg.message_id}: ${safeErr}`, config.botToken);
    await sendTelegramMessage(
      config,
      `Error generating reply: ${safeErr}`,
      { signal }
    ).catch(() => {});
  } finally {
    stopTyping();
  }
}

async function runDaemon() {
  const config = loadTelegramConfig({ fallbackToMcpConfig: true });
  assertConfigured(config);
  acquirePidFile(PID_FILE);

  const state = loadState(STATE_FILE);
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
    `Polling started for @${me.username} (chat ${config.authorizedChatId}, workdir ${AGY_WORKDIR}).`,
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
          state,
          msg,
          signal: controller.signal,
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
    cwd: AGY_WORKDIR,
    detached: true,
    stdio: ["ignore", logFd, logFd],
    env: process.env,
  });
  child.unref();
  fs.closeSync(logFd);

  console.log(`Started Telegram background daemon (PID ${child.pid}).`);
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
  const pid = readPid(PID_FILE);
  const state = loadState(STATE_FILE);
  if (pid && isProcessAlive(pid)) {
    console.log(`Telegram daemon is running (PID ${pid}).`);
  } else {
    console.log("Telegram daemon is stopped.");
  }
  console.log(`Conversation ID: ${state.conversationId || "(none)"}`);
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
