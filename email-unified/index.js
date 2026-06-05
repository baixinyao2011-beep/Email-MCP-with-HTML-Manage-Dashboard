#!/usr/bin/env node

/**
 * 统一多邮箱 MCP Server
 * 一个 MCP 入口管理 Gmail / QQ / 163 / Outlook / Zoho 等所有邮箱
 * 每个工具通过 account 参数选择目标邮箱
 */

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import nodemailer from "nodemailer";
import Imap from "imap";
import { simpleParser } from "mailparser";
import POP3Client from "poplib";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const IMAP_TIMEOUT_MS = Number(process.env.EMAIL_IMAP_TIMEOUT_MS || 30000);

// ── 邮箱服务器配置表 ────────────────────────────────────────────
const EMAIL_CONFIGS = {
  qq: {
    name: "QQ邮箱",
    domains: ["qq.com"],
    smtp: { host: "smtp.qq.com", port: 587, secure: false },
    imap: { host: "imap.qq.com", port: 993, secure: true },
    pop3: { host: "pop.qq.com", port: 995, secure: true },
    usePOP3: false,
  },
  163: {
    name: "网易邮箱",
    domains: ["163.com", "126.com", "yeah.net"],
    smtp: { host: "smtp.163.com", port: 465, secure: true },
    imap: { host: "imap.163.com", port: 993, secure: true },
    pop3: { host: "pop.163.com", port: 995, secure: true },
    usePOP3: false,
  },
  gmail: {
    name: "Gmail",
    domains: ["gmail.com", "googlemail.com"],
    smtp: { host: "smtp.gmail.com", port: 587, secure: true },
    imap: { host: "imap.gmail.com", port: 993, secure: true },
    pop3: { host: "pop.gmail.com", port: 995, secure: true },
    usePOP3: false,
  },
  outlook: {
    name: "Outlook/Hotmail",
    domains: ["outlook.com", "hotmail.com", "live.com", "msn.com"],
    smtp: { host: "smtp-mail.outlook.com", port: 587, secure: false },
    imap: { host: "outlook.office365.com", port: 993, secure: true },
    pop3: { host: "outlook.office365.com", port: 995, secure: true },
    usePOP3: false,
  },
  zoho: {
    name: "Zoho Mail",
    domains: ["zoho.com", "zohomail.com", "zoho.eu", "zoho.in", "zoho.com.au"],
    smtp: { host: "smtp.zoho.com", port: 587, secure: false },
    imap: { host: "imap.zoho.com", port: 993, secure: true },
    pop3: { host: "pop.zoho.com", port: 995, secure: true },
    usePOP3: false,
  },
};

// ── 账户加载 ────────────────────────────────────────────────────
let _accountsCache = null;
let _accountsCacheTime = 0;

function loadAccounts() {
  const now = Date.now();
  if (_accountsCache && now - _accountsCacheTime < 3000) return _accountsCache;

  const configPath =
    process.env.EMAIL_ACCOUNTS_PATH ||
    path.join(__dirname, "email-accounts.json");

  if (!fs.existsSync(configPath)) {
    console.error(`[email-unified] 账户配置文件不存在: ${configPath}`);
    return [];
  }

  try {
    const raw = fs.readFileSync(configPath, "utf-8");
    const config = JSON.parse(raw);
    let list = config.accounts || [];
    // 兼容旧格式（object → array）
    if (!Array.isArray(list)) {
      list = Object.entries(list).map(([k, v]) => ({
        id: k, provider: detectProvider(v.user, v.type), label: k,
        user: v.user, password: v.password, enabled: true,
        status: "untested", lastChecked: null, error: null,
      }));
    }
    // 仅返回已启用且非占位符的账户
    _accountsCache = list.filter(a => {
      if (!a.enabled) return false;
      if (!a.user || a.user.includes("你的账号")) return false;
      return true;
    });
    _accountsCacheTime = now;
    return _accountsCache;
  } catch (e) {
    console.error(`[email-unified] 解析账户配置失败: ${e.message}`);
    return [];
  }
}

// ── 账户 & 服务器解析 ──────────────────────────────────────────
function detectProvider(email, manualType) {
  if (manualType && EMAIL_CONFIGS[manualType]) return manualType;
  const domain = (email || "").split("@")[1]?.toLowerCase();
  if (!domain) return null;
  for (const [provider, config] of Object.entries(EMAIL_CONFIGS)) {
    if (config.domains.includes(domain)) return provider;
  }
  return null;
}

function getAccountConfig(accountId) {
  const accounts = loadAccounts();
  const acct = accounts.find(a => a.id === accountId);
  if (!acct) return null;

  const provider = detectProvider(acct.user, acct.provider);
  if (!provider) return null;

  const serverCfg = EMAIL_CONFIGS[provider];
  return { ...acct, provider, serverCfg };
}

// ── 连接工厂 ────────────────────────────────────────────────────
function createSMTP(acct) {
  return nodemailer.createTransport({
    host: acct.serverCfg.smtp.host,
    port: acct.serverCfg.smtp.port,
    secure: acct.serverCfg.smtp.secure,
    auth: { user: acct.user, pass: acct.password },
    connectionTimeout: 30000,
    greetingTimeout: 30000,
    socketTimeout: 30000,
  });
}

function createIMAP(acct) {
  return new Imap({
    user: acct.user,
    password: acct.password,
    host: acct.serverCfg.imap.host,
    port: acct.serverCfg.imap.port,
    tls: acct.serverCfg.imap.secure,
    tlsOptions: { rejectUnauthorized: false },
    connTimeout: IMAP_TIMEOUT_MS,
    authTimeout: IMAP_TIMEOUT_MS,
  });
}

function runIMAP(acct, label, executor) {
  return new Promise((resolve, reject) => {
    const imap = createIMAP(acct);
    let settled = false;

    const finish = (err, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { imap.removeAllListeners("error"); } catch (_) {}
      if (err) reject(err);
      else resolve(value);
    };

    const timer = setTimeout(() => {
      try { imap.end(); } catch (_) {}
      try { imap.destroy(); } catch (_) {}
      finish(new Error(`${label}超时（${Math.round(IMAP_TIMEOUT_MS / 1000)} 秒）。请检查网络/代理是否阻断 IMAP 993 端口；Gmail 账号请确认已使用应用专用密码。`));
    }, IMAP_TIMEOUT_MS);

    imap.once("ready", () => executor(imap, finish));
    imap.once("error", (err) => finish(err));
    imap.connect();
  });
}

function createPOP3Config(acct) {
  return {
    hostname: acct.serverCfg.pop3.host,
    port: acct.serverCfg.pop3.port,
    tls: acct.serverCfg.pop3.secure,
    username: acct.user,
    password: acct.password,
  };
}

// ── 工具定义 ────────────────────────────────────────────────────
const TOOLS = [
  {
    name: "list_accounts",
    description:
      "列出所有已启用且已配置的邮箱账户，含连接状态。每个账户的 id 即为其他工具中 account 参数的值。",
    inputSchema: { type: "object", properties: {}, required: [] },
  },
  {
    name: "list_inbox",
    description:
      "获取指定邮箱账户最近几天的收件箱邮件列表。通过 account 参数选择邮箱（值为账户 id）。",
    inputSchema: {
      type: "object",
      properties: {
        account: {
          type: "string",
          description:
            "邮箱账户 ID，如 gmail-1 / qq-personal / 163-work 等（来自 list_accounts 结果）",
        },
        limit: {
          type: "number",
          description: "返回邮件数量上限（默认 20）",
        },
        days: {
          type: "number",
          description: "获取最近几天的邮件（默认 3）",
        },
      },
      required: ["account"],
    },
  },
  {
    name: "get_email",
    description:
      "获取指定账户中某封邮件的完整内容（含正文和附件信息）。通过 account 参数选择邮箱。",
    inputSchema: {
      type: "object",
      properties: {
        account: {
          type: "string",
          description: "邮箱账户标识",
        },
        uid: {
          type: "string",
          description: "邮件 UID（从 list_inbox 结果中获取）",
        },
      },
      required: ["account", "uid"],
    },
  },
  {
    name: "search_emails",
    description:
      "在指定账户的收件箱中搜索邮件。支持 Gmail 风格的查询语法（from/subject/keyword）。",
    inputSchema: {
      type: "object",
      properties: {
        account: {
          type: "string",
          description: "邮箱账户标识",
        },
        query: {
          type: "string",
          description:
            "搜索关键词或查询表达式。例如：'from:someone@example.com'、'subject:report'、'invoice'",
        },
        limit: {
          type: "number",
          description: "返回邮件数量上限（默认 20）",
        },
      },
      required: ["account", "query"],
    },
  },
  {
    name: "test_connection",
    description: "测试指定邮箱账户的 SMTP 和 IMAP 连接是否正常。",
    inputSchema: {
      type: "object",
      properties: {
        account: {
          type: "string",
          description: "邮箱账户标识",
        },
      },
      required: ["account"],
    },
  },
];

// ── MCP Server ──────────────────────────────────────────────────
class UnifiedEmailServer {
  constructor() {
    this.server = new Server(
      { name: "email-unified", version: "2.0.0" },
      { capabilities: { tools: {} } }
    );
    this.setupHandlers();
  }

  setupHandlers() {
    this.server.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: TOOLS,
    }));

    this.server.setRequestHandler(CallToolRequestSchema, async (req) => {
      const { name, arguments: args } = req.params;
      try {
        switch (name) {
          case "list_accounts":
            return this.listAccounts();
          case "list_inbox":
            return this.listInbox(args);
          case "get_email":
            return this.getEmail(args);
          case "search_emails":
            return this.searchEmails(args);
          case "test_connection":
            return this.testConnection(args);
          default:
            throw new Error(`未知工具: ${name}`);
        }
      } catch (e) {
        return { content: [{ type: "text", text: `错误: ${e.message}` }] };
      }
    });
  }

  // ── 工具实现 ──

  listAccounts() {
    const accounts = loadAccounts();
    // Also load full config to show disabled accounts
    const configPath =
      process.env.EMAIL_ACCOUNTS_PATH ||
      path.join(__dirname, "email-accounts.json");
    let allAccounts = [];
    try {
      if (fs.existsSync(configPath)) {
        const raw = JSON.parse(fs.readFileSync(configPath, "utf-8"));
        allAccounts = Array.isArray(raw.accounts) ? raw.accounts : [];
      }
    } catch (e) {}

    if (allAccounts.length === 0) {
      return {
        content: [{ type: "text", text: "⚠️ 未配置任何邮箱账户。请打开配置向导添加账户。" }],
      };
    }

    const statusIcon = (s) => s === "connected" ? "✅" : s === "failed" ? "❌" : "⬜";
    let out = "📋 所有邮箱账户:\n\n";
    for (const a of allAccounts) {
      const provName = (EMAIL_CONFIGS[a.provider] || {}).name || a.provider || "未知";
      const icon = statusIcon(a.status);
      const tag = a.enabled ? "" : " [已禁用]";
      out += `  ${icon} ${a.id} — ${a.label} (${a.user}) [${provName}]${tag}\n`;
    }
    return { content: [{ type: "text", text: out }] };
  }

  listInbox(args) {
    const acct = getAccountConfig(args.account);
    if (!acct) return this.accountError(args.account);

    const { limit = 20, days = 3 } = args;

    return runIMAP(acct, "获取收件箱", (imap, finish) => {
      imap.openBox("INBOX", true, (err, box) => {
        if (err) { imap.end(); return finish(err); }
        imap.search(["ALL"], (err, results) => {
          if (err) { imap.end(); return finish(err); }
          if (!results || results.length === 0) {
            imap.end();
            return finish(null, {
              content: [{ type: "text", text: "收件箱为空。" }],
            });
          }

          const uids = results.slice(-Math.min(limit * 3, results.length));
          const fetch = imap.fetch(uids, {
            bodies: "HEADER.FIELDS (FROM TO SUBJECT DATE)",
            struct: true,
          });

          const emails = [];
          fetch.on("message", (msg) => {
            let headers = {};
            msg.on("body", (stream) => {
              let buf = "";
              stream.on("data", (c) => (buf += c.toString("utf8")));
              stream.once("end", () => (headers = Imap.parseHeader(buf)));
            });
            msg.once("attributes", (attrs) => {
              emails.push({
                uid: attrs.uid,
                date: headers.date ? headers.date[0] : "",
                from: headers.from ? headers.from[0] : "",
                to: headers.to ? headers.to[0] : "",
                subject: headers.subject ? headers.subject[0] : "(无主题)",
              });
            });
          });

          fetch.once("error", (err) => { imap.end(); finish(err); });
          fetch.once("end", () => {
            imap.end();
            const since = new Date();
            since.setDate(since.getDate() - days);
            const recent = emails
              .filter((e) => new Date(e.date) >= since)
              .sort((a, b) => new Date(b.date) - new Date(a.date))
              .slice(0, limit);

            if (recent.length === 0) {
              return finish(null, {
                content: [{ type: "text", text: `最近 ${days} 天内没有邮件。` }],
              });
            }

            const list = recent
              .map(
                (e) =>
                  `📧 UID: ${e.uid}\n📅 ${e.date}\n👤 ${e.from}\n📝 ${e.subject}\n──`
              )
              .join("\n");
            finish(null, {
              content: [
                {
                  type: "text",
                  text: `📬 [${args.account}] ${acct.user} — 最近 ${days} 天邮件 (${recent.length} 封):\n\n${list}`,
                },
              ],
            });
          });
        });
      });
    });
  }

  getEmail(args) {
    const acct = getAccountConfig(args.account);
    if (!acct) return this.accountError(args.account);

    return runIMAP(acct, "读取邮件", (imap, finish) => {
      imap.openBox("INBOX", true, (err) => {
        if (err) { imap.end(); return finish(err); }

        const fetch = imap.fetch([args.uid], { bodies: "", struct: true });
        fetch.on("message", (msg) => {
          msg.on("body", (stream) => {
            simpleParser(stream, (err, parsed) => {
              imap.end();
              if (err) return finish(err);

              let content = `📧 [${args.account}] 邮件详情 (UID: ${args.uid})\n`;
              content += `──────────────────────────\n`;
              content += `📅 日期: ${parsed.date || "未知"}\n`;
              content += `👤 发件人: ${parsed.from?.text || "未知"}\n`;
              content += `👥 收件人: ${parsed.to?.text || "未知"}\n`;
              if (parsed.cc) content += `📋 抄送: ${parsed.cc.text}\n`;
              content += `📝 主题: ${parsed.subject || "(无主题)"}\n`;
              content += `──────────────────────────\n`;

              if (parsed.text) {
                content += `📄 正文:\n${parsed.text.substring(0, 5000)}\n`;
                if (parsed.text.length > 5000)
                  content += `\n... (内容已截断，共 ${parsed.text.length} 字符)\n`;
              }
              if (parsed.html && parsed.html !== parsed.text) {
                content += `\n🌐 (邮件含 HTML 版本，已优先展示纯文本)\n`;
              }
              if (parsed.attachments?.length > 0) {
                content += `\n📎 附件 (${parsed.attachments.length} 个):\n`;
                parsed.attachments.forEach((a, i) => {
                  content += `  ${i + 1}. ${a.filename || "未命名"} (${a.size || "?"} bytes)\n`;
                });
              }
              finish(null, { content: [{ type: "text", text: content }] });
            });
          });
        });
        fetch.once("error", (err) => { imap.end(); finish(err); });
      });
    });
  }

  searchEmails(args) {
    const acct = getAccountConfig(args.account);
    if (!acct) return this.accountError(args.account);

    const { query = "", limit = 20 } = args;

    return runIMAP(acct, "搜索邮件", (imap, finish) => {
      imap.openBox("INBOX", true, (err) => {
        if (err) { imap.end(); return finish(err); }

        // Build IMAP search criteria from query
        const criteria = this.buildSearchCriteria(query);
        imap.search(criteria, (err, results) => {
          if (err) { imap.end(); return finish(err); }
          if (!results || results.length === 0) {
            imap.end();
            return finish(null, {
              content: [
                { type: "text", text: `🔍 搜索 "${query}" 未找到匹配邮件。` },
              ],
            });
          }

          const uids = results.slice(-Math.min(limit * 2, results.length));
          const fetch = imap.fetch(uids, {
            bodies: "HEADER.FIELDS (FROM TO SUBJECT DATE)",
            struct: true,
          });

          const emails = [];
          fetch.on("message", (msg) => {
            let headers = {};
            msg.on("body", (stream) => {
              let buf = "";
              stream.on("data", (c) => (buf += c.toString("utf8")));
              stream.once("end", () => (headers = Imap.parseHeader(buf)));
            });
            msg.once("attributes", (attrs) => {
              emails.push({
                uid: attrs.uid,
                date: headers.date ? headers.date[0] : "",
                from: headers.from ? headers.from[0] : "",
                subject: headers.subject ? headers.subject[0] : "(无主题)",
              });
            });
          });

          fetch.once("error", (err) => { imap.end(); finish(err); });
          fetch.once("end", () => {
            imap.end();
            emails.sort(
              (a, b) => new Date(b.date) - new Date(a.date)
            );
            const limited = emails.slice(0, limit);

            const list = limited
              .map(
                (e) =>
                  `📧 UID: ${e.uid}\n📅 ${e.date}\n👤 ${e.from}\n📝 ${e.subject}\n──`
              )
              .join("\n");
            finish(null, {
              content: [
                {
                  type: "text",
                  text: `🔍 [${args.account}] 搜索 "${query}" — ${limited.length} 封:\n\n${list}`,
                },
              ],
            });
          });
        });
      });
    });
  }

  buildSearchCriteria(query) {
    // Parse Gmail-style search into IMAP search arrays
    const criteria = [];
    const q = query.trim();

    // FROM
    const fromMatch = q.match(/from:\s*(\S+@\S+)/i);
    if (fromMatch) criteria.push(["FROM", fromMatch[1]]);

    // SUBJECT
    const subjMatch = q.match(/subject:\s*"([^"]+)"/i) || q.match(/subject:\s*(\S+)/i);
    if (subjMatch) criteria.push(["SUBJECT", subjMatch[1]]);

    // TO
    const toMatch = q.match(/to:\s*(\S+@\S+)/i);
    if (toMatch) criteria.push(["TO", toMatch[1]]);

    // SINCE (date)
    const sinceMatch = q.match(/since:\s*(\d{4}[\/-]\d{1,2}[\/-]\d{1,2})/i);
    if (sinceMatch) {
      const d = new Date(sinceMatch[1]);
      criteria.push(["SINCE", d.toDateString()]);
    }

    // UNSEEN
    if (/is:\s*unread/i.test(q) || /label:\s*unread/i.test(q)) {
      criteria.push("UNSEEN");
    }

    // If no structured query matched, use TEXT search
    if (criteria.length === 0) {
      criteria.push(["TEXT", q]);
    }

    return criteria.length === 1 ? criteria[0] : criteria;
  }

  async testConnection(args) {
    const acct = getAccountConfig(args.account);
    if (!acct) return this.accountError(args.account);

    const results = [];
    let allOk = true;

    // Test SMTP
    try {
      const transporter = createSMTP(acct);
      await transporter.verify();
      results.push("✅ SMTP (发送) 连接成功");
    } catch (e) {
      results.push(`❌ SMTP 连接失败: ${e.message}`);
      allOk = false;
    }

    // Test IMAP
    try {
      await runIMAP(acct, "测试 IMAP 连接", (imap, finish) => {
        imap.end();
        finish(null);
      });
      results.push("✅ IMAP (接收) 连接成功");
    } catch (e) {
      results.push(`❌ IMAP 连接失败: ${e.message}`);
      allOk = false;
    }

    // 将测试结果写回配置文件
    this.updateAccountStatus(args.account, allOk ? "connected" : "failed",
      allOk ? null : results.filter(r => r.startsWith("❌")).join("; "));

    return {
      content: [
        {
          type: "text",
          text: `🔌 [${args.account}] ${acct.user} (${acct.serverCfg.name}) 连接测试:\n\n${results.join("\n")}`,
        },
      ],
    };
  }

  // 更新账户状态到配置文件
  updateAccountStatus(accountId, status, error) {
    const configPath =
      process.env.EMAIL_ACCOUNTS_PATH ||
      path.join(__dirname, "email-accounts.json");
    try {
      if (!fs.existsSync(configPath)) return;
      const raw = fs.readFileSync(configPath, "utf-8");
      const config = JSON.parse(raw);
      const list = Array.isArray(config.accounts) ? config.accounts : [];
      const acct = list.find(a => a.id === accountId);
      if (acct) {
        acct.status = status;
        acct.lastChecked = new Date().toISOString();
        acct.error = error;
        fs.writeFileSync(configPath, JSON.stringify(config, null, 2), "utf-8");
        // Invalidate cache
        _accountsCache = null;
      }
    } catch (e) {
      console.error(`[email-unified] 更新账户状态失败: ${e.message}`);
    }
  }

  // ── 辅助 ──

  accountError(accountId) {
    const accounts = loadAccounts();
    const valid = accounts.map(a => a.id).join(", ") || "(无)";
    return {
      content: [
        {
          type: "text",
          text: `❌ 未找到已启用的账户 "${accountId}"。\n\n可用账户 ID: ${valid}\n\n请打开配置向导确认账户已启用且密码已填写。`,
        },
      ],
    };
  }

  async run() {
    const transport = new StdioServerTransport();
    await this.server.connect(transport);
    const accounts = loadAccounts();
    console.error(
      `[email-unified] v2.0.0 已启动 — ${accounts.length} 个账户可用: ${accounts.map(a => a.id).join(", ") || "(无)"}`
    );
  }
}

// ── 启动 ──
const server = new UnifiedEmailServer();
server.run().catch((e) => {
  console.error("[email-unified] 启动失败:", e.message);
  process.exit(1);
});
