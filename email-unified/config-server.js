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

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = 9027;
const ACCOUNTS_PATH = process.env.EMAIL_ACCOUNTS_PATH ||
  path.join(__dirname, "email-accounts.json");
const HTML_PATH = path.join(__dirname, "config-wizard.html");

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
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");

  if (req.method === "OPTIONS") { res.writeHead(204); res.end(); return; }

  try {
    if (req.method === "GET" && req.url === "/load") {
      let data = { accounts: [] };
      if (fs.existsSync(ACCOUNTS_PATH)) {
        data = JSON.parse(fs.readFileSync(ACCOUNTS_PATH, "utf-8"));
      }
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify(data));
    } else if (req.method === "GET" && req.url === "/health") {
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ ok: true, uptime: process.uptime() }));
    } else if (req.method === "POST" && req.url === "/save") {
      console.log("💾 收到保存请求...");
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks).toString());
      const dir = path.dirname(ACCOUNTS_PATH);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(ACCOUNTS_PATH, JSON.stringify(body, null, 2), "utf-8");
      const count = (body.accounts && Array.isArray(body.accounts)) ? body.accounts.length : 0;
      console.log(`✅ 配置已保存: ${ACCOUNTS_PATH} (${count} 个账户)`);
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ ok: true, path: ACCOUNTS_PATH, accounts: count }));
    } else if (req.method === "POST" && req.url === "/test") {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks).toString());
      const { provider, user, password } = body;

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
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(html);
    } else {
      res.writeHead(404);
      res.end("Not Found");
    }
  } catch (e) {
    console.error("❌ 错误:", e.message);
    res.writeHead(500, { "Content-Type": "application/json; charset=utf-8" });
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
