import { google } from "./google-shim.js";
import fs from "fs";
import path from "path";
import os from "os";
import { fileURLToPath } from "url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// ---------------------------------------------------------------------------
// Paths — token is per-user, credentials can be anywhere
// ---------------------------------------------------------------------------
const TOKEN_DIR = path.join(os.homedir(), ".workbuddy", "gmail");
const TOKEN_PATH = path.join(TOKEN_DIR, "token.json");
const CREDENTIALS_CANDIDATES = [
  process.env.GOOGLE_CREDENTIALS_PATH,
  path.join(os.homedir(), ".email-mcp", "gmail", "credentials.json"),
  path.join(__dirname, "credentials.json"),
].filter(Boolean);

function findCredentialsPath() {
  return CREDENTIALS_CANDIDATES.find((candidate) => fs.existsSync(candidate));
}

/**
 * Get an authorized Gmail client from a saved per-user token.
 */
export async function getGmailClient() {
  const credentialsPath = findCredentialsPath();
  if (!credentialsPath) {
    throw new Error(
      `未找到 Google OAuth 凭据文件。\n` +
      `请按以下步骤获取:\n` +
      `1. 前往 https://console.cloud.google.com/apis/credentials\n` +
      `2. 创建 OAuth 2.0 客户端 ID（桌面应用类型）\n` +
      `3. 下载 JSON，保存为 credentials.json\n` +
      `4. 放到以下任一位置:\n` +
      `   - ${path.join(os.homedir(), ".email-mcp", "gmail", "credentials.json")}\n` +
      `   - ${path.join(__dirname, "credentials.json")}\n` +
      `   - 或设置环境变量 GOOGLE_CREDENTIALS_PATH 指向该文件\n` +
      `5. 运行: node setup-auth.js 完成授权`
    );
  }

  if (!fs.existsSync(TOKEN_PATH)) {
    throw new Error(
      `尚未授权 Gmail。请运行: node setup-auth.js\n` +
      `（确保 credentials.json 已就位）`
    );
  }

  const credentials = JSON.parse(fs.readFileSync(credentialsPath, "utf-8"));
  const { client_id, client_secret } = credentials.installed || credentials.web;
  const token = JSON.parse(fs.readFileSync(TOKEN_PATH, "utf-8"));

  const oauth2Client = new google.auth.OAuth2(
    client_id,
    client_secret,
    "http://localhost:43217"
  );

  oauth2Client.setCredentials(token);

  // Auto-refresh on token expiry, persist back
  oauth2Client.on("tokens", (tokens) => {
    if (tokens.refresh_token) token.refresh_token = tokens.refresh_token;
    if (tokens.access_token) {
      token.access_token = tokens.access_token;
      token.expiry_date = tokens.expiry_date;
    }
    if (!fs.existsSync(TOKEN_DIR)) fs.mkdirSync(TOKEN_DIR, { recursive: true });
    fs.writeFileSync(TOKEN_PATH, JSON.stringify(token, null, 2));
  });

  return google.gmail({ version: "v1", auth: oauth2Client });
}
