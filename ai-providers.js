import { spawn } from "node:child_process";

export const SUPPORTED_PROVIDERS = ["antigravity", "claude", "codex", "custom"];

/**
 * Normalizes provider aliases to canonical names.
 */
export function normalizeProviderName(provider) {
  const raw = String(provider || "antigravity").trim().toLowerCase();
  if (raw === "agy") return "antigravity";
  if (raw === "claude-code") return "claude";
  if (raw === "openai-codex") return "codex";
  return raw;
}

/**
 * Splits a shell-like argument string into discrete argv tokens without using a shell.
 */
export function splitCliArgs(input) {
  const str = String(input ?? "").trim();
  if (!str) return [];

  const tokens = [];
  let current = "";
  let quote = null;
  let hasToken = false;

  for (let i = 0; i < str.length; i += 1) {
    const ch = str[i];
    if (quote) {
      if (ch === "\\" && quote === '"' && i + 1 < str.length) {
        current += str[i + 1];
        i += 1;
      } else if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      hasToken = true;
      continue;
    }

    if (ch === '"' || ch === "'") {
      quote = ch;
      hasToken = true;
      continue;
    }

    if (ch === "\\" && i + 1 < str.length) {
      current += str[i + 1];
      i += 1;
      hasToken = true;
      continue;
    }

    if (/\s/.test(ch)) {
      if (hasToken) {
        tokens.push(current);
        current = "";
        hasToken = false;
      }
      continue;
    }

    current += ch;
    hasToken = true;
  }

  if (hasToken) {
    tokens.push(current);
  }
  return tokens;
}

function parseJsonWithFallback(stdout) {
  const trimmed = String(stdout ?? "").trim();
  if (!trimmed) {
    throw new Error("CLI returned empty output.");
  }

  try {
    return JSON.parse(trimmed);
  } catch {
    const lines = trimmed.split(/\r?\n/).reverse();
    for (const line of lines) {
      const candidate = line.trim();
      if (
        (candidate.startsWith("{") && candidate.endsWith("}")) ||
        (candidate.startsWith("[") && candidate.endsWith("]"))
      ) {
        return JSON.parse(candidate);
      }
    }
    throw new Error("Failed to parse JSON output from CLI.");
  }
}

export function parseAntigravityOutput(stdout, previousSessionId = null) {
  const data = parseJsonWithFallback(stdout);
  return {
    sessionId: data.conversation_id || previousSessionId || null,
    status: data.status || "OK",
    response: typeof data.response === "string" ? data.response.trim() : "",
  };
}

export function parseClaudeOutput(stdout, previousSessionId = null) {
  const parsed = parseJsonWithFallback(stdout);
  const events = Array.isArray(parsed) ? parsed : [parsed];

  let sessionId = previousSessionId || null;
  let resultText = "";
  let status = "OK";
  let isError = false;

  for (const ev of events) {
    if (!ev || typeof ev !== "object") continue;
    if (typeof ev.session_id === "string" && ev.session_id) {
      sessionId = ev.session_id;
    }
    if (ev.type === "result" || "result" in ev) {
      if (typeof ev.result === "string") {
        resultText = ev.result.trim();
      }
      if (ev.subtype) status = String(ev.subtype);
      if (ev.is_error) isError = true;
    } else if (
      ev.type === "assistant" &&
      Array.isArray(ev.message?.content)
    ) {
      const parts = ev.message.content
        .filter((part) => part?.type === "text" && typeof part.text === "string")
        .map((part) => part.text);
      if (parts.length > 0) {
        resultText = parts.join("\n").trim();
      }
    }
  }

  if (isError) {
    throw new Error(resultText || "Claude CLI returned an error result.");
  }

  return {
    sessionId,
    status,
    response: resultText,
  };
}

export function parseCodexOutput(stdout, previousSessionId = null) {
  const trimmed = String(stdout ?? "").trim();
  if (!trimmed) {
    throw new Error("Codex CLI returned empty output.");
  }

  let sessionId = previousSessionId || null;
  const messages = [];
  const errors = [];
  const lines = trimmed.split(/\r?\n/);
  let parsedAnyJson = false;

  for (const line of lines) {
    const candidate = line.trim();
    if (!candidate.startsWith("{")) continue;

    let ev;
    try {
      ev = JSON.parse(candidate);
      parsedAnyJson = true;
    } catch {
      continue;
    }

    if (typeof ev.thread_id === "string" && ev.thread_id) {
      sessionId = ev.thread_id;
    }
    if (ev.type === "item.completed" && ev.item) {
      const item = ev.item;
      if (
        (item.type === "agent_message" || item.type === "message") &&
        typeof item.text === "string"
      ) {
        messages.push(item.text.trim());
      } else if (Array.isArray(item.content)) {
        const textParts = item.content
          .filter((c) => typeof c?.text === "string")
          .map((c) => c.text.trim())
          .filter(Boolean);
        if (textParts.length > 0) {
          messages.push(textParts.join("\n"));
        }
      }
    } else if (typeof ev.response === "string" && ev.response.trim()) {
      messages.push(ev.response.trim());
    } else if (ev.type === "error" && typeof ev.message === "string") {
      errors.push(ev.message);
    } else if (ev.type === "turn.failed" && ev.error?.message) {
      errors.push(ev.error.message);
    }
  }

  if (!parsedAnyJson) {
    return { sessionId, status: "OK", response: trimmed };
  }

  const response = messages.filter(Boolean).join("\n\n").trim();
  if (!response && errors.length > 0) {
    throw new Error(errors.join("; "));
  }

  return {
    sessionId,
    status: "OK",
    response,
  };
}

export function parseCustomOutput(stdout, previousSessionId = null) {
  const trimmed = String(stdout ?? "").trim();
  if (!trimmed) {
    throw new Error("Custom AI command returned empty output.");
  }

  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try {
      const data = JSON.parse(trimmed);
      const item = Array.isArray(data) ? data[data.length - 1] : data;
      if (item && typeof item === "object") {
        const response =
          item.response ?? item.result ?? item.text ?? item.output ?? "";
        const sessionId =
          item.conversation_id ??
          item.session_id ??
          item.thread_id ??
          previousSessionId ??
          null;
        if (typeof response === "string" && response.trim()) {
          return {
            sessionId,
            status: String(item.status || "OK"),
            response: response.trim(),
          };
        }
      }
    } catch {
      // Fall back to plain text output.
    }
  }

  return {
    sessionId: previousSessionId || null,
    status: "OK",
    response: trimmed,
  };
}

/**
 * Builds the CLI invocation specification `{ bin, args, stdinText, parseOutput }`
 * for the selected provider.
 */
export function buildProviderCommand({
  provider = "antigravity",
  bin = "",
  model = "",
  workdir = process.cwd(),
  sandboxMode = "default",
  autoApprove = false,
  extraArgs = "",
  customCmd = "",
  prompt,
  sessionId = null,
}) {
  const normalized = normalizeProviderName(provider);
  const extra = splitCliArgs(extraArgs);

  switch (normalized) {
    case "antigravity": {
      const args = ["-p", prompt, "--output-format", "json"];
      if (autoApprove) {
        args.push("--dangerously-skip-permissions");
      } else if (sandboxMode !== "none" && sandboxMode !== "off") {
        args.push("--sandbox");
      }
      if (sessionId) {
        args.push("--resume", sessionId);
      }
      if (model) {
        args.push("--model", model);
      }
      args.push(...extra);
      return {
        provider: normalized,
        bin: bin || "agy",
        args,
        stdinText: null,
        parseOutput: (stdout) => parseAntigravityOutput(stdout, sessionId),
      };
    }

    case "claude": {
      const args = ["-p", prompt, "--output-format", "json"];
      if (sessionId) {
        args.push("--resume", sessionId);
      }
      if (model) {
        args.push("--model", model);
      }
      if (
        sandboxMode &&
        !["default", "sandbox", "none", "off"].includes(sandboxMode)
      ) {
        args.push("--permission-mode", sandboxMode);
      }
      args.push(...extra);
      return {
        provider: normalized,
        bin: bin || "claude",
        args,
        stdinText: null,
        parseOutput: (stdout) => parseClaudeOutput(stdout, sessionId),
      };
    }

    case "codex": {
      const args = ["exec"];
      if (sessionId) {
        args.push("resume", "--json");
        if (model) {
          args.push("-m", model);
        }
        args.push(...extra, sessionId, prompt);
      } else {
        args.push("--json", "-C", workdir);
        if (sandboxMode !== "none" && sandboxMode !== "off") {
          const mappedSandbox =
            sandboxMode === "default" || sandboxMode === "sandbox"
              ? "workspace-write"
              : sandboxMode;
          args.push("--sandbox", mappedSandbox);
        }
        if (model) {
          args.push("-m", model);
        }
        args.push(...extra, prompt);
      }
      return {
        provider: normalized,
        bin: bin || "codex",
        args,
        stdinText: null,
        parseOutput: (stdout) => parseCodexOutput(stdout, sessionId),
      };
    }

    case "custom": {
      const rawTokens = splitCliArgs(customCmd);
      if (rawTokens.length === 0) {
        throw new Error(
          "CUSTOM_AI_CMD must be set when AI_PROVIDER=custom."
        );
      }
      let usedPromptPlaceholder = false;
      const expanded = rawTokens.map((tok) => {
        if (tok.includes("{prompt}")) usedPromptPlaceholder = true;
        return tok
          .replaceAll("{prompt}", prompt)
          .replaceAll("{workdir}", workdir)
          .replaceAll("{model}", model || "")
          .replaceAll("{sessionId}", sessionId || "");
      });
      const [customBin, ...customArgs] = expanded;
      customArgs.push(...extra);
      return {
        provider: normalized,
        bin: bin || customBin,
        args: customArgs,
        stdinText: usedPromptPlaceholder ? null : prompt,
        parseOutput: (stdout) => parseCustomOutput(stdout, sessionId),
      };
    }

    default:
      throw new Error(
        `Unsupported AI_PROVIDER '${provider}'. Expected one of: ${SUPPORTED_PROVIDERS.join(", ")}.`
      );
  }
}

/**
 * Spawns the configured AI CLI and returns `{ sessionId, status, response }`.
 */
export function invokeAi({
  provider = "antigravity",
  bin = "",
  model = "",
  workdir = process.cwd(),
  timeoutMs = 300_000,
  sandboxMode = "default",
  autoApprove = false,
  extraArgs = "",
  customCmd = "",
  prompt,
  sessionId = null,
  signal = undefined,
}) {
  const spec = buildProviderCommand({
    provider,
    bin,
    model,
    workdir,
    sandboxMode,
    autoApprove,
    extraArgs,
    customCmd,
    prompt,
    sessionId,
  });

  return new Promise((resolve, reject) => {
    const child = spawn(spec.bin, spec.args, {
      cwd: workdir,
      stdio: [spec.stdinText !== null ? "pipe" : "ignore", "pipe", "pipe"],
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
      setTimeout(() => child.kill("SIGKILL"), 3000).unref();
      const abortErr = new Error("AI request aborted.");
      abortErr.isAborted = true;
      finishError(abortErr);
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
        new Error(
          `${spec.provider} CLI (${spec.bin}) timed out after ${timeoutMs / 1000}s.`
        )
      );
    }, timeoutMs);

    if (spec.stdinText !== null && child.stdin) {
      child.stdin.write(spec.stdinText);
      child.stdin.end();
    }

    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString();
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString();
    });

    child.on("error", (err) => {
      finishError(new Error(`Failed to launch ${spec.bin}: ${err.message}`));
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
            `${spec.provider} CLI (${spec.bin}) exited with code ${code}${detail ? `: ${detail}` : ""}`
          )
        );
        return;
      }

      try {
        resolve(spec.parseOutput(stdout, stderr));
      } catch (parseErr) {
        reject(parseErr);
      }
    });
  });
}
