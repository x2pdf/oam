# 桌面端内置 MCP 服务（macOS / Windows）

OAM 桌面端（Tauri v2）内置了本机 **MCP（Model Context Protocol）Streamable HTTP** 服务端，使支持 MCP 的 AI 客户端（如 Cursor、Claude Desktop 或自定义 Agent）可以在**不接触支付密码和私钥**的前提下，安全调用 OAM 的数据查询、基本设置、PDF 导出、Arweave 文件下载/上传与链上数据发送能力。

> 该功能仅在 **macOS / Windows 桌面端**生效，iOS / Android 移动端与普通浏览器模式零影响。应用需保持运行状态（未开启系统托盘后台常驻）。

---

## 1. 整体架构

```text
AI 客户端 (Cursor / MCP Client)
   │  HTTP POST http://127.0.0.1:<port>/mcp
   │  Header: Authorization: Bearer <token>
   ▼
Tauri Rust 层 (src-tauri/src/mcp.rs)
   ├── 安全校验：回环监听 / Host 白名单 / 拒绝 Browser Origin / Bearer Token 常量时间校验
   ├── MCP JSON-RPC 2.0 路由：initialize / ping / tools/list / tools/call
   ├── 文件 I/O 沙盒：mcp_write_output_file（限受控输出目录）、mcp_read_local_file（黑名单 + 可选目录白名单）
   └── 窗口提醒：mcp_focus_main_window（敏感操作触发时唤起主窗口）
   │  Tauri Event ("mcp:tool-call") / Command ("mcp_respond")
   ▼
前端 WebView (src/mcp/)
   ├── McpBridgeProvider.tsx   生命周期管理、事件分发、审计日志落库
   ├── handlers.ts             15 个工具分发与权限分级拦截
   ├── sendDataService.ts      无 UI 链上数据发送编排（准备 + 单次授权签名）
   ├── arweaveUploadService.ts 无 UI Arweave 文件上传编排（去定位 + 报价 + 签名）
   ├── arweaveDownload.ts      多网关 Arweave 文件下载
   ├── pdfExportService.ts     非加密 / 加密消息矢量 PDF 导出
   ├── approvalStore.ts        FIFO 审批任务队列（支持同步等待与异步轮询）
   ├── McpApprovalModal.tsx    应用内支付密码审批弹窗
   └── auditLog.ts             脱敏操作审计日志（最多保留 200 条）
```

---

## 2. 快速启用与接入

### 2.1 在桌面端启用 MCP

1. 启动 OAM 桌面端（开发：`npm run desktop`；或打开打包后的 `.app` / `.exe`）。
2. 进入底部 **「我的」→「MCP 服务（AI 接入）」**。
3. 打开 **「启用本地 MCP 服务」**（默认关闭）。
4. 按需勾选权限分级开关：
   - **只读数据查询**（默认开）
   - **修改基本设置**（默认开）
   - **导出 PDF 与下载 AR 文件**（默认开）
   - **敏感写入与解密审批**（**默认关**，需手动开启）
5. 点击 **「复制 JSON」** 获取包含 Endpoint 与 Bearer Token 的客户端配置片段。

### 2.2 MCP 客户端配置示例

```json
{
  "mcpServers": {
    "oam": {
      "url": "http://127.0.0.1:18765/mcp",
      "headers": {
        "Authorization": "Bearer <在 OAM 设置页复制的 64 位随机令牌>"
      }
    }
  }
}
```

### 2.3 健康检查（可选）

```bash
curl -H "Authorization: Bearer <token>" http://127.0.0.1:18765/health
```

---

## 3. MCP 工具清单（共 15 个）

### 3.1 只读数据查询（需 `allowRead`）

| 工具名 | 说明 | 主要参数 |
| :--- | :--- | :--- |
| `get_app_info` | 获取当前 ETH/AR 钱包概览、订阅/收藏/草稿数及当前设置摘要 | 无 |
| `get_messages` | 获取首页 Tab（`square`/`following`/`messages`/`self`）或指定以太坊地址的数据列表 | `tab?`, `address?`, `source?: "cache"\|"remote"`, `limit? (1-200)` |
| `search_messages` | 在本地缓存中按关键词与媒体类型搜索消息 | `query`（必填）, `address?`, `showSent?`, `showReceived?`, `mediaTypes?`, `limit?` |
| `get_transaction` | 按交易哈希查询本地缓存中的交易详情 | `hash`（必填，`0x...`） |
| `list_subscriptions` | 获取当前关注列表 | 无 |
| `list_arweave_files` | 查询当前或指定 Arweave 地址已上传的文件列表（支持游标分页） | `address?`, `limit? (1-100)`, `after?` |
| `get_settings` | 读取当前主题模式、字体缩放、语言、全局缓存开关、默认缓存上限与缓存统计 | 无 |

### 3.2 基本设置修改（需 `allowSettings`）

| 工具名 | 说明 | 主要参数 |
| :--- | :--- | :--- |
| `set_theme` | 切换暗色/浅色/跟随系统模式及字体缩放比例 | `themeMode?: "light"\|"dark"\|"auto"`, `fontScale? (0.5-2.0)` |
| `set_language` | 切换应用界面语言并持久化 | `language: "zh"\|"en"`（必填） |
| `set_cache_settings` | 开关全局本地缓存及调整单地址默认缓存条数上限 | `enabled?: boolean`, `defaultLimit?: integer (10-100000)` |

### 3.3 文件下载与 PDF 导出（需 `allowExportAndDownload`）

| 工具名 | 说明 | 主要参数 |
| :--- | :--- | :--- |
| `download_arweave_file` | 从 Arweave 网关池下载指定交易文件到受控 `arweave/` 子目录 | `txId`（必填）, `filename?` |
| `export_messages_pdf` | 导出指定地址与日期范围的消息为矢量 PDF 到受控 `pdf/` 子目录；当 `decrypt=true` 时需同时开启 `allowWriteApproval` 并弹窗输入支付密码 | `address?`, `startDate? (YYYY-MM-DD)`, `endDate?`, `filename?`, `decrypt?`, `waitTimeoutSec? (0-90)` |

### 3.4 敏感写入与审批状态（需 `allowWriteApproval` + 弹窗输密码）

| 工具名 | 说明 | 主要参数 |
| :--- | :--- | :--- |
| `send_oam_data` | 请求发送链上 OAM 消息（公开广播 / 个人加密笔记 / P2P 加密 / 明文私信）。公开广播省略 `recipientAddress`，或填黑洞零地址 `0x0000000000000000000000000000000000000000` | `recipientAddress?`, `text?`, `attachments?`, `encrypt?`, `recipientPublicKey?`, `valueEth?`, `feeLevel?: "slow"\|"normal"\|"fast"`, `waitTimeoutSec? (0-90)` |
| `upload_arweave_file` | 请求将本地文件上传至 Arweave（默认自动清除 EXIF/GPS 位置元数据并使用随机脱敏文件名） | `filePath`（必填，绝对路径）, `note?`, `useOriginalName?`, `keepLocation?`, `waitTimeoutSec? (0-90)` |
| `get_approval_status` | 查询指定审批任务的当前状态与脱敏执行结果 | `taskId`（必填） |

---

## 4. 支付密码隔离与审批流程

**核心原则：任何 MCP 工具 Schema 均不包含支付密码字段，AI 永远无法获取支付密码、keystore 或私钥。**

当 AI 调用 `send_oam_data`、`upload_arweave_file` 或 `export_messages_pdf(decrypt: true)` 时：

1. **无密码前置校验与报价**：
   - OAM 先在后台校验地址、查询加密公钥、估算 Gas / AR 手续费与余额、检测本地文件大小与路径安全性；不满足条件直接返回错误，不打扰用户。
2. **唤起窗口并弹出审批卡片**：
   - 前置校验通过后，生成审批任务 `taskId` 加入 FIFO 队列，自动将 OAM 桌面窗口取消最小化并置顶。
   - 弹窗清晰列出关键风险信息（收件人、发送模式、附带 ETH、预估费用、内容摘要，或**待上传文件的完整本地绝对路径**、去定位状态、AR 费用与余额）。
3. **解决 MCP 客户端超时（异步轮询 / 短等待）**：
   - 默认 `waitTimeoutSec = 0`：工具立即返回 `{ "status": "pending_approval", "taskId": "apr-..." }`，避免 MCP 客户端因等待人工输入而超时；AI 随后调用 `get_approval_status(taskId)` 查询结果。
   - 也可传入 `waitTimeoutSec`（1~90 秒）同步等待用户在窗口内完成审批；若超时仍未操作，同样回退返回 `pending_approval` 与 `taskId`。
4. **单次授权即焚**：
   - 用户输入支付密码（复用 `validatePaymentPasswordLength` 与连错冷却锁 `passwordGuard`）并点击确认后，OAM 在本地内存完成解密与签名，并在 `finally` 中**立即调用 `lockSession()` 清空会话与密码**。
   - AI 仅收到脱敏结果（如 `txHash`、`txId`、PDF 输出路径或 `USER_REJECTED`）。

```text
AI 调用写入工具
   │
   ▼
[pending_approval] ──(用户点拒绝)──► [rejected] (USER_REJECTED)
   │
(用户输入正确密码并确认)  ← 输错密码停留在 pending_approval 并触发冷却保护
   ▼
[executing] ──(签名/执行成功 & 立即 lockSession)──► [completed] (仅返回 txHash / txId / path)
   │
(网络或业务异常 & 立即 lockSession)
   ▼
[failed] (返回错误摘要)
```

---

## 5. 安全边界与审计

1. **网络隔离与防跨域攻击**：
   - 强制监听 `127.0.0.1`（绝不监听 `0.0.0.0`）。
   - 校验 `Host` 头仅允许 `127.0.0.1`、`localhost`、`[::1]`（防范 DNS Rebinding）。
   - 拒绝任何携带浏览器 `Origin` 头的请求（防范恶意网页 CSRF）。
   - 全接口强制 `Authorization: Bearer <token>` 常量时间比对，支持在设置页一键重置 Token。
2. **文件写入沙盒（下载 AR / 导出 PDF）**：
   - 输出目录固定限制在 `<outputDir>/{pdf,arweave}/`（默认 `~/Downloads/OAM`）。
   - 文件名经跨平台路径穿越清理（剥离 `/`、`\`、`..` 及非法字符），遇重名自动加时间戳后缀防止静默覆盖。
3. **文件读取防护（上传 AR 文件）**：
   - 仅接受绝对路径的常规非空文件（上限 50 MB，自动 `canonicalize` 解析符号链接）。
   - 内置敏感路径黑名单：始终拦截 `.ssh`、`.gnupg`、`.aws`、`.kube`、`Keychains`、`.env`、`.pem`、`.p12`、`id_rsa` 等高危文件。
   - **可选上传目录白名单**：在「MCP 服务」设置页配置允许上传的绝对目录列表后，Rust 侧严格校验文件规范路径必须落于白名单目录内；留空时仍受敏感黑名单与审批弹窗人工核对保护。
4. **本地脱敏审计日志**：
   - 记录最近 200 条 MCP 工具调用与审批结果（时间、工具名、状态、耗时、自动脱敏后的参数与结果摘要），持久化在本机并同步写入应用日志，可在「MCP 服务」设置页直接查看或一键清空。

---

## 6. 桌面端构建与验证

- **macOS**：已补充 `src-tauri/tauri.macos.conf.json`（`targets: ["app", "dmg"]`），Tauri 2 在 macOS 构建时会自动合并，可直接执行 `npm run build:desktop` 或沿用 `bash doc/deploy/macos-build.sh`（详情见 `doc/deploy/macos-desktop.md`）。
- **Windows**：沿用 `src-tauri/tauri.conf.json` 中的 `targets: "nsis"` 与 `doc/deploy/windows-build.cmd`（详情见 `doc/deploy/windows-desktop.md`）。
- **自动化测试**：
  - Rust 安全与工具测试：`cd src-tauri && cargo test --offline --lib mcp::tests`
  - 前端配置、审批队列与审计脱敏测试：`npm test`（`tests/mcp-approval.test.cjs`）
