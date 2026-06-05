// email-platform/server.js — 局域网团队邮箱管理平台
// 端口 9028 | 仅内网使用 | HTTP 明文
import http from "http";
import fs from "fs";
import path from "path";
import crypto from "crypto";
import os from "os";
import tls from "tls";
import https from "https";
import { fileURLToPath } from "url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = 9028;
const HOST = process.env.EMAIL_PLATFORM_HOST || "127.0.0.1";
const DATA_DIR = path.join(__dirname, "data");
const USERS_PATH = path.join(DATA_DIR, "users.json");
const ACCOUNTS_DIR = path.join(DATA_DIR, "accounts");
const AUDIT_PATH = path.join(DATA_DIR, "audit.log");
const WORKBUDDY_MEMORY = path.join(os.homedir(), ".workbuddy", "MEMORY.md");
const KEY_PATH = path.join(DATA_DIR, ".platform-key");
const JWT_SECRET_PATH = path.join(DATA_DIR, ".jwt-secret");
const LEGACY_ENCRYPTION_KEY = crypto.createHash("sha256").update("email-platform-lan-key-2026").digest();
const LEGACY_JWT_SECRET = crypto.createHash("sha256").update("email-platform-jwt-secret-2026").digest("hex");

// AES 加密密钥（环境变量优先；否则首次启动生成本机随机密钥）
const ENCRYPTION_KEY = loadOrCreateSecret(KEY_PATH, process.env.EMAIL_PLATFORM_KEY, 32);
const IV_LENGTH = 16;

// JWT 密钥（环境变量优先；否则首次启动生成本机随机密钥）
const JWT_SECRET = loadOrCreateSecret(JWT_SECRET_PATH, process.env.JWT_SECRET, 32).toString("hex");
const JWT_EXPIRY = 24 * 60 * 60 * 1000; // 24 小时

// ── 确保数据目录存在 ──────────────────────────────────
[DATA_DIR, ACCOUNTS_DIR].forEach(d => {
  if (!fs.existsSync(d)) fs.mkdirSync(d, { recursive: true });
});

function loadOrCreateSecret(filePath, envValue, length) {
  if (envValue) {
    return envValue.length === length
      ? Buffer.from(envValue)
      : crypto.createHash("sha256").update(envValue).digest();
  }
  const dir = path.dirname(filePath);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  try {
    const existing = Buffer.from(fs.readFileSync(filePath, "utf-8").trim(), "base64");
    if (existing.length === length) return existing;
  } catch {}
  const secret = crypto.randomBytes(length);
  fs.writeFileSync(filePath, secret.toString("base64"), { encoding: "utf-8", mode: 0o600 });
  try { fs.chmodSync(filePath, 0o600); } catch {}
  return secret;
}

// ── 初始化默认管理员 ──────────────────────────────────
if (!fs.existsSync(USERS_PATH)) {
  const initialPassword = process.env.EMAIL_PLATFORM_INITIAL_PASSWORD || crypto.randomBytes(12).toString("base64url");
  const defaultAdmin = {
    id: "admin-001",
    username: "shake",
    password: hashPassword(initialPassword),
    role: "admin",
    displayName: "Shake",
    createdAt: new Date().toISOString(),
    enabled: true
  };
  fs.writeFileSync(USERS_PATH, JSON.stringify([defaultAdmin], null, 2), "utf-8");
  console.log(`👤 初始管理员已创建: shake / ${initialPassword}`);
  console.log("   请首次登录后立即修改密码。也可以通过 EMAIL_PLATFORM_INITIAL_PASSWORD 指定初始密码。");
}

// ── 工具函数 ──────────────────────────────────────────
function hashPassword(pw, salt = crypto.randomBytes(16).toString("base64")) {
  const hash = crypto.scryptSync(String(pw), salt, 64).toString("base64");
  return `scrypt$${salt}$${hash}`;
}

function verifyPassword(password, stored) {
  const text = String(stored || "");
  const [scheme, salt, hash] = text.split("$");
  if (scheme === "scrypt" && salt && hash) {
    const candidate = crypto.scryptSync(String(password), salt, 64);
    const expected = Buffer.from(hash, "base64");
    return candidate.length === expected.length && crypto.timingSafeEqual(candidate, expected);
  }

  const legacyCurrent = crypto.createHash("sha256").update(password + JWT_SECRET).digest("hex");
  const legacyOriginal = crypto.createHash("sha256").update(password + LEGACY_JWT_SECRET).digest("hex");
  return text === legacyCurrent || text === legacyOriginal;
}

function rotateLegacyDefaultAdminIfNeeded() {
  if (!fs.existsSync(USERS_PATH)) return;
  const users = loadUsers();
  const admin = users.find((user) => user.id === "admin-001" && user.username === "shake");
  if (!admin || !verifyPassword("admin123", admin.password)) return;

  const replacement = crypto.randomBytes(12).toString("base64url");
  admin.password = hashPassword(replacement);
  saveUsers(users);
  console.log(`🔐 已自动轮换旧默认管理员密码: shake / ${replacement}`);
  console.log("   检测到旧默认密码 admin123，已替换为上面的随机密码。");
}

function encrypt(text) {
  const iv = crypto.randomBytes(IV_LENGTH);
  const cipher = crypto.createCipheriv("aes-256-gcm", ENCRYPTION_KEY, iv);
  let encrypted = cipher.update(text, "utf8", "hex");
  encrypted += cipher.final("hex");
  const authTag = cipher.getAuthTag();
  return iv.toString("hex") + ":" + authTag.toString("hex") + ":" + encrypted;
}

function decrypt(encryptedText) {
  for (const key of [ENCRYPTION_KEY, LEGACY_ENCRYPTION_KEY]) {
    try {
      const parts = encryptedText.split(":");
      const iv = Buffer.from(parts[0], "hex");
      const authTag = Buffer.from(parts[1], "hex");
      const encrypted = parts[2];
      const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv);
      decipher.setAuthTag(authTag);
      let decrypted = decipher.update(encrypted, "hex", "utf8");
      decrypted += decipher.final("utf8");
      return decrypted;
    } catch (e) {
      // Try next key.
    }
  }
  return null;
}

function loadUsers() {
  try { return JSON.parse(fs.readFileSync(USERS_PATH, "utf-8")); }
  catch { return []; }
}

function saveUsers(users) {
  fs.writeFileSync(USERS_PATH, JSON.stringify(users, null, 2), "utf-8");
}

rotateLegacyDefaultAdminIfNeeded();

function loadAccounts(username) {
  const file = path.join(ACCOUNTS_DIR, username + ".json");
  try { return JSON.parse(fs.readFileSync(file, "utf-8")); }
  catch { return []; }
}

function saveAccounts(username, accounts) {
  const file = path.join(ACCOUNTS_DIR, username + ".json");
  // 加密密码再存
  const safe = accounts.map(a => ({
    ...a,
    password: a.password && !a.password.includes(":") ? encrypt(a.password) : a.password
  }));
  fs.writeFileSync(file, JSON.stringify(safe, null, 2), "utf-8");
}

function getDecryptedAccounts(username) {
  const accounts = loadAccounts(username);
  return accounts.map(a => ({
    ...a,
    password: a.password ? (decrypt(a.password) || a.password) : a.password,
    // 返回时脱敏：只显示前 3 位 + ***
    passwordMasked: a.password ? maskPassword(a) : null
  }));
}

function publicAccount(account) {
  const { password, ...safe } = account;
  return {
    ...safe,
    hasPassword: Boolean(password || account.passwordMasked)
  };
}

function maskPassword(account) {
  const dec = account.password ? (decrypt(account.password) || account.password) : "";
  if (dec.length <= 4) return "****";
  return dec.substring(0, Math.min(3, dec.length)) + "****";
}

// ── JWT ───────────────────────────────────────────────
function createToken(user) {
  const payload = {
    sub: user.id,
    username: user.username,
    role: user.role,
    displayName: user.displayName,
    exp: Date.now() + JWT_EXPIRY
  };
  const b64 = Buffer.from(JSON.stringify(payload)).toString("base64");
  const sig = crypto.createHmac("sha256", JWT_SECRET).update(b64).digest("hex");
  return b64 + "." + sig;
}

function verifyToken(token) {
  try {
    const [b64, sig] = token.split(".");
    const expected = crypto.createHmac("sha256", JWT_SECRET).update(b64).digest("hex");
    if (sig !== expected) return null;
    const payload = JSON.parse(Buffer.from(b64, "base64").toString());
    if (payload.exp < Date.now()) return null;
    return payload;
  } catch { return null; }
}

// ── 审计日志 ──────────────────────────────────────────
function audit(action, username, detail) {
  const entry = `[${new Date().toISOString()}] ${username} | ${action} | ${detail}\n`;
  fs.appendFileSync(AUDIT_PATH, entry, "utf-8");
}

const CONFIG_PATH = path.join(DATA_DIR, "config.json");

function loadConfig() {
  if (!fs.existsSync(CONFIG_PATH)) return { pushKey: "" };
  try { return JSON.parse(fs.readFileSync(CONFIG_PATH, "utf-8")); }
  catch { return { pushKey: "" }; }
}

function saveConfig(config) {
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(config, null, 2), "utf-8");
}

// ── Server酱 微信推送 ─────────────────────────────────
function sendWeChatPush(title, content) {
  const config = loadConfig();
  if (!config.pushKey) return Promise.resolve({ ok: false, error: "未配置推送密钥（SendKey）" });

  return new Promise((resolve) => {
    const postData = `title=${encodeURIComponent(title)}&desp=${encodeURIComponent(content)}`;
    const req = https.request({
      hostname: "sctapi.ftqq.com",
      path: `/${config.pushKey}.send`,
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        "Content-Length": Buffer.byteLength(postData)
      },
      timeout: 15000
    }, (res) => {
      let body = "";
      res.on("data", chunk => body += chunk);
      res.on("end", () => {
        try {
          const json = JSON.parse(body);
          resolve({ ok: json.code === 0, data: json });
        } catch {
          resolve({ ok: false, error: "Server酱响应异常: " + body.substring(0, 200) });
        }
      });
    });
    req.on("error", (e) => resolve({ ok: false, error: "推送请求失败: " + e.message }));
    req.on("timeout", () => { req.destroy(); resolve({ ok: false, error: "推送超时" }); });
    req.write(postData);
    req.end();
  });
}

// ── 邮箱测试（复用 email-unified 的逻辑）───────────────

const IMAP_SERVERS = {
  gmail:    { host: "imap.gmail.com",    port: 993 },
  qq:       { host: "imap.qq.com",       port: 993 },
  "163":    { host: "imap.163.com",      port: 993 },
  outlook:  { host: "outlook.office365.com", port: 993 },
  zoho:     { host: "imappro.zoho.com",   port: 993 }
};

function testIMAP(host, port, user, password) {
  console.log(`[testIMAP] 开始连接 ${host}:${port} ...`);
  return new Promise((resolve) => {
    let resolved = false;
    let stage = "greeting"; // greeting → login → done

    const timeout = setTimeout(() => {
      if (!resolved) {
        resolved = true;
        console.log(`[testIMAP] ${host} 超时 (20s) stage=${stage}`);
        try { socket && socket.end(); } catch (_) {}
        try { socket && socket.destroy(); } catch (_) {}
        resolve({ ok: false, error: "连接服务器超时（20 秒），请检查网络/代理" });
      }
    }, 20000);

    const done = (result) => {
      if (resolved) return;
      resolved = true;
      console.log(`[testIMAP] ${host} 结果: ${result.ok ? "成功" : result.error}`);
      clearTimeout(timeout);
      try { socket && socket.end(); } catch (_) {}
      try { socket && socket.destroy(); } catch (_) {}
      resolve(result);
    };

    try {
      var socket = tls.connect({
        host, port, rejectUnauthorized: false,
        servername: host
      });

      socket.on("secureConnect", () => {
        console.log(`[testIMAP] ${host} TLS 握手完成`);
      });

      let buffer = "";
      socket.on("data", (data) => {
        if (resolved) return;
        buffer += data.toString();

        // 按 \r\n 分割，最后一段可能是不完整的行，留在 buffer 里
        const lines = buffer.split("\r\n");
        buffer = lines.pop() || "";

        for (const line of lines) {
          if (!line.trim() || resolved) continue;
          console.log(`[testIMAP] ${host} [${stage}] ${line.substring(0, 100)}`);

          if (stage === "greeting") {
            if (line.startsWith("* OK") || line.startsWith("* PREAUTH")) {
              stage = "login";
              console.log(`[testIMAP] ${host} → 发送 LOGIN`);
              socket.write(`A1 LOGIN "${user}" "${password}"\r\n`);
            }
          } else if (stage === "login") {
            if (line.startsWith("A1 OK")) {
              stage = "done";
              socket.write("A2 LOGOUT\r\n");
              done({ ok: true });
            } else if (line.startsWith("A1 NO") || line.startsWith("A1 BAD")) {
              // 提取错误信息
              const errDetail = line.replace(/^A1 (NO|BAD)\s*/i, "").trim();
              done({ ok: false, error: `登录失败：${errDetail || "用户名或密码错误，请确认使用的是授权码/应用专用密码"}` });
            }
          }
        }
      });

      socket.on("error", (e) => {
        let msg = e.message;
        if (msg.includes("ENOTFOUND")) msg = "无法解析服务器地址 " + host;
        else if (msg.includes("ETIMEDOUT")) msg = "连接超时，请检查网络/代理";
        else if (msg.includes("ECONNREFUSED")) msg = host + ":" + port + " 拒绝连接";
        else if (msg.includes("CERT")) msg = "TLS 证书验证失败";
        done({ ok: false, error: msg });
      });

      socket.on("end", () => {
        if (!resolved) done({ ok: false, error: "服务器主动断开连接" });
      });

    } catch (e) {
      done({ ok: false, error: "创建 TLS 连接失败: " + e.message });
    }
  });
}

function detectProvider(user) {
  const domain = (user || "").split("@")[1]?.toLowerCase() || "";
  if (domain.includes("gmail")) return "gmail";
  if (domain.includes("qq.com")) return "qq";
  if (domain.includes("163.com") || domain.includes("126.com") || domain.includes("yeah.net")) return "163";
  if (domain.includes("outlook") || domain.includes("hotmail") || domain.includes("live.com")) return "outlook";
  if (domain.includes("zoho")) return "zoho";
  return "gmail";
}

function getProviderAdvice(provider, error) {
  const err = (error || "").toLowerCase();
  if (err.includes("authentication") || err.includes("invalid") || err.includes("密码") || err.includes("认证")) {
    const tips = {
      gmail: "Gmail 需使用「应用专用密码」",
      qq: "QQ邮箱 需使用「授权码」（非 QQ 密码）",
      "163": "163邮箱 需使用「授权码」",
      outlook: "Outlook 可能需要「应用密码」",
      zoho: "Zoho 请确认已开启 IMAP 访问（设置 → 邮件 → IMAP 访问）"
    };
    return tips[provider] || "请确认使用的是应用专用密码/授权码";
  }
  return null;
}

// ── IMAP 收件箱抓取（今日邮件摘要）────────────────────

// RFC 2047 解码: =?charset?encoding?encoded_text?=
function decodeRFC2047(text) {
  if (!text) return "";
  return text.replace(/=\?([^?]+)\?([BbQq])\?([^?]*)\?=/g, (match, charset, encoding, encodedText) => {
    try {
      let bytes;
      if (encoding.toUpperCase() === "B") {
        bytes = Buffer.from(encodedText, "base64");
      } else { // Q (quoted-printable)
        bytes = Buffer.from(encodedText.replace(/_/g, " ").replace(/=([0-9A-Fa-f]{2})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16))), "utf-8");
      }
      // Try to decode with the specified charset
      const decoder = new TextDecoder(charset.toLowerCase());
      return decoder.decode(bytes);
    } catch {
      return encodedText;
    }
  });
}

function fetchIMAPInbox(host, port, user, password) {
  console.log(`[fetchInbox] 开始连接 ${host}:${port} ...`);
  return new Promise((resolve) => {
    let resolved = false;
    let stage = "greeting"; // greeting → login → select → search → fetch → done
    let buffer = "";
    let searchResults = [];
    let emails = [];
    let idsToFetch = [];
    let currentEmail = null;
    let collectingHeader = false;
    let headerBuffer = "";
    let headerSize = 0;
    let tagCounter = 1;

    const timeout = setTimeout(() => {
      if (!resolved) {
        resolved = true;
        console.log(`[fetchInbox] ${host} 超时 (60s) stage=${stage}`);
        try { socket && socket.end(); } catch (_) {}
        try { socket && socket.destroy(); } catch (_) {}
        resolve({ ok: false, error: "获取邮件超时（60 秒）", emails: [] });
      }
    }, 60000);

    const done = (result) => {
      if (resolved) return;
      resolved = true;
      console.log(`[fetchInbox] ${host} 完成: ${result.emails ? result.emails.length : 0} 封邮件`);
      clearTimeout(timeout);
      try { socket && socket.write(`A${tagCounter} LOGOUT\r\n`); } catch (_) {}
      try { socket && socket.end(); } catch (_) {}
      try { socket && socket.destroy(); } catch (_) {}
      resolve(result);
    };

    function sendCmd(cmd) {
      const tag = `A${tagCounter++}`;
      socket.write(`${tag} ${cmd}\r\n`);
      return tag;
    }

    function parseEmailHeaders(raw) {
      const email = { subject: "(无主题)", from: "(未知)", date: "" };
      const lines = raw.split(/\r?\n/);
      let currentKey = "";
      for (const line of lines) {
        if (line.startsWith(" ") || line.startsWith("\t")) {
          if (currentKey) email[currentKey] += " " + line.trim();
        } else {
          const m = line.match(/^([^:]+):\s*(.*)/);
          if (m) {
            currentKey = m[1].toLowerCase();
            if (currentKey === "subject" || currentKey === "from" || currentKey === "date") {
              email[currentKey] = m[2].trim();
            }
          }
        }
      }
      // RFC 2047 解码
      email.subject = decodeRFC2047(email.subject);
      email.from = decodeRFC2047(email.from);
      return email;
    }

    try {
      var socket = tls.connect({
        host, port, rejectUnauthorized: false, servername: host
      });

      socket.on("secureConnect", () => {
        console.log(`[fetchInbox] ${host} TLS 握手完成`);
      });

      socket.on("data", (data) => {
        if (resolved) return;

        if (collectingHeader) {
          const chunk = data.toString();
          headerBuffer += chunk;
          // Check if we have collected enough
          if (headerBuffer.length >= headerSize) {
            // We have the header, parse it
            currentEmail = parseEmailHeaders(headerBuffer.substring(0, headerSize));
            // The rest goes back to normal buffer
            buffer += headerBuffer.substring(headerSize);
            headerBuffer = "";
            headerSize = 0;
            collectingHeader = false;
          } else {
            return; // Keep collecting
          }
        } else {
          buffer += data.toString();
        }

        // Process lines — wrapped in while(true) so we can re-enter
        // after completing a literal collection within the same data event
        while (true) {
          const lines = buffer.split("\r\n");
          if (lines.length <= 1) break; // no complete line yet
          buffer = lines.pop() || "";

          for (const line of lines) {
            if (!line.trim() || resolved) continue;
            console.log(`[fetchInbox] ${host} [${stage}] ${line.substring(0, 120)}`);

            if (stage === "greeting") {
              if (line.startsWith("* OK") || line.startsWith("* PREAUTH")) {
                stage = "login";
                sendCmd(`LOGIN "${user}" "${password}"`);
              }
            } else if (stage === "login") {
              if (line.match(/A\d+ OK\b/)) {
                stage = "select";
                sendCmd("SELECT INBOX");
              } else if (line.match(/A\d+ (NO|BAD)/)) {
                const errDetail = line.replace(/A\d+ (NO|BAD)\s*/i, "").trim();
                done({ ok: false, error: `登录失败: ${errDetail}`, emails: [] });
                return;
              }
            } else if (stage === "select") {
              if (line.match(/A\d+ OK\b/)) {
                stage = "search";
                const today = new Date();
                const dd = String(today.getDate()).padStart(2, "0");
                const months = ["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"];
                const mon = months[today.getMonth()];
                const yyyy = today.getFullYear();
                const sinceDate = `${dd}-${mon}-${yyyy}`;
                console.log(`[fetchInbox] ${host} 搜索日期: ${sinceDate}`);
                sendCmd(`SEARCH SINCE ${sinceDate}`);
              } else if (line.match(/A\d+ (NO|BAD)/)) {
                const errDetail = line.replace(/A\d+ (NO|BAD)\s*/i, "").trim();
                done({ ok: false, error: `选择收件箱失败: ${errDetail}`, emails: [] });
              }
            } else if (stage === "search") {
              const searchMatch = line.match(/^\* SEARCH\s+(.*)/i);
              if (searchMatch) {
                const ids = searchMatch[1].trim().split(/\s+/).filter(Boolean);
                searchResults = ids;
                console.log(`[fetchInbox] ${host} 找到 ${ids.length} 封今日邮件, IDs: ${ids.slice(0, 5).join(",")}${ids.length > 5 ? "..." : ""}`);
              }
              if (line.match(/A\d+ OK\b/)) {
                if (searchResults.length === 0) {
                  done({ ok: true, emails: [], count: 0 });
                  return;
                }
                // Limit to last 50 emails
                idsToFetch = searchResults.slice(-50);
                stage = "fetch";
                console.log(`[fetchInbox] ${host} 抓取 ${idsToFetch.length} 封邮件头部...`);
                // Fetch first one
                sendCmd(`FETCH ${idsToFetch[0]} (FLAGS INTERNALDATE BODY.PEEK[HEADER.FIELDS (SUBJECT FROM DATE)])`);
              } else if (line.match(/A\d+ (NO|BAD)/)) {
                const errDetail = line.replace(/A\d+ (NO|BAD)\s*/i, "").trim();
                done({ ok: false, error: `搜索邮件失败: ${errDetail}`, emails: [] });
              }
            } else if (stage === "fetch") {
              // IMAP literal: * NNN FETCH (... BODY[HEADER] {size}\r\n<raw>
              // Gmail may send FETCH response + literal body in ONE TCP packet,
              // causing split("\r\n") to break the raw literal bytes into spurious lines.
              // Fix: when we see a literal size indicator, collect ALL remaining data
              // in this event as raw bytes (rejoined), then re-enter the while loop
              // to process any overflow (e.g. "A4 OK Success").
              const literalMatch = line.match(/\{(\d+)\}$/);
              if (literalMatch && !collectingHeader) {
                headerSize = parseInt(literalMatch[1]);
                collectingHeader = true;
                headerBuffer = "";
                // Gather any raw data after the literal indicator that's still in this event
                const remainingLines = lines.slice(lines.indexOf(line) + 1);
                headerBuffer = remainingLines.join("\r\n") + (buffer ? "\r\n" : "") + buffer;
                buffer = "";
                if (headerBuffer.length >= headerSize) {
                  // Complete literal already in this event — parse it now
                  currentEmail = parseEmailHeaders(headerBuffer.substring(0, headerSize));
                  buffer = headerBuffer.substring(headerSize); // overflow (A4 OK etc.)
                  headerBuffer = "";
                  headerSize = 0;
                  collectingHeader = false;
                  break; // exit for, re-enter while to process overflow
                }
                // Partial literal — need more data from next event(s)
                return;
              }

              const fetchMatch = line.match(/^\* (\d+) FETCH/i);
              if (fetchMatch && currentEmail) {
                emails.push(currentEmail);
                currentEmail = null;
              }

              if (line.match(/A\d+ OK\b/) || line.match(/A\d+ BAD/) || line.match(/A\d+ NO/)) {
                // This batch FETCH is done
                if (currentEmail) { emails.push(currentEmail); currentEmail = null; }
                const nextIdx = emails.length;
                if (nextIdx < idsToFetch.length) {
                  sendCmd(`FETCH ${idsToFetch[nextIdx]} (FLAGS INTERNALDATE BODY.PEEK[HEADER.FIELDS (SUBJECT FROM DATE)])`);
                } else {
                  done({ ok: true, emails, count: searchResults.length });
                }
              }
            }
          }
        }
      });

      socket.on("error", (e) => {
        let msg = e.message;
        if (msg.includes("ENOTFOUND")) msg = "无法解析服务器地址";
        else if (msg.includes("ETIMEDOUT")) msg = "连接超时";
        else if (msg.includes("ECONNREFUSED")) msg = "连接被拒绝";
        done({ ok: false, error: msg, emails: [] });
      });

      socket.on("end", () => {
        if (!resolved) done({ ok: false, error: "服务器断开连接", emails: [] });
      });

    } catch (e) {
      done({ ok: false, error: "创建连接失败: " + e.message, emails: [] });
    }
  });
}

// ── 解析请求 body ─────────────────────────────────────
function parseBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on("data", c => chunks.push(c));
    req.on("end", () => {
      try { resolve(JSON.parse(Buffer.concat(chunks).toString())); }
      catch { resolve(null); }
    });
  });
}

// ── 鉴权中间件 ─────────────────────────────────────────
function auth(req) {
  // 优先从 Authorization header 取 token
  const authHeader = req.headers.authorization || "";
  const bearerMatch = authHeader.match(/^Bearer\s+(.+)$/i);
  if (bearerMatch) return verifyToken(bearerMatch[1]);

  // 其次从 Cookie 取
  const cookie = req.headers.cookie || "";
  const cookieMatch = cookie.match(/token=([^;]+)/);
  if (cookieMatch) return verifyToken(cookieMatch[1]);

  return null;
}

// ── 静态文件服务 ──────────────────────────────────────
const MIME = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".svg": "image/svg+xml"
};

function serveStatic(req, res) {
  let filePath = req.url === "/" ? "/login.html" : req.url;
  // 截断 query string
  filePath = filePath.split("?")[0];
  const fullPath = path.join(__dirname, filePath);
  const ext = path.extname(fullPath);

  if (!MIME[ext]) return false;

  try {
    const content = fs.readFileSync(fullPath);
    res.writeHead(200, {
      "Content-Type": MIME[ext],
      "Cache-Control": "no-store, no-cache, must-revalidate",
      "Pragma": "no-cache"
    });
    res.end(content);
    return true;
  } catch {
    return false;
  }
}

// ── API 路由 ───────────────────────────────────────────
async function handleAPI(req, res, url, method) {
  // ── POST /api/login ──
  if (url === "/api/login" && method === "POST") {
    const body = await parseBody(req);
    if (!body || !body.username || !body.password) {
      res.writeHead(400, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ ok: false, error: "缺少用户名或密码" }));
    }
    const users = loadUsers();
    const user = users.find(u => u.username === body.username && u.enabled);
    if (!user || !verifyPassword(body.password, user.password)) {
      res.writeHead(401, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ ok: false, error: "用户名或密码错误" }));
    }
    const token = createToken(user);
    audit("LOGIN", user.username, "登录成功");

    // Set-Cookie
    const cookie = `token=${token}; Path=/; HttpOnly; Max-Age=${JWT_EXPIRY/1000}; SameSite=Strict`;
    res.writeHead(200, {
      "Content-Type": "application/json",
      "Set-Cookie": cookie
    });
    return res.end(JSON.stringify({
      ok: true,
      user: { id: user.id, username: user.username, role: user.role, displayName: user.displayName }
    }));
  }

  // ── GET /api/me ──
  if (url === "/api/me" && method === "GET") {
    const session = auth(req);
    if (!session) {
      res.writeHead(401, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ ok: false, error: "未登录" }));
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    return res.end(JSON.stringify({ ok: true, user: session }));
  }

  // ── GET /api/accounts ──
  if (url === "/api/accounts" && method === "GET") {
    const session = auth(req);
    if (!session) {
      res.writeHead(401, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ ok: false, error: "未登录" }));
    }

    if (session.role === "admin") {
      // Admin 可以看到所有人的账户
      const users = loadUsers();
      const allAccounts = [];
      for (const u of users) {
        if (!u.enabled) continue;
        const accts = getDecryptedAccounts(u.username);
        allAccounts.push(...accts.map(a => publicAccount({ ...a, owner: u.username, ownerName: u.displayName })));
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ ok: true, accounts: allAccounts, isAdmin: true }));
    } else {
      // 普通用户只能看自己的
      const accts = getDecryptedAccounts(session.username).map(publicAccount);
      res.writeHead(200, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ ok: true, accounts: accts, isAdmin: false }));
    }
  }

  // ── POST /api/accounts ── 新增账户
  if (url === "/api/accounts" && method === "POST") {
    const session = auth(req);
    if (!session) {
      res.writeHead(401, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ ok: false, error: "未登录" }));
    }
    const body = await parseBody(req);
    if (!body || !body.user) {
      res.writeHead(400, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ ok: false, error: "缺少邮箱地址" }));
    }

    const provider = body.provider || detectProvider(body.user);
    const accounts = loadAccounts(session.username);
    const newAcct = {
      id: "email-" + Date.now(),
      provider,
      label: body.label || provider.toUpperCase() + " " + body.user,
      user: body.user,
      password: body.password,
      tags: Array.isArray(body.tags) ? body.tags.filter(t => t && t.trim()) : [],
      enabled: body.enabled !== false,
      status: "untested",
      lastChecked: null,
      error: null
    };
    accounts.push(newAcct);
    saveAccounts(session.username, accounts);
    audit("ADD_ACCOUNT", session.username, `${body.user} (${provider})`);

    res.writeHead(200, { "Content-Type": "application/json" });
    return res.end(JSON.stringify({ ok: true, account: { ...newAcct, password: null, passwordMasked: "****" } }));
  }

  // ── DELETE /api/accounts/:id ── 删除账户（仅 admin）
  if (url.startsWith("/api/accounts/") && method === "DELETE") {
    const session = auth(req);
    if (!session) {
      res.writeHead(401, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ ok: false, error: "未登录" }));
    }
    if (session.role !== "admin") {
      res.writeHead(403, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ ok: false, error: "无权限：仅管理员可删除" }));
    }

    const accountId = url.split("/api/accounts/")[1];
    // Admin 删除需要找到 owner
    const users = loadUsers();
    let deleted = false;
    for (const u of users) {
      const accts = loadAccounts(u.username);
      const idx = accts.findIndex(a => a.id === accountId);
      if (idx !== -1) {
        const target = accts[idx];
        accts.splice(idx, 1);
        saveAccounts(u.username, accts);
        audit("DELETE_ACCOUNT", session.username, `${target.user} (owner: ${u.username})`);
        deleted = true;
        break;
      }
    }

    if (deleted) {
      res.writeHead(200, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ ok: true }));
    }
    res.writeHead(404, { "Content-Type": "application/json" });
    return res.end(JSON.stringify({ ok: false, error: "账户不存在" }));
  }

  // ── PUT /api/accounts/:id ── 更新账户（toggle enabled / edit）
  if (url.startsWith("/api/accounts/") && method === "PUT") {
    const session = auth(req);
    if (!session) {
      res.writeHead(401, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ ok: false, error: "未登录" }));
    }
    const accountId = url.split("/api/accounts/")[1];
    const body = await parseBody(req);
    if (!body.password) delete body.password;

    if (session.role === "admin") {
      const users = loadUsers();
      for (const u of users) {
        const accts = loadAccounts(u.username);
        const idx = accts.findIndex(a => a.id === accountId);
        if (idx !== -1) {
          Object.assign(accts[idx], body);
          // 如果更新了明文密码，需要标记以便加密
          if (body.password && !body.password.includes(":")) {
            accts[idx].password = body.password; // saveAccounts 会自动加密
          }
          saveAccounts(u.username, accts);
          audit("UPDATE_ACCOUNT", session.username, `${accts[idx].user} (owner: ${u.username})`);
          res.writeHead(200, { "Content-Type": "application/json" });
          return res.end(JSON.stringify({ ok: true }));
        }
      }
      res.writeHead(404, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ ok: false, error: "账户不存在" }));
    } else {
      // 普通用户只能更新自己的
      const accts = loadAccounts(session.username);
      const idx = accts.findIndex(a => a.id === accountId);
      if (idx === -1) {
        res.writeHead(404, { "Content-Type": "application/json" });
        return res.end(JSON.stringify({ ok: false, error: "账户不存在" }));
      }
      Object.assign(accts[idx], body);
      if (body.password && !body.password.includes(":")) {
        accts[idx].password = body.password;
      }
      saveAccounts(session.username, accts);
      audit("UPDATE_ACCOUNT", session.username, accts[idx].user);
      res.writeHead(200, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ ok: true }));
    }
  }

  // ── POST /api/test/:id ── 测试连接
  if (url.startsWith("/api/test/") && method === "POST") {
    const session = auth(req);
    if (!session) {
      res.writeHead(401, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ ok: false, error: "未登录" }));
    }
    const accountId = url.split("/api/test/")[1];

    // 查找账户
    let targetAccount = null;
    let targetOwner = null;
    if (session.role === "admin") {
      const users = loadUsers();
      for (const u of users) {
        const accts = getDecryptedAccounts(u.username);
        const found = accts.find(a => a.id === accountId);
        if (found) { targetAccount = found; targetOwner = u.username; break; }
      }
    } else {
      const accts = getDecryptedAccounts(session.username);
      targetAccount = accts.find(a => a.id === accountId);
      targetOwner = session.username;
    }

    if (!targetAccount) {
      res.writeHead(404, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ ok: false, error: "账户不存在" }));
    }

    const provider = targetAccount.provider || detectProvider(targetAccount.user);
    const server = IMAP_SERVERS[provider] || IMAP_SERVERS.gmail;
    const result = await testIMAP(server.host, server.port, targetAccount.user, targetAccount.password);

    if (!result.ok) {
      const advice = getProviderAdvice(provider, result.error);
      if (advice) result.advice = advice;
    }

    // 更新状态
    if (targetOwner) {
      const rawAccts = loadAccounts(targetOwner);
      const idx = rawAccts.findIndex(a => a.id === accountId);
      if (idx !== -1) {
        rawAccts[idx].status = result.ok ? "connected" : "failed";
        rawAccts[idx].error = result.ok ? null : result.error;
        rawAccts[idx].lastChecked = new Date().toISOString();
        saveAccounts(targetOwner, rawAccts);
      }
    }

    audit("TEST_CONNECTION", session.username, `${targetAccount.user}: ${result.ok ? "成功" : "失败"}`);

    res.writeHead(200, { "Content-Type": "application/json" });
    return res.end(JSON.stringify(result));
  }

  // ── GET /api/users ── 用户管理（仅 admin）
  if (url === "/api/users" && method === "GET") {
    const session = auth(req);
    if (!session) {
      res.writeHead(401, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ ok: false, error: "未登录" }));
    }
    if (session.role !== "admin") {
      res.writeHead(403, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ ok: false, error: "无权限" }));
    }
    const users = loadUsers().map(u => ({
      id: u.id, username: u.username, displayName: u.displayName,
      role: u.role, enabled: u.enabled, createdAt: u.createdAt
    }));
    res.writeHead(200, { "Content-Type": "application/json" });
    return res.end(JSON.stringify({ ok: true, users }));
  }

  // ── POST /api/users ── 创建用户（仅 admin）
  if (url === "/api/users" && method === "POST") {
    const session = auth(req);
    if (!session || session.role !== "admin") {
      res.writeHead(403, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ ok: false, error: "无权限" }));
    }
    const body = await parseBody(req);
    if (!body || !body.username || !body.password) {
      res.writeHead(400, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ ok: false, error: "缺少用户名或密码" }));
    }
    const users = loadUsers();
    if (users.find(u => u.username === body.username)) {
      res.writeHead(409, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ ok: false, error: "用户名已存在" }));
    }
    const newUser = {
      id: "user-" + Date.now(),
      username: body.username,
      password: hashPassword(body.password),
      role: body.role || "user",
      displayName: body.displayName || body.username,
      createdAt: new Date().toISOString(),
      enabled: true
    };
    users.push(newUser);
    saveUsers(users);
    audit("CREATE_USER", session.username, body.username + " (" + newUser.role + ")");

    res.writeHead(200, { "Content-Type": "application/json" });
    return res.end(JSON.stringify({
      ok: true,
      user: { id: newUser.id, username: newUser.username, role: newUser.role, displayName: newUser.displayName }
    }));
  }

  // ── PUT /api/users/:id ── 更新用户
  if (url.startsWith("/api/users/") && method === "PUT") {
    const session = auth(req);
    if (!session || session.role !== "admin") {
      res.writeHead(403, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ ok: false, error: "无权限" }));
    }
    const userId = url.split("/api/users/")[1];
    const body = await parseBody(req);
    const users = loadUsers();
    const idx = users.findIndex(u => u.id === userId);
    if (idx === -1) {
      res.writeHead(404, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ ok: false, error: "用户不存在" }));
    }
    if (body.password) body.password = hashPassword(body.password);
    Object.assign(users[idx], body);
    saveUsers(users);
    audit("UPDATE_USER", session.username, users[idx].username);

    res.writeHead(200, { "Content-Type": "application/json" });
    return res.end(JSON.stringify({ ok: true }));
  }

  // ── GET /api/audit ── 审计日志（仅 admin）
  if (url === "/api/audit" && method === "GET") {
    const session = auth(req);
    if (!session || session.role !== "admin") {
      res.writeHead(403, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ ok: false, error: "无权限" }));
    }
    try {
      const log = fs.readFileSync(AUDIT_PATH, "utf-8").split("\n").filter(Boolean).slice(-100);
      res.writeHead(200, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ ok: true, entries: log }));
    } catch {
      res.writeHead(200, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ ok: true, entries: [] }));
    }
  }

  // ── GET /api/daily-digest ── 获取所有已连接账户今日邮件摘要
  if (url === "/api/daily-digest" && method === "GET") {
    const session = auth(req);
    if (!session || session.role !== "admin") {
      res.writeHead(403, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ ok: false, error: "无权限" }));
    }

    const users = loadUsers();
    const results = [];
    const todayStr = new Date().toISOString().split("T")[0];

    for (const u of users) {
      if (!u.enabled) continue;
      const accts = getDecryptedAccounts(u.username);
      for (const a of accts) {
        if (!a.enabled || a.status !== "connected") continue;
        const provider = a.provider || detectProvider(a.user);
        const server = IMAP_SERVERS[provider] || IMAP_SERVERS.gmail;
        console.log(`[daily-digest] 抓取 ${a.user} (${provider})...`);
        const inboxResult = await fetchIMAPInbox(server.host, server.port, a.user, a.password);
        results.push({
          accountId: a.id,
          email: a.user,
          label: a.label,
          provider,
          tags: a.tags || [],
          owner: u.username,
          status: inboxResult.ok ? "ok" : "error",
          error: inboxResult.error || null,
          count: inboxResult.emails ? inboxResult.emails.length : 0,
          emails: inboxResult.emails || [],
          fetchedAt: new Date().toISOString()
        });
      }
    }

    const totalEmails = results.reduce((sum, r) => sum + r.count, 0);
    audit("DAILY_DIGEST", session.username, `${results.length} 账户, ${totalEmails} 封今日邮件`);

    res.writeHead(200, { "Content-Type": "application/json" });
    return res.end(JSON.stringify({
      ok: true,
      date: todayStr,
      accountsChecked: results.length,
      totalEmails,
      accounts: results
    }));
  }

  // ── GET /api/inbox/:id ── 获取单个账户今日邮件
  if (url.startsWith("/api/inbox/") && method === "GET") {
    const session = auth(req);
    if (!session) {
      res.writeHead(401, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ ok: false, error: "未登录" }));
    }
    const accountId = url.split("/api/inbox/")[1];

    let targetAccount = null;
    let targetOwner = null;
    if (session.role === "admin") {
      const users = loadUsers();
      for (const u of users) {
        const accts = getDecryptedAccounts(u.username);
        const found = accts.find(a => a.id === accountId);
        if (found) { targetAccount = found; targetOwner = u.username; break; }
      }
    } else {
      const accts = getDecryptedAccounts(session.username);
      targetAccount = accts.find(a => a.id === accountId);
      targetOwner = session.username;
    }

    if (!targetAccount) {
      res.writeHead(404, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ ok: false, error: "账户不存在" }));
    }

    const provider = targetAccount.provider || detectProvider(targetAccount.user);
    const server = IMAP_SERVERS[provider] || IMAP_SERVERS.gmail;
    const result = await fetchIMAPInbox(server.host, server.port, targetAccount.user, targetAccount.password);

    audit("FETCH_INBOX", session.username, `${targetAccount.user}: ${result.emails ? result.emails.length : 0} 封`);

    res.writeHead(200, { "Content-Type": "application/json" });
    return res.end(JSON.stringify({
      ok: result.ok,
      account: targetAccount.user,
      count: result.emails ? result.emails.length : 0,
      emails: result.emails || [],
      error: result.error || null
    }));
  }

  // ── GET /api/status ── 健康检查 + 用户计数
  if (url === "/api/status" && method === "GET") {
    const users = loadUsers();
    let totalAccounts = 0;
    for (const u of users) {
      totalAccounts += loadAccounts(u.username).length;
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    return res.end(JSON.stringify({
      ok: true,
      uptime: process.uptime(),
      users: users.length,
      accounts: totalAccounts
    }));
  }

  // ── POST /api/sync-memory ── 将邮箱-平台绑定写入 WorkBuddy 总记忆
  if (url === "/api/sync-memory" && method === "POST") {
    const session = auth(req);
    if (!session || session.role !== "admin") {
      res.writeHead(403, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ ok: false, error: "无权限：仅管理员可触发同步" }));
    }

    try {
      // 收集所有用户的账户标签绑定
      const users = loadUsers();
      const bindings = [];
      for (const u of users) {
        if (!u.enabled) continue;
        const accts = getDecryptedAccounts(u.username);
        for (const a of accts) {
          if (a.tags && a.tags.length > 0) {
            bindings.push({
              email: a.user,
              provider: a.provider,
              tags: a.tags,
              label: a.label,
              owner: u.username
            });
          }
        }
      }

      // 构建 MEMORY.md 内容
      const now = new Date().toISOString().split("T")[0];
      let md = "";
      if (fs.existsSync(WORKBUDDY_MEMORY)) {
        md = fs.readFileSync(WORKBUDDY_MEMORY, "utf-8");
        // 移除旧的邮箱绑定区块
        md = md.replace(/\n## 邮箱-平台绑定关系[\s\S]*?(?=\n## |\n---\n|$)/g, "");
      }

      let bindingsSection = "\n## 邮箱-平台绑定关系\n\n";
      bindingsSection += `> 最后同步: ${now}\n\n`;
      bindingsSection += "| 邮箱 | 服务商 | 绑定平台/标签 | 所有者 |\n";
      bindingsSection += "|------|--------|-------------|--------|\n";
      for (const b of bindings) {
        bindingsSection += `| ${b.email} | ${b.provider} | ${b.tags.join(", ")} | ${b.owner} |\n`;
      }
      bindingsSection += "\n";

      md = md.trimEnd() + "\n" + bindingsSection;

      // 确保目录存在
      const memDir = path.dirname(WORKBUDDY_MEMORY);
      if (!fs.existsSync(memDir)) fs.mkdirSync(memDir, { recursive: true });
      fs.writeFileSync(WORKBUDDY_MEMORY, md, "utf-8");

      audit("SYNC_MEMORY", session.username, `写入 ${bindings.length} 条绑定到 ${WORKBUDDY_MEMORY}`);

      res.writeHead(200, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ ok: true, count: bindings.length, path: WORKBUDDY_MEMORY }));
    } catch (e) {
      res.writeHead(500, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ ok: false, error: "写入失败: " + e.message }));
    }
  }

  // ── GET/PUT /api/config ── 平台配置（仅 admin）
  if (url === "/api/config" && (method === "GET" || method === "PUT")) {
    const session = auth(req);
    if (!session || session.role !== "admin") {
      res.writeHead(403, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ ok: false, error: "无权限" }));
    }

    if (method === "GET") {
      const config = loadConfig();
      // 不暴露完整 SendKey，只返回是否已配置
      res.writeHead(200, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({
        ok: true,
        pushConfigured: !!config.pushKey,
        pushKeyPreview: config.pushKey ? config.pushKey.substring(0, 8) + "..." : ""
      }));
    }

    if (method === "PUT") {
      const body = await parseBody(req);
      const config = loadConfig();
      if (body.pushKey !== undefined) config.pushKey = body.pushKey;
      saveConfig(config);
      audit("UPDATE_CONFIG", session.username, "推送配置已更新");
      res.writeHead(200, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ ok: true }));
    }
  }

  // ── POST /api/push-digest ── 推送今日邮件简报到微信
  if (url === "/api/push-digest" && method === "POST") {
    const session = auth(req);
    if (!session || session.role !== "admin") {
      res.writeHead(403, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ ok: false, error: "无权限" }));
    }

    const config = loadConfig();
    if (!config.pushKey) {
      res.writeHead(400, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ ok: false, error: "请先在系统设置中配置 Server酱 SendKey" }));
    }

    const users = loadUsers();
    const todayStr = new Date().toISOString().split("T")[0];

    // 收集所有需要抓取的账户
    const tasks = [];
    for (const u of users) {
      if (!u.enabled) continue;
      const accts = getDecryptedAccounts(u.username);
      for (const a of accts) {
        if (!a.enabled || a.status !== "connected") continue;
        const provider = a.provider || detectProvider(a.user);
        const srv = IMAP_SERVERS[provider] || IMAP_SERVERS.gmail;
        tasks.push({ ...a, provider, host: srv.host, port: srv.port, owner: u.username });
      }
    }

    console.log(`[push-digest] 抓取 ${tasks.length} 个账户...`);

    // 限流并发：每次最多 2 个连接，间隔 1s 启动，避免触发 IMAP 服务器限流
    const CONCURRENCY = 2;
    const results = [];
    for (let i = 0; i < tasks.length; i += CONCURRENCY) {
      const batch = tasks.slice(i, i + CONCURRENCY);
      const batchPromises = batch.map(t =>
        fetchIMAPInbox(t.host, t.port, t.user, t.password)
          .then(r => ({ accountId: t.id, email: t.user, label: t.label, provider: t.provider,
            tags: t.tags || [], owner: t.owner,
            status: "ok", error: null, count: r.emails ? r.emails.length : 0, emails: r.emails || [] }))
          .catch(e => ({ accountId: t.id, email: t.user, label: t.label, provider: t.provider,
            tags: t.tags || [], owner: t.owner,
            status: "error", error: e.message || "未知错误", count: 0, emails: [] }))
      );
      const batchResults = await Promise.allSettled(batchPromises);
      for (const br of batchResults) {
        results.push(br.status === "fulfilled" ? br.value :
          { accountId: "?", email: "?", label: "?", provider: "?", tags: [], owner: "?",
            status: "error", error: "任务异常", count: 0, emails: [] });
      }
      // 间隔 1s 再启动下一批，避免触发限流
      if (i + CONCURRENCY < tasks.length) {
        await new Promise(r => setTimeout(r, 1000));
      }
    }

    const totalEmails = results.reduce((sum, r) => sum + r.count, 0);
    audit("PUSH_DIGEST", session.username, `${results.length} 账户, ${totalEmails} 封`);

    // 构建 Markdown 推送内容
    const now = new Date();
    const timeStr = `${now.getFullYear()}-${String(now.getMonth()+1).padStart(2,"0")}-${String(now.getDate()).padStart(2,"0")} ${String(now.getHours()).padStart(2,"0")}:${String(now.getMinutes()).padStart(2,"0")}`;

    let content = `## 📧 每日邮箱简报\n`;
    content += `> ${timeStr} · ${results.length} 个账户 · ${totalEmails} 封新邮件\n\n`;

    for (const r of results) {
      const icon = r.status === "ok" ? "✅" : "❌";
      content += `### ${icon} ${r.label || r.email}\n`;
      content += `**${r.email}** (${r.provider})\n\n`;

      if (r.status === "error") {
        content += `⚠️ 抓取失败: ${r.error}\n\n`;
        continue;
      }

      if (r.count === 0) {
        content += `📭 今日无新邮件\n\n`;
        continue;
      }

      for (const em of r.emails.slice(0, 20)) {  // 每账户最多显示 20 封
        const subj = (em.subject || "(无主题)").substring(0, 80);
        content += `- **${subj}**\n`;
        content += `  📤 ${em.from || "?"} · ${em.date || "?"}\n`;
      }
      if (r.count > 20) content += `\n  ...还有 ${r.count - 20} 封\n`;
      content += `\n`;
    }

    content += `---\n📬 来自邮箱管理平台 · 每日自动推送`;

    // 发送推送
    const pushTitle = `📧 邮箱简报 ${todayStr} · ${totalEmails} 封新邮件`;
    const pushResult = await sendWeChatPush(pushTitle, content);

    res.writeHead(200, { "Content-Type": "application/json" });
    return res.end(JSON.stringify({
      ok: pushResult.ok,
      date: todayStr,
      accountsChecked: results.length,
      totalEmails,
      pushResult: pushResult.ok ? "推送成功" : pushResult.error,
      accounts: results
    }));
  }

  // ── 404 ──
  res.writeHead(404, { "Content-Type": "application/json" });
  return res.end(JSON.stringify({ ok: false, error: "API 不存在" }));
}

// ── 获取局域网 IP ──────────────────────────────────────
const localIPs = [];
const ifaces = os.networkInterfaces();
Object.values(ifaces).forEach(iface => {
  iface.forEach(addr => {
    if (addr.family === "IPv4" && !addr.internal) localIPs.push(addr.address);
  });
});

// ── HTTP Server ────────────────────────────────────────
const server = http.createServer(async (req, res) => {
  const url = req.url.split("?")[0];

  // API 路由
  if (url.startsWith("/api/")) {
    return handleAPI(req, res, url, req.method.toUpperCase());
  }

  // 静态文件
  if (serveStatic(req, res)) return;

  // 404
  res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
  res.end("404 - 页面不存在");
});

server.listen(PORT, HOST, () => {
  console.log("═══════════════════════════════════════");
  console.log(HOST === "0.0.0.0" ? "  📧 邮箱管理平台已启动（局域网版）" : "  📧 邮箱管理平台已启动（本机模式）");
  console.log("═══════════════════════════════════════");
  console.log(`  本机:   http://localhost:${PORT}`);
  if (HOST === "0.0.0.0") {
    localIPs.forEach(ip => console.log(`  内网:   http://${ip}:${PORT}`));
    if (localIPs.length === 0) console.log(`  内网:   http://192.168.x.x:${PORT}`);
  } else {
    console.log("  如需局域网访问，请显式设置 EMAIL_PLATFORM_HOST=0.0.0.0");
  }
  console.log("");
  console.log("  初始管理员: shake");
  console.log("  首次启动生成的初始密码会显示在上方终端日志中。");
  console.log("═══════════════════════════════════════");
});
