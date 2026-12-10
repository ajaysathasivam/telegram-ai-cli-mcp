#!/usr/bin/env node

import readline from "node:readline";
import {
  createUpdatePoller,
  loadTelegramConfig,
  redactToken,
  sendTelegramMessage,
  telegramRequest,
} from "./telegram-client.js";

const config = loadTelegramConfig();
const poller = createUpdatePoller(config);

const SUPPORTED_PROTOCOL_VERSIONS = new Set([
  "2025-06-18",
  "2025-03-26",
  "2024-11-05",
]);

const TOOLS = [
  {
    name: "get_bot_info",
    description:
      "Verify the Telegram bot connection and inspect the bot username and authorized chat ID.",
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
        parse_mode: {
          type: "string",
          enum: ["Markdown", "MarkdownV2", "HTML"],
          description: "Optional Telegram formatting mode.",
        },
        disable_notification: {
          type: "boolean",
          description: "Send silently without triggering a notification sound.",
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

async function handleToolCall(name, args = {}) {
  switch (name) {
    case "get_bot_info": {
      const me = await telegramRequest(config, "getMe");
      return {
        bot_id: me.id,
        username: me.username ? `@${me.username}` : null,
        first_name: me.first_name,
        authorized_chat_id: config.authorizedChatId,
      };
    }

    case "send_message": {
      const text = typeof args.text === "string" ? args.text : "";
      if (!text.trim()) {
        throw new Error("'text' must be a non-empty string.");
      }

      return sendTelegramMessage(config, text, {
        parseMode: args.parse_mode,
        disableNotification: args.disable_notification,
      });
    }

    case "get_updates": {
      const limit = Number.isInteger(args.limit)
        ? Math.min(Math.max(args.limit, 1), 100)
        : 20;
      const markRead = args.mark_read !== false;
      const messages = await poller.poll({
        limit,
        timeout: 0,
        acknowledge: markRead,
      });

      return {
        count: messages.length,
        messages,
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

      // Clear prior unread updates so we only capture the reply to this question.
      await poller.poll({ limit: 100, timeout: 0, acknowledge: true });

      const sent = await sendTelegramMessage(config, question, {
        parseMode: args.parse_mode,
      });
      const lastSentId = sent.message_ids[sent.message_ids.length - 1] ?? null;

      const deadline = Date.now() + timeoutSeconds * 1000;
      while (Date.now() < deadline) {
        const remainingSeconds = Math.ceil((deadline - Date.now()) / 1000);
        const pollTimeout = Math.max(1, Math.min(25, remainingSeconds));
        const messages = await poller.poll({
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
              version: "1.0.0",
            },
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
