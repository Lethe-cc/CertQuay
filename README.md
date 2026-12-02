# CertQuay 🛳️🔐

> 📐 完整设计方案（选型对比、API 清单、密钥策略、路线图）见 [docs/design.md](docs/design.md)

证书码头 —— 基于 [step-ca](https://github.com/smallstep/certificates) 的多项目 mTLS 证书管理台。

- **web/** — React + Vite 前端（证书列表、签发、下载、到期提醒）
- **server/** — Go 适配层（封装 step-ca API + SQLite 台账）
- **step-ca** — 官方镜像 `smallstep/step-ca`，零定制

## 快速开始（开发模式）

```bash
# 1. 启动 step-ca（需要 docker）
docker compose up -d step-ca

# 2. 启动适配层（默认连接 https://localhost:9000）
#    首次运行需设置 root 指纹（见 step-ca 容器日志 "Root fingerprint"），
#    引导成功后自动缓存 server/data/root_ca.pem，之后可省略
cd server
CERTQUAY_ROOT_FINGERPRINT=<容器日志中的指纹> go run .

# 3. 启动前端（代理 /api -> :8080）
cd web && npm install && npm run dev
```

浏览器打开 http://localhost:5173

> 💡 国内网络：Go 依赖用 `GOPROXY=https://goproxy.cn,direct`，npm 用
> `--registry=https://registry.npmmirror.com`。docker 权限问题见
> [docs/design.md §5.3](docs/design.md)。

### 使用流程

1. **签发**：左侧表单填 Common Name 与 SANs（支持 DNS / IP / email），选有效期
   （provisioner 默认上限 24h），点击「🔏 签发」
2. **保存私钥**：签发成功后弹出绿色面板，点击「⬇️ 下载 私钥 + 证书 + 链」。
   ⚠️ **私钥仅此一次**，服务端不保存，丢失只能重新签发
3. **部署**：服务端用 `证书 + 私钥`，客户端信任 `下载信任根`（root PEM）；
   mTLS 场景客户端同样签发一张证书
4. **续期**：台账行点「续期」，粘贴该证书对应的私钥 PEM（mTLS 续期，不换钥）
5. **吊销**：台账行点「吊销」（被动吊销，进 CRL/OCSP，不可恢复）
6. **到期提醒**：7 天内到期的证书在页面顶部黄色横幅提示

### server 环境变量

| 变量 | 默认 | 说明 |
|---|---|---|
| `CERTQUAY_CA_URL` | `https://localhost:9000` | step-ca 地址 |
| `CERTQUAY_LISTEN` | `:8080` | 监听地址 |
| `CERTQUAY_DATA_DIR` | `./data` | 台账 DB 与 root 缓存目录 |
| `CERTQUAY_PROVISIONER` | `certquay` | JWK provisioner 名 |
| `CERTQUAY_PROVISIONER_PASSWORD_FILE` | `../secrets/provisioner_password.txt` | provisioner 密码文件 |
| `CERTQUAY_ROOT_FINGERPRINT` | 空 | 首次引导用的 root SHA256 指纹 |
| `CERTQUAY_ROOT_FILE` | `<data>/root_ca.pem` | root 缓存文件 |

### API 一览

| 接口 | 方法 | 说明 |
|---|---|---|
| `/api/health` | GET | server + CA 健康状态 |
| `/api/roots` | GET | 信任根 PEM 下载（分发给客户端建立信任） |
| `/api/projects` | GET | 项目列表 |
| `/api/certificates?status=&projectId=` | GET | 台账列表（status: active/revoked/expired） |
| `/api/certificates` | POST | 签发，body `{commonName, sans[], duration, projectId?}`；响应含**一次性私钥** |
| `/api/certificates/{id}` | GET | 证书详情 |
| `/api/certificates/{id}/download?type=cert\|chain` | GET | 下载证书 / 证书链 PEM |
| `/api/certificates/{id}/renew` | POST | mTLS 续期，body `{privateKey}`（PEM） |
| `/api/certificates/{id}/revoke` | POST | OTT 被动吊销，body `{reason, reasonCode}` |
| `/api/expiring?days=7` | GET | n 天内到期的 active 证书 |

示例（curl 签发）：

```bash
curl -X POST http://localhost:8080/api/certificates \
  -H 'Content-Type: application/json' \
  -d '{"commonName":"svc-a.internal","sans":["svc-a.internal","127.0.0.1"],"duration":"24h"}'
# 响应 201：{certificate: {...}, privateKey: "-----BEGIN PRIVATE KEY-----...", warning: "..."}
# privateKey 只出现这一次，立即保存！
```

## 目录结构

```
CertQuay/
├── docker-compose.yml        # step-ca + server 编排（server 镜像待 M3）
├── secrets/                  # CA / provisioner 密码（0600，不入 git）
├── docs/design.md            # 完整设计方案与踩坑记录
├── server/                   # Go 适配层
│   ├── main.go               # 配置加载、root 引导、路由装配
│   └── internal/
│       ├── caclient/         # step-ca SDK 封装（OTT / Sign / Renew / Revoke）
│       ├── store/            # SQLite 台账（modernc.org/sqlite，纯 Go 免 CGO）
│       └── api/              # /api/* HTTP handlers
└── web/                      # React + Vite 前端（TS）
    └── src/
        ├── App.tsx           # 页面：签发表单 / 台账 / 提醒
        ├── api.ts            # API 类型与客户端
        └── app.css           # 深色主题样式
```

## 开发

```bash
# server：编译 / 静态检查
cd server && go build ./... && go vet ./...

# web：类型检查 + 生产构建
cd web && npm run build
```

运行时数据在 `server/data/`（台账 `certquay.db` + 信任根缓存 `root_ca.pem`），
已 gitignore；删除后需重新用指纹引导。

## 架构

```
浏览器 (React, :5173 dev)
   │ /api/*
   ▼
certquay-server (Go, :8080)
   ├─ SQLite 台账（项目/证书记录，step-ca 无证书列表 API，自建）
   ├─ OTT 生成：/provisioners 取 kid → encrypted-key JWE 密码解密
   │            → ES256 签 JWT（iss/sub/aud/sans/jti，头带 kid）
   ├─ 签发：生成 ECDSA P-256 密钥对 + CSR → POST /sign
   │        私钥仅随响应下发一次（模式 A，不落盘）
   ├─ 续期：客户端上传私钥 → mTLS POST /renew
   └─ 吊销：OTT POST /revoke（passive，入 CRL）；透传 /health /roots
   ▼ HTTPS（root 指纹 TOFU 引导，缓存 data/root_ca.pem）
step-ca (:9000)
```

## 安全说明

- `secrets/`、私钥（`*.key`/`*.pem`）、台账 DB 均已 `.gitignore`，**绝不入库**
- 私钥仅签发响应下发一次，服务端与台账均不保存（丢失需重签）
- provisioner 密码仅适配层持有，不向前端暴露；OTT 短有效期（5 分钟）+ 唯一 `jti` 防重放
- 当前**无登录鉴权**，仅限本机/可信内网开发使用（M2 补齐）

## 待办

- [x] M1：台账 + 签发/列表/下载/续期/吊销 + Web UI（已联调跑通）
- [ ] 登录鉴权与项目权限
- [ ] 私钥加密保管策略（当前：签发后仅下发一次，不落盘）
- [ ] 到期扫描与自动续期（当前：仅到期提醒查询）
- [ ] provisioner ↔ 项目映射管理（/admin API）
- [ ] server Dockerfile（compose 的 server 服务需要，M3）