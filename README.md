# openmausbot-wechat-ilink

OpenMausBot 个人微信插件与双向桥接服务，基于腾讯官方 **iLink Bot HTTP + 长轮询协议**（`https://ilinkai.weixin.qq.com/`），无需公网 IP 或回调服务器，扫码即可使用。

> 协议实现致谢 `xmanrui/dsh-im`（MIT）及 `Fei-Craft/DS-Bot`（`weixin.js`），详见 [NOTICE](./NOTICE)。

## 核心能力

本插件提供两套互补的 OpenMausBot 接入方式，底层共用一套 iLink 协议客户端与状态持久化存储：

1. **OpenMausBot MCP Server（stdio / Streamable HTTP）**：让 OpenMausBot 内的 Bot 主动调用微信能力（生成登录二维码、查看扫码状态、查询连接状态、主动拉取消息、发送文本/图片/文件、登出清理）。
2. **OpenMausBot Bot API 双向桥接服务（`bridge`）**：将个人微信作为 OpenMausBot 的聊天入口，持续长轮询 iLink `getupdates` 并将消息转发至 OpenMausBot Bot API（`/hooks/api/bots/<botId>/messages`），自动维护微信用户与 Bot API `thread` 的一对一会话映射，支持「正在输入」状态、`needs_approval` 客户端审批提醒、语音转写与引用上下文还原。

## 快速开始

### 1. 安装依赖

```bash
cd openmausbot-wechat-ilink
npm install
```

### 2. 扫码登录个人微信

```bash
npm run login
```

终端会输出二维码内容与保存好的 PNG 二维码图片路径（默认在 `~/.openmausbot-wechat-ilink/qr/`）。用个人微信扫码并确认后，凭证会自动加密隔离保存在本地状态目录（POSIX `0600` 权限）。

查看当前状态（可选 `--verify` 向 iLink 远端校验 Token 有效性）：

```bash
node ./src/cli.js status --verify
```

### 3. 在 OpenMausBot 中加载 MCP Server

打开 OpenMausBot 的 **Plugins → MCP servers → Add server**，直接粘贴 [examples/openmausbot-mcp-stdio.json](./examples/openmausbot-mcp-stdio.json) 的 `mcpServers` JSON（或按需修改路径）：

```json
{
  "mcpServers": {
    "wechat-ilink": {
      "command": "node",
      "args": [
        "/abs/path/to/openmausbot-wechat-ilink/src/cli.js",
        "mcp"
      ],
      "env": {
        "WECHAT_ILINK_STATE_DIR": "~/.openmausbot-wechat-ilink"
      }
    }
  }
}
```

（Windows 请将 `args[0]` 替换为实际仓库路径，如 `C:\\path\\to\\openmausbot-wechat-ilink\\src\\cli.js`。）

> **重要安全约定**：在 OpenMausBot MCP `env` 中切勿使用 `OMB_*` 或 `OGB_*` 前缀的环境变量名（OpenMausBot 会拒绝此类保留变量名）。本插件统一使用 `WECHAT_ILINK_*` 与 `OPENMAUSBOT_*`。

如需使用 **Streamable HTTP** 模式：

```bash
set WECHAT_MCP_HTTP_TOKEN=your-strong-random-token
npm run mcp:http
```

然后在 OpenMausBot 中导入 [examples/openmausbot-mcp-http.json](./examples/openmausbot-mcp-http.json)。

### 4. 启动微信 ↔ OpenMausBot 双向桥接（`bridge`）

1. 在 OpenMausBot 对应 Bot 的设置中打开 **Bot settings → Advanced: Access → Bot API → Let apps talk to this bot**，记录 `Bot ID` 与 `Bot API Key`。
   - **权限提示**：默认新建的 Bot API Key 处于沙箱隔离模式（仅可使用指令与记忆，不可调用工具或协同其他 Bot）。如果是个人自托管场景且希望微信端驱动完整 Bot 工具能力，可在同卡片打开 **Acts as me**（请务必妥善保管该 Key）。
2. 复制 `.env.example` 为 `.env` 并填写：
   - `OPENMAUSBOT_BASE_URL`（如 `http://127.0.0.1:4120`）
   - `OPENMAUSBOT_BOT_ID`
   - `OPENMAUSBOT_BOT_API_KEY`
3. 启动桥接守护进程：

```bash
npm run bridge
```

> **注意**：`bridge` 守护进程在运行期间会占用本地状态锁并持续长轮询 `getupdates`。此时 MCP 工具 `wechat_poll_updates` 会主动提示桥接正在运行，避免双端抢占同一个同步游标。

## 项目结构

```text
openmausbot-wechat-ilink/
├── src/
│   ├── cli.js                    # 统一 CLI（login / status / send / send-file / mcp / mcp-http / bridge / logout）
│   ├── config.js                 # 配置加载、baseurl/CDN SSRF 白名单校验、密钥脱敏
│   ├── store.js                  # 原子持久化（凭证、游标、单调递增 context_token、thread 映射、最近 20 条发送记录）
│   ├── ilink/
│   │   ├── crypto.js             # AES-128-ECB 加解密、多格式密钥解析、X-WECHAT-UIN、1800 字安全分片
│   │   ├── client.js             # 纯 iLink HTTP 协议客户端与 C2C CDN 媒体加解密传输
│   │   └── session.js            # 登录流、notifystart、-14 过期检测与长轮询会话管理
│   ├── openmausbot/
│   │   └── bot-api-client.js     # OpenMausBot Bot API 客户端（200 / 202 working / 202 needs_approval / 429 / 404）
│   ├── bridge/
│   │   └── service.js            # 微信 <-> OpenMausBot 双向消息桥接与按用户串行队列
│   └── mcp/
│       ├── tools.js              # 7 个 MCP 工具定义与 Zod Schema
│       ├── stdio-server.js       # stdio MCP 服务入口
│       └── http-server.js        # Streamable HTTP MCP 服务入口（Bearer 恒定时间鉴权）
├── docs/API.md                   # 完整接口与协议规范文档
├── examples/                     # OpenMausBot mcpServers 导入模板
└── test/                         # 本地 Mock iLink + Mock Bot API 全量自动化测试
```

## 安全与边界说明

- **绝不硬编码密钥**：`bot_token`、`OPENMAUSBOT_BOT_API_KEY`、`WECHAT_MCP_HTTP_TOKEN` 均通过环境变量或权限受限的本地状态文件管理，状态摘要与日志自动脱敏。
- **防中间人与 SSRF**：扫码确认后动态下发的 `baseurl` 与媒体 CDN URL 必须匹配微信/腾讯官方 HTTPS 域名或显式配置的白名单 Origin，所有出站请求禁用 HTTP 重定向（`redirect: 'error'`）。
- **协议固有边界**：
  - 仅支持扫码本人账号私聊，不支持微信群（`groups: false`）。
  - 无交互卡片按钮（`buttons: false`）。
  - 涉及 `needs_approval` 的敏感操作不可在微信侧绕过审批，桥接会引导用户回到 OpenMausBot 客户端确认。
  - 腾讯平台对用户发消息后的回复存在时限与额度约束；超限或会话 `-14` 过期时需用户再次发消息或重新扫码。

## 运行测试

```bash
npm test
```
