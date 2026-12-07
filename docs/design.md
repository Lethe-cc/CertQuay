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
   ├─ 密钥策略：生成密钥对+CSR → 签发 → 私钥 AES-256-GCM 加密托管（§6 模式 B）
   ├─ 信任根：只读面板 + 外部信任锚登记 + 签名链校验（§7 A+B）
   └─ 定时任务（规划）：到期扫描、提醒、自动续期
   ▼  HTTPS + provisioner OTT / mTLS
step-ca (官方镜像, :9000)
   ├─ root + intermediate CA，密钥加密存于卷 /home/step
   └─ provisioner "certquay" (JWK/ES256) + "acme"
```

**分工原则**：step-ca 负责密码学与签发引擎；CertQuay 只做业务层
（台账、鉴权、项目权限、UI），不重复造 CA。

```plantuml
@startuml
skinparam componentStyle rectangle
skinparam defaultFontSize 12

actor "🖥️ 浏览器" as UI
package "certquay-server :8080（Go，单容器/单二进制）" {
  [webui\n内嵌前端静态资源] as WUI
  [api\n/api/* handlers] as API
  [caclient\nOTT / Sign / Renew / Revoke / 信任引导] as CL
  [keyvault\nAES-256-GCM 私钥托管] as KV
  database "store\nSQLite 台账" as ST
}
package "step-ca :9000（certquay/ca 镜像）" {
  [签发引擎\nroot + intermediate] as ENG
  [provisioner certquay\nJWK / ES256] as PRV
}
database "卷 server-data\ncertquay.db · root_ca.pem" as V1
database "卷 step-data\nCA 密钥 · ca.json" as V2
folder "secrets/（bind mount）" {
  [provisioner 密码 · vault 主密钥] as SEC
}

UI --> WUI : /（UI）
UI --> API : /api/*
API --> CL
API --> ST
API --> KV
CL --> ENG : HTTPS + OTT/mTLS
CL --> PRV
ST ..> V1 : 持久化
ENG ..> V2 : 持久化
KV ..> SEC : 读主密钥
CL ..> SEC : 读密码
@enduml
```

### 3.1 技术栈

| 层 | 技术 | 说明 |
|---|---|---|
| 前端 | React + Vite（TypeScript） | dev 模式代理 `/api` → `:8080`；生产打包为静态文件 |
| 适配层 | Go + step-ca SDK (`ca.Client`) + SQLite | OTT 生成、SDK 调用封装、台账 CRUD |
| CA | `smallstep/step-ca:latest` | 官方镜像，docker compose 编排 |
| 部署 | docker-compose | step-ca + server 两容器；SQLite 免独立 DB 容器 |

### 3.2 台账数据模型（SQLite）

```plantuml
@startuml
skinparam defaultFontSize 12
hide circle
skinparam linetype ortho

entity projects {
  *id : int
  --
  *name : text <<UK>> default 不可删
  provisioner : text 目前所有项目共用 certquay
  description : text
}
entity certificates {
  *id : int
  --
  *project_id : int <<FK>>
  anchor_id : int 0=未命中锚
  *serial : text <<UK>>
  common_name : text
  sans : text 逗号分隔
  not_before / not_after : timestamp
  status : text active | revoked | expired
  fingerprint : text SHA256
  cert_pem / chain_pem : text
  external : int 1=导入纳管 禁续期/吊销
  issuer / subject : text
  is_ca : int
  key_algorithm : text RSA-2048 / ECDSA-P-256
  key_escrow : text AES-256-GCM 密文 空=未托管
  revoked_at : timestamp
}
entity trust_anchors {
  *id : int
  --
  name : text
  subject : text
  *fingerprint : text <<UK>> 自签根 登记去重
  cert_pem : text
}
entity project_roots {
  *project_id : int <<FK>>
  *fingerprint : text 本 CA 根或已登记锚
}

projects ||--o{ certificates : 1:N 归属
projects ||--o{ project_roots : 关联信任根
trust_anchors ||--o{ project_roots : 按 fingerprint 关联
trust_anchors |o..o{ certificates : 链校验命中 anchor_id
@enduml
```

### 3.3 证书生命周期状态机

```plantuml
@startuml
skinparam defaultFontSize 12
[*] --> active : 签发（POST /api/certificates）
[*] --> active : 导入外部证书（external=1，仅纳管）
state active {
  active : 可下载 / 续期 / 吊销 / 托管私钥
}
active --> expired : not_after < now（列表时惰性刷新）
active --> active : 续期（仅本 CA 签发）\nmTLS /renew 同记录更新序列号与有效期，不换钥
active --> revoked : 吊销（仅本 CA 签发）\nOTT /revoke 入 CRL，不可恢复
active --> [*] : 取消纳管（DELETE 仅删台账）\nexternal 可直接删；本 CA 有效证书须先吊销否则 409
revoked --> [*] : 取消纳管
expired --> [*] : 取消纳管
note right of revoked
  取消纳管只删台账记录，
  不影响 CA 侧证书效力
end note
@enduml
```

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
| `/roots` `/roots.pem` | GET | **仅根证书**（⚠️ 不含中间；分发完整信任需自行拼接 `/intermediates.pem`，见 §7） |
| `/intermediates` `.pem` | GET | 中间证书链 |
| `/provisioners` | GET | provisioner 列表（可映射为项目列表） |
| `/version` `/federation` | GET | 版本 / 联邦信任根（`/federation` 同样只返回根） |

### 4.3 ACME 与管理

- `/acme/...`：标准 ACME（HTTP-01 / DNS-01 / TLS-ALPN-01），certbot/acme.sh 可直连
- `/admin/...`：provisioner / admin / policy 管理；需配置 `enableAdmin`，
  admin bearer token 认证（admin JWK 签发）

### 4.4 缺口（CertQuay 自建部分）

| 缺口 | 对策 |
|---|---|
| ❌ 证书列表 / 按序列号查询 API | 适配层台账落库（每次签发记录），按项目组织、搜索、打标签 |
| ❌ 用户登录 / 项目权限 | 适配层业务鉴权；provisioner token 由适配层持有代签 |
| ❌ 密钥集中保管 | 见 §6 密钥策略权衡（✅ 模式 B 已实现） |
| ❌ 在线新建信任根 / 多根管理 | 单实例只有一套根；查看/登记/校验见 §7 A+B（✅），多实例见 §7.4 C（暂缓） |

### 4.5 OTT 签发流程（JWK provisioner）

1. 从 `/provisioners` 取得 provisioner 的 `encryptedKey`（JWE）
2. 用 provisioner 密码解密得到 ES256 私钥（`jose.Decrypt`）
3. 构造 JWT：`iss`=provisioner 名、`sub`=证书主体（CN/SAN）、
   `aud`=CA 的 sign audience、`sans` 声明、短有效期、唯一 `jti`（防重放）
4. 私钥签名 → 作为 `/sign` 请求体的 `ott` 字段提交 CSR

```plantuml
@startuml
skinparam defaultFontSize 12
autonumber
actor "浏览器" as B
participant "api（server）" as API
participant "caclient" as CC
participant "keyvault" as KV
database "store（SQLite）" as ST
participant "step-ca" as CA

B -> API : POST /api/certificates\n{cn, sans, duration, purpose, escrowKey}
API -> CC : Sign(SignRequest)
CC -> CA : GET /provisioners（取 kid）
CA --> CC : encryptedKey（JWE）
CC -> CC : jose.Decrypt(JWE, provisioner 密码)\n→ ES256 私钥
CC -> CC : 生成 ECDSA P-256 密钥对 + CSR
CC -> CC : 构造 OTT JWT\n（iss/sub/aud/sans/jti/exp 5m，头带 kid）
CC -> CA : POST /sign {csr, ott, notBefore, templateData}
CA --> CC : 签发的 leaf 证书
CC --> API : result（cert, keyPair）
alt escrowKey = true（默认）
  API -> KV : Encrypt(私钥, vault 主密钥)
  KV --> API : 密文
end
API -> ST : 记录台账（含 key_escrow 密文）
API --> B : 201 {certificate, privateKey, warning}
note over API, B
  托管时私钥入库后仍回显一次；
  未托管（模式 A）仅此一次，立即保存
end note
@enduml
```

> SDK 侧函数：`ca.NewClient` / `client.Sign` / `client.Renew` /
> `client.Revoke` / `client.Roots` / `client.Health`；
> JWK/JWE 处理在 `go.step.sm/crypto/jose`。

### 4.6 证书用途（EKU）、生效时间与 Subject O/OU（✅ 已实现，2026-12-03）

**源码核实的两条关键结论（v0.30.2）**：

1. **EKU 无法纯客户端定制**。`/sign` 虽有 `templateData` 字段，但
   `authority/provisioner/options.go` 的 `CustomTemplateOptions` 在
   provisioner **未配置自定义模板**时直接短路——用户 templateData 被忽略，
   永远套用内置 `DefaultLeafTemplate`（写死 `serverAuth+clientAuth`）。
   CSR 里写 EKU 同样无效（CA 不照抄 CSR）。因此用途区分**必须**给
   provisioner 配模板，没有第二条 API 路径。
2. **notBefore 可以自定义**。`api.SignRequest.NotBefore` →
   `profileDefaultDuration.Modify` 优先采用请求值（显式传入时不再 backdate）；
   `validityValidator` 只要求 notAfter 在未来、时长在 min/max 内，
   **过去的 notBefore 合法**——脚本里 faketime 的场景走 API 一个字段即可。
3. **CSR 的 O/OU 不会自动进证书**。JWK provisioner 用
   `x509util.CreateTemplateData(commonName, sans)`（crypto@v0.77.1
   templates.go）构造模板数据，`.Subject` **只含 token claims 里的 CN**；
   CSR Subject 的 Organization/OU 在模板路径下被丢弃。必须经
   `templateData` 显式传递（`.Insecure.User.organization` 等）并在模板里
   显式构造 subject 对象（O/OU 字段名为 `organization`/`organizationalUnit`，
   见 x509util/name.go）。

**实现**（对齐 `test/gen-cert.sh` 的 server_ext / client_ext 语义）：

- `deploy/leaf-template.json`：按 `.Insecure.User.purpose` 分支的证书模板——
  `server` → KU digitalSignature+keyEncipherment / EKU serverAuth；
  `client` → KU digitalSignature / EKU clientAuth；缺省 → 双 EKU（兼容旧行为）；
  另按 `.Insecure.User.organization/organizationalUnit` 分支显式构造 subject
  （否则 `{{ toJson .Subject }}` 仅 CN）
- `deploy/apply-ca-template.sh`：幂等注入 ca.json 的
  `provisioners[certquay].options.x509.template` 并重启 CA（重建卷后需重跑）
- 后端 `SignRequest.Purpose/NotBefore/Organization/OrganizationalUnit` →
  `/sign` 的 `templateData`/`notBefore`；API 校验 purpose 枚举、RFC3339、
  「notBefore+duration 须仍在未来」
- 前端签发表单：用途下拉 + 可选生效时间（datetime-local）+
  可选组织 O / 部门 OU 输入框；
  详情面板用途从证书 PEM 的 EKU OID 识别（导入证书同样显示）
- 台账展示 O/OU：API 响应附 `organization`/`organizationalUnit` 数组
  （`fillSubjectParts` 从 PEM 现解析，**不落库**，导入的外部证书同样识别）；
  仅详情面板单独成项（行内不显示，保持列表简洁）
- **san.conf 一键导入**（`web/src/opensslConf.ts`，纯前端解析）：签发表单顶部
  选择 openssl req 配置 → 提取 `distinguished_name` DN 段的 CN/O/OU、
  `req_extensions` 扩展段的 `subjectAltName`（支持 `@section` 引用与内联
  `DNS:…` 写法）与 `extendedKeyUsage` → 自动填表；不可映射字段
  （default_bits/CA:TRUE 等）以警告提示，不阻断导入

安全说明：用户 templateData 虽可注入模板变量，但 CN/SAN 仍由 OTT claims
验证器强制，无法越权签其他域名；中间 CA 无 EKU 限制（EKU: None, pathlen=0），
任意叶子 EKU 可签。ECDSA 密钥下 keyEncipherment 无实际作用（ECDHE 不用），
为对齐脚本语义 server 证仍携带，无害。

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

### 5.2 docker-compose（已落地，容器化一键部署）

两个服务均本地构建（`certquay/ca:local`、`certquay/server:local`）；CA 用官方镜像
的 entrypoint 完成 init 后离线注入 claims/模板，前端内嵌进 server 单端口提供 UI+API。
完整编排见仓库根 `docker-compose.yml`，部署步骤见 [deployment.md §3.0](deployment.md)。

```yaml
services:
  step-ca:   # 本地镜像：FROM smallstep/step-ca + ca/entrypoint.sh（自动 init + 注入）
    build: { context: ., dockerfile: ca/Dockerfile }
    ports: ["9000:9000"]
    volumes: [step-data:/home/step, "./secrets:/run/secrets:ro"]
    environment:
      DOCKER_STEPCA_INIT_NAME: "CertQuay CA"
      DOCKER_STEPCA_INIT_DNS_NAMES: "localhost,step-ca,127.0.0.1"
      DOCKER_STEPCA_INIT_PROVISIONER_NAME: "certquay"
      DOCKER_STEPCA_INIT_PASSWORD_FILE: /run/secrets/ca_password.txt
      DOCKER_STEPCA_INIT_ACME: "true"
      CERTQUAY_MAX_DUR: "867240h"
  server:    # 本地镜像：多阶段内嵌 web/dist，单端口 UI + API，首启自动 TOFU 引导
    build: { context: ., dockerfile: server/Dockerfile }
    ports: ["8080:8080"]
    volumes: [server-data:/data, "./secrets:/secrets"]
    environment: { CERTQUAY_CA_URL: "https://step-ca:9000" }
    depends_on:
      step-ca: { condition: service_healthy }
```

```plantuml
@startuml
skinparam defaultFontSize 12
left to right direction
actor "🖥️ 浏览器" as BR
node "宿主机" {
  node "容器 certquay-step-ca\ncertquay/ca:local" as C1 {
    component "certquay-entrypoint.sh\n首启 step ca init\n幂等注入 max-dur 与模板" as EP
    component "step-ca :9000" as SC
    EP ..> SC : 启动前离线改 ca.json
  }
  node "容器 certquay-server\ncertquay/server:local（uid 1000）" as C2 {
    component "certquay-server :8080\nUI + /api + 台账 + keyvault" as SRV
  }
  database "卷 certquay_step-data\n/home/step" as SD
  database "卷 certquay_server-data\n/data" as SV
  folder "./secrets bind mount" {
    artifact "ca_password\nprovisioner_password\nvault_key（首启回写）" as SECD
  }
}
BR --> SRV : http://localhost:8080
SRV --> SC : https://step-ca:9000\nOTT/mTLS，TOFU 引导后严格校验
C1 --> SD
C2 --> SV
C1 ..> SECD : 只读
C2 ..> SECD : 读写
note bottom of C1 : depends_on：step-ca healthy 后才启动 server
@enduml
```

> 部署相关的完整视图（首启时序、容器/卷拓扑）另见
> [deployment.md §3.0](deployment.md) 的 PlantUML 图。

### 5.3 环境踩坑记录（Debian 13）

| 问题 | 解决 |
|---|---|
| 只有 docker CLI 无引擎 | `sudo apt install docker.io containerd` + `systemctl enable --now docker` |
| socket permission denied | `sudo usermod -aG docker $USER` 后**重新登录**（组变更不作用于旧会话；临时用 `newgrp docker` / `sg docker -c "…"`） |
| Docker Hub 拉取超时（国内网络） | `/etc/docker/daemon.json` 配 `registry-mirrors`：`docker.m.daocloud.io`、`docker.1ms.run`、`dockerproxy.net`（实测可达；`dockerhub.icu` 已失效） |
| Go 官方 proxy 不通 | `GOPROXY=https://goproxy.cn,direct`（goproxy.io、阿里云镜像亦可） |

## 6. 密钥保管策略（✅ 模式 B 已实现，2026-12-03）

| 模式 | 流程 | 优点 | 缺点 |
|---|---|---|---|
| A. 仅下发一次（可回退） | 后端生成密钥+CSR → 签发 → 私钥随响应下发一次，不落盘 | 后端不存私钥，泄露面小 | 无法重复下载；丢失需重签 |
| **B. 加密集中保管（当前默认）** | 私钥用主密钥 AES-256-GCM 加密后存台账 DB（`key_escrow` 列，base64(nonce‖密文)） | 随时下载、免上传续期、为自动续期铺路 | 需主密钥管理，泄露面大 |
| C. 客户端生成 CSR | 浏览器/客户端本地生成密钥，只上传 CSR | 私钥永不离开用户端，最安全 | 与"集中保存"需求冲突 |

已落地的模式 B 实现（`server/internal/keyvault`）：
- **主密钥**：base64 32 字节存 `secrets/vault_key.txt`（首次启动自动生成，0600）；
  `CERTQUAY_VAULT_KEY_FILE` 可改路径，设为 `off` 禁用保管回到模式 A。
  主密钥与 DB 分离存放，丢失则密文不可恢复，需离线备份
- **签发默认托管**（`escrowKey` 缺省 true，可按请求/前端勾选取消）；响应仍下发私钥一次
- **外部证书可补录托管**：`PUT /api/certificates/{id}/key` 上传私钥，先校验公钥与证书
  匹配（RSA/ECDSA/Ed25519），再统一转 PKCS#8 加密；不支持带口令的加密私钥
- **下载/删钥**：`GET/DELETE /api/certificates/{id}/key`；JSON 响应只暴露 `keyEscrowed`
  布尔，密文绝不出库
- **续期联动**：已托管证书 `POST /renew` 可省略 privateKey，服务端解密代提（不换钥），
  为 M2 自动续期扫除障碍
- 未做二次口令/项目级权限（内部工具，依赖部署边界）；M2 鉴权后建议对 /key 加项目权限；
  后续可升级为项目级策略配置或 KMS 主密钥

## 7. 信任根管理（✅ A+B+项目关联已实现，2026-12-03；C 暂缓）

> 需求起点：「能否新建/管理信任根？」结论：**管理可以做（查看/登记/校验），
> 新建只能靠多实例**。step-ca 没有在线新建根的 API，一个实例只有一套根；
> 删卷重初始化 = 换根（破坏性，不做 UI 按钮）。三方向分析见
> [trust-roots-plan.md](trust-roots-plan.md)，已按决策实施 A+B。

### 7.1 A — 信任根面板（只读）

- `GET /api/roots/info`：解析 `caclient.Roots()` 返回的 PEM，逐张给出
  `{subject, commonName, fingerprint, notBefore, notAfter, isCA, selfSigned, keyAlgorithm, certPem}`
- **关键坑**：step-ca `/roots` 与 `/federation` **只返回根证书**，且 SDK `ca.Client`
  没有 Intermediates() 方法 → `caclient.Roots()` 额外裸 HTTPS GET `/intermediates.pem`
  （复用 TLS 信任池，10s 超时 / 1MB 上限，失败静默降级为仅根），拼接后
  `GET /api/roots` 下载与面板展示都是**根 + 中间**完整 bundle
- 前端：RootsPanel 为**侧栏可折叠卡片**（与签发/导入同款 CollapsibleCard，
  受控开合存 localStorage `roots` 键；点标题行开合，台账根名跳转自动展开），
  本 CA 根（根·自签）/ 中间 CA 卡片，
  查看 PEM / 复制指纹 / 下载 PEM；无新表、纯只读

### 7.2 B — 外部信任锚 + 签名链校验

数据模型（自动迁移，旧库增列忽略 duplicate column）：

```sql
CREATE TABLE trust_anchors (
  id, name, subject, fingerprint UNIQUE,
  not_before, not_after, cert_pem, created_at
);
ALTER TABLE certificates ADD COLUMN anchor_id INTEGER NOT NULL DEFAULT 0;
```

- **登记**（`POST /api/anchors`）：仅收**单张自签 CA 证书**
  （`IsCA && CheckSignatureFrom(self)==nil`），中间证书拒绝（提示登记其根）；
  SHA256 指纹去重（重复 409）；名称可选，默认取 CN
- **链校验** `matchTrust(leaf, chain)`（`server/internal/api/roots.go`）：
  - 受信根集合 = 本 CA root（source=`ca`）+ 全部登记锚（source=`anchor`）
  - 候选池 = 证书自带链 + 本 CA intermediate + **全部受信根本身**
    （⚠️ step-ca 签发返回的链不含根，根必须入池否则最后一跳
    intermediate→root 验签失败）
  - 沿 `CheckSignatureFrom` 向上走 ≤10 跳（防环/防超长链），命中根指纹即可信；
    叶子本身是受信根（导入了根证书）走捷径直接命中
  - **只验签名衔接**，不验有效期/吊销（由台账状态列单独展示）
- **触发时机**：签发/导入落库后自动校验；`POST /api/certificates/{id}/verify`
  手动重验；**锚增删后 `reverifyAll()` 全台账重校验**（存量导入证书立即
  反映最新信任结论，删除锚时命中证书改挂其他锚或归零，证书记录不删）
- **边界（重要）**：信任锚只影响台账校验结论与 ⚓ 展示，**不参与签发、
  不改变系统 TLS 信任**——对外分发的信任根始终只有本 CA（`GET /api/roots`）；
  外部证书依旧不能续期/吊销
- 前端：锚列表（命中数「N 张证书命中」）+ 登记表单（名称 + PEM 粘贴/文件）+
  删除确认（提示命中数）；台账行 `⚓锚名` 标记（tooltip 说明）；
  详情面板「信任锚」字段 + 🛡️ 校验链按钮与结论

### 7.3 A+B 联调踩坑记录

| 问题 | 原因与解决 |
|---|---|
| 信任根下载只有 1 张证书 | step-ca `/roots` 只返回根；SDK 无 Intermediates() → 裸 GET `/intermediates.pem` 拼接（§7.1） |
| 本 CA 证书链校验失败（ECDSA verification failure） | 候选池缺受信根本身：step-ca 链不含根，最后一跳找不到签发方 → 根入池 |
| 登记锚后存量证书「0 张命中」 | 校验只在导入时跑过 → 锚增删后 `reverifyAll()` 全量重校验 |
| 删锚后展开详情仍显示旧 ⚓ / 旧校验结论 | 前端 detail/verify state 缓存 → CertRow `useEffect` 随刷新同步 detail；CertDetail `useEffect` 在 anchorId/status/notAfter 变化时清空 verify |
| 侧栏折叠开关点了「没反应」（状态翻转两次） | main.tsx 用 React StrictMode，dev 下 setState updater 双调用；localStorage 写副作用放在 updater 里被执行两次 → 副作用一律移到 updater 外（CollapsibleCard.toggle / setRootsOpen） |
| 每次刷新台账先显示证书、根行晚一帧插进来 | 旧 refresh 分两批 setState（先证书后 projectRoots）→ 改为先取项目列表，其余接口 + 各项目根一个 `Promise.all`，全部到齐后单批提交，台账无中间态 |

### 7.4 项目 ↔ 信任根关联（✅ 已实现，2026-12-03）

> 需求：「台账中自动把信任根列表对应的 rootca 插入项目（如 XXE）；OBB 上传
> client/server 证书 + rootca 后，自动把 rootca 加入当前信任根列表」。

数据模型（自动迁移）：

```sql
CREATE TABLE IF NOT EXISTS project_roots (
  project_id INTEGER NOT NULL,
  fingerprint TEXT NOT NULL,       -- 本 CA 根或 trust_anchors 的 SHA256
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (project_id, fingerprint)
);
```

- **不存证书副本**：只存指纹引用，展示时 `resolveRootCert(fp)` 先查本 CA 根链
  再查 trust_anchors；锚被删时 `DeleteTrustAnchor` 级联清理指向该指纹的关联；
  历史孤儿关联在 🛡️ 面板「已失效的项目关联」区列出供解除。
  删项目级联清关联（`DeleteProject`）
- API（`roots.go`）：`GET/POST /api/projects/{id}/roots`（POST 幂等
  `INSERT OR IGNORE`，fingerprint 必须能解析到本 CA 根或已登记锚，否则 404）、
  `DELETE /api/projects/{id}/roots/{fp}`
- **自动关联**：
  - 签发落库后 `LinkProjectRoot(project.ID, 本CA根fp)`（api.go Sign）
  - 导入时扫描证书 + 链中的**自签 CA**（`IsCA && CheckSignatureFrom(self)==nil`）：
    非本 CA 根且未登记 → 自动 `AddTrustAnchor`（响应 `anchorsAdded`）；
    全部发现的根（含本 CA 根）按发现顺序 `LinkProjectRoot` 到归属项目
    （响应 `rootsLinked`）；新增锚触发 `reverifyAll()`。失败仅记日志不阻断导入
- 前端（2026-12-03 定稿：**台账分组内显示青色根行**，与 🛡️ 面板信息一致）：
  - 台账：GroupRows 组头显示「{n} 张证书 + {n} 个信任根」，组内根行
    （`ProjectRootRow`）排在证书行之前——⚓ 根名（虚线下划线链接，点击打开
    🛡️ 面板并滚动/高亮对应卡片 2s）+「信任根」标签 + 来源标签（本 CA 根/信任锚）、
    指纹、序列号（前 10 位）、到期/剩余天数、✅/⏰ 状态；操作仅「下载 PEM」「解除关联」（有确认）。
    点行展开只读详情，**与证书详情 CertDetail 对齐**（Subject/组织 O/部门 OU/
    归属项目/签发方/序列号/指纹/算法/类型（根（自签）/中间 CA）/信任锚/
    生效/到期/SANs/关联时间；PEM 默认收起，「查看/隐藏 PEM」「复制 PEM」
    「下载 PEM」「解除关联」按钮排）。补充字段由 `handleListProjectRoots`
    从根证书解析（issuer/serial/O/OU/SANs/isCA/selfSigned，不落库）。青色调
    （`tr.root-row` 背景/左色条 #14b8a6）区分于普通证书行；折叠分组时根行随之隐藏。
    平铺模式（单项目或按项目筛选）同样在顶部显示该项目根行；missing 根显示
    ⚠️「信任根已删除」+ 解除关联。
  - **指纹去重**：与已关联信任根（非 missing）同项目同指纹的证书不再重复显示
    普通行（`rootFps`/`ledgerCerts` 派生，分组与平铺一致，组头计数同步）；
    DB 记录保留，🛡️ 面板仍可管理该锚
  - RootsPanel：本 CA 根卡片 + 锚卡片「🗂️ 插入项目」→ 行内项目下拉直选
    （只列未关联项目）；已关联项目以 🗂️ 金色标签展示在根卡片上，点 ✕ 解除
    （有确认）。关联数据由 App `refresh()` 统一拉取（`projRoots`），面板与台账
    共享，插入/解除后 `run()` 自动刷新两处。历史孤儿关联（missing）在面板
    「⚠️ 已失效的项目关联」区单独列出，可一键解除
- 边界：关联纯属台账展示层，不影响签发/校验/TLS 信任（同 §7.2 边界）

### 7.5 C — 多 CA（每项目独立根，暂缓）

camgr 包用 docker CLI 管理附加 step-ca 实例（容器 + 卷 + 端口 + TOFU 取根 +
claims 对齐），项目绑定实例后签发/续期/吊销走对应 CA。设计与状态机见
[trust-roots-plan.md §C](trust-roots-plan.md)；**未实施**，待决策后动工。

## 8. 实施路线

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
| root 信任引导 | 优先用缓存 `data/root_ca.pem`；其次 `CERTQUAY_ROOT_FINGERPRINT` 经 `/root/<sha256>` 严格引导；两者皆无时自动 TOFU（跳过 TLS 校验取 `/roots.pem` 自签根，打印指纹供核对后落盘缓存），compose 一键部署免手工设指纹 |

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
    │   │                      #   projects / certificates / trust_anchors / project_roots 四表（自动迁移）
    │   └ ExpiringSoon()       #   到期查询；列表时惰性刷新 expired 状态
    ├── keyvault/              # 私钥保管：AES-256-GCM，主密钥文件（§6 模式 B）
    └── api/                   # /api 端点（Go 1.22 ServeMux 方法+路径参数）
        ├── api.go             #   健康/签发/导入/台账/续期/吊销/私钥/项目/到期
        └── roots.go           #   信任根面板 + 信任锚 CRUD + matchTrust 链校验 + 项目↔根关联（§7）
web/src/
├── App.tsx                    # 签发表单 / 导入表单 / 台账表格（筛选/详情）/ 一次性私钥面板 / 到期横幅
├── api.ts                     # fetch 封装 + TS 类型 + Blob 下载
├── i18n.ts                    # 轻量中英文 i18n：中文原文即 key，en 字典 + 后端消息映射；
│                              #   localStorage 记忆 + 浏览器语言检测，React Context 注入 t()
└── app.css                    # 深色主题
```

设计决策记录：
- **台账 status 惰性刷新**：查询时 `UPDATE ... WHERE not_after < now`，M1 不引入定时任务（M2 再做扫描）
- **前端刷新单批提交**：`refresh()` 先取项目列表，再把健康/证书/到期/锚/各项目根
  放进同一个 `Promise.all`（单项目根查询失败按空处理），到齐后一次性 setState——
  根行插入与指纹去重和证书列表同帧生效，避免「先证书后根行」的两段式闪动
- **续期与私钥**：~~模式 A 下服务端无私钥~~ → 已实现 §6 模式 B：托管证书免上传续期（服务端解密代提）；未托管的仍需上传私钥
- **duration 上限**：受 provisioner claims 约束（step-ca 出厂默认 24h）。已通过
  `step ca provisioner update certquay --x509-max-dur=867240h`（99 年）+ SIGHUP 热加载
  把 maxTLSCertDuration 提到 867240h；前端提供 1h/8h/24h/7天/3月(2160h)/1年(8760h)/
  10年(87600h)/99年(867240h) 选项。claims 持久化在 step-data 卷，重建 CA 需重跑
  （README 快速开始 1.5）；API 仍接受任意 Go duration，超限由 CA 拒绝
- **单写者 SQLite**：`SetMaxOpenConns(1)` + WAL + busy_timeout，避免锁竞争；M3 可选换 Postgres
- **分项目管理（台账分组）**：projects 表 M1 已建（含 provisioner 字段），现补齐 CRUD
  （`POST/PUT/DELETE /api/projects`）与证书移动（`PUT /api/certificates/{id}/project`）。
  新建项目继承默认项目的 provisioner，即**项目目前只是台账分组**，签发授权仍共用
  `certquay` provisioner；provisioner ↔ 项目映射（每项目独立 claims/密码）留待
  `/admin` API 打通后实现。删除保护：default 不可删、名下有证书须先移动/取消纳管；
  前端多项目时才显示项目标签 / 归属选择 / 移动按钮，单项目界面保持简洁。
  台账展示：多项目且未按单项目筛选时**按项目分组**，组标题行（项目名 + 证书数）
  可点击折叠/展开，组内行隐藏项目标签避免重复；移动改为行内下拉直选目标项目。
  状态列用图标 ✅/⛔/⏰ 代替文字（悬停 title 保留说明），状态筛选 chip 同样图标化，
  减少界面文字量

### M2 — 管理能力
- [x] 项目 CRUD（台账分组层面：新建/重命名/删除 + 证书移动 + 按项目筛选；
  所有项目暂共用同一 provisioner）；[ ] provisioner ↔ 项目映射（`/admin` API）
- [ ] 登录鉴权 + 项目级权限
- [ ] 到期扫描、提醒、自动续期（`renew --daemon` 思路服务端化；模式 B 托管私钥已就绪，可直接解密代提）
- [x] 证书详情解析展示（SAN / 指纹 / 算法 / Subject DN，行展开面板）
- [x] 签发用途 / 生效时间 / Subject O/OU（§4.6）
- [x] 吊销操作（M1 已实现）+ [ ] CRL 展示
- [x] 到期提醒查询（M1 `/api/expiring` + 前端横幅）
- [x] 信任根管理 A+B（§7：只读面板 + 外部信任锚登记/删除 + 签名链校验 +
  锚变更全台账重校验）+ 项目↔根关联（§7.4：插入项目/自动登记与关联/面板项目标签）；
  [ ] C 多 CA 每项目独立根（camgr，暂缓）
- [ ] provisioner claims 管理（有效期上限等；容器化 CA 镜像 entrypoint 已自动注入
  99 年上限，仅官方镜像手工部署需 `step ca provisioner update`）

### M3 — 生产化
- [x] server Dockerfile + 前端静态文件打包进同镜像（`server/Dockerfile` 多阶段：node
  构建 → `internal/webui` embed dist → alpine 运行；单端口 :8080 提供 UI + API）
- [x] CA 本地镜像 + 一键部署（`ca/Dockerfile`+`entrypoint.sh` 首启自动 init 并离线注入
  max-dur/用途模板；compose 两个服务 `up -d` 起全部，server 首启自动 TOFU 引导免手工指纹）
- [x] 私钥保管策略（§6 模式 B：默认托管可取消，`off` 回退模式 A）；[ ] 项目级策略配置 / KMS 主密钥
- [ ] 台账换 Postgres（可选）、备份策略
- [ ] 审计日志、操作记录
- [x] 部署手册 / 使用手册（[deployment.md](deployment.md) / [user-guide.md](user-guide.md)）

## 9. 安全注意事项

- CA 密钥卷（`step-data`）与 `secrets/` 目录权限最小化；`secrets/` 不入 git
- provisioner 密码只在首次启动日志出现一次，已存 `secrets/provisioner_password.txt`
- OTT 短有效期 + 唯一 `jti`，防重放；适配层不向前端暴露 provisioner 私钥
- 私钥默认 AES-256-GCM 加密托管（主密钥与 DB 分离，密文入库明文不落盘）；未托管的仅随签发响应下发一次；生产环境全链路 HTTPS，M2 鉴权后对 /key 接口加项目权限
- 信任锚登记 ≠ 系统信任：只影响台账链校验结论，不进入 TLS 信任池、不参与签发（§7.2 边界）
- step-ca `/admin` API 默认关闭，开启前先设计好 admin 权限模型