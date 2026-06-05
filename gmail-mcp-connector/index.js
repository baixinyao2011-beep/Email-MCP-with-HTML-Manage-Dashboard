import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { getGmailClient } from "./auth.js";

const GMAIL_API_TIMEOUT_MS = Number(process.env.GMAIL_API_TIMEOUT_MS || 25000);
const GMAIL_METADATA_CONCURRENCY = Number(process.env.GMAIL_METADATA_CONCURRENCY || 5);

function withGmailTimeout(promise, label) {
  let timeout;
  const timeoutPromise = new Promise((_, reject) => {
    timeout = setTimeout(() => {
      reject(new Error(`${label}超时（${Math.round(GMAIL_API_TIMEOUT_MS / 1000)} 秒）。请检查网络/代理，或稍后重试。`));
    }, GMAIL_API_TIMEOUT_MS);
  });

  return Promise.race([promise, timeoutPromise]).finally(() => clearTimeout(timeout));
}

async function mapWithConcurrency(items, concurrency, mapper) {
  const results = new Array(items.length);
  let nextIndex = 0;

  async function worker() {
    while (nextIndex < items.length) {
      const current = nextIndex++;
      results[current] = await mapper(items[current], current);
    }
  }

  const workers = Array.from(
    { length: Math.min(concurrency, items.length) },
    () => worker()
  );
  await Promise.all(workers);
  return results;
}

// ---------------------------------------------------------------------------
// MCP Server setup
// ---------------------------------------------------------------------------
const server = new Server(
  { name: "gmail-connector", version: "1.1.0" },
  { capabilities: { tools: {} } }
);

// ---------------------------------------------------------------------------
// Tool definitions
// ---------------------------------------------------------------------------
server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [
    {
      name: "gmail_list_inbox",
      description:
        "列出 Gmail 收件箱中的邮件。可指定最大数量（默认10），支持按未读筛选。",
      inputSchema: {
        type: "object",
        properties: {
          maxResults: {
            type: "number",
            description: "最多返回多少封邮件（默认10，最大50）",
            default: 10,
          },
          unreadOnly: {
            type: "boolean",
            description: "是否只返回未读邮件（默认 false）",
            default: false,
          },
          labelIds: {
            type: "array",
            items: { type: "string" },
            description: "按标签筛选，如 ['INBOX', 'UNREAD']。默认 ['INBOX']",
          },
        },
      },
    },
    {
      name: "gmail_search",
      description:
        "使用 Gmail 查询语法搜索邮件。支持发件人、主题、关键词、日期范围等高级搜索。",
      inputSchema: {
        type: "object",
        properties: {
          query: {
            type: "string",
            description:
              "Gmail 搜索查询语法。例如: 'from:example@gmail.com' / 'subject:发票 newer_than:7d' / 'has:attachment' / 'is:unread'",
          },
          maxResults: {
            type: "number",
            description: "最多返回多少封邮件（默认10，最大50）",
            default: 10,
          },
        },
        required: ["query"],
      },
    },
    {
      name: "gmail_read",
      description:
        "读取指定邮件的完整内容，包括正文、附件信息和邮件头。需要提供邮件 ID。",
      inputSchema: {
        type: "object",
        properties: {
          messageId: {
            type: "string",
            description: "邮件的唯一 ID。可从 list_inbox 或 search 结果中获取。",
          },
        },
        required: ["messageId"],
      },
    },
    {
      name: "gmail_profile",
      description: "获取当前授权 Gmail 账户的基本信息（邮箱地址、使用量等）。",
      inputSchema: {
        type: "object",
        properties: {},
      },
    },
    {
      name: "gmail_labels",
      description: "列出 Gmail 账户中所有标签（包括系统标签和自定义标签）。",
      inputSchema: {
        type: "object",
        properties: {},
      },
    },
  ],
}));

// ---------------------------------------------------------------------------
// Tool handlers
// ---------------------------------------------------------------------------
server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const { name, arguments: args } = request.params;
  let gmail;

  try {
    gmail = await getGmailClient();
  } catch (err) {
    return { content: [{ type: "text", text: `❌ 认证失败: ${err.message}` }] };
  }

  switch (name) {
    // ---- LIST INBOX -------------------------------------------------------
    case "gmail_list_inbox": {
      const maxResults = Math.min(args?.maxResults || 10, 50);
      const unreadOnly = args?.unreadOnly || false;

      const qParts = [];
      if (unreadOnly) qParts.push("is:unread");
      // By default, list inbox only unless specific labels given
      const labelIds = args?.labelIds || ["INBOX"];

      try {
        const res = await withGmailTimeout(gmail.users.messages.list({
          userId: "me",
          maxResults,
          q: qParts.join(" "),
          labelIds,
        }), "列出 Gmail 收件箱");

        const messages = res.data.messages || [];
        if (messages.length === 0) {
          return {
            content: [{ type: "text", text: "📭 收件箱中没有邮件。" }],
          };
        }

        // Fetch metadata (subject, from, date) for each message
        const details = await mapWithConcurrency(
          messages,
          GMAIL_METADATA_CONCURRENCY,
          async (m) => {
            const msg = await withGmailTimeout(gmail.users.messages.get({
              userId: "me",
              id: m.id,
              format: "metadata",
              metadataHeaders: ["From", "Subject", "Date"],
            }), "读取 Gmail 邮件摘要");
            const headers = {};
            (msg.data.payload?.headers || []).forEach((h) => {
              headers[h.name] = h.value;
            });
            const labels = msg.data.labelIds || [];
            return { id: m.id, threadId: msg.data.threadId, headers, labels };
          }
        );

        const labelStr = args?.labelIds
          ? `[${args.labelIds.join(", ")}]`
          : "[INBOX]";
        const lines = [
          `📬 Gmail ${labelStr} — 共 ${details.length} 封:\n`,
        ];
        details.forEach((d, i) => {
          const unread = d.labels.includes("UNREAD") ? "🔵" : "⚪";
          const subject = d.headers["Subject"] || "(无主题)";
          const from = d.headers["From"] || "(未知)";
          const date = d.headers["Date"] || "";
          lines.push(
            `${i + 1}. ${unread} **${subject}**\n   发件人: ${from}\n   日期: ${date}\n   ID: \`${d.id}\``
          );
        });

        return {
          content: [
            {
              type: "text",
              text: lines.join("\n") + "\n\n💡 使用 gmail_read 并传入 ID 查看邮件全文。",
            },
          ],
        };
      } catch (e) {
        return {
          content: [{ type: "text", text: `❌ 列邮件失败: ${e.message}` }],
        };
      }
    }

    // ---- SEARCH -----------------------------------------------------------
    case "gmail_search": {
      const query = args?.query || "";
      if (!query) {
        return {
          content: [{ type: "text", text: "❌ 请提供搜索查询条件。" }],
        };
      }
      const maxResults = Math.min(args?.maxResults || 10, 50);

      try {
        const res = await withGmailTimeout(gmail.users.messages.list({
          userId: "me",
          maxResults,
          q: query,
        }), "搜索 Gmail 邮件");

        const messages = res.data.messages || [];
        if (messages.length === 0) {
          return {
            content: [
              {
                type: "text",
                text: `🔍 搜索 "${query}" 没有找到匹配的邮件。`,
              },
            ],
          };
        }

        const details = await mapWithConcurrency(
          messages,
          GMAIL_METADATA_CONCURRENCY,
          async (m) => {
            const msg = await withGmailTimeout(gmail.users.messages.get({
              userId: "me",
              id: m.id,
              format: "metadata",
              metadataHeaders: ["From", "Subject", "Date"],
            }), "读取 Gmail 搜索结果摘要");
            const headers = {};
            (msg.data.payload?.headers || []).forEach((h) => {
              headers[h.name] = h.value;
            });
            const labels = msg.data.labelIds || [];
            return { id: m.id, threadId: msg.data.threadId, headers, labels };
          }
        );

        const lines = [
          `🔍 搜索 "${query}" — ${res.data.resultSizeEstimate || details.length} 封:\n`,
        ];
        details.forEach((d, i) => {
          const unread = d.labels.includes("UNREAD") ? "🔵" : "⚪";
          const subject = d.headers["Subject"] || "(无主题)";
          const from = d.headers["From"] || "(未知)";
          const date = d.headers["Date"] || "";
          lines.push(
            `${i + 1}. ${unread} **${subject}**\n   发件人: ${from}\n   日期: ${date}\n   ID: \`${d.id}\``
          );
        });

        return {
          content: [
            {
              type: "text",
              text: lines.join("\n") + "\n\n💡 使用 gmail_read 并传入 ID 查看邮件全文。",
            },
          ],
        };
      } catch (e) {
        return {
          content: [{ type: "text", text: `❌ 搜索失败: ${e.message}` }],
        };
      }
    }

    // ---- READ -------------------------------------------------------------
    case "gmail_read": {
      const messageId = args?.messageId;
      if (!messageId) {
        return {
          content: [{ type: "text", text: "❌ 请提供邮件 ID。" }],
        };
      }

      try {
        const msg = await withGmailTimeout(gmail.users.messages.get({
          userId: "me",
          id: messageId,
          format: "full",
        }), "读取 Gmail 邮件全文");

        const payload = msg.data.payload;
        const headers = {};
        (payload?.headers || []).forEach((h) => {
          headers[h.name] = h.value;
        });

        // Decode body
        let body = "(无法解析正文)";
        if (payload?.body?.data) {
          body = Buffer.from(payload.body.data, "base64").toString("utf-8");
        } else if (payload?.parts) {
          const textParts = [];
          for (const part of payload.parts) {
            if (part.mimeType === "text/plain" && part.body?.data) {
              textParts.push(
                Buffer.from(part.body.data, "base64").toString("utf-8")
              );
            } else if (part.mimeType === "text/html" && part.body?.data) {
              textParts.push(
                `[HTML]\n${Buffer.from(part.body.data, "base64").toString("utf-8")}`
              );
            }
          }
          if (textParts.length > 0) {
            body = textParts.join("\n---\n");
          }
        }

        // Attachments
        const attachments = [];
        const findAttachments = (part) => {
          if (part.filename && part.filename.length > 0) {
            attachments.push({
              filename: part.filename,
              mimeType: part.mimeType,
              size: part.body?.size || 0,
              attachmentId: part.body?.attachmentId || null,
            });
          }
          if (part.parts) {
            part.parts.forEach(findAttachments);
          }
        };
        if (payload?.parts) {
          payload.parts.forEach(findAttachments);
        }

        const labels = msg.data.labelIds || [];
        const snippet = msg.data.snippet || "";

        let result = [
          `📧 **邮件详情**\n`,
          `ID: \`${messageId}\``,
          `发件人: ${headers["From"] || "(未知)"}`,
          `收件人: ${headers["To"] || "(未知)"}`,
          `抄送: ${headers["Cc"] || "无"}`,
          `主题: ${headers["Subject"] || "(无主题)"}`,
          `日期: ${headers["Date"] || "(未知)"}`,
          `标签: ${labels.join(", ")}`,
          `\n--- 正文 ---\n${body.substring(0, 8000)}`,
        ];

        if (body.length > 8000) {
          result.push(`\n...(正文过长，已截断，共 ${body.length} 字符)`);
        }

        if (attachments.length > 0) {
          result.push(`\n--- 附件 ---`);
          attachments.forEach((a) => {
            result.push(
              `📎 ${a.filename} (${a.mimeType}, ${(a.size / 1024).toFixed(1)} KB)`
            );
          });
        }

        return { content: [{ type: "text", text: result.join("\n") }] };
      } catch (e) {
        return {
          content: [{ type: "text", text: `❌ 读取邮件失败: ${e.message}` }],
        };
      }
    }

    // ---- PROFILE ----------------------------------------------------------
    case "gmail_profile": {
      try {
        const profile = await withGmailTimeout(
          gmail.users.getProfile({ userId: "me" }),
          "获取 Gmail 账户信息"
        );
        const p = profile.data;
        return {
          content: [
            {
              type: "text",
              text: [
                `👤 **Gmail 账户信息**`,
                `邮箱地址: ${p.emailAddress}`,
                `历史邮件数: ${p.messagesTotal}`,
                `当前线程数: ${p.threadsTotal}`,
                `历史使用量: ${(p.historyId ? "活跃" : "无历史")}`,
              ].join("\n"),
            },
          ],
        };
      } catch (e) {
        return {
          content: [{ type: "text", text: `❌ 获取信息失败: ${e.message}` }],
        };
      }
    }

    // ---- LABELS -----------------------------------------------------------
    case "gmail_labels": {
      try {
        const res = await withGmailTimeout(
          gmail.users.labels.list({ userId: "me" }),
          "获取 Gmail 标签"
        );
        const labels = res.data.labels || [];
        const sysLabels = labels.filter((l) => l.type === "system");
        const userLabels = labels.filter((l) => l.type === "user");

        const lines = [
          `🏷️ **Gmail 标签列表** — 共 ${labels.length} 个\n`,
        ];
        if (sysLabels.length > 0) {
          lines.push("## 系统标签:");
          sysLabels.forEach((l) =>
            lines.push(`  - ${l.name} (${l.id})`)
          );
        }
        if (userLabels.length > 0) {
          lines.push("\n## 自定义标签:");
          userLabels.forEach((l) =>
            lines.push(`  - ${l.name} (${l.id})`)
          );
        }

        return { content: [{ type: "text", text: lines.join("\n") }] };
      } catch (e) {
        return {
          content: [{ type: "text", text: `❌ 获取标签失败: ${e.message}` }],
        };
      }
    }

    default:
      return {
        content: [{ type: "text", text: `未知工具: ${name}` }],
      };
  }
});

// ---------------------------------------------------------------------------
// Start
// ---------------------------------------------------------------------------
const transport = new StdioServerTransport();
await server.connect(transport);
console.error("Gmail MCP Connector v1.1.0 (通用版) — 已启动");
