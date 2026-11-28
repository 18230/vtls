# vtls

纯 Node.js 实现的 VLESS + WebSocket 中转，用于学习和在自己的 VPS 上使用。TLS 由前面的 Caddy 或 Nginx 负责。

## v2.1 改进
- 双向背压：一端变慢时暂停另一端读取，避免内存暴涨
- 支持 early data（客户端路径写 `/vless?ed=2048`，首包随握手发送，少一个往返）
- TCP_NODELAY、keepalive、连接超时、空闲超时
- WebSocket 每 30 秒心跳，清理半死连接
- 默认拒绝转发到内网和本机地址
- 关闭 permessage-deflate，限制单帧大小，支持优雅退出
- DNS 改用 c-ares 异步解析（dns.promises.Resolver），不占 libuv 线程池，并按 TTL 缓存、合并并发查询
- 可选依赖 bufferutil：WebSocket 掩码运算改由 C++ 完成，ws 会自动启用；安装失败时自动回退纯 JS。utf-8-validate 只影响文本帧，VLESS 只用二进制帧，所以不装

## 环境变量
| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| PORT | 8080 | 监听端口 |
| UUID | 无（必填） | VLESS 用户 ID |
| WS_PATH | /vless | WebSocket 路径 |
| HOST | 0.0.0.0 | 监听地址，单独跑时建议 127.0.0.1 |
| CONNECT_TIMEOUT_MS | 10000 | 连接目标的超时时间 |
| IDLE_TIMEOUT_MS | 300000 | 连接空闲多久后断开 |
| ALLOW_PRIVATE | false | 是否允许转发到内网地址 |
| LOG_LEVEL | info | 日志级别：debug、info 或 warn |
| DNS_SERVERS | 系统默认 | 自定义 DNS，逗号分隔，例如 1.1.1.1,8.8.8.8 |

## 部署方式一：Docker Compose（推荐）
```bash
cp .env.example .env        # 填入 UUID，可用 cat /proc/sys/kernel/random/uuid 生成
vi Caddyfile                # 把 example.com 换成你的域名
docker compose up -d --build
curl https://你的域名/health  # 返回 ok 即正常
```

## 部署方式二：systemd
```bash
sudo mkdir -p /opt/vtls && sudo cp server.js package.json .env /opt/vtls/
cd /opt/vtls && sudo npm install --omit=dev
sudo cp vtls.service /etc/systemd/system/ && sudo systemctl enable --now vtls
```
这种方式需要另外配置 Caddy 或 Nginx，把域名反代到 127.0.0.1:8080，并开启 WebSocket。

## 客户端
在 `clash-template.yaml` 中把 `YOUR_DOMAIN`、`YOUR_UUID` 换成自己的值。客户端使用端口 443，并开启 `tls: true`。

## 限制
- 不支持 Mux（command 0x03）。
- 单个 Node 进程只用一个 CPU 核。追求极限性能时，在同一台 VPS 上直接运行 Xray-core 会更快。
