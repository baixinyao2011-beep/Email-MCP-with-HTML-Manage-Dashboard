import { google, authenticate } from "./google-shim.js";
import http from "http";
import fs from "fs";
import path from "path";
import os from "os";
import { fileURLToPath } from "url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const SCOPES = [
  "https://www.googleapis.com/auth/gmail.readonly",
  "https://www.googleapis.com/auth/gmail.labels",
];

const TOKEN_DIR = path.join(os.homedir(), ".workbuddy", "gmail");
const TOKEN_PATH = path.join(TOKEN_DIR, "token.json");
const CREDENTIALS_CANDIDATES = [
  process.env.GOOGLE_CREDENTIALS_PATH,
  path.join(os.homedir(), ".email-mcp", "gmail", "credentials.json"),
  path.join(__dirname, "credentials.json"),
].filter(Boolean);
const CREDENTIALS_PATH = CREDENTIALS_CANDIDATES.find((candidate) => fs.existsSync(candidate));

const PORT = 43217;
const REDIRECT_URI = `http://localhost:${PORT}`;

console.log("🔐 Gmail 通用连接器 — OAuth 授权\n");

// ---- 1. Check credentials --------------------------------------------------
if (!CREDENTIALS_PATH) {
  console.log("❌ 未找到 credentials.json");
  console.log("   查找路径:");
  CREDENTIALS_CANDIDATES.forEach((candidate) => console.log(`   - ${candidate}`));
  console.log("\n获取步骤:");
  console.log("1. https://console.cloud.google.com/apis/credentials");
  console.log("2. 创建项目 → 启用 Gmail API");
  console.log("3. 创建凭据 → OAuth 客户端 ID → 桌面应用");
  console.log("4. 下载 JSON → 重命名为 credentials.json");
  console.log("5. 放到以下任一位置:");
  console.log(`   - ${__dirname}`);
  console.log("   - 或设置 GOOGLE_CREDENTIALS_PATH 环境变量");
  console.log("\n⚠️ 在 OAuth 同意屏幕中，需添加测试用户（你的 Gmail 地址）");
  process.exit(1);
}

const credentials = JSON.parse(fs.readFileSync(CREDENTIALS_PATH, "utf-8"));
const { client_id, client_secret } = credentials.installed || credentials.web;

const oauth2Client = new google.auth.OAuth2(
  client_id,
  client_secret,
  REDIRECT_URI
);

console.log("✅ credentials.json 已加载");

// ---- 2. Start local server to catch the callback ----------------------------
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, REDIRECT_URI);

  if (url.pathname === "/") {
    const code = url.searchParams.get("code");
    if (!code) {
      res.writeHead(400, { "Content-Type": "text/html; charset=utf-8" });
      res.end("<h1>授权失败</h1><p>未收到授权码。请重试。</p>");
      server.close();
      return;
    }

    try {
      const { tokens } = await oauth2Client.getToken(code);
      oauth2Client.setCredentials(tokens);

if (!fs.existsSync(TOKEN_DIR)) fs.mkdirSync(TOKEN_DIR, { recursive: true });
      fs.writeFileSync(TOKEN_PATH, JSON.stringify(tokens, null, 2), { encoding: "utf-8", mode: 0o600 });
      try { fs.chmodSync(TOKEN_PATH, 0o600); } catch (_) {}

      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(`<!DOCTYPE html>
<html><head><meta charset="utf-8"><title>授权成功</title>
<style>body{font-family:sans-serif;display:flex;align-items:center;justify-content:center;height:100vh;margin:0;background:#f5f5f5}h1{color:#1a73e8}</style>
</head><body><div style="text-align:center">
<h1>✅ 授权成功！</h1>
<p>Gmail 连接器已就绪，可以关闭此页面。</p>
<p style="color:#666">Token 已保存至: ${TOKEN_PATH}</p>
</div></body></html>`);

      console.log(`\n✅ 授权成功！Token 已保存至: ${TOKEN_PATH}`);
      console.log("现在可以在 WorkBuddy 中启用 Gmail 连接器了。");

      server.close();
    } catch (err) {
      console.error("❌ Token 交换失败:", err.message);
      res.writeHead(500, { "Content-Type": "text/html; charset=utf-8" });
      res.end("<h1>授权失败</h1><p>请关闭此页面并重试。</p>");
      server.close();
    }
  } else {
    res.writeHead(404);
    res.end();
  }
});

server.listen(PORT, () => {
  const authUrl = oauth2Client.generateAuthUrl({
    access_type: "offline",
    scope: SCOPES,
    prompt: "consent",
  });

  console.log(`\n📋 请在浏览器中打开以下链接完成授权:\n`);
  console.log(authUrl);
  console.log(`\n（如果浏览器没有自动打开，请手动复制上面的链接）\n`);
  console.log(`⏳ 等待授权回调... (本地服务运行在 ${REDIRECT_URI})\n`);

  // Try to open browser automatically
  import("child_process").then((cp) => {
    const cmd =
      process.platform === "win32"
        ? `start "" "${authUrl}"`
        : process.platform === "darwin"
        ? `open "${authUrl}"`
        : `xdg-open "${authUrl}"`;
    cp.exec(cmd, () => {});
  });
});
