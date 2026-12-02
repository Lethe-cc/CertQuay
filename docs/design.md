# CertQuay 设计方案

> 证书码头 —— 基于 step-ca 的多项目 HTTPS mTLS 证书管理台
> 本文档记录需求背景、技术选型、架构设计与实施路线，作为项目的长期设计参考。

---

## 1. 需求背景

需要为**多个项目**统一管理 HTTPS **mTLS（双向 TLS）证书**，覆盖完整生命周期：

- **签发**：为各项目的服务端 / 客户端签发证书
- **生成**：密钥对、CSR 的生成
- **保存**：证书与私钥的集中保管、台账记录、到期跟踪
- **图形化操作**：Web 界面完成上述所有操作，而非纯命令行

## 2. 技术选型

### 2.1 CA 后端候选对比

| 工具 | 适用场景 | 结论 |
|---|---|---|
| **Smallstep step-ca + step CLI** | 私有 mTLS PKI，轻量在线 CA | ✅ **选定**。专为 mTLS 设计，单二进制/单容器部署，支持 JWK/OIDC/ACME provisioner、短有效期证书、自动续期 |
| HashiCorp Vault PKI | 已用 Vault 管密钥的团队 | 功能强但部署重；新版 BUSL 许可证非严格开源（介意可用 OpenBao） |
| cfssl | 纯离线脚本化批量签发 | 无在线服务，存储/续期需自建 |
| cert-manager | Kubernetes 环境 | 声明式自动化，可对接 step-ca/Vault 作 issuer；本项目暂不依赖 K8s |
| mkcert | 本地开发 | 不适合生产多项目管理 |
| EJBCA / OpenXPKI | 企业合规、审计 | 功能全但运维重 |
| XCA | GUI 手工管理 | 桌面单机工具，无服务端 |

### 2.2 选定理由（step-ca）

1. **现成 REST API**：签发/续期/吊销引擎全部现成（见 §4），只需薄封装
2. **官方 Docker 镜像** `smallstep/step-ca`：零定制，环境变量自动初始化
3. **多项目支持**：provisioner 机制可按项目隔离签发授权与证书策略（有效期、SAN 限制）
4. **Go SDK**：`smallstep/certificates` 仓库自带官方客户端（`ca.Client`），适配层可直接 import
5. **自动化友好**：短有效期 + `step ca renew --daemon` / ACME，降低吊销管理负担
6. 开源版**没有 Web UI**（商业版才有）——这正是本项目前端的存在价值

### 2.3 项目命名

- 首选 ~~CertDeck~~：已被占用，弃用
- **定名 CertQuay**：Cert + Quay（码头，读音同 "key"），双关「证书码头」与「密钥」
- 避免以 "step" 开头命名（Smallstep 商标，防止被误认为官方项目）
- 中文名：证书码头

## 3. 总体架构

```
浏览器 (React + Vite 前端, web/)
   │  登录、项目/证书列表、一键签发/续期/吊销、下载、到期提醒
   │  /api/*
   ▼
CertQuay 适配层 (Go, server/, :8080)
   ├─ SQLite 台账：项目、证书元数据、序列号、到期时间、状态
   │   （step-ca 无证书列表 API，台账必须自建）
   ├─ step-ca Go SDK：生成 OTT → Sign / Renew / Revoke
   ├─ 密钥策略：生成密钥对+CSR → 签发 → 私钥仅下发一次（当前策略）
   └─ 定时任务（规划）：到期扫描、提醒、自动续期
   ▼  HTTPS + provisioner OTT / mTLS
step-ca (官方镜像, :9000)
   ├─ root + intermediate CA，密钥加密存于卷 /home/step
   └─ provisioner "certquay" (JWK/ES256) + "acme"
```

**分工原则**：step-ca 负责密码学与签发引擎；CertQuay 只做业务层
（台账、鉴权、项目权限、UI），不重复造 CA。

### 3.1 技术栈

| 层 | 技术 | 说明 |
|---|---|---|
| 前端 | React + Vite（TypeScript） | dev 模式代理 `/api` → `:8080`；生产打包为静态文件 |
| 适配层 | Go + step-ca SDK (`ca.Client`) + SQLite | OTT 生成、SDK 调用封装、台账 CRUD |
| CA | `smallstep/step-ca:latest` | 官方镜像，docker compose 编排 |
| 部署 | docker-compose | step-ca + server 两容器；SQLite 免独立 DB 容器 |

## 4. step-ca API 清单（源码核实，v0.30.2）

所有路径同时挂载于 `/` 与 `/1.0` 下。

### 4.1 证书生命周期（核心）

| 接口 | 方法 | 认证 | 用途 |
|---|---|---|---|
| `/sign` | POST | OTT（一次性 token，provisioner JWK 签出） | 提交 CSR → 签发 |
| `/renew` | POST | mTLS（未过期的旧证书） | 续期 |
| `/rekey` | POST | mTLS | 续期 + 换新密钥对 |
| `/revoke` | POST | OTT 或 mTLS（序列号须匹配） | 吊销（被动吊销，入 CRL/OCSP） |
| `/crl` | GET | 无 | 吊销列表 |

### 4.2 CA 信息与信任链

| 接口 | 方法 | 用途 |
|---|---|---|
| `/health` | GET | 健康检查（前端状态页） |
| `/roots` `/roots.pem` | GET | 根证书（分发给客户端建立信任） |
| `/intermediates` `.pem` | GET | 中间证书链 |
| `/provisioners` | GET | provisioner 列表（可映射为项目列表） |
| `/version` `/federation` | GET | 版本 / 联邦信任根 |

### 4.3 ACME 与管理

- `/acme/...`：标准 ACME（HTTP-01 / DNS-01 / TLS-ALPN-01），certbot/acme.sh 可直连
- `/admin/...`：provisioner / admin / policy 管理；需配置 `enableAdmin`，
  admin bearer token 认证（admin JWK 签发）

### 4.4 缺口（CertQuay 自建部分）

| 缺口 | 对策 |
|---|---|
| ❌ 证书列表 / 按序列号查询 API | 适配层台账落库（每次签发记录），按项目组织、搜索、打标签 |
| ❌ 用户登录 / 项目权限 | 适配层业务鉴权；provisioner token 由适配层持有代签 |
| ❌ 密钥集中保管 | 见 §6 密钥策略权衡 |

### 4.5 OTT 签发流程（JWK provisioner）

1. 从 `/provisioners` 取得 provisioner 的 `encryptedKey`（JWE）
2. 用 provisioner 密码解密得到 ES256 私钥（`jose.Decrypt`）
3. 构造 JWT：`iss`=provisioner 名、`sub`=证书主体（CN/SAN）、
   `aud`=CA 的 sign audience、`sans` 声明、短有效期、唯一 `jti`（防重放）
4. 私钥签名 → 作为 `/sign` 请求体的 `ott` 字段提交 CSR

> SDK 侧函数：`ca.NewClient` / `client.Sign` / `client.Renew` /
> `client.Revoke` / `client.Roots` / `client.Health`；
> JWK/JWE 处理在 `go.step.sm/crypto/jose`。

## 5. 部署方案

### 5.1 官方镜像（源码核实）

| 镜像 | 用途 |
|---|---|
| `smallstep/step-ca:latest`（或固定版本） | 标准版，内置 step CLI + cloud KMS 插件 |
| `smallstep/step-ca:hsm` | HSM/PCSC 场景 |

- 多架构：amd64 / 386 / arm / arm64
- 非 root 用户 `step` 运行；数据卷 `/home/step`（配置、密钥、badger DB）
- 默认监听 `:9000`（HTTPS）
- **自动初始化**：无 `config/ca.json` 时，凭 `DOCKER_STEPCA_INIT_*` 环境变量
  自动执行 `step ca init`；密码支持 `*_PASSWORD_FILE` 指向 Docker secret
- 首次启动日志打印一次 provisioner 管理密码（随后临时文件删除，务必保存）

### 5.2 docker-compose（已落地）

```yaml
services:
  step-ca:   # 官方镜像，零定制
    image: smallstep/step-ca:latest
    ports: ["9000:9000"]
    volumes: [step-data:/home/step]
    environment:
      DOCKER_STEPCA_INIT_NAME: "CertQuay CA"
      DOCKER_STEPCA_INIT_DNS_NAMES: "localhost,step-ca"
      DOCKER_STEPCA_INIT_PROVISIONER_NAME: "certquay"
      DOCKER_STEPCA_INIT_PASSWORD_FILE: /run/secrets/ca_password
      DOCKER_STEPCA_INIT_ACME: "true"
    secrets: [ca_password]
  server:    # 自研适配层，唯一需要自写 Dockerfile 的服务
    build: ./server
    ports: ["8080:8080"]
    environment:
      CERTQUAY_CA_URL: https://step-ca:9000
    volumes: [server-data:/data]
```

### 5.3 环境踩坑记录（Debian 13）

| 问题 | 解决 |
|---|---|
| 只有 docker CLI 无引擎 | `sudo apt install docker.io containerd` + `systemctl enable --now docker` |
| socket permission denied | `sudo usermod -aG docker $USER` 后**重新登录**（组变更不作用于旧会话；临时用 `newgrp docker` / `sg docker -c "…"`） |
| Docker Hub 拉取超时（国内网络） | `/etc/docker/daemon.json` 配 `registry-mirrors`：`docker.m.daocloud.io`、`docker.1ms.run`、`dockerproxy.net`（实测可达；`dockerhub.icu` 已失效） |
| Go 官方 proxy 不通 | `GOPROXY=https://goproxy.cn,direct`（goproxy.io、阿里云镜像亦可） |

## 6. 密钥保管策略（待定权衡）

| 模式 | 流程 | 优点 | 缺点 |
|---|---|---|---|
| **A. 仅下发一次**（当前采用） | 后端生成密钥+CSR → 签发 → 私钥随响应下发一次，不落盘 | 后端不存私钥，泄露面小 | 无法重复下载；丢失需重签 |
| B. 加密集中保管 | 私钥用主密钥加密后存台账 DB | 随时下载、集中管理方便 | 需主密钥管理（KMS/口令），泄露面大 |
| C. 客户端生成 CSR | 浏览器/客户端本地生成密钥，只上传 CSR | 私钥永不离开用户端，最安全 | 与"集中保存"需求冲突 |

> 后续可做成项目级可配置策略；模式 B 需引入主密钥（环境变量/文件/KMS）。

## 7. 实施路线

### M1 — 最小可用原型（✅ 已完成，2026-12-02）
- [x] 项目命名、README、docker-compose
- [x] step-ca 容器启动并验证 `/health` OK（root 指纹见容器日志）
- [x] provisioner `certquay`(JWK) + `acme` 就绪；密码存 `secrets/`（0600）
- [x] Go 模块引入 step-ca SDK v0.30.2
- [x] server：SQLite 台账（modernc.org/sqlite，纯 Go 免 CGO）+ OTT 生成 + `/api/certificates` 签发/列表/下载
- [x] server：透传 health/roots + mTLS renew + OTT revoke + 到期查询 `/api/expiring`
- [x] web：React+Vite（TS）初始化，证书列表 + 签发表单 + 私钥一次性下载 + 续期/吊销 + 到期提醒
- [x] 编译验证 + 前后端与真实 CA 联调（签发→列表→下载→续期→吊销全链路跑通，含浏览器 UI 验证）
- [x] `.gitignore`（secrets/、*.key、*.db 等不入库）

#### M1 联调踩坑记录

| 问题 | 原因与解决 |
|---|---|
| OTT 401 `provisioner not found or invalid audience` | JWS 头缺少 `kid`。CA 按 `iss + ":" + kid` 查找 provisioner，`jose.NewSigner` 必须 `WithHeader("kid", <provisioner kid>)`；kid 来自 `/provisioners` 的 `GetEncryptedKey()`，不是解密后 JWK 里缺失的 KeyID |
| OTT audience 格式 | CA 端 `GetAudiences` 用 **DNS 名去端口**（`https://localhost/1.0/sign`），匹配时 `stripPort`。客户端用 `https://<CA主机名>/1.0/sign`（不带端口）即可 |
| 签发 403 duration 超限 | provisioner 默认 claims `maxTLSCertDuration=24h`（+1m 容差）。请求 720h 被拒；改默认 24h，长有效期需调 provisioner claims（M2 /admin） |
| `jose.Signed(...).Claims(...)` 序列化 | go.step.sm/crypto 底层是 go-jose **v3**：用 `CompactSerialize()`（v4 才有 `Serialize()`） |
| 私钥 PEM | `pemutil.Serialize(priv, pemutil.WithPKCS8(true))` 输出 PKCS#8 |
| root 信任引导 | 首次用 `CERTQUAY_ROOT_FINGERPRINT`（容器日志）经 `/root/<sha256>` TOFU 引导，成功后缓存 `data/root_ca.pem`，后续启动免指纹 |

#### M1 实现结构（已落地代码）

```
server/
├── main.go                    # 环境变量配置、root 引导/缓存、默认项目、路由装配
└── internal/
    ├── caclient/client.go     # CA 封装：
    │   ├ New()                #   root PEM 或指纹二选一建立信任
    │   ├ loadSigner()         #   懒加载：/provisioners 取 kid → ProvisionerKey(kid)
    │   │                      #   → jose.Decrypt(JWE, 密码) → ES256 signer（头带 kid）
    │   ├ token()              #   OTT：iss/sub/aud/sans/exp(5m)/nbf/iat/jti(16B hex)
    │   ├ Sign()               #   ECDSA P-256 + CSR（SAN 自动分类 DNS/IP/email/URI）
    │   ├ Renew()              #   X509KeyPair(chain, key) 作 mTLS transport
    │   └ Revoke()             #   OTT sub=十进制序列号，Passive:true
    ├── store/store.go         # SQLite（modernc.org/sqlite，WAL，单连接）：
    │   │                      #   projects / certificates 两表；私钥不落盘
    │   └ ExpiringSoon()       #   到期查询；列表时惰性刷新 expired 状态
    └── api/api.go             # 9 个 /api 端点（Go 1.22 ServeMux 方法+路径参数）
web/src/
├── App.tsx                    # 签发表单 / 台账表格（筛选）/ 一次性私钥面板 / 到期横幅
├── api.ts                     # fetch 封装 + TS 类型 + Blob 下载
└── app.css                    # 深色主题
```

设计决策记录：
- **台账 status 惰性刷新**：查询时 `UPDATE ... WHERE not_after < now`，M1 不引入定时任务（M2 再做扫描）
- **续期需上传私钥**：模式 A 下服务端无私钥，mTLS /renew 只能由持有者提供；与"自动续期"目标冲突，M2 需结合 §6 模式 B 或 rekey 方案
- **duration 上限**：受 provisioner claims 约束（默认 24h），前端只提供 ≤24h 选项；更长有效期走 M2 /admin 调 claims
- **单写者 SQLite**：`SetMaxOpenConns(1)` + WAL + busy_timeout，避免锁竞争；M3 可选换 Postgres

### M2 — 管理能力
- [ ] 项目 CRUD（provisioner ↔ 项目映射，`/admin` API）
- [ ] 登录鉴权 + 项目级权限
- [ ] 到期扫描、提醒、自动续期（`renew --daemon` 思路服务端化；需先解决模式 A 下服务端无私钥的问题，见 M1 设计决策）
- [ ] 证书详情解析展示（SAN / EKU / 序列号 / 有效期）
- [x] 吊销操作（M1 已实现）+ [ ] CRL 展示
- [x] 到期提醒查询（M1 `/api/expiring` + 前端横幅）
- [ ] provisioner claims 管理（有效期上限等，当前默认 24h）

### M3 — 生产化
- [ ] server Dockerfile + 前端静态文件打包进同镜像
- [ ] 私钥保管策略可配置（§6）
- [ ] 台账换 Postgres（可选）、备份策略
- [ ] 审计日志、操作记录

## 8. 安全注意事项

- CA 密钥卷（`step-data`）与 `secrets/` 目录权限最小化；`secrets/` 不入 git
- provisioner 密码只在首次启动日志出现一次，已存 `secrets/provisioner_password.txt`
- OTT 短有效期 + 唯一 `jti`，防重放；适配层不向前端暴露 provisioner 私钥
- 私钥下载走一次性响应；生产环境全链路 HTTPS
- step-ca `/admin` API 默认关闭，开启前先设计好 admin 权限模型