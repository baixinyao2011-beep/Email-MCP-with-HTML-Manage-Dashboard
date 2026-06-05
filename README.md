# 📬 Email Platform + MCP Connector

> 局域网团队邮箱聚合管理平台 + WorkBuddy MCP 连接器套件

一套可自托管的邮箱管理工具，支持多账号统一管理、网页仪表盘操作、每日邮件简报推送微信，以及通过 MCP 协议将邮件能力接入 AI 助手（WorkBuddy / Claude 等）。

---

## ✨ 功能概览

### 📊 email-platform — 网页仪表盘
- **多账号管理**：支持 Gmail、QQ、Zoho、163、Outlook 等主流邮箱
- **AES 加密存储**：邮箱密码本地 AES-256 加密，不明文保存
- **IMAP 连接测试**：一键测试所有账号连通性
- **今日邮件摘要**：聚合所有账号当日邮件，提取发件人+主题
- **微信推送（Server酱）**：每日自动将邮件简报推送到微信
- **用户权限管理**：JWT 登录鉴权，支持 admin/user 两级角色
- **操作审计日志**：记录登录、修改、推送等关键操作

### 🔌 email-unified — 统一 MCP 连接器
- 基于 `@modelcontextprotocol/sdk` 实现标准 MCP 工具
- 支持多账号 IMAP 收信、SMTP 发信
- 可直接接入 WorkBuddy / Claude Desktop 等 MCP 客户端

### 🔑 gmail-mcp-connector — Gmail OAuth 高级连接器
- 保留 Google OAuth2 授权访问 Gmail 的高级通道
- 多账号 Gmail 接入默认推荐使用 IMAP + 应用专用密码

---

## 🚀 快速开始

### 前置要求
- Node.js >= 18
- 默认本机环境。若确需局域网访问，显式设置 `EMAIL_PLATFORM_HOST=0.0.0.0`；email-platform 仅 HTTP，勿暴露公网。

### 1. 启动邮箱管理平台

```bash
cd email-platform
node server.js
# 或双击 start.bat（Windows）
```

浏览器打开 `http://localhost:9028/login.html`

首次启动会创建管理员 `shake`，初始密码显示在启动终端中。也可以通过 `EMAIL_PLATFORM_INITIAL_PASSWORD` 指定初始密码。

### 2. 配置邮箱账号

登录后，在「邮箱账号」页面添加账号：

| 邮箱类型 | IMAP 服务器 | 密码说明 |
|---------|------------|---------|
| Gmail | imap.gmail.com | 默认使用 IMAP + 两步验证 + 16 位应用专用密码；不要填写 Google 登录密码 |
| QQ邮箱 | imap.qq.com | 需在QQ邮箱设置中开启IMAP + 获取授权码 |
| Zoho Mail | imappro.zoho.com | 使用邮箱登录密码即可 |
| 163邮箱 | imap.163.com | 需开启IMAP + 获取授权码 |
| Outlook | imap-mail.outlook.com | 使用账号密码 |

### Gmail 多账号推荐方式

多个 Gmail 账号接入时，推荐逐个账号生成 Google 应用专用密码，然后通过 `email-unified` 的 IMAP 配置添加。这样不受 Google OAuth 未验证应用的 100 用户限制，也不需要每个 Google 账号拥有 Cloud/OAuth 权限。

每个 Gmail 账号需要：

1. 开启两步验证
2. 访问 `https://myaccount.google.com/apppasswords`
3. 生成 16 位应用专用密码
4. 在本插件中选择 Gmail，并填写邮箱地址 + 应用专用密码

### Gmail OAuth 高级选项

配置中心保留「高级：Gmail OAuth」按钮，会打开 Google 网页授权并把 token 保存到本机。

这和 Apple Mail 的体验类似，但有一个关键区别：Apple Mail 使用 Apple 已注册并通过 Google 配置的 OAuth 客户端；本插件必须使用自己的 Google OAuth Client ID。因此需要先把 `credentials.json` 放到以下任一位置：

- `~/.email-mcp/gmail/credentials.json`
- `gmail-mcp-connector/credentials.json`
- 或设置 `GOOGLE_CREDENTIALS_PATH`

如果 Google 账号或 Workspace 管理员不允许第三方 OAuth/API，或需要接入很多 Gmail 账号，继续使用 Gmail IMAP + 应用专用密码。

### 3. 配置微信推送（可选）

1. 访问 [Server酱](https://sct.ftqq.com/) 获取 SendKey
2. 在仪表盘「系统设置」页面填入 SendKey
3. 点击「测试推送」验证
4. 每天 22:00 自动推送当日邮件简报（需配置自动化任务）

### 4. 接入 MCP（email-unified）

```bash
cd email-unified
npm install
```

复制 `email-accounts.json.template` 为 `email-accounts.json` 并填入账号信息：

```json
{
  "accounts": [
    {
      "id": "gmail-1",
      "provider": "gmail",
      "label": "我的Gmail",
      "user": "yourname@gmail.com",
      "password": "应用专用密码",
      "enabled": true
    }
  ]
}
```

在 WorkBuddy MCP 配置中添加：

```json
{
  "mcpServers": {
    "email-unified": {
      "command": "node",
      "args": ["/path/to/email-unified/index.js"]
    }
  }
}
```

### 5. 可选：接入 Gmail OAuth MCP（gmail-mcp-connector）

```bash
cd gmail-mcp-connector
npm install

# 复制并填写 Google Cloud OAuth 凭证
cp credentials.json.template credentials.json
# 编辑 credentials.json，填入 client_id 和 client_secret

# 完成 OAuth 授权（会打开浏览器）
node setup-auth.js
```

---

## 📁 项目结构

```
.
├── email-platform/          # 网页仪表盘主体
│   ├── server.js            # Node.js HTTP 服务（无框架依赖）
│   ├── dashboard.html       # 单页应用前端
│   ├── login.html           # 登录页
│   ├── data/
│   │   ├── accounts/        # 邮箱账号（加密存储，gitignore）
│   │   ├── users.json       # 用户表（gitignore）
│   │   ├── config.json      # 推送密钥（gitignore）
│   │   └── audit.log        # 操作日志（gitignore）
│   ├── start.bat            # Windows 一键启动
│   └── start-server.ps1     # PowerShell 启动脚本
│
├── email-unified/           # 统一 MCP 连接器
│   ├── index.js             # MCP 工具实现（收/发/搜索）
│   ├── config-server.js     # 配置向导服务
│   ├── config-wizard.html   # 图形配置界面
│   └── package.json
│
└── gmail-mcp-connector/     # Gmail OAuth MCP 连接器
    ├── index.js             # MCP 工具实现
    ├── auth.js              # OAuth2 认证流程
    ├── setup-auth.js        # 首次授权脚本
    ├── google-shim.js       # Google API 适配层
    └── package.json
```

---

## 🔒 安全说明

- **邮箱密码** 使用 AES-256-CBC 加密后存储于 `data/accounts/`，密钥来自环境变量或内置默认值
- **建议生产使用时**通过环境变量设置加密密钥：`export EMAIL_PLATFORM_KEY=你的32字节密钥`
- **JWT Token** 24小时有效期，登出即失效
- **仅供内网使用**，不要将端口暴露到公网（无 HTTPS）

---

## 🛠 技术栈

| 模块 | 技术 |
|------|------|
| email-platform 后端 | Node.js 原生 http 模块，无第三方框架 |
| email-platform 前端 | 原生 HTML/CSS/JS，无构建工具 |
| MCP 协议 | @modelcontextprotocol/sdk |
| IMAP/SMTP | 原生 TLS socket（email-platform）/ imap + nodemailer（email-unified） |
| 加密 | Node.js 内置 crypto（AES-256-CBC + SHA-256） |
| Gmail | Google APIs（googleapis + google-auth-library） |

---

## 📌 已知支持的邮箱提供商

| 提供商 | IMAP 服务器 | 端口 | 备注 |
|--------|------------|------|------|
| Gmail | imap.gmail.com | 993 | 需应用专用密码 |
| QQ邮箱 | imap.qq.com | 993 | 需开启IMAP服务 |
| Zoho Mail | imappro.zoho.com | 993 | 企业邮箱使用 imappro |
| 163邮箱 | imap.163.com | 993 | 需开启IMAP服务 |
| Outlook/Hotmail | imap-mail.outlook.com | 993 | |

---

## 📜 License

MIT

---

## 🙏 致谢

- [Model Context Protocol](https://modelcontextprotocol.io/) — AI 工具协议标准
- [Server酱](https://sct.ftqq.com/) — 微信推送服务
- [WorkBuddy](https://www.codebuddy.cn/) — AI 编程助手
