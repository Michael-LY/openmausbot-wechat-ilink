# 接口与协议规范文档 (`openmausbot-wechat-ilink`)

本文档定义 `openmausbot-wechat-ilink` 对外暴露的 **MCP 工具接口**、**Streamable HTTP 端点**、**Bot API 双向桥接状态机**、**环境变量规范**与**本地持久化数据结构**。

---

## 一、MCP Server 工具清单（7 个工具）

无论是通过 `node src/cli.js mcp`（stdio）还是 `node src/cli.js mcp-http`（Streamable HTTP）接入，均注册以下 7 个工具：

### 1. `wechat_login_start`
请求腾讯 iLink 登录二维码，生成 `loginId` 句柄并保存二维码 PNG 图片到本地。

- **输入参数**：无（`{}`）
- **返回结构**：
  ```json
  {
    "ok": true,
    "loginId": "wx_a1b2c3d4e5f60718",
    "qrContent": "https://liteapp.weixin.qq.com/q/...",
    "qrImagePath": "C:\\Users\\...\\.openmausbot-wechat-ilink\\qr\\wx_a1b2c3d4e5f60718.png",
    "expiresAt": "2026-12-10T00:50:00.000Z",
    "instructions": "Display qrImagePath or qrContent to the user to scan with WeChat, then call wechat_login_status with loginId."
  }
  ```

### 2. `wechat_login_status`
轮询/检查扫码确认状态；确认成功后自动校验 `baseurl` 白名单、持久化凭证并调用 `POST /ilink/bot/msg/notifystart` 激活会话。

- **输入参数**：
  - `loginId` (`string`, 必填)：`wechat_login_start` 返回的登录句柄
  - `waitSeconds` (`number`, 可选, `0..35`, 默认 `5`)：单次等待超时时间（秒）
  - `activateSession` (`boolean`, 可选, 默认 `true`)：确认后是否立即激活会话
- **返回结构**：
  ```json
  {
    "ok": true,
    "loginId": "wx_a1b2c3d4e5f60718",
    "status": "waiting | scanned | confirmed | expired",
    "account": {
      "ilinkBotId": "...",
      "ilinkUserId": "...",
      "baseUrl": "https://ilinkai.weixin.qq.com"
    }
  }
  ```

### 3. `wechat_connection_status`
查看当前本地登录态、脱敏后的账号信息、同步游标状态、已缓存的 `context_token` 数量、Bot API `thread` 映射及桥接进程锁状态。

- **输入参数**：
  - `verifyRemote` (`boolean`, 可选, 默认 `false`)：是否向远端发起一次 `getupdates(timeout_ms=0)` 验证 Token 是否仍有效
- **返回结构**：
  ```json
  {
    "ok": true,
    "loggedIn": true,
    "account": {
      "ilinkBotId": "...",
      "ilinkUserId": "...",
      "baseUrl": "https://ilinkai.weixin.qq.com",
      "tokenPreview": "tok_...3456",
      "updatedAt": "2026-12-10T00:45:00.000Z"
    },
    "hasCursor": true,
    "cachedContextUsers": 1,
    "mappedThreads": 1,
    "recentSentCount": 3,
    "bridgeRunning": false,
    "bridgePid": null,
    "stateDir": "...",
    "knownUsers": [
      {
        "userId": "wx_user_1",
        "hasContextToken": true,
        "lastMessageTime": 1700000100,
        "threadId": "thr_abc123"
      }
    ]
  }
  ```

### 4. `wechat_send_text`
向已配对的微信用户发送文本消息。长文本按 **1800 个 UTF-16 字符**自动分片（优先按换行与空格切分，避免截断 Emoji 代理对），自动复用该用户最新缓存的 `context_token`。

- **输入参数**：
  - `text` (`string`, 必填, 长度 >= 1)：发送文本
  - `toUserId` (`string`, 可选)：目标用户 ID（默认使用已登录的 `ilinkUserId`）
  - `contextToken` (`string`, 可选)：显式覆盖的 `context_token`
- **返回结构**：
  ```json
  {
    "ok": true,
    "toUserId": "wx_user_1",
    "messageId": "omb-...",
    "chunkCount": 1,
    "ids": ["omb-...", "wx_srv_1"]
  }
  ```

### 5. `wechat_send_media`
读取本地文件，计算 MD5 并向 `getuploadurl` 申请上传参数，使用随机 16 字节密钥进行 **AES-128-ECB** 加密后上传至腾讯 C2C CDN，再通过 `sendmessage` 发送。

- **输入参数**：
  - `filePath` (`string`, 必填)：本地文件路径（图片上限 20 MB，普通文件上限 50 MB）
  - `toUserId` (`string`, 可选)：目标用户 ID
  - `kind` (`"auto" | "image" | "file"`, 可选, 默认 `"auto"`)：`auto` 根据文件魔数自动识别 PNG/JPEG/GIF/WebP 为图片
  - `contextToken` (`string`, 可选)：显式覆盖的 `context_token`
- **返回结构**：
  ```json
  {
    "ok": true,
    "toUserId": "wx_user_1",
    "messageId": "omb-...",
    "kind": "image",
    "fileName": "photo.png",
    "byteLength": 1024,
    "ids": ["omb-...", "wx_srv_2"]
  }
  ```

### 6. `wechat_poll_updates`
按需执行一次受控时长的 `getupdates` 拉取，自动下载并 AES-128-ECB 解密入站图片/文件到 `<stateDir>/downloads/`，还原引用消息上下文，并原子提交新游标与单调递增 `context_token`。

- **输入参数**：
  - `waitSeconds` (`number`, 可选, `0..25`, 默认 `2`)：长轮询等待秒数
  - `downloadMedia` (`boolean`, 可选, 默认 `true`)：是否下载并解密入站媒体
  - `force` (`boolean`, 可选, 默认 `false`)：即使检测到 `bridge` 守护进程正在运行也强制拉取
- **返回结构**：
  ```json
  {
    "ok": true,
    "count": 1,
    "cursorUpdated": true,
    "sessionReactivated": false,
    "messages": [
      {
        "messageId": "in_msg_1",
        "userId": "wx_user_1",
        "text": "你好\n语音转写内容",
        "voiceTranscripts": ["语音转写内容"],
        "images": [
          { "mediaType": "image/png", "byteLength": 1024, "savedPath": "..." }
        ],
        "files": [],
        "quote": { "ids": ["wx_srv_1"], "text": "上一条消息文本" },
        "timestamp": 1700000100
      }
    ]
  }
  ```

### 7. `wechat_logout`
清空本地持久化的 iLink 凭证、游标、`context_token` 缓存与 Bot API 会话映射。

- **输入参数**：
  - `confirm` (`boolean`, 可选, 默认 `true`)
- **返回结构**：`{ "ok": true, "loggedOut": true }`

---

## 二、Streamable HTTP MCP 服务端点（`mcp-http`）

- MCP 端点：`POST /mcp`、`GET /mcp`、`DELETE /mcp`（基于 `@modelcontextprotocol/sdk` `StreamableHTTPServerTransport` 有状态会话）
- 健康检查：`GET /healthz` → `200 {"ok":true,"service":"openmausbot-wechat-ilink-mcp"}`
- 鉴权：配置 `WECHAT_MCP_HTTP_TOKEN` 后，`/mcp` 强制校验 `Authorization: Bearer <token>`（使用 `crypto.timingSafeEqual` 恒定时间比对）。绑定非回环地址（非 `127.0.0.1` / `localhost` / `::1`）时必须设置该 Token，否则拒绝启动。

---

## 三、OpenMausBot Bot API 桥接状态机（`bridge`）

桥接服务对每个微信 `userId` 维护独立串行队列（避免同会话并发触发 Bot API `409`）及 `threadMap[userId]`：

1. **会话激活与长轮询**：启动时先调 `POST /ilink/bot/msg/notifystart`，若遇 `-14` 则立即终止并提示重新扫码；随后持续长轮询 `POST /ilink/bot/getupdates`。
2. **消息转发**：将引用原文、文本/语音转写及本地已解密附件路径整理后，调用：
   - `POST <OPENMAUSBOT_BASE_URL>/hooks/api/bots/<OPENMAUSBOT_BOT_ID>/messages`
   - 携带 `Authorization: Bearer <OPENMAUSBOT_BOT_API_KEY>`、`{"message": "...", "thread": "...", "wait": 50}`（超 20,000 字符自动安全截断提示）。
3. **响应分支处理**：
   - `200 { reply, thread }`：保存 `thread`，发送回复至微信（自动 1800 字分片）。
   - `202 { thread, status: "working" }`：每 8 秒节流触发一次微信端 `getconfig` + `sendtyping`（「正在输入」），并按 `OPENMAUSBOT_POLL_INTERVAL_MS` 轮询 `GET .../messages?thread=<id>` 直至完成。
   - `202 { thread, status: "needs_approval" }`：向微信发送一条引导提醒（告知用户前往 OpenMausBot 桌面/手机客户端确认该 `thread`），不绕过审批，继续后台轮询直至审批完成后自动回传结果。
   - `404`：自动清理本地失效 `threadId` 并开启新会话重试一次。
   - `429` / `502` / `401` / `403`：按 HTTP 语义记录脱敏日志并向微信侧返回可读错误提示（其中 `429` 与 `409` 会先执行最多 2 次有界退避重试）。
   - **关于 Bot API 权限模式**：默认 Bot API Key 处于受限沙箱模式（无外部工具/MCP/队友协同权限）；若需在个人自托管环境通过微信触发完整工具链，需在 OpenMausBot 对应 Bot 的 Bot API 卡片开启 **Acts as me**。

---

## 四、环境变量清单

| 变量名 | 默认值 | 说明 |
| --- | --- | --- |
| `WECHAT_ILINK_STATE_DIR` | `~/.openmausbot-wechat-ilink` | 状态文件、下载媒体与二维码图片目录 |
| `WECHAT_ILINK_BASE_URL` | `https://ilinkai.weixin.qq.com` | iLink API 基础地址 |
| `WECHAT_ILINK_QR_URL` | 同 `BASE_URL` | 登录二维码接口地址 |
| `WECHAT_ILINK_CDN_URL` | `https://novac2c.cdn.weixin.qq.com/c2c` | 腾讯 C2C 媒体 CDN 地址 |
| `WECHAT_ILINK_TRUSTED_ORIGINS` | 空 | 逗号分隔的额外受信任自建中继 Origin |
| `WECHAT_ILINK_POLL_TIMEOUT_MS` | `35000` | `getupdates` 长轮询超时（毫秒） |
| `OPENMAUSBOT_BASE_URL` | `http://127.0.0.1:4120` | OpenMausBot 服务地址（`bridge` 模式） |
| `OPENMAUSBOT_BOT_ID` | 空 | 目标 OpenMausBot Bot ID（`bridge` 模式） |
| `OPENMAUSBOT_BOT_API_KEY` | 空 | Bot API Bearer Key（`bridge` 模式） |
| `OPENMAUSBOT_BOT_WAIT_SECONDS` | `50` | Bot API 单次 `POST` 同步等待秒数（1..300） |
| `OPENMAUSBOT_POLL_INTERVAL_MS` | `2500` | `202` 状态轮询间隔（毫秒） |
| `WECHAT_MCP_HTTP_HOST` | `127.0.0.1` | Streamable HTTP 监听地址 |
| `WECHAT_MCP_HTTP_PORT` | `3912` | Streamable HTTP 监听端口 |
| `WECHAT_MCP_HTTP_TOKEN` | 空 | Streamable HTTP Bearer 鉴权密钥 |

---

## 五、状态文件格式（`<WECHAT_ILINK_STATE_DIR>/state.json`）

采用临时文件写入 + 原子 `rename` 更新（POSIX `0600`）：

```json
{
  "version": 1,
  "credentials": {
    "botToken": "<secret>",
    "ilinkBotId": "...",
    "ilinkUserId": "...",
    "baseUrl": "https://ilinkai.weixin.qq.com",
    "updatedAt": "2026-12-10T00:45:00.000Z"
  },
  "cursor": "cur_12",
  "contextTokens": { "<userId>": "<latest_context_token>" },
  "contextTokenTimes": { "<userId>": 1700000100 },
  "threadMap": {
    "<userId>": { "threadId": "thr_...", "updatedAt": "...", "messageCount": 3 }
  },
  "recentSent": [
    { "ids": ["omb-...", "wx_srv_1"], "toUserId": "...", "text": "...", "sentAt": "..." }
  ]
}
```
