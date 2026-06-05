#!/usr/bin/env node

/**
 * 邮箱配置向导本地服务器
 * 服务: 配置页面 + 连接测试 + 文件读写
 * 所有操作仅在 localhost 运行
 */

import http from "http";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import tls from "tls";
import crypto from "crypto";
import os from "os";
import { createRequire } from "module";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = 9027;
const ACCOUNTS_PATH = process.env.EMAIL_ACCOUNTS_PATH ||
  path.join(__dirname, "email-accounts.json");
const HTML_PATH = path.join(__dirname, "config-wizard.html");
const CONFIG_TOKEN = process.env.EMAIL_CONFIG_TOKEN || crypto.randomBytes(32).toString("base64url");
const GMAIL_SCOPES = [
  "https://www.googleapis.com/auth/gmail.readonly",
  "https://www.googleapis.com/auth/gmail.labels",
];
const GMAIL_TOKEN_DIR = path.join(os.homedir(), ".workbuddy", "gmail");
const GMAIL_TOKEN_PATH = path.join(GMAIL_TOKEN_DIR, "token.json");
const GMAIL_CREDENTIALS_CANDIDATES = [
  process.env.GOOGLE_CREDENTIALS_PATH,
  path.join(os.homedir(), ".email-mcp", "gmail", "credentials.json"),
  path.join(__dirname, "..", "gmail-mcp-connector", "credentials.json"),
].filter(Boolean);
const oauthStates = new Map();
const requireFromGmailConnector = createRequire(path.join(__dirname, "..", "gmail-mcp-connector", "index.js"));

function safeAccountsConfig(config) {
  const accounts = Array.isArray(config?.accounts) ? config.accounts : [];
  return {
    ...config,
    accounts: accounts.map(({ password, ...account }) => ({
      ...account,
      hasPassword: Boolean(password)
    }))
  };
}

function mergeAccountsConfig(incoming, existing) {
  const incomingAccounts = Array.isArray(incoming?.accounts) ? incoming.accounts : [];
  const existingAccounts = Array.isArray(existing?.accounts) ? existing.accounts : [];
  const existingById = new Map(existingAccounts.map((account) => [account.id, account]));

  return {
    accounts: incomingAccounts.map((account) => {
      const previous = existingById.get(account.id) || {};
      const password = account.password || previous.password || "";
      const { hasPassword, ...cleanAccount } = account;
      return { ...cleanAccount, password };
    })
  };
}

function readConfig() {
  if (!fs.existsSync(ACCOUNTS_PATH)) return { accounts: [] };
  return JSON.parse(fs.readFileSync(ACCOUNTS_PATH, "utf-8"));
}

function writeConfig(config) {
  const dir = path.dirname(ACCOUNTS_PATH);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(ACCOUNTS_PATH, JSON.stringify(config, null, 2), { encoding: "utf-8", mode: 0o600 });
  try { fs.chmodSync(ACCOUNTS_PATH, 0o600); } catch (_) {}
}

function requireConfigToken(req) {
  const token = req.headers["x-email-config-token"];
  if (token !== CONFIG_TOKEN) {
    const err = new Error("未授权的本地配置请求。请从配置向导页面发起操作。");
    err.status = 403;
    throw err;
  }
}

function findGmailCredentialsPath() {
  return GMAIL_CREDENTIALS_CANDIDATES.find((candidate) => fs.existsSync(candidate));
}

function loadGoogleApis() {
  try {
    return requireFromGmailConnector("googleapis").google;
  } catch (error) {
    const err = new Error("缺少 googleapis 依赖。请在 gmail-mcp-connector 目录运行 npm install，或使用已安装的插件目录启动配置向导。");
    err.status = 500;
    throw err;
  }
}

function gmailCredentialsHelp() {
  return [
    "未找到 Google OAuth 凭据文件。",
    "Gmail OAuth 现在仅作为高级选项保留；多账号接入建议优先使用 Gmail IMAP + 应用专用密码。",
    "如果仍要使用网页登录授权，插件需要一个 Google OAuth Client ID。",
    "可将 credentials.json 放到以下任一位置：",
    `- ${path.join(os.homedir(), ".email-mcp", "gmail", "credentials.json")}`,
    `- ${path.join(__dirname, "..", "gmail-mcp-connector", "credentials.json")}`,
    "或设置 GOOGLE_CREDENTIALS_PATH 指向该文件。",
    "如果账号或 Workspace 管理员不允许 OAuth/API，请继续使用 Gmail IMAP + 应用专用密码。"
  ].join("\n");
}

function loadGmailOAuthClient(redirectUri) {
  const google = loadGoogleApis();
  const credentialsPath = findGmailCredentialsPath();
  if (!credentialsPath) {
    const err = new Error(gmailCredentialsHelp());
    err.status = 400;
    throw err;
  }

  const credentials = JSON.parse(fs.readFileSync(credentialsPath, "utf-8"));
  const client = credentials.installed || credentials.web;
  if (!client?.client_id || !client?.client_secret) {
    const err = new Error("credentials.json 格式不正确，缺少 client_id 或 client_secret。");
    err.status = 400;
    throw err;
  }
  return new google.auth.OAuth2(client.client_id, client.client_secret, redirectUri);
}

function gmailOAuthRedirectUri(req) {
  const host = req.headers.host || `localhost:${PORT}`;
  return `http://${host}/gmail/oauth/callback`;
}

async function gmailOAuthStatus() {
  const credentialsPath = findGmailCredentialsPath();
  const hasToken = fs.existsSync(GMAIL_TOKEN_PATH);
  const status = {
    credentialsConfigured: Boolean(credentialsPath),
    credentialsPath: credentialsPath || null,
    tokenConfigured: hasToken,
    tokenPath: GMAIL_TOKEN_PATH,
    profile: null,
    error: null
  };

  if (credentialsPath && hasToken) {
    try {
      const google = loadGoogleApis();
      const oauth2Client = loadGmailOAuthClient("http://localhost");
      oauth2Client.setCredentials(JSON.parse(fs.readFileSync(GMAIL_TOKEN_PATH, "utf-8")));
      const gmail = google.gmail({ version: "v1", auth: oauth2Client });
      const profile = await gmail.users.getProfile({ userId: "me" });
      status.profile = {
        emailAddress: profile.data.emailAddress,
        messagesTotal: profile.data.messagesTotal,
        threadsTotal: profile.data.threadsTotal
      };
    } catch (error) {
      status.error = error.message;
    }
  }

  return status;
}

function validateOrigin(req) {
  if (["GET", "HEAD", "OPTIONS"].includes(req.method || "GET")) return;
  const origin = req.headers.origin;
  if (!origin) return;
  try {
    const url = new URL(origin);
    const allowedHost = url.hostname === "127.0.0.1" || url.hostname === "localhost";
    if (allowedHost && Number(url.port || 80) === PORT) return;
  } catch {
    // Reject below.
  }
  const err = new Error("请求来源不被允许。");
  err.status = 403;
  throw err;
}

async function parseJsonBody(req, maxBytes = 1024 * 1024) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > maxBytes) {
      const err = new Error("请求内容过大。");
      err.status = 413;
      throw err;
    }
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString() || "{}");
}

// ── IMAP TLS 测试（加密连接，适配所有现代邮箱）───────────────────
function testIMAP(host, port, user, password) {
  return new Promise((resolve) => {
    let buf = "";
    let step = 0;
    let resolved = false;

    const done = (result) => {
      if (resolved) return;
      resolved = true;
      clearTimeout(timeout);
      try { socket && socket.end(); } catch (_) {}
      try { socket && socket.destroy(); } catch (_) {}
      resolve(result);
    };

    try {
      var socket = tls.connect({
        host, port,
        rejectUnauthorized: false,  // 某些邮件服务器用自签名证书
        servername: host,
      }, () => {
        // TLS 握手完成，等待服务器 IMAP greeting
        const authorized = socket.authorized ? "已验证" : "自签名证书";
      });
    } catch (e) {
      resolve({ ok: false, error: `TLS连接失败: ${e.message}` });
      return;
    }

    const timeout = setTimeout(() => {
      const status = step === 0 ? "TLS握手后无响应" : "登录超时";
      done({ ok: false, error: status });
    }, 20000);

    socket.on("secureConnect", () => {
      // TLS 已建立，保留状态供后续参考
    });

    socket.on("data", (data) => {
      buf += data.toString("utf-8");

      if (step === 0 && buf.includes("* OK")) {
        // 收到 IMAP greeting → 发送 LOGIN
        step = 1;
        socket.write(`a001 LOGIN "${user}" "${password}"\r\n`);
      } else if (step === 1) {
        if (buf.includes("a001 OK")) {
          // 登录成功
          socket.write("a002 LOGOUT\r\n");
          done({ ok: true });
        } else if (buf.includes("a001 NO") || buf.includes("a001 BAD")) {
          const lines = buf.split("\r\n");
          const errLine = lines.find(l => l.includes("a001 NO") || l.includes("a001 BAD")) || "";
          const errMsg = errLine.replace(/^a001 (NO|BAD)\s*/i, "").trim() || "认证失败（密码或授权码不正确）";
          done({ ok: false, error: errMsg });
        }
      }
    });

    socket.on("error", (e) => {
      let msg = e.message;
      // 常见错误中文化
      if (msg.includes("ENOTFOUND") || msg.includes("getaddrinfo")) msg = `无法解析服务器地址 ${host}`;
      else if (msg.includes("ETIMEDOUT") || msg.includes("timeout")) msg = "连接服务器超时，请检查网络/代理";
      else if (msg.includes("ECONNREFUSED")) msg = `服务器 ${host}:${port} 拒绝连接`;
      else if (msg.includes("CERT") || msg.includes("certificate") || msg.includes("UNABLE_TO_VERIFY")) msg = "TLS证书验证失败（已允许自签名，如仍失败请检查系统时间）";
      done({ ok: false, error: msg });
    });
  });
}

// ── 提供商特定建议 ──────────────────────────────────────
function getProviderAdvice(provider, error) {
  const err = (error || "").toLowerCase();
  const authFail = err.includes("authentication") || err.includes("invalid") || err.includes("密码") || err.includes("认证");

  if (authFail) {
    const tips = {
      gmail: "Gmail 需使用「应用专用密码」：先去 Google 账户开启两步验证，再到 myaccount.google.com/apppasswords 生成",
      qq: "QQ邮箱 需使用「授权码」：去 QQ邮箱网页版 → 设置 → 账户 → 开启 IMAP → 生成授权码（非 QQ 密码）",
      "163": "163邮箱 需使用「授权码」：去 163邮箱网页版 → 设置 → POP3/SMTP/IMAP → 开启 → 短信获取授权码",
      outlook: "Outlook 可能需「应用密码」：去 Microsoft 账户 → 安全 → 高级安全选项 → 创建应用密码",
      zoho: "Zoho 需「应用专用密码」：去 Zoho Mail → 设置 → 邮件账户 → IMAP 访问 → 生成"
    };
    return tips[provider] || "请确认使用的是应用专用密码/授权码，而非邮箱登录密码";
  }

  if (err.includes("timedout") || err.includes("超时") || err.includes("timeout")) {
    return "连接超时：请检查 (1) 代理设置是否阻断 IMAP 993 端口 (2) 防火墙是否放行 (3) 公司网络是否限制邮件协议";
  }

  if (err.includes("enotfound") || err.includes("无法解析")) {
    return "DNS 解析失败：请检查网络连接是否正常";
  }

  return null;
}

// ── 服务商端口映射 ──────────────────────────────────────────────
const IMAP_SERVERS = {
  gmail: { host: "imap.gmail.com", port: 993 },
  qq: { host: "imap.qq.com", port: 993 },
  "163": { host: "imap.163.com", port: 993 },
  outlook: { host: "outlook.office365.com", port: 993 },
  zoho: { host: "imap.zoho.com", port: 993 },
};

// ── HTTP Server ──────────────────────────────────────────────────
const server = http.createServer(async (req, res) => {
  if (req.method === "OPTIONS") { res.writeHead(204); res.end(); return; }

  try {
    validateOrigin(req);

    if (req.method === "GET" && req.url === "/load") {
      requireConfigToken(req);
      const data = safeAccountsConfig(readConfig());
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify(data));
    } else if (req.method === "GET" && req.url === "/health") {
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ ok: true, uptime: process.uptime() }));
    } else if (req.method === "GET" && req.url === "/gmail/oauth/status") {
      requireConfigToken(req);
      const status = await gmailOAuthStatus();
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ ok: true, ...status }));
    } else if (req.method === "POST" && req.url === "/gmail/oauth/start") {
      requireConfigToken(req);
      const redirectUri = gmailOAuthRedirectUri(req);
      const oauth2Client = loadGmailOAuthClient(redirectUri);
      const state = crypto.randomBytes(24).toString("base64url");
      oauthStates.set(state, { createdAt: Date.now(), redirectUri });
      const authUrl = oauth2Client.generateAuthUrl({
        access_type: "offline",
        scope: GMAIL_SCOPES,
        prompt: "consent",
        state,
      });
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ ok: true, authUrl, redirectUri }));
    } else if (req.method === "GET" && req.url.startsWith("/gmail/oauth/callback")) {
      const callbackUrl = new URL(req.url, `http://${req.headers.host || `localhost:${PORT}`}`);
      const code = callbackUrl.searchParams.get("code");
      const state = callbackUrl.searchParams.get("state");
      const stored = oauthStates.get(state);
      oauthStates.delete(state);

      if (!code || !stored || Date.now() - stored.createdAt > 10 * 60 * 1000) {
        res.writeHead(400, { "Content-Type": "text/html; charset=utf-8" });
        res.end("<h1>Gmail 授权失败</h1><p>授权码缺失或授权会话已过期。请回到配置中心重试。</p>");
        return;
      }

      const oauth2Client = loadGmailOAuthClient(stored.redirectUri);
      const { tokens } = await oauth2Client.getToken(code);
      if (!fs.existsSync(GMAIL_TOKEN_DIR)) fs.mkdirSync(GMAIL_TOKEN_DIR, { recursive: true });
      fs.writeFileSync(GMAIL_TOKEN_PATH, JSON.stringify(tokens, null, 2), { encoding: "utf-8", mode: 0o600 });
      try { fs.chmodSync(GMAIL_TOKEN_PATH, 0o600); } catch (_) {}

      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(`<!doctype html><html><head><meta charset="utf-8"><title>Gmail 授权成功</title>
<style>body{font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;background:#f6f7fb;color:#182033}.box{text-align:center;background:#fff;border:1px solid #e5e7eb;border-radius:14px;padding:32px 40px;box-shadow:0 12px 40px rgba(15,23,42,.08)}h1{font-size:22px;margin:0 0 8px;color:#1a73e8}p{margin:6px 0;color:#64748b}</style>
</head><body><div class="box"><h1>Gmail 授权成功</h1><p>高级 Gmail OAuth 连接器已就绪。</p><p>可以关闭这个页面，回到邮箱配置中心。</p></div></body></html>`);
    } else if (req.method === "POST" && req.url === "/save") {
      requireConfigToken(req);
      console.log("💾 收到保存请求...");
      const body = await parseJsonBody(req);
      const merged = mergeAccountsConfig(body, readConfig());
      writeConfig(merged);
      const count = (body.accounts && Array.isArray(body.accounts)) ? body.accounts.length : 0;
      console.log(`✅ 配置已保存: ${ACCOUNTS_PATH} (${count} 个账户)`);
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ ok: true, path: ACCOUNTS_PATH, accounts: count }));
    } else if (req.method === "POST" && req.url === "/test") {
      requireConfigToken(req);
      const body = await parseJsonBody(req);
      const existingAccount = body.id
        ? (readConfig().accounts || []).find((account) => account.id === body.id)
        : null;
      const provider = body.provider || existingAccount?.provider;
      const user = body.user || existingAccount?.user;
      const password = body.password || existingAccount?.password;

      if (!user || !password) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "缺少邮箱或密码" }));
        return;
      }

      // 检测 provider
      let prov = provider;
      if (!prov || !IMAP_SERVERS[prov]) {
        const domain = user.split("@")[1]?.toLowerCase() || "";
        if (domain.includes("gmail")) prov = "gmail";
        else if (domain.includes("qq.com")) prov = "qq";
        else if (domain.includes("163.com") || domain.includes("126.com") || domain.includes("yeah.net")) prov = "163";
        else if (domain.includes("outlook") || domain.includes("hotmail") || domain.includes("live.com")) prov = "outlook";
        else if (domain.includes("zoho")) prov = "zoho";
        else prov = "gmail";
      }

      const server = IMAP_SERVERS[prov];
      if (!server) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: `不支持的服务商: ${prov}` }));
        return;
      }

      console.log(`🔌 测试连接: ${user} → ${server.host}:${server.port}`);
      const result = await testIMAP(server.host, server.port, user, password);
      console.log(`  ${result.ok ? '✅ 成功' : '❌ 失败: ' + result.error}`);

      // 追加提供商特定建议
      if (!result.ok) {
        const advice = getProviderAdvice(prov, result.error);
        if (advice) result.advice = advice;
      }

      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify(result));
    } else if (req.method === "GET") {
      let html = fs.readFileSync(HTML_PATH, "utf-8");
      html = html.replace("</head>", `<script>window.EMAIL_CONFIG_TOKEN=${JSON.stringify(CONFIG_TOKEN)};</script>\n</head>`);
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(html);
    } else {
      res.writeHead(404);
      res.end("Not Found");
    }
  } catch (e) {
    console.error("❌ 错误:", e.message);
    res.writeHead(e.status || 500, { "Content-Type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ ok: false, error: e.message }));
  }
});

server.listen(PORT, "127.0.0.1", () => {
  console.log("");
  console.log("╔══════════════════════════════════════════╗");
  console.log("║  📧 Email MCP 账户管理中心               ║");
  console.log("║                                          ║");
  console.log(`║  http://localhost:${PORT}                ║`);
  console.log("║                                          ║");
  console.log("║  支持: 多账户 / 连接测试 / 启禁用 MCP    ║");
  console.log("║  所有数据仅存本机，密码不离开本地         ║");
  console.log("╚══════════════════════════════════════════╝");
  console.log("");
  console.log("按 Ctrl+C 停止服务器");
});
