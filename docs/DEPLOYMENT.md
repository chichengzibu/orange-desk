# Orange Desk部署手册

本文面向自建信令 / TURN 的部署者。开发环境跑法见 [DEVELOPMENT.md](./DEVELOPMENT.md)，架构说明见 [ARCHITECTURE.md](./ARCHITECTURE.md)。

## 1. 拓扑概览

```
控制端 ──wss──▶ 信令服务 (7480/tcp) ◀──wss── 被控端
   │                                        │
   └────── WebRTC P2P（打洞成功）───────────┘
   │                                        │
   └────── TURN 中继 (3478 + 49160-49200) ──┘  （打洞失败时）
```

- 信令服务只转发 JSON 信令与中继帧（P2P 失败时的降级画面通路），不保存任何会话内容。
- TURN 只在 WebRTC 打洞失败时中继媒体，帧仍是端到端加密的。

## 2. 快速部署（Docker Compose）

```bash
cd deploy
# 1) 修改 docker-compose.yml：接入令牌、TURN 密码、realm
# 2) 准备证书：deploy/tls/fullchain.pem 与 deploy/tls/privkey.pem
docker compose up -d --build
curl -k https://127.0.0.1:7480/healthz   # 期望 {"status":"ok","tls":true,...}
```

### 2.1 证书

- 有域名：用 Let's Encrypt（certbot）签发，把 `fullchain.pem` / `privkey.pem` 放入 `deploy/tls/`。
- 无域名：自签证书可让 wss 加密工作，但客户端需信任该 CA（或用企业内网私有 CA）。自签仅建议内网使用：

```bash
openssl req -x509 -newkey rsa:2048 -nodes -days 3650 \
  -keyout tls/privkey.pem -out tls/fullchain.pem \
  -subj "/CN=orangedesk" -addext "subjectAltName=IP:<公网IP>"
```

### 2.2 环境变量（signaling）

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `ORANGE_HOST` | `0.0.0.0` | 监听地址 |
| `ORANGE_PORT` | `7480` | 监听端口 |
| `ORANGE_TLS_CERT` / `ORANGE_TLS_KEY` | 无 | 两者同时提供时以 `wss://` 启动，明文 ws 被拒绝 |
| `ORANGE_ACCESS_TOKEN` | 无（开放模式） | 接入令牌；生产环境务必设置 |
| `ORANGE_RATE_LIMIT` | 30/秒 | 单连接消息限流 |
| `ORANGE_INVITE_LIMIT` | 10/分钟 | 单设备邀请限流，抑制配对码爆破 |

### 2.3 防火墙 / 安全组

| 端口 | 协议 | 用途 |
| --- | --- | --- |
| 7480 | tcp | wss 信令 |
| 3478 | udp + tcp | TURN/STUN 分配 |
| 49160-49200 | udp | TURN 中继媒体 |

coturn 容器使用 `network_mode: host`，如改用端口映射需同时映射 UDP 端口范围，且 `realm` 对应的公网 IP 需正确，否则候选地址会失效。

## 3. 客户端接入

客户端「设置 → 连接」中填写：

1. 信令地址：`wss://<服务器>:7480`
2. 接入令牌：与 `ORANGE_ACCESS_TOKEN` 一致
3. TURN（可选，弱网/对称 NAT 场景）：地址 `turn:<服务器>:3478`，用户名 `orange`（对应 coturn `--user=orange:...`），密码即 `--user` 第三段。
4. ICE 策略保持「自动」；只有排查问题时才强制「仅中继」。

连接成功后状态栏显示 `P2P 直连` 或 `中继`；TURN 生效时仍为 `P2P 直连`（TURN 只是 ICE 候选之一）。

## 4. 验证

仓库自带 WSS 端到端验证（进程内起 TLS 信令，检查握手、注册往返、明文拒绝与明文对照）：

```bash
npm run build
npx tsx scripts/verify-wss.mjs   # 6/6 通过
```

对线上服务器冒烟：

```bash
curl -k https://<服务器>:7480/healthz
# {"status":"ok","tls":true,"devices":N,"sessions":M,...}
openssl s_client -connect <服务器>:3478 -udp_proxy </dev/null 2>/dev/null || \
  echo "TURN 用 udp 探测：npx tsx 或 turnutils_uclient 更准确"
```

## 5. 客户端发布与自动更新

客户端使用 electron-updater 对接 GitHub Releases（`electron-builder.yml` 的 `publish.provider: github`）：

```bash
# 构建安装包并上传到 GitHub Releases（令牌仅经环境变量，不落仓库）
GH_TOKEN=<你的 GitHub 令牌> npm run package:win
```

- 发布新 release 后，已安装的客户端在托盘「检查更新」或设置页检查即可发现并自动下载；下载完成后点「重启并安装更新」。
- 开发模式（未打包）下更新功能整体禁用，不会访问网络。
- 回滚：在 GitHub 上把旧版本 release 保留为 latest 即可让客户端回到旧版。

## 6. 升级与回滚（信令服务）

```bash
docker compose build --no-cache && docker compose up -d   # 升级
docker compose down                                        # 下线
```

数据：服务无持久化存储（设备记忆在客户端本地），直接替换镜像即可回滚。

## 7. 安全基线

- 必须设置 `ORANGE_ACCESS_TOKEN`；开放模式仅限本机开发。
- coturn 已默认 `--denied-peer-ip` 屏蔽本机与内网段，避免被用作内网探针；如需更严格可加 `--allowed-peer-ip=<信令服务器IP>`。
- 被控端始终保留「拒绝连接」弹窗与无人值守口令两道门；无人值守建议开启「仅同组设备」分组隔离。
