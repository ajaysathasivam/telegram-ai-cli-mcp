import { loadAppConfig } from "./config.js";

const TELEGRAM_API_BASE = "https://api.telegram.org";
const MAX_MESSAGE_LENGTH = 4096;

/**
 * Loads Telegram bot credentials from `.env` files, environment variables, and
 * optionally `.agents/plugins/telegram-bot/mcp_config.json`.
 */
export function loadTelegramConfig({
  fallbackToMcpConfig = true,
  applyEnvToProcess = true,
} = {}) {
  const cfg = loadAppConfig({ fallbackToMcpConfig, applyEnvToProcess });
  return {
    botToken: cfg.botToken,
    authorizedChatId: cfg.authorizedChatId,
    authorizedChatIds: cfg.authorizedChatIds,
    ai: cfg.ai,
    workspaces: cfg.workspaces,
    daemon: cfg.daemon,
    loadedEnvFiles: cfg.loadedEnvFiles,
  };
}

/**
 * Redacts the bot token from any string before logging or returning errors.
 */
export function redactToken(text, botToken = "") {
  if (!botToken) return String(text);
  return String(text).replaceAll(botToken, "[REDACTED]");
}

/**
 * Ensures required Telegram credentials are configured with real values.
 */
export function assertConfigured({ botToken, authorizedChatId }) {
  if (!botToken || botToken === "your-bot-token") {
    throw new Error(
      "TELEGRAM_BOT_TOKEN is missing or still set to the placeholder value."
    );
  }
  if (!authorizedChatId || authorizedChatId === "your-chat-id") {
    throw new Error(
      "AUTHORIZED_CHAT_ID is missing or still set to the placeholder value."
    );
  }
}

/**
 * Calls a Telegram Bot API method and returns the parsed `result` field.
 */
export async function telegramRequest(
  config,
  method,
  payload = undefined,
  signal = undefined
) {
  assertConfigured(config);

  const url = `${TELEGRAM_API_BASE}/bot${config.botToken}/${method}`;
  const options = {
    method: payload ? "POST" : "GET",
    headers: payload ? { "Content-Type": "application/json" } : undefined,
    body: payload ? JSON.stringify(payload) : undefined,
    signal,
  };

  let response;
  try {
    response = await fetch(url, options);
  } catch (error) {
    throw new Error(
      `Telegram network error: ${redactToken(error.message, config.botToken)}`
    );
  }

  let data;
  try {
    data = await response.json();
  } catch {
    throw new Error(`Telegram returned non-JSON HTTP ${response.status}`);
  }

  if (!response.ok || !data?.ok) {
    const desc = data?.description || `HTTP ${response.status}`;
    const err = new Error(
      `Telegram API error (${method}): ${redactToken(desc, config.botToken)}`
    );
    err.status = response.status;
    err.isConflict = response.status === 409;
    throw err;
  }

  return data.result;
}

/**
 * Escapes HTML special characters for Telegram's HTML parse_mode.
 */
export function escapeHtml(text) {
  return String(text)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

function escapeHtmlAttr(value) {
  return escapeHtml(value).replaceAll('"', "&quot;");
}

/**
 * Formats inline Markdown (excluding already-extracted code blocks) to Telegram HTML.
 */
function formatInlineMarkdown(line, createPlaceholder) {
  const inlineTokens = [];
  const hold = (html) => {
    const token = `\u0001INL${inlineTokens.length}\u0002`;
    inlineTokens.push(html);
    return token;
  };

  // Extract inline code spans first so markers inside backticks stay literal.
  let working = String(line).replace(/(`+)(.+?)\1/g, (_, _ticks, code) =>
    hold(`<code>${escapeHtml(code.trim())}</code>`)
  );

  // Extract Markdown links [label](url) before escaping & inline emphasis.
  working = working.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_, rawLabel, rawUrl) => {
    const hasInlineCode = /\u0001INL\d+\u0002/.test(rawLabel);

    if (/^(https?|tg):\/\//i.test(rawUrl)) {
      const formattedLabel = applyBasicEmphasis(escapeHtml(rawLabel));
      return hold(`<a href="${escapeHtmlAttr(rawUrl)}">${formattedLabel}</a>`);
    }

    // Telegram rejects file:// and non-http(s) URLs inside <a href>; render cleanly as code/text.
    const escapedLabel = escapeHtml(rawLabel);
    if (hasInlineCode) {
      return hold(escapedLabel);
    }
    return hold(`<code>${escapedLabel}</code>`);
  });

  working = escapeHtml(working);
  working = applyBasicEmphasis(working);

  // Restore inline tokens (links may contain nested inline-code tokens, so resolve twice).
  const restore = (text) =>
    text.replace(/\u0001INL(\d+)\u0002/g, (_, idx) => inlineTokens[Number(idx)] ?? "");

  working = restore(restore(working));

  return createPlaceholder ? createPlaceholder(working) : working;
}

function applyBasicEmphasis(escapedText) {
  return escapedText
    .replace(/\*\*([^*\n]+?)\*\*/g, "<b>$1</b>")
    .replace(/(^|[^\w])__([^_\n]+?)__(?=[^\w]|$)/g, "$1<b>$2</b>")
    .replace(/~~([^~\n]+?)~~/g, "<s>$1</s>")
    .replace(/(^|[^*\w])\*([^*\s\n][^*\n]*?[^*\s\n]|[^*\s\n])\*(?=[^*\w]|$)/g, "$1<i>$2</i>")
    .replace(/(^|[^\w])_([^_\s\n][^_\n]*?[^_\s\n]|[^_\s\n])_(?=[^\w]|$)/g, "$1<i>$2</i>");
}

/**
 * Converts standard/GitHub-flavored Markdown into Telegram-compatible HTML.
 */
export function markdownToTelegramHtml(markdown) {
  const input = String(markdown ?? "").replace(/\r\n/g, "\n");
  const codeBlocks = [];

  // Extract fenced code blocks (supporting 3+ backticks, including unclosed trailing fences).
  const lines = input.split("\n");
  const nonCodeLines = [];
  let i = 0;

  while (i < lines.length) {
    const openMatch = lines[i].match(/^\s*(`{3,})\s*([a-zA-Z0-9_+-]*)\s*$/);
    if (!openMatch) {
      nonCodeLines.push(lines[i]);
      i += 1;
      continue;
    }

    const fence = openMatch[1];
    const lang = openMatch[2];
    const codeLines = [];
    i += 1;

    while (i < lines.length) {
      if (new RegExp(`^\\s*${fence}\\s*$`).test(lines[i])) {
        i += 1;
        break;
      }
      codeLines.push(lines[i]);
      i += 1;
    }

    const escapedCode = escapeHtml(codeLines.join("\n"));
    const htmlBlock = lang
      ? `<pre><code class="language-${escapeHtmlAttr(lang)}">${escapedCode}</code></pre>`
      : `<pre><code>${escapedCode}</code></pre>`;
    const token = `\u0001BLK${codeBlocks.length}\u0002`;
    codeBlocks.push(htmlBlock);
    nonCodeLines.push(token);
  }

  const outLines = [];
  let idx = 0;
  while (idx < nonCodeLines.length) {
    const line = nonCodeLines[idx];

    if (/^\u0001BLK\d+\u0002$/.test(line)) {
      outLines.push(line);
      idx += 1;
      continue;
    }

    // Drop Markdown horizontal rules to keep mobile output clean.
    if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) {
      if (outLines.length > 0 && outLines[outLines.length - 1] !== "") {
        outLines.push("");
      }
      idx += 1;
      continue;
    }

    // Group consecutive blockquote lines (including GitHub alerts like > [!NOTE]).
    if (/^\s*>\s?/.test(line)) {
      const quoteLines = [];
      while (idx < nonCodeLines.length && /^\s*>\s?/.test(nonCodeLines[idx])) {
        let content = nonCodeLines[idx].replace(/^\s*>\s?/, "");
        content = content.replace(
          /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]\s*/i,
          (_, kind) => `**${kind.toUpperCase()}:** `
        );
        quoteLines.push(formatInlineMarkdown(content));
        idx += 1;
      }
      outLines.push(`<blockquote>${quoteLines.join("\n")}</blockquote>`);
      continue;
    }

    // Headings -> bold line.
    const headingMatch = line.match(/^\s{0,3}#{1,6}\s+(.+?)\s*#*\s*$/);
    if (headingMatch) {
      outLines.push(`<b>${formatInlineMarkdown(headingMatch[1])}</b>`);
      idx += 1;
      continue;
    }

    // Unordered list items -> clean bullet points.
    const bulletMatch = line.match(/^(\s*)[-*+]\s+(.*)$/);
    if (bulletMatch) {
      const indent = "  ".repeat(Math.floor(bulletMatch[1].length / 2));
      outLines.push(`${indent}• ${formatInlineMarkdown(bulletMatch[2])}`);
      idx += 1;
      continue;
    }

    // Ordered list items.
    const orderedMatch = line.match(/^(\s*)(\d+)\.\s+(.*)$/);
    if (orderedMatch) {
      const indent = "  ".repeat(Math.floor(orderedMatch[1].length / 2));
      outLines.push(`${indent}${orderedMatch[2]}. ${formatInlineMarkdown(orderedMatch[3])}`);
      idx += 1;
      continue;
    }

    outLines.push(formatInlineMarkdown(line));
    idx += 1;
  }

  const collapsed = outLines.join("\n").replace(/\n{3,}/g, "\n\n").trim();
  return collapsed.replace(/\u0001BLK(\d+)\u0002/g, (_, n) => codeBlocks[Number(n)] ?? "");
}

/**
 * Splits Markdown into chunks while keeping fenced code blocks balanced across chunks.
 */
export function splitMarkdownForTelegram(markdown, maxSourceLength = 3200) {
  const input = String(markdown ?? "").replace(/\r\n/g, "\n");
  if (input.length <= maxSourceLength) {
    return [input];
  }

  const lines = input.split("\n");
  const chunks = [];
  let currentLines = [];
  let currentLength = 0;
  let openFence = null; // { fence: "```", lang: "js" }

  const flushChunk = () => {
    if (currentLines.length === 0) return;
    if (openFence) {
      currentLines.push(openFence.fence);
    }
    chunks.push(currentLines.join("\n"));
    currentLines = openFence ? [`${openFence.fence}${openFence.lang}`] : [];
    currentLength = currentLines.reduce((sum, l) => sum + l.length + 1, 0);
  };

  for (const line of lines) {
    // Handle a single exceptionally long line safely.
    if (line.length > maxSourceLength) {
      if (currentLines.length > 0) {
        flushChunk();
      }
      for (const piece of splitMessage(line, maxSourceLength)) {
        chunks.push(openFence ? `${openFence.fence}${openFence.lang}\n${piece}\n${openFence.fence}` : piece);
      }
      continue;
    }

    if (currentLength + line.length + 1 > maxSourceLength && currentLines.length > 0) {
      flushChunk();
    }

    currentLines.push(line);
    currentLength += line.length + 1;

    if (!openFence) {
      const openMatch = line.match(/^\s*(`{3,})\s*([a-zA-Z0-9_+-]*)\s*$/);
      if (openMatch) {
        openFence = { fence: openMatch[1], lang: openMatch[2] };
      }
    } else if (new RegExp(`^\\s*${openFence.fence}\\s*$`).test(line)) {
      openFence = null;
    }
  }

  if (currentLines.length > 0) {
    chunks.push(currentLines.join("\n"));
  }

  return chunks;
}

/**
 * Splits text into chunks within Telegram's 4096-character message limit.
 */
export function splitMessage(text, limit = MAX_MESSAGE_LENGTH) {
  if (text.length <= limit) return [text];

  const chunks = [];
  let remaining = text;

  while (remaining.length > limit) {
    let cut = remaining.lastIndexOf("\n", limit);
    if (cut < Math.floor(limit * 0.5)) {
      cut = remaining.lastIndexOf(" ", limit);
    }
    if (cut <= 0) {
      cut = limit;
    }
    chunks.push(remaining.slice(0, cut));
    remaining = remaining.slice(cut).replace(/^\n/, "");
  }

  if (remaining.length > 0) {
    chunks.push(remaining);
  }
  return chunks;
}

/**
 * Sends a potentially multi-part text message to the authorized Telegram chat.
 * When `formatMarkdown` is true, converts Markdown to Telegram HTML and falls
 * back to plain text per chunk if Telegram rejects HTML entity parsing.
 */
export async function sendTelegramMessage(
  config,
  text,
  {
    chatId = undefined,
    parseMode = undefined,
    formatMarkdown = false,
    disableNotification = undefined,
    replyMarkup = undefined,
    signal = undefined,
  } = {}
) {
  const targetChatId = String(chatId || config.authorizedChatId || "");
  const entries = formatMarkdown
    ? splitMarkdownForTelegram(text).map((mdChunk) => {
        const html = markdownToTelegramHtml(mdChunk);
        return {
          text: html.length <= MAX_MESSAGE_LENGTH ? html : mdChunk,
          parseMode: html.length <= MAX_MESSAGE_LENGTH ? "HTML" : undefined,
          fallbackPlain: mdChunk,
        };
      })
    : splitMessage(text).map((chunk) => ({
        text: chunk,
        parseMode,
        fallbackPlain: null,
      }));

  const sentIds = [];

  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i];
    const isLast = i === entries.length - 1;
    const payload = {
      chat_id: targetChatId,
      text: entry.text,
    };
    if (entry.parseMode) payload.parse_mode = entry.parseMode;
    if (typeof disableNotification === "boolean") {
      payload.disable_notification = disableNotification;
    }
    if (isLast && replyMarkup) {
      payload.reply_markup = replyMarkup;
    }

    try {
      const sent = await telegramRequest(config, "sendMessage", payload, signal);
      sentIds.push(sent.message_id);
    } catch (error) {
      const isParseError =
        Boolean(entry.parseMode) &&
        Boolean(entry.fallbackPlain) &&
        /can't parse entities|parse/i.test(error?.message || "");
      if (!isParseError) {
        throw error;
      }

      for (const plainChunk of splitMessage(entry.fallbackPlain)) {
        const fallbackPayload = {
          chat_id: targetChatId,
          text: plainChunk,
        };
        if (typeof disableNotification === "boolean") {
          fallbackPayload.disable_notification = disableNotification;
        }
        const sent = await telegramRequest(
          config,
          "sendMessage",
          fallbackPayload,
          signal
        );
        sentIds.push(sent.message_id);
      }
    }
  }

  return {
    sent: true,
    chat_id: targetChatId,
    message_ids: sentIds,
    parts: sentIds.length,
  };
}

/**
 * Acknowledges a Telegram inline-keyboard callback query.
 */
export async function answerCallbackQuery(
  config,
  callbackQueryId,
  { text = undefined, showAlert = false, signal = undefined } = {}
) {
  const payload = { callback_query_id: callbackQueryId };
  if (text) payload.text = text;
  if (showAlert) payload.show_alert = true;
  return telegramRequest(config, "answerCallbackQuery", payload, signal);
}

/**
 * Formats an incoming Telegram message or callback_query into a concise summary object.
 */
export function formatUpdateMessage(update) {
  if (update.callback_query) {
    const cb = update.callback_query;
    return {
      type: "callback_query",
      update_id: update.update_id,
      callback_query_id: cb.id,
      message_id: cb.message?.message_id ?? null,
      chat_id: String(cb.message?.chat?.id ?? cb.from?.id ?? ""),
      from: cb.from?.username
        ? `@${cb.from.username}`
        : [cb.from?.first_name, cb.from?.last_name].filter(Boolean).join(" ") ||
          "Unknown",
      data: cb.data || "",
    };
  }

  const msg = update.message || update.edited_message;
  if (!msg) return null;

  return {
    update_id: update.update_id,
    message_id: msg.message_id,
    chat_id: String(msg.chat?.id ?? ""),
    from: msg.from?.username
      ? `@${msg.from.username}`
      : [msg.from?.first_name, msg.from?.last_name].filter(Boolean).join(" ") ||
        "Unknown",
    date_iso: msg.date ? new Date(msg.date * 1000).toISOString() : null,
    text: msg.text ?? msg.caption ?? "[non-text message]",
  };
}

/**
 * Creates a stateful poller that fetches updates and filters to `authorizedChatId`.
 */
export function createUpdatePoller(config, initialOffset = 0) {
  let nextOffset = Number.isInteger(initialOffset) && initialOffset > 0 ? initialOffset : 0;

  return {
    getOffset() {
      return nextOffset;
    },
    async poll({ limit = 100, timeout = 0, acknowledge = true, signal = undefined } = {}) {
      const payload = {
        limit,
        timeout,
        allowed_updates: ["message", "edited_message", "callback_query"],
      };
      if (nextOffset > 0) {
        payload.offset = nextOffset;
      }

      const updates = await telegramRequest(config, "getUpdates", payload, signal);
      if (!Array.isArray(updates) || updates.length === 0) {
        return [];
      }

      const highestUpdateId = updates[updates.length - 1].update_id;
      if (acknowledge) {
        nextOffset = highestUpdateId + 1;
        // Confirm the offset with Telegram so old updates aren't re-delivered.
        await telegramRequest(
          config,
          "getUpdates",
          { offset: nextOffset, limit: 1, timeout: 0 },
          signal
        );
      }

      const allowedIds = new Set(
        Array.isArray(config.authorizedChatIds) && config.authorizedChatIds.length > 0
          ? config.authorizedChatIds.map(String)
          : config.authorizedChatId
            ? [String(config.authorizedChatId)]
            : []
      );
      const messages = [];
      for (const update of updates) {
        const formatted = formatUpdateMessage(update);
        if (formatted && allowedIds.has(formatted.chat_id)) {
          messages.push(formatted);
        }
      }
      return messages;
    },
  };
}
