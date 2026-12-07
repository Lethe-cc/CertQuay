# CertQuay 🛳️🔐

> � 文档：[部署手册](docs/deployment.md) · [使用手册](docs/user-guide.md) ·
> [设计方案](docs/design.md)（选型对比、API 清单、密钥策略、信任根、路线图） ·
> [openssl 迁移对照](docs/openssl-migration.md)（gen-cert.sh / *-san.conf 逐项映射） ·
> [导出与 mTLS 配置指导](docs/cert-export-mtls.md)（证书/链/根的区别与两端配置）

证书码头 —— 基于 [step-ca](https://github.com/smallstep/certificates) 的多项目 mTLS 证书管理台。

- **web/** — React + Vite 前端（证书列表、签发、下载、到期提醒）；构建产物内嵌进 server
- **server/** — Go 适配层（封装 step-ca API + SQLite 台账 + 内嵌前端，单端口提供 UI + API）
- **ca/** — CA 镜像（官方 `smallstep/step-ca` + entrypoint 自动 init / 注入 claims 与用途模板）

## 快速开始（Docker 一键部署，推荐）

```bash
# 1. 首次克隆后创建密码文件（secrets/ 不入 git，需本地生成）
#    step-ca init 用同一个密码加密 CA 密钥和 JWK provisioner 密钥，
#    所以两个文件内容相同；权限 0600
mkdir -p secrets && chmod 700 secrets
(umask 077; openssl rand -base64 24 | tr -d '\n' > secrets/ca_password.txt)
cp secrets/ca_password.txt secrets/provisioner_password.txt && chmod 600 secrets/*.txt

# 2. 构建并启动（首次约 3–5 分钟：镜像内自动完成 CA init、99 年上限、用途模板）
docker compose up -d --build

# 3. 打开管理台（UI 与 API 同端口）
#    http://localhost:8080
```

server 首次启动自动 TOFU 引导 CA 信任根（日志打印指纹供核对）并在卷内缓存，
无需手工设置 `CERTQUAY_ROOT_FINGERPRINT`；`secrets/vault_key.txt`（私钥保管主密钥）
在首次签发托管证书时自动生成，**请立即离线备份**。详见
[部署手册 §3.0](docs/deployment.md)。

停止用 `docker compose stop` / `down`（**不要加 `-v`**，否则连 CA 卷一起删＝换根）。

## 快速开始（开发模式）

适合改代码调试：CA 用容器，server `go run`，前端 Vite dev server 热更新（:5173 代理 `/api` → `:8080`）。
开发模式下 §1.5/§1.6 仍需手工执行（若 CA 用的是 `certquay/ca:local` 镜像则已自动完成，直接跳到第 2 步）。

```bash
# 0. 首次克隆后创建密码文件（同上）
mkdir -p secrets && chmod 700 secrets
(umask 077; openssl rand -base64 24 | tr -d '\n' > secrets/ca_password.txt)
cp secrets/ca_password.txt secrets/provisioner_password.txt

# 1. 启动 step-ca（官方镜像时需手工执行 1.5/1.6；certquay/ca 镜像自动完成）
docker compose up -d step-ca

# 1.5 提高签发有效期上限到 99 年（官方镜像且首次时执行）
docker exec -i certquay-step-ca sh -c 'cat > /tmp/pw.txt' < secrets/ca_password.txt
docker exec certquay-step-ca step ca provisioner update certquay \
  --x509-max-dur=867240h --ca-config=/home/step/config/ca.json --password-file=/tmp/pw.txt
docker exec certquay-step-ca rm /tmp/pw.txt
docker kill --signal=HUP certquay-step-ca   # 热加载新 claims

# 1.6 应用用途模板（官方镜像且首次时执行；幂等）
./deploy/apply-ca-template.sh certquay-step-ca

# 2. 启动适配层（默认连接 https://localhost:9000；首次自动 TOFU 引导，无需设指纹；
#    磁盘上有 web/dist 时 :8080 也会直接提供 UI）
cd server && go run .

# 3. 启动前端（:5173 代理 /api -> :8080，热更新）
cd web && npm install && npm run dev
```

浏览器打开 http://localhost:5173（或 server `go run` 且磁盘已有 `web/dist` 时直接开 http://localhost:8080）

> 💡 国内网络：Go 依赖与工具链（go.mod 要求 go ≥ 1.26，本机 go 较旧时会自动下载）用
> `go env -w GOPROXY=https://mirrors.aliyun.com/goproxy/,https://goproxy.cn,direct`
> （goproxy.cn 偶发 TLS handshake failure，阿里云镜像可兜底；注意 `go env -w`
> 要在模块目录外执行，否则也会触发工具链下载）。npm 若在公司网络（TLS 拦截
> npmmirror CDN，报 `UNABLE_TO_GET_ISSUER_CERT_LOCALLY`）改用官方源：
> `npm install --registry=https://registry.npmjs.org`；旧 lockfile 若锁定
> npmmirror 地址需先删除重新生成。docker 权限问题见
> [docs/design.md §5.3](docs/design.md)。

### 使用流程

1. **签发**：左侧表单填 Common Name 与 SANs（支持 DNS / IP / email），选有效期
   （1/8/24 小时、7 天、3 个月、1 年、10 年、最长 99 年；官方 step-ca 镜像需先执行快速开始 1.5
   提高 provisioner 上限，`certquay/ca` 镜像或 Docker 一键部署已自动注入）与用途（通用/服务端/客户端，
   同样由 CA 镜像自动注入模板），可选生效时间（支持回溯过去），点击「🔏 签发」。
   默认勾选「🔐 加密托管私钥」，可取消勾选回到“私钥仅下发一次”模式
2. **私钥保管**：托管时私钥用主密钥 **AES-256-GCM 加密后入库**（台账行带 🔐私钥 标记），
   可随时点行内「私钥」下载、「删钥」移除托管；未托管时签发面板的
   「⬇️ 下载 私钥 + 证书 + 链」**仅此一次**，丢失只能重新签发。
   ⚠️ 主密钥在 `secrets/vault_key.txt`（首次启动自动生成，0600），**请离线备份**，
   丢失则托管私钥无法解密
3. **部署**：服务端用 `证书 + 私钥`，客户端信任 `下载信任根`（root PEM）；
   mTLS 场景客户端同样签发一张证书
4. **续期**：台账行点「续期」——已托管私钥的证书**免上传直接续期**（服务端解密后代提）；
   未托管的需粘贴该证书对应的私钥 PEM（mTLS 续期，不换钥）
5. **吊销**：台账行点「吊销」（被动吊销，进 CRL/OCSP，不可恢复）
6. **取消纳管**：台账行点「取消纳管」仅从台账移除记录（不再跟踪到期），不影响
   已下发的证书文件本身。外部导入证书可直接移除；本 CA 签发的**有效**证书须先吊销
7. **到期提醒**：7 天内到期的证书在页面顶部黄色横幅提示；台账「到期」列的剩余时长
   自适应单位：<60 天按天、<1 年按月+天、更长显示「N 年 M 个月」（悬停可看精确天数）
8. **导入外部证书**：左侧「导入外部证书」支持**文件导入**（点击选择或拖拽，可多选，
   兼容 `.crt` / `.cer` / `.der` / `.pem` / `.p7b`，PEM / DER / PKCS#7 编码均可）或直接粘贴
   PEM（可多张拼接）。文件名含 ca/root/chain 自动归入链输入，`.p7b` 证书包归入证书输入；
   导入只提取证书，**私钥不随导入入库**；需要保管时导入后在台账行点「托管私钥」
   **选择私钥文件**（或「粘贴」直接贴 PEM）上传（校验与证书公钥匹配后加密存储，
   支持 PKCS#8 / PKCS#1 / SEC1，不支持带口令的加密私钥）。
   仅纳管台账（列表/到期提醒/下载），带「外部」标记；
   非本 CA 签发，**不能续期/吊销**，需换发时走签发流程
9. **证书详情**：点击台账中的证书行可展开详情面板 —— 完整 Subject / 签发方 DN、
   组织 O / 部门 OU（有则显示）、序列号、SHA256 指纹、公钥算法（RSA-2048 / ECDSA-P-256 等）、
   用途（EKU）、生效/到期/吊销时间、SANs，并支持查看 / 复制 PEM、下载证书与链；
   青色信任根行展开的详情字段与证书行对齐（另含「关联时间」）
10. **中英文切换**：页面右上角「EN / 中文」按钮即时切换界面语言（含确认弹窗、
    后端错误提示的英文映射）；首次打开按浏览器语言自动选择，之后记住上次选择
    （localStorage），刷新不丢失
11. **分项目管理**：台账右上角「🗂️ 项目」打开管理面板，可新建 / 重命名 / 删除项目
    （默认项目 `default` 不可删；删除前需先移走或取消纳管其下证书）。签发 / 导入时
    可选「归属项目」。多项目时台账**按项目分组显示**：每组一个金色标题行（项目名 +
    证书数 + 信任根数 + ➖/➕ 折叠展开图标），点击可折叠 / 展开；组内先列**青色信任根行**
    （⚓ 根名链接点击跳转 🛡️ 面板对应卡片，只读引用，展开详情与证书行字段对齐，
    可下载 PEM / 解除关联），再列证书行，均带左色条、缩进和 `└` 前缀
    （根行青色、证书行金色），直观归属上方项目；与已关联信任根同项目同指纹的
    证书**自动去重**不再重复显示（DB 记录保留，🛡️ 面板仍可管理）；
    行内「移动」按钮弹出下拉直接选目标项目改属。
    用项目下拉筛选到单个项目时恢复平铺列表（该项目根行仍在顶部）。项目仅是**台账分组**，目前所有项目
    共用同一个 CA provisioner 签发
12. **图标化按钮**：台账状态列与筛选按钮用图标显示 —— ✅ 有效、⛔ 已吊销、
    ⏰ 已过期，刷新为 🔄；鼠标悬停可看文字说明，中英文界面通用
13. **信任根与信任锚**：左侧栏「🛡️ 信任根」卡片（与签发/导入同款可折叠，
    点标题行开合）—— 查看本 CA 根/中间证书
    （指纹、有效期、PEM 查看/复制/下载）；登记外部根 CA 为**信任锚**
    （仅收单张自签 CA 证书，指纹去重），登记/删除后自动重校验全部台账，
    命中证书行显示 `⚓锚名`；详情面板可手动「🛡️ 校验链」。
    登记 ≠ 系统信任：只影响台账校验结论，不参与签发。
    详见 [使用手册 §5](docs/user-guide.md)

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
| `CERTQUAY_VAULT_KEY_FILE` | `../secrets/vault_key.txt` | 私钥保管主密钥文件（base64 32 字节，缺失时首次启动自动生成 0600）；设为 `off` 禁用保管（回到模式 A） |

### API 一览

| 接口 | 方法 | 说明 |
|---|---|---|
| `/api/health` | GET | server + CA 健康状态 |
| `/api/roots` | GET | 信任根 PEM 下载（本 CA 根 + 中间证书；分发给客户端建立信任） |
| `/api/roots/info` | GET | 信任根面板：本 CA 根/中间证书摘要（DN、有效期、指纹、自签/中间标记）+ 已登记信任锚 |
| `/api/anchors` | GET/POST | 信任锚列表 / 登记外部根（body `{name?, certPem}`；仅收自签 CA 证书，SHA256 去重；登记后自动重校验全部台账证书） |
| `/api/anchors/{id}` | DELETE | 删除信任锚；自动重校验（命中的证书失去 ⚓ 标记） |
| `/api/certificates/{id}/verify` | POST | 签名链校验：沿链到本 CA 根或登记信任锚，结果写回台账（anchorId/anchorName） |
| `/api/projects` | GET | 项目列表 |
| `/api/projects` | POST | 新建项目，body `{name, description?}`；重名 409 |
| `/api/projects/{id}` | PUT | 重命名 / 改描述，body `{name, description?}` |
| `/api/projects/{id}` | DELETE | 删除项目；默认项目或名下还有证书时 409；一并清除根关联 |
| `/api/projects/{id}/roots` | GET/POST | 项目关联的信任根列表（含 issuer/serial/O/OU/SANs/isCA/selfSigned，供根行详情与证书详情对齐）/ 插入根（body `{fingerprint}`，限本 CA 根或已登记锚，幂等）；台账分组内青色根行 + 🛡️ 面板根卡片项目标签展示 |
| `/api/projects/{id}/roots/{fp}` | DELETE | 解除项目与根的关联（不删锚、不影响证书校验） |
| `/api/certificates/{id}/project` | PUT | 移动证书到其他项目，body `{projectId}` |
| `/api/certificates?status=&projectId=` | GET | 台账列表（status: active/revoked/expired；projectId 按项目筛选） |
| `/api/certificates` | POST | 签发，body `{commonName, sans[], duration, projectId?, escrowKey?, purpose?, notBefore?, organization?, organizationalUnit?}`；`purpose`: server/client/both（默认）；`organization`/`organizationalUnit`: Subject O/OU（三者均需 CA 已应用 deploy/apply-ca-template.sh）；`notBefore`: RFC3339 生效时间（可回溯过去）；`escrowKey` 缺省 true（保管启用时加密入库）；响应仍含私钥 PEM |
| `/api/certificates/import` | POST | 导入外部证书（仅纳管），body `{certPem, chainPem?, projectId?}`；支持 PEM 多张拼接、裸 DER、PKCS#7（PEM/BER），文件可 base64 上传；私钥块剔除；重复序列号跳过；全部重复返回 409 + skipped 详情；内容中的自签根 CA 自动登记为信任锚并关联到归属项目（响应 `anchorsAdded` / `rootsLinked`） |
| `/api/certificates/{id}` | GET | 证书详情（含 subject/issuer DN、keyAlgorithm；旧记录自动从 PEM 补齐） |
| `/api/certificates/{id}` | DELETE | 取消纳管：仅删台账记录，不影响 CA 与已下发证书；本 CA 签发的**有效**证书须先吊销（否则 409） |
| `/api/certificates/{id}/download?type=cert\|chain` | GET | 下载证书 / 证书链 PEM |
| `/api/certificates/{id}/renew` | POST | mTLS 续期，body `{privateKey}`（PEM）；已托管私钥时可省略，服务端解密代提 |
| `/api/certificates/{id}/revoke` | POST | OTT 被动吊销，body `{reason, reasonCode}` |
| `/api/certificates/{id}/key` | GET | 下载托管私钥（PKCS#8 PEM 附件）；未托管 404 |
| `/api/certificates/{id}/key` | PUT | 上传私钥托管，body `{privateKey}`；校验公钥与证书匹配（不匹配 400），AES-256-GCM 加密入库 |
| `/api/certificates/{id}/key` | DELETE | 删除托管私钥（仅删密文，不影响证书纳管） |
| `/api/expiring?days=7` | GET | n 天内到期的 active 证书 |

示例（curl 签发）：

```bash
curl -X POST http://localhost:8080/api/certificates \
  -H 'Content-Type: application/json' \
  -d '{"commonName":"svc-a.internal","sans":["svc-a.internal","127.0.0.1"],"duration":"24h"}'
# 响应 201：{certificate: {...}, privateKey: "-----BEGIN PRIVATE KEY-----...", warning: "..."}
# 默认已加密托管（certificate.keyEscrowed=true），可随时 GET /api/certificates/{id}/key 下载；
# 若 escrowKey:false 或保管禁用，privateKey 只出现这一次，立即保存！
```

## 目录结构

```
CertQuay/
├── docker-compose.yml        # step-ca + server 编排（两个镜像均本地构建，一条 up -d 起全部）
├── .dockerignore             # 构建上下文排除 secrets/、node_modules、数据等
├── ca/                       # CA 镜像
│   ├── Dockerfile            #   FROM smallstep/step-ca + 预置模板
│   └── entrypoint.sh         #   首启自动 init + 离线注入 max-dur/用途模板（幂等）
├── deploy/                   # apply-ca-template.sh 手工用途模板注入 + leaf-template.json
├── secrets/                  # CA / provisioner 密码 + 私钥保管主密钥（0600，不入 git）
├── docs/                     # deployment.md 部署手册 / user-guide.md 使用手册 /
│                             #   design.md 设计方案 / trust-roots-plan.md 信任根方案 /
│                             #   openssl-migration.md openssl 脚本迁移对照 /
│                             #   cert-export-mtls.md 导出与 mTLS 配置指导
├── server/                   # Go 适配层
│   ├── Dockerfile            #   多阶段：node 构建前端 → 内嵌进 Go 二进制 → alpine 运行
│   ├── main.go               #   配置加载、root 引导（含 TOFU）、路由装配
│   └── internal/
│       ├── caclient/         # step-ca SDK 封装（OTT / Sign / Renew / Revoke / TOFU 引导）
│       ├── store/            # SQLite 台账（modernc.org/sqlite，纯 Go 免 CGO）
│       ├── keyvault/         # 私钥保管：AES-256-GCM 加解密（主密钥文件）
│       ├── webui/            # 内嵌前端静态资源（embed dist，缺失时回退磁盘/跳过）
│       └── api/              # /api/* HTTP handlers
└── web/                      # React + Vite 前端（TS）
    └── src/
        ├── App.tsx           # 页面：🛡️信任根 / 签发 / 导入 / 📒台账（分组+根行）/ 提醒
        ├── api.ts            # API 类型与客户端
        ├── i18n.ts           # 轻量中英文 i18n（中文原文即 key）
        ├── opensslConf.ts    # san.conf 解析（签发表单一键导入）
        └── app.css           # 深色主题样式
```

## 开发

```bash
# server：编译 / 静态检查
cd server && go build ./... && go vet ./...

# web：类型检查 + 生产构建
cd web && npm run build

# 容器：本地构建两个镜像
docker compose build
```

运行时数据：容器化在卷 `server-data`（`/data` 下台账 `certquay.db` + 信任根缓存
`root_ca.pem`）；开发模式在 `server/data/`。均已 gitignore / 卷持久化，删除后
server 重启会自动 TOFU 重新引导信任根。

## 架构

```
浏览器 ──UI + /api/*──▶ certquay-server (Go, :8080, 前端内嵌)
                           ├─ 内嵌 web/dist（构建期打进二进制；单端口 UI + API）
                           ├─ SQLite 台账（项目/证书记录，step-ca 无证书列表 API，自建）
                           ├─ OTT 生成：/provisioners 取 kid → encrypted-key JWE 密码解密
                           │            → ES256 签 JWT（iss/sub/aud/sans/jti，头带 kid）
                           ├─ 签发：生成 ECDSA P-256 密钥对 + CSR → POST /sign
                           │        私钥默认 AES-256-GCM 加密入库（模式 B，可关；关后仅下发一次）
                           ├─ 续期：托管私钥解密代提 / 客户端上传私钥 → mTLS POST /renew
                           └─ 吊销：OTT POST /revoke（passive，入 CRL）；透传 /health /roots
   ▼ HTTPS（无缓存时自动 TOFU 引导，缓存卷内 root_ca.pem，此后严格校验）
step-ca (certquay/ca:local, :9000)
   └─ entrypoint：首启 step ca init + 离线注入 max-dur(99y)/用途模板（幂等）
```

```plantuml
@startuml
skinparam defaultFontSize 12
left to right direction
actor "🖥️ 浏览器" as B
node "certquay-server（Go :8080）" {
  component "内嵌前端 · /api handlers\nOTT 签发 · mTLS 续期 · OTT 吊销\nSQLite 台账 · AES-256-GCM 私钥托管" as X
  database "台账 certquay.db\n（卷 server-data）" as DB
  X --> DB
}
node "step-ca（:9000）" {
  component "root + intermediate\nprovisioner certquay (JWK)" as Y
}
artifact "secrets/\nprovisioner 密码 · vault 主密钥" as SEC
B --> X : http://localhost:8080\nUI + /api（同端口）
X --> Y : HTTPS\n无缓存时 TOFU 引导，此后严格校验
X ..> SEC : 读
@enduml
```

> 完整的组件图 / 数据模型 ER 图 / 证书生命周期状态机 / 签发时序图见
> [设计方案 §3、§4.5、§5.2](docs/design.md)。

## 安全说明

- `secrets/`、私钥（`*.key`/`*.pem`）、台账 DB 均已 `.gitignore`，**绝不入 git**
- 私钥保管（模式 B）：AES-256-GCM，主密钥与 DB 分离（`secrets/vault_key.txt` vs
  `server/data/`），密文入库、明文不落盘；JSON 响应只暴露 `keyEscrowed` 布尔，
  密文不出库；主密钥丢失 = 托管私钥不可恢复，请离线备份；`CERTQUAY_VAULT_KEY_FILE=off`
  可回到模式 A（私钥仅下发一次）
- 上传托管的私钥先校验与证书公钥匹配，再统一转 PKCS#8 加密；不支持带口令的加密私钥
- provisioner 密码仅适配层持有，不向前端暴露；OTT 短有效期（5 分钟）+ 唯一 `jti` 防重放
- 托管私钥可直接下载（无二次口令），依赖部署边界保护；当前**无登录鉴权**，
  仅限本机/可信内网开发使用（M2 补齐后建议对 /key 接口加项目权限）

## 待办

- [x] M1：台账 + 签发/列表/下载/续期/吊销 + Web UI（已联调跑通）
- [x] 外部证书导入纳管（路线 C：`/api/certificates/import` + 导入表单，external 标记，禁续期/吊销）
- [ ] 登录鉴权与项目权限
- [x] 私钥加密保管（模式 B：AES-256-GCM + 主密钥文件，签发默认托管可取消，支持上传/下载/删钥）
- [x] Web UI 中英文切换（无依赖轻量 i18n，浏览器语言自动检测 + localStorage 记忆）
- [x] 信任根管理 A+B（🛡️ 侧栏卡片：本 CA 根+中间展示；外部信任锚登记/删除 + 签名链校验 ⚓；C 多 CA 暂缓）
- [x] 项目↔信任根关联（台账青色根行，详情与证书行对齐、同指纹去重；插入/自动关联/解除）
- [x] 文档：部署手册 / 使用手册 / 设计文档 / openssl 迁移对照 / 导出与 mTLS 指导（docs/）
- [ ] 到期扫描与自动续期（当前：仅到期提醒查询；托管私钥已为自动续期铺路）
- [ ] provisioner ↔ 项目映射管理（/admin API）
- [x] server Dockerfile + 前端内嵌 + CA 本地镜像 + compose 一键部署（M3 完成：
  `ca/Dockerfile`+`entrypoint.sh` 自动 init/注入 claims 与模板、`server/Dockerfile`
  多阶段内嵌 `web/dist` 单端口 UI+API、`.dockerignore`；TOFU 自动引导免手工指纹）