#!/usr/bin/env node

import readline from "node:readline";
import {
  createUpdatePoller,
  loadTelegramConfig,
  redactToken,
  sendTelegramMessage,
  telegramRequest,
} from "./telegram-client.js";

const config = loadTelegramConfig({ fallbackToMcpConfig: true });
const poller = createUpdatePoller(config);

// In-memory unread buffer so `mark_read: false` or `ask_user` never drops prior messages.
const inboxBuffer = [];

const SUPPORTED_PROTOCOL_VERSIONS = new Set([
  "2025-06-18",
  "2025-03-26",
  "2024-11-05",
]);

const SERVER_INSTRUCTIONS =
  "Bridge to the user's authorized Telegram chat. Use send_message (set format_markdown=true for Markdown formatting) to report progress or answers, get_updates to check buffered messages, wait_for_instruction to long-poll in Active Mode, and ask_user to ask a question and wait for a reply.";

const TOOLS = [
  {
    name: "get_bot_info",
    description:
      "Verify the Telegram bot connection and inspect the bot username, authorized chat IDs, and configured AI defaults.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "send_message",
    description:
      "Send a text message to the authorized Telegram chat. Automatically splits messages longer than 4096 characters.",
    inputSchema: {
      type: "object",
      properties: {
        text: {
          type: "string",
          description: "The message text to send.",
        },
        format_markdown: {
          type: "boolean",
          description:
            "Convert standard Markdown to Telegram HTML automatically (falls back to plain text on parse error).",
        },
        parse_mode: {
          type: "string",
          enum: ["Markdown", "MarkdownV2", "HTML"],
          description:
            "Explicit Telegram parse_mode (ignored when format_markdown is true).",
        },
        disable_notification: {
          type: "boolean",
          description: "Send silently without triggering a notification sound.",
        },
        chat_id: {
          type: "string",
          description:
            "Optional target chat ID (must be listed in AUTHORIZED_CHAT_ID).",
        },
      },
      required: ["text"],
      additionalProperties: false,
    },
  },
  {
    name: "get_updates",
    description:
      "Fetch recent incoming messages sent by the authorized Telegram user.",
    inputSchema: {
      type: "object",
      properties: {
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 100,
          description: "Maximum number of updates to fetch (default: 20).",
        },
        mark_read: {
          type: "boolean",
          description:
            "Acknowledge fetched updates so they are not returned again (default: true).",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "wait_for_instruction",
    description:
      "Long-poll for the next incoming Telegram message from the authorized user (Active Mode). Returns immediately if unread messages are buffered.",
    inputSchema: {
      type: "object",
      properties: {
        timeout_seconds: {
          type: "integer",
          minimum: 5,
          maximum: 600,
          description:
            "Maximum seconds to wait for a message before returning empty (default: 300).",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "ask_user",
    description:
      "Send a question or prompt to the authorized Telegram chat and wait for the user's next reply.",
    inputSchema: {
      type: "object",
      properties: {
        question: {
          type: "string",
          description: "The message/question to send to the user on Telegram.",
        },
        timeout_seconds: {
          type: "integer",
          minimum: 5,
          maximum: 600,
          description:
            "How many seconds to wait for a reply before timing out (default: 120).",
        },
        format_markdown: {
          type: "boolean",
          description:
            "Convert standard Markdown to Telegram HTML automatically.",
        },
        parse_mode: {
          type: "string",
          enum: ["Markdown", "MarkdownV2", "HTML"],
          description: "Optional Telegram formatting mode for the question.",
        },
      },
      required: ["question"],
      additionalProperties: false,
    },
  },
];

function resolveAuthorizedTargetChatId(requestedChatId) {
  if (!requestedChatId) return config.authorizedChatId;
  const normalized = String(requestedChatId).trim();
  const allowed = new Set(config.authorizedChatIds || [config.authorizedChatId]);
  if (!allowed.has(normalized)) {
    throw new Error(
      `Chat ID '${normalized}' is not in AUTHORIZED_CHAT_ID.`
    );
  }
  return normalized;
}

async function safePoll(options) {
  try {
    return await poller.poll(options);
  } catch (error) {
    if (error?.isConflict) {
      throw new Error(
        "Telegram polling conflict (409): another process (such as telegram-daemon) is already polling this bot token."
      );
    }
    throw error;
  }
}

async function handleToolCall(name, args = {}) {
  switch (name) {
    case "get_bot_info": {
      const me = await telegramRequest(config, "getMe");
      return {
        bot_id: me.id,
        username: me.username ? `@${me.username}` : null,
        first_name: me.first_name,
        authorized_chat_id: config.authorizedChatId,
        authorized_chat_ids: config.authorizedChatIds,
        ai_provider: config.ai.provider,
        workdir: config.ai.workdir,
        loaded_env_files: config.loadedEnvFiles,
      };
    }

    case "send_message": {
      const text = typeof args.text === "string" ? args.text : "";
      if (!text.trim()) {
        throw new Error("'text' must be a non-empty string.");
      }

      const chatId = resolveAuthorizedTargetChatId(args.chat_id);
      const formatMarkdown = Boolean(args.format_markdown);

      return sendTelegramMessage(config, text, {
        chatId,
        formatMarkdown,
        parseMode: formatMarkdown ? undefined : args.parse_mode,
        disableNotification: args.disable_notification,
      });
    }

    case "get_updates": {
      const limit = Number.isInteger(args.limit)
        ? Math.min(Math.max(args.limit, 1), 100)
        : 20;
      const markRead = args.mark_read !== false;

      const fresh = await safePoll({
        limit,
        timeout: 0,
        acknowledge: true,
      });
      if (fresh.length > 0) {
        inboxBuffer.push(...fresh);
      }

      const slice = markRead
        ? inboxBuffer.splice(0, limit)
        : inboxBuffer.slice(0, limit);

      return {
        count: slice.length,
        remaining_buffered: inboxBuffer.length,
        messages: slice,
      };
    }

    case "wait_for_instruction": {
      const timeoutSeconds = Number.isInteger(args.timeout_seconds)
        ? Math.min(Math.max(args.timeout_seconds, 5), 600)
        : 300;

      if (inboxBuffer.length > 0) {
        const queued = inboxBuffer.splice(0, inboxBuffer.length);
        return {
          received: true,
          count: queued.length,
          messages: queued,
        };
      }

      const deadline = Date.now() + timeoutSeconds * 1000;
      while (Date.now() < deadline) {
        const remainingSeconds = Math.ceil((deadline - Date.now()) / 1000);
        const pollTimeout = Math.max(1, Math.min(25, remainingSeconds));
        const messages = await safePoll({
          limit: 20,
          timeout: pollTimeout,
          acknowledge: true,
        });

        if (messages.length > 0) {
          return {
            received: true,
            count: messages.length,
            messages,
          };
        }
      }

      return {
        received: false,
        timed_out: true,
        timeout_seconds: timeoutSeconds,
        count: 0,
        messages: [],
      };
    }

    case "ask_user": {
      const question = typeof args.question === "string" ? args.question : "";
      if (!question.trim()) {
        throw new Error("'question' must be a non-empty string.");
      }
      const timeoutSeconds = Number.isInteger(args.timeout_seconds)
        ? Math.min(Math.max(args.timeout_seconds, 5), 600)
        : 120;
      const formatMarkdown = Boolean(args.format_markdown);

      // Preserve any unread messages sent prior to this question in `inboxBuffer`.
      const preExisting = await safePoll({
        limit: 100,
        timeout: 0,
        acknowledge: true,
      });
      if (preExisting.length > 0) {
        inboxBuffer.push(...preExisting);
      }

      const sent = await sendTelegramMessage(config, question, {
        formatMarkdown,
        parseMode: formatMarkdown ? undefined : args.parse_mode,
      });
      const lastSentId = sent.message_ids[sent.message_ids.length - 1] ?? null;

      const deadline = Date.now() + timeoutSeconds * 1000;
      while (Date.now() < deadline) {
        const remainingSeconds = Math.ceil((deadline - Date.now()) / 1000);
        const pollTimeout = Math.max(1, Math.min(25, remainingSeconds));
        const messages = await safePoll({
          limit: 20,
          timeout: pollTimeout,
          acknowledge: true,
        });

        if (messages.length > 0) {
          return {
            answered: true,
            question_message_id: lastSentId,
            reply: messages[messages.length - 1],
            all_replies: messages,
          };
        }
      }

      return {
        answered: false,
        timed_out: true,
        timeout_seconds: timeoutSeconds,
        question_message_id: lastSentId,
      };
    }

    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}

function sendJsonRpc(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function sendResult(id, result) {
  sendJsonRpc({ jsonrpc: "2.0", id, result });
}

function sendError(id, code, message) {
  sendJsonRpc({
    jsonrpc: "2.0",
    id,
    error: { code, message: redactToken(message, config.botToken) },
  });
}

async function handleRequest(msg) {
  const { id, method, params } = msg;
  const isNotification = id === undefined || id === null;

  try {
    switch (method) {
      case "initialize": {
        const requested = params?.protocolVersion;
        const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.has(requested)
          ? requested
          : "2024-11-05";

        if (!isNotification) {
          sendResult(id, {
            protocolVersion,
            capabilities: {
              tools: { listChanged: false },
            },
            serverInfo: {
              name: "telegram-bot",
              version: "1.1.0",
            },
            instructions: SERVER_INSTRUCTIONS,
          });
        }
        return;
      }

      case "notifications/initialized":
      case "notifications/cancelled":
        return;

      case "ping":
        if (!isNotification) sendResult(id, {});
        return;

      case "tools/list":
        if (!isNotification) sendResult(id, { tools: TOOLS });
        return;

      case "tools/call": {
        const toolName = params?.name;
        const toolArgs = params?.arguments ?? {};
        try {
          const data = await handleToolCall(toolName, toolArgs);
          if (!isNotification) {
            sendResult(id, {
              content: [
                {
                  type: "text",
                  text: JSON.stringify(data, null, 2),
                },
              ],
            });
          }
        } catch (toolError) {
          if (!isNotification) {
            sendResult(id, {
              isError: true,
              content: [
                {
                  type: "text",
                  text: redactToken(
                    toolError.message || String(toolError),
                    config.botToken
                  ),
                },
              ],
            });
          }
        }
        return;
      }

      default:
        if (!isNotification) {
          sendError(id, -32601, `Method not found: ${method}`);
        }
    }
  } catch (err) {
    if (!isNotification) {
      sendError(id, -32603, err?.message || "Internal error");
    }
  }
}

function main() {
  if (!config.botToken || config.botToken === "your-bot-token") {
    console.error(
      "[telegram-bot] Warning: TELEGRAM_BOT_TOKEN is not configured yet."
    );
  }
  if (!config.authorizedChatId || config.authorizedChatId === "your-chat-id") {
    console.error(
      "[telegram-bot] Warning: AUTHORIZED_CHAT_ID is not configured yet."
    );
  }

  const rl = readline.createInterface({
    input: process.stdin,
    crlfDelay: Infinity,
  });

  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;

    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      sendError(null, -32700, "Parse error");
      return;
    }

    void handleRequest(parsed);
  });

  rl.on("close", () => {
    process.exit(0);
  });
}

main();
