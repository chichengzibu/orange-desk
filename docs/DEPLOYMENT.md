# Orange Desk部署手册

本文面向自建信令 / TURN 的部署者。开发环境跑法见 [DEVELOPMENT.md](./DEVELOPMENT.md)，架构说明见 [ARCHITECTURE.md](./ARCHITECTURE.md)。

## 0. 无服务器：局域网直连 + 内网穿透（Windows 推荐）

**安装版默认自动发现（v0.4.1+）**：桌面客户端内置信令服务，局域网内各实例通过 UDP 7481 广播发现彼此并自动选举一台主机，其余实例自动连接——两台电脑装好应用即可互联，无需手动填地址。首次运行若弹出防火墙提示，请允许专用网络访问（放行 TCP 7480 / UDP 7481），否则其他设备发现不到本机。需要接入令牌、网页控制端托管或异地穿透时，再按下面方式单独部署信令服务并在客户端切换「手动填写地址」。

没有云服务器时，一台 Windows 电脑即可当信令中枢，其余电脑/手机填它的局域网 IP 互联；异地时只穿透 TCP 7480 一条端口，媒体自动降级到信令中继（UDP 打洞不穿透 frp/隧道，中继兜底保证画面与键鼠照常）。

```powershell
# 1) 在信令机上以管理员运行（自动构建 + 放行防火墙 TCP 7480 + 打印局域网地址）
powershell -ExecutionPolicy Bypass -File scripts\windows\start-signaling.ps1 -Token "自选长口令"
# 2) 其他设备：桌面客户端「设置 → 信令服务」填 ws://<信令机局域网IP>:7480 + 同一令牌；
#    手机浏览器打开 http://<信令机局域网IP>:7480/ 即是网页控制端（局域网 HTTP 下
#    浏览器无 crypto.subtle，数据走明文兜底；要端到端加密请走下面的 HTTPS 隧道）。
```

- 防火墙单独放行/移除：`scripts\windows\firewall-signaling.ps1 [-Remove]`（需管理员）。
- 异地穿透二选一：frp 模板见 `deploy/frp/*.toml.example`（仅转发 TCP 7480）；Cloudflare Tunnel 模板见 `deploy/cloudflared.yml.example`（提供 https 域名，网页端端到端加密可用）。
- 局域网内 P2P 打洞通常可成功；穿透后 P2P 不通时连接会等 8 秒直连超时再降级中继，这是预期行为，不是故障。

#### 异地连接（无服务器，推荐 Cloudflare Tunnel）

自动发现只在同一局域网生效。异地时在一台电脑（信令主机）上运行一键脚本，把本机 7480 暴露为 `wss` 域名（需一个托管在 Cloudflare 的域名，免费套餐即可；脚本自动下载 cloudflared、登录并创建隧道）：

```powershell
# 在信令主机上运行（保持窗口开启）
powershell -ExecutionPolicy Bypass -File scripts\windows\start-tunnel.ps1 -Hostname desk.example.com
```

然后在其他设备 Orange Desk「设置 → 信令服务」切换为「手动填写地址」，填 `wss://desk.example.com` 并应用。画面经信令中继传输（UDP 打洞不经过隧道），首次连接约等 8 秒直连超时后自动降级，属预期行为；键鼠、文件与剪贴板照常。frp 方案需要一台可入公网的服务器（frps），没有服务器时优先用 Cloudflare Tunnel。内嵌信令同时托管网页控制端：同局域网打开 `http://<主机局域网IP>:7480/`、异地打开 `https://desk.example.com/` 即可用手机网页控制。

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
| `ORANGE_WEB_DIR` | 自动探测 | 网页控制端静态目录；存在时信令端口同时托管网页端（手机打开 `https://<公网IP>:7480/` 即可当控制端） |

### 2.2.1 托管网页控制端（可选）

信令服务支持把网页控制端直接服务在 7480 端口上：本地先 `npm run build:web` 产出
`packages/web/dist`，Docker 部署时挂载进容器并设置 `ORANGE_WEB_DIR`（docker-compose.yml
中已备好注释行），手机浏览器打开 `https://<公网IP>:7480/` 即可使用，页面默认连回同一
信令地址；也可继续用独立静态服务器（Nginx 等）部署 `packages/web/dist`。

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
- 自定义更新源：客户端设置页「自动更新」卡片可填写 http/https 目录（存放 latest.yml 与安装包，如同步 GitHub Releases 内容的国内镜像或私有服务器），保存后检查更新即从该地址下载；留空恢复 GitHub Releases。配置持久在本机 userData 的 update-feed.json。

### 5.1 CI/CD 自动化（GitHub Actions）

仓库内置两个工作流：

- `.github/workflows/ci.yml`：推送到主分支或提交 PR 时，在 Windows runner 自动执行全量构建、类型检查与 `npm run verify` 验证链。
- `.github/workflows/release.yml`：推送 `v*` 形式的标签（如 `v0.3.6`）时，自动构建 Windows / macOS / Linux 三平台安装包并上传到对应 GitHub Release，客户端即可检测到更新；使用工作流内置的 `GITHUB_TOKEN`，无需另配令牌。

发布方式：合入版本号改动后执行 `git tag v0.3.6 && git push origin v0.3.6`，在 Actions 页面查看构建进度。

注意：这两个工作流尚未在 GitHub 上实际跑过（开发环境无法访问远端），首次运行如有报错请按提示微调。安装包未做代码签名，Windows SmartScreen 提示属已知限制。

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
