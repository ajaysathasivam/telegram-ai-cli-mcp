import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_MCP_CONFIG_PATH = path.join(
  __dirname,
  ".agents",
  "plugins",
  "telegram-bot",
  "mcp_config.json"
);

/**
 * Parses `.env` text into a plain key-value map.
 * Supports comments, `export KEY=VALUE`, single/double quotes, and escape sequences.
 */
export function parseEnvContent(content) {
  const result = {};
  const lines = String(content ?? "").replace(/\r\n/g, "\n").split("\n");

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;

    const line = trimmed.startsWith("export ") ? trimmed.slice(7).trim() : trimmed;
    const eqIdx = line.indexOf("=");
    if (eqIdx <= 0) continue;

    const key = line.slice(0, eqIdx).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;

    let value = line.slice(eqIdx + 1).trim();
    if (value.startsWith('"')) {
      value = parseQuotedValue(value, '"', true);
    } else if (value.startsWith("'")) {
      value = parseQuotedValue(value, "'", false);
    } else {
      const commentMatch = value.match(/\s+#.*$/);
      if (commentMatch) {
        value = value.slice(0, commentMatch.index).trim();
      }
    }

    result[key] = value;
  }

  return result;
}

function parseQuotedValue(raw, quoteChar, unescape) {
  let out = "";
  for (let i = 1; i < raw.length; i += 1) {
    const ch = raw[i];
    if (unescape && ch === "\\" && i + 1 < raw.length) {
      const next = raw[i + 1];
      if (next === "n") out += "\n";
      else if (next === "r") out += "\r";
      else if (next === "t") out += "\t";
      else out += next;
      i += 1;
      continue;
    }
    if (ch === quoteChar) {
      return out;
    }
    out += ch;
  }
  return out;
}

/**
 * Resolves candidate `.env` file paths in priority order (highest first).
 */
export function getEnvCandidatePaths({
  cwd = process.cwd(),
  projectDir = __dirname,
  env = process.env,
} = {}) {
  const candidates = [];
  const pushUnique = (filePath) => {
    const resolved = path.resolve(filePath);
    if (!candidates.includes(resolved)) {
      candidates.push(resolved);
    }
  };

  if (env.ENV_FILE?.trim()) {
    pushUnique(env.ENV_FILE.trim());
  }

  for (const baseDir of [cwd, projectDir]) {
    if (!baseDir) continue;
    pushUnique(path.join(baseDir, ".env.local"));
    pushUnique(path.join(baseDir, ".env"));
  }

  const globalDir =
    env.TELEGRAM_CONNECT_HOME?.trim() ||
    path.join(os.homedir(), ".config", "antigravity-telegram-connect");
  pushUnique(path.join(globalDir, ".env"));

  return candidates;
}

/**
 * Loads `.env` files into a merged env object without mutating `process.env`
 * unless `applyToProcess` is true. Existing `process.env` values always win.
 */
export function loadLayeredEnv({
  cwd = process.cwd(),
  projectDir = __dirname,
  env = process.env,
  applyToProcess = false,
  paths = undefined,
} = {}) {
  const mergedFromFiles = {};
  const filePaths = paths ?? getEnvCandidatePaths({ cwd, projectDir, env });
  const loadedFiles = [];

  for (const filePath of filePaths) {
    try {
      if (!fs.existsSync(filePath)) continue;
      const content = fs.readFileSync(filePath, "utf8");
      const parsed = parseEnvContent(content);
      loadedFiles.push(filePath);
      for (const [key, val] of Object.entries(parsed)) {
        if (!(key in mergedFromFiles)) {
          mergedFromFiles[key] = val;
        }
      }
    } catch {
      // Ignore unreadable optional .env files.
    }
  }

  if (applyToProcess) {
    for (const [key, val] of Object.entries(mergedFromFiles)) {
      if (process.env[key] === undefined) {
        process.env[key] = val;
      }
    }
  }

  return {
    env: { ...mergedFromFiles, ...env },
    loadedFiles,
  };
}

/**
 * Parses `AUTHORIZED_CHAT_ID` (single ID or comma-separated IDs).
 */
export function parseAuthorizedChatIds(raw) {
  const ids = String(raw ?? "")
    .split(",")
    .map((item) => item.trim())
    .filter((item) => item && item !== "your-chat-id");
  return [...new Set(ids)];
}

/**
 * Parses `WORKSPACES` env string into `{ [name]: absPath }`.
 * Supports `name=/path`, `name:/path`, or `/path` (uses directory basename).
 */
export function parseWorkspaces(raw, baseDir = __dirname) {
  const entries = String(raw ?? "")
    .split(/[,\n]/)
    .map((item) => item.trim())
    .filter(Boolean);

  const map = {};
  for (const entry of entries) {
    let name;
    let dirPath;
    const eqIdx = entry.indexOf("=");
    if (eqIdx > 0) {
      name = entry.slice(0, eqIdx).trim();
      dirPath = entry.slice(eqIdx + 1).trim();
    } else {
      const colonIdx = entry.indexOf(":");
      if (colonIdx > 1) {
        name = entry.slice(0, colonIdx).trim();
        dirPath = entry.slice(colonIdx + 1).trim();
      } else {
        dirPath = entry;
        name = path.basename(path.resolve(baseDir, dirPath)) || "workspace";
      }
    }

    if (!name || !dirPath) continue;
    const expanded = dirPath.startsWith("~/")
      ? path.join(os.homedir(), dirPath.slice(2))
      : dirPath;
    map[name] = path.resolve(baseDir, expanded);
  }
  return map;
}

export function parsePositiveInt(value, fallback) {
  const parsed = Number.parseInt(String(value ?? ""), 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

export function clampInt(value, min, max) {
  return Math.min(Math.max(value, min), max);
}

/**
 * Loads full Telegram + AI configuration from layered `.env` files, `process.env`,
 * and optionally `.agents/plugins/telegram-bot/mcp_config.json`.
 */
export function loadAppConfig({
  fallbackToMcpConfig = true,
  applyEnvToProcess = true,
  cwd = process.cwd(),
  projectDir = __dirname,
} = {}) {
  const { env, loadedFiles } = loadLayeredEnv({
    cwd,
    projectDir,
    applyToProcess: applyEnvToProcess,
  });

  let botToken = (env.TELEGRAM_BOT_TOKEN || env.TELEGRAM_TOKEN || "").trim();
  let rawChatIds = (env.AUTHORIZED_CHAT_ID || "").trim();

  if (fallbackToMcpConfig && (!botToken || !rawChatIds)) {
    try {
      const raw = fs.readFileSync(DEFAULT_MCP_CONFIG_PATH, "utf8");
      const parsed = JSON.parse(raw);
      const mcpEnv = parsed?.mcpServers?.["telegram-bot"]?.env;
      if (
        !botToken &&
        typeof (mcpEnv?.TELEGRAM_BOT_TOKEN || mcpEnv?.TELEGRAM_TOKEN) === "string"
      ) {
        botToken = (mcpEnv.TELEGRAM_BOT_TOKEN || mcpEnv.TELEGRAM_TOKEN).trim();
      }
      if (!rawChatIds && typeof mcpEnv?.AUTHORIZED_CHAT_ID === "string") {
        rawChatIds = mcpEnv.AUTHORIZED_CHAT_ID.trim();
      }
    } catch {
      // Optional fallback only.
    }
  }

  const authorizedChatIds = parseAuthorizedChatIds(rawChatIds);
  const authorizedChatId = authorizedChatIds[0] || "";

  const defaultWorkdir = path.resolve(
    (env.AI_WORKDIR || env.AGY_WORKDIR || cwd || projectDir).trim()
  );

  const workspaces = parseWorkspaces(env.WORKSPACES, defaultWorkdir);
  const provider = (env.AI_PROVIDER || "antigravity").trim().toLowerCase();
  const legacyAgyBin =
    provider === "antigravity" || provider === "agy" ? env.AGY_BIN || "" : "";

  return {
    botToken,
    authorizedChatId,
    authorizedChatIds,
    loadedEnvFiles: loadedFiles,
    ai: {
      provider,
      bin: (env.AI_BIN || legacyAgyBin).trim(),
      model: (env.AI_MODEL || env.AGY_MODEL || "").trim(),
      workdir: defaultWorkdir,
      timeoutMs: parsePositiveInt(env.AI_TIMEOUT_MS || env.AGY_TIMEOUT_MS, 300_000),
      sandboxMode: (env.AI_SANDBOX_MODE || "default").trim(),
      extraArgs: (env.AI_EXTRA_ARGS || "").trim(),
      customCmd: (env.CUSTOM_AI_CMD || "").trim(),
    },
    workspaces,
    daemon: {
      pollTimeoutSeconds: clampInt(
        parsePositiveInt(env.TELEGRAM_POLL_TIMEOUT, 25),
        1,
        50
      ),
      stateFile:
        env.TELEGRAM_STATE_FILE?.trim() ||
        path.join(projectDir, ".telegram-daemon-state.json"),
      pidFile: path.join(projectDir, ".telegram-daemon.pid"),
      logFile: path.join(projectDir, "telegram-daemon.log"),
    },
  };
}
