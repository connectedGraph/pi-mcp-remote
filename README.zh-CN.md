# pi-mcp-remote

把 pi 的 shell 与文件工具封装成远程 MCP server，经隧道暴露成一条 HTTPS 地址，让云端 LLM 直接操控本机。Gemini 网页、Claude connector 或任意 MCP 客户端都能用，云端不需要 agent 运行时。

项目介绍页（含 Gemini 接入截图）：https://connectedgraph.github.io/pi-mcp-remote/

```
云端 LLM / 客户端
  └─ https://mcp.example.com/mcp     反代服务器 nginx：TLS、SSE 不缓冲
       └─ 127.0.0.1:18788            frps（只绑回环）
            └─ frp 隧道              TLS + token
                 └─ 127.0.0.1:8788   本机 pi-mcp-remote
```

## 为什么

pi 的执行器质量很高，但它是给本地 coding agent 用的：`bash` 没有默认超时、没有后台作业模型，工具还依赖 TUI 渲染器和 agent 运行时。云端 connector 需要的恰好相反。

本项目 1:1 复用 pi 的执行内核（MIT，见 [CREDITS.md](CREDITS.md)），剥掉 UI 依赖，补上远程场景需要的能力：

| pi 机制 | 保留情况 |
| --- | --- |
| 进程组隔离 | `detached` 起进程组，超时/中断 `kill(-pid)` 整棵树 |
| 退出后等待管道排空 | 不被后台孙进程持有的 stdio 挂死 |
| 输出累积与尾部截断 | 2000 行 / 50KB 尾部，完整输出落临时文件 |
| 流式按行读取 | 大文件不爆内存，offset/limit 续读 |
| 精确多段编辑 | 唯一匹配校验、模糊兜底、BOM/CRLF 保留 |
| 同文件写串行化 | 并发 write/edit 不互相覆盖 |

新增：

- 同步命令默认 120 秒超时（可配，最长 600 秒），更长任务转后台作业
- 后台作业日志始终落盘，`job_output` 增量读取
- 每个会话绑定工作目录，相对路径相对 `PI_MCP_WORKSPACE` 解析
- 静态 Bearer（恒定时间比较）与 OAuth 2.1 并存
- JSONL 审计日志、每 IP 限流、只读模式

## 快速开始

被控机器需要 Node.js >= 22。

```bash
git clone https://github.com/connectedGraph/pi-mcp-remote
cd pi-mcp-remote
PUBLIC_URL=https://mcp.example.com ./install.sh
```

`install.sh` 会构建、生成 `~/.config/pi-mcp-remote/env`（含 token 与 OAuth 凭证）、安装 systemd user service。服务只监听 `127.0.0.1:8788`。

隧道与反代见 [deploy/README.md](deploy/README.md)：一台有公网 IP 的反代服务器跑 frps 与 nginx，一张证书，一条 DNS 记录。

## 客户端接入

### Bearer token

```json
{
  "mcpServers": {
    "remote": {
      "url": "https://mcp.example.com/mcp",
      "headers": { "Authorization": "Bearer <PI_MCP_TOKEN>" }
    }
  }
}
```

### OAuth（Gemini 网页 / Claude 网页 connector）

服务端实现 MCP 授权规范：

| 端点 | 用途 |
| --- | --- |
| `/.well-known/oauth-protected-resource[/mcp]` | RFC 9728 资源元数据 |
| `/.well-known/oauth-authorization-server` | RFC 8414 授权服务器元数据 |
| `POST /register` | 动态客户端注册 |
| `GET/POST /authorize` | 密码授权页 |
| `POST /token` | 授权码 + PKCE、refresh_token |

token 是 HMAC 签名的无状态字符串（access 1 小时，refresh 30 天），服务重启不失效。静态 Bearer 照常可用。

Gemini 的路径：设置 → Task settings → 打开 **Network access for remote computer**，再进设置 → Developer Mode → Create new，填入 URL。界面截图与详细步骤见 [docs/gemini.md](docs/gemini.md) 和 `docs/screenshots/`。浏览器授权页输入 `PI_MCP_OAUTH_PASSWORD`。

## 工具

- `bash`：`{ command, cwd?, timeout?, background? }`；同步默认 120 秒、最长 600 秒；非零退出返回 `isError: true`，输出照常返回；超过 2000 行或 50KB 截断到尾部并给出完整日志路径
- `read`：文本按行区间返回，图片内联（超过 8MB 提示先压缩）
- `write`：自动创建父目录，同文件写入串行化
- `edit`：多段精确替换，`oldText` 必须唯一且互不重叠
- `job_output` / `job_list` / `job_kill`：后台作业

## 配置

环境变量写在 `~/.config/pi-mcp-remote/env`：

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `PI_MCP_TRANSPORT` | `http` | `stdio` 或 `http` |
| `PI_MCP_HOST` / `PI_MCP_PORT` | `127.0.0.1` / `8788` | 监听地址与端口，不要用 `0.0.0.0` |
| `PI_MCP_PATH` | `/mcp` | MCP 路径 |
| `PI_MCP_TOKEN` | — | http 模式必填 |
| `PI_MCP_WORKSPACE` | `$HOME` | 会话工作目录根 |
| `PI_MCP_READONLY` | `0` | `1` 禁用 bash/write/edit |
| `PI_MCP_SYNC_TIMEOUT` | `120` | bash 同步默认超时 |
| `PI_MCP_STATE_DIR` | `~/.local/state/pi-mcp-remote` | 作业日志与审计 |
| `PI_MCP_AUDIT` | `1` | 是否写审计 |
| `PI_MCP_RATE_LIMIT` | `20` | 每 IP 每秒请求数 |
| `PI_MCP_JOB_TTL_MINUTES` | `60` | 作业保留时长 |
| `PI_MCP_MAX_BODY_BYTES` | `16MB` | 请求体上限 |
| `PI_MCP_PUBLIC_URL` | 由请求头推导 | OAuth 元数据用的公网基址 |
| `PI_MCP_OAUTH_PASSWORD` | 回退到 `PI_MCP_TOKEN` | 授权页密码 |
| `PI_MCP_OAUTH_CLIENT_ID` | `pi-mcp-remote` | 手填 Client ID |
| `PI_MCP_OAUTH_CLIENT_SECRET` | 由 token 派生 | 手填 Client secret，也是 token 签名密钥 |

`GET /healthz` 不需要鉴权，只返回存活状态。

## 安全模型

**`bash` 工具等于把整台机器交出去。** 隧道和 token 是唯一门锁：

- 永远不要监听 `0.0.0.0`
- token 至少 32 字节随机值，只放在 600 权限的环境文件里
- 用 `PI_MCP_WORKSPACE` 限定目录
- 只读场景开 `PI_MCP_READONLY=1`
- 定期查看 `~/.local/state/pi-mcp-remote/audit.jsonl`
- 不要用 root 跑；本机 NOPASSWD sudo 时 agent 等于有 root

完整清单见 [docs/security.md](docs/security.md)。

## 目录

```
src/
  index.ts            入口（stdio / http）
  config.ts           环境变量
  http.ts             Streamable HTTP + Bearer + 限流 + 会话
  oauth.ts            MCP 授权服务器
  server.ts           MCP 工具注册
  jobs.ts             后台作业
  audit.ts            审计日志
  vendor/pi/          pi 1.7.0 执行内核（MIT）
deploy/
  frp/                隧道安装与反代服务器配置
  nginx/              反代模板
skills/pi-mcp-remote  agent skill（部署与排障指南）
landing/              项目介绍页与截图
docs/                 Gemini 接入、安全、截图
tests/                工具层、MCP 端到端、HTTP 鉴权、OAuth
```

## 开发

```bash
npm install
npm test        # 21 项
npm run build   # 单文件 bundle
```

## 许可

MIT。`src/vendor/pi/` 来自 [pi-coding-agent](https://github.com/earendil-works/pi) v1.7.0（MIT），逐文件改动记录在 [CREDITS.md](CREDITS.md)。
