# CertQuay 部署手册

> 适用范围：**容器化一键部署**（推荐，§3.0）与开发模式（step-ca 容器 + Go 适配层 + Vite 前端）。
> 当前**无登录鉴权**，只应部署在本机或可信内网（详见 §8 安全边界）。
> 设计方案见 [design.md](design.md)，日常操作见 [user-guide.md](user-guide.md)。

---

## 1. 组件与端口

| 组件 | 技术 | 端口 | 数据位置 |
|---|---|---|---|
| step-ca | 本地镜像 `certquay/ca:local`（基于官方 `smallstep/step-ca`，entrypoint 自动 init + 注入 claims/模板） | `:9000` HTTPS | docker 卷 `step-data`（`/home/step`：配置、CA 密钥、badger DB） |
| certquay-server | Go 适配层（step-ca SDK + SQLite 台账 + **内嵌前端**）镜像 `certquay/server:local` | `:8080` HTTP（UI + API 单端口） | docker 卷 `server-data`（`/data`：`certquay.db` + `root_ca.pem`） |
| secrets/ | CA 密码 / provisioner 密码 / vault 主密钥 | — | 宿主机 `secrets/`（bind mount，不入 git、不入镜像） |
| web（开发模式） | React + Vite（TS） | `:5173`（dev，仅开发） | 无状态；dev 代理 `/api` → `:8080`；生产构建内嵌进 server 镜像 |

```
浏览器 ──▶ certquay-server(:8080) ──HTTPS──▶ step-ca(:9000)
              │  └ 同一端口提供 UI + /api（前端内嵌）
              ├─ SQLite 台账（项目/证书/信任锚，卷 server-data）
              └─ secrets/（provisioner 密码 + 私钥保管主密钥）
```

```plantuml
@startuml
skinparam defaultFontSize 12
left to right direction
actor "🖥️ 浏览器 / curl" as BR
node "宿主机（docker compose）" {
  node "容器 certquay-step-ca\ncertquay/ca:local" as C1 {
    component "certquay-entrypoint.sh\n首启 step ca init\n+ 幂等注入 max-dur/模板" as EP
    component "step-ca :9000\nHTTPS" as SC
    EP ..> SC : 启动前离线改 ca.json
  }
  node "容器 certquay-server\ncertquay/server:local\n（uid 1000）" as C2 {
    component "certquay-server :8080\nUI（内嵌 dist）+ /api\n+ 台账 + keyvault" as SRV
  }
  database "卷 certquay_step-data\n/home/step\nCA 密钥·ca.json·签发 DB" as SD
  database "卷 certquay_server-data\n/data\ncertquay.db·root_ca.pem" as SV
  folder "./secrets（bind mount，不入 git/镜像）" {
    artifact "ca_password.txt\nprovisioner_password.txt\nvault_key.txt（首启生成）" as SECD
  }
}
BR --> SRV : http://localhost:8080
SRV --> SC : https://step-ca:9000\nOTT / mTLS\nTOFU 引导后严格校验
C1 --> SD : 读写
C2 --> SV : 读写
C1 ..> SECD : 只读（:ro）
C2 ..> SECD : 读写（vault_key 首启回写）
note bottom of C2 : depends_on：step-ca healthy 后才启动
@enduml
```

## 2. 前置条件

- **Docker**（含 compose 插件）。Debian/Ubuntu：`sudo apt install docker.io containerd`，
  `sudo usermod -aG docker $USER` 后**重新登录**（组变更不作用于旧会话）
- openssl（生成密码文件）
- 仅开发模式额外需要：**Go ≥ 1.24**（go.mod 要求 1.26，本机较旧时自动下载工具链）、
  **Node.js ≥ 18** + npm（§3.1–§3.5 手动路径；容器化部署在镜像内构建，无需本机安装）

国内网络注意：
- Go 依赖：`go env -w GOPROXY=https://mirrors.aliyun.com/goproxy/,https://goproxy.cn,direct`
  （goproxy.cn 偶发 TLS handshake failure，阿里云镜像兜底；**在模块目录外执行**，
  否则 `go env -w` 本身会触发工具链下载）
- Docker Hub 拉取超时：`/etc/docker/daemon.json` 配 `registry-mirrors`
  （`docker.m.daocloud.io`、`docker.1ms.run`、`dockerproxy.net` 实测可达）
- npm 公司网络 TLS 拦截 npmmirror CDN（报 `UNABLE_TO_GET_ISSUER_CERT_LOCALLY`）：
  改用官方源 `npm install --registry=https://registry.npmjs.org`；
  旧 lockfile 锁定 npmmirror 地址时先删除重新生成

## 3. 首次部署步骤

### 3.0 一键容器化部署（推荐）

前端已内嵌进 server 镜像（单端口提供 UI + API），CA 镜像的 entrypoint 会在首次
启动时自动完成 `step ca init` 并注入 §3.3（99 年上限）与 §3.3b（用途模板）所需
配置（每次启动幂等校验，重建卷后自动重来）——因此全新部署只需三步：

```bash
cd CertQuay

# 1) 生成密码（只需 ca_password.txt；provisioner 密码内容相同）
mkdir -p secrets && chmod 700 secrets
(umask 077; openssl rand -base64 24 | tr -d '\n' > secrets/ca_password.txt)
cp secrets/ca_password.txt secrets/provisioner_password.txt && chmod 600 secrets/*.txt

# 2) 构建并启动（首次拉基础镜像 + 镜像内 npm ci / go build，约 3–5 分钟）
docker compose up -d --build

# 3) 打开管理台
#    http://localhost:8080   （UI 与 /api 同端口，无需另起前端）
```

验证：

```bash
docker compose ps                     # 两个服务均 healthy
curl -s localhost:8080/api/health     # {"ca":"ok","keyVault":true,"server":"ok"}
```

首次 `up` 会依次发生（均自动，无需人工干预）：

1. **step-ca**：卷内无 `ca.json` → 借用官方 entrypoint 用 `secrets/ca_password.txt`
   完成 init；随后 `step ca provisioner update --ca-config`（离线模式）写入
   `maxTLSCertDuration=867240h` 与 leaf 用途模板（`ca/entrypoint.sh`，幂等）
2. **server**：卷内无 `root_ca.pem` 缓存 → 对 CA 做 TOFU 引导（日志打印根指纹，
   可与 `docker compose logs step-ca` 核对），成功后缓存进 `server-data` 卷；
   初始化台账 DB 与默认项目；首次签发托管私钥时自动生成 `secrets/vault_key.txt`
   （**请立即离线备份**，见 §5）

```plantuml
@startuml
skinparam defaultFontSize 12
autonumber
actor "运维" as OP
participant "docker compose" as DC
participant "certquay/ca:local\nentrypoint" as CE
database "卷 step-data" as SD
participant "certquay-server:local\n（main.go）" as SV
database "卷 server-data" as SVOL
participant "secrets/" as SEC

OP -> DC : up -d --build
DC -> CE : 启动 step-ca 容器
CE -> SD : 无 ca.json？
alt 首次（卷为空）
  CE -> CE : 借官方 /entrypoint.sh\nstep ca init（读 SEC/ca_password.txt）
  CE -> SD : 写入根/中间密钥、ca.json
  CE -> CE : step ca provisioner update --ca-config（离线）\n注入 max-dur=867240h + leaf 用途模板
else 已初始化
  CE -> CE : 幂等校验（已注入则跳过）
end
CE -> CE : exec step-ca 启动 :9000
DC ->> DC : 健康检查 step ca health
DC -> SV : step-ca healthy 后启动 server
SV -> SEC : 读 provisioner 密码 / vault 主密钥
SV -> SV : 无 root 缓存且无指纹？\nTOFU：GET /roots.pem 取自签根\n日志打印指纹供核对
SV -> SVOL : 写 root_ca.pem 缓存\n建 certquay.db（WAL）+ 默认项目
SV -> SV : 监听 :8080（UI + /api）
OP -> SV : 浏览器打开 http://localhost:8080
note right of SV : 首次签发托管时自动生成\nsecrets/vault_key.txt → 立即离线备份
@enduml
```

要点与注意：

- **uid**：server 容器以 uid 1000 运行（与常见单用户 Linux 宿主及 step-ca 官方镜像
  一致）。若宿主用户 uid 不是 1000 且用 bind mount `./secrets`，读不到密码文件，
  给 server 服务加 `user: "UID:GID"`（compose）即可
- **删卷 = 换根**（同 §3.2）：`docker compose down` 不加 `-v` 不会删卷；
  切勿 `down -v`，否则 CA 与台账全丢
- **构建网络**：国内网络下 Go 依赖走阿里云 GOPROXY、npm 走官方源（Dockerfile 默认，
  可用 `--build-arg GOPROXY=... / NPM_REGISTRY=...` 覆盖）；Docker Hub 拉取超时见 §2
- 镜像名 `certquay/ca:local`、`certquay/server:local`，可自行 tag/push 到内网仓库

下方 §3.1–§3.6 是**开发模式**（本机 `go run` + Vite dev server）与手工分步部署的
流程，用于日常改代码调试；生产/试用直接用 §3.0。

### 3.1 密码文件（secrets/ 不入 git，必须本地生成）

step-ca init 用**同一个密码**加密 CA 密钥和 JWK provisioner 密钥，两个文件内容相同：

```bash
mkdir -p secrets && chmod 700 secrets
(umask 077; openssl rand -base64 24 | tr -d '\n' > secrets/ca_password.txt)
cp secrets/ca_password.txt secrets/provisioner_password.txt
```

> ⚠️ 若复用已有的 `step-data` 卷，密码文件必须与当初初始化时一致，否则 CA 无法解密私钥。

### 3.2 启动 step-ca

> 容器化 §3.0 用本地 `certquay/ca:local` 镜像，init 与配置注入全自动。
> 下面命令适用于**官方 `smallstep/step-ca` 镜像手工部署**场景。

```bash
docker compose up -d step-ca
docker compose logs step-ca | grep -i fingerprint   # 记下 Root fingerprint
```

首次启动凭 `DOCKER_STEPCA_INIT_*` 环境变量自动 `step ca init`（见 docker-compose.yml），
数据持久化在 `step-data` 卷。**删卷 = 换根**，所有已签证书立即失去信任——不要随意删。

### 3.3 提高签发有效期上限（只需一次）

> 容器化部署（§3.0）：`ca/entrypoint.sh` 首次启动已自动完成，跳过本节。
> 仅当用官方 `smallstep/step-ca` 镜像手工起 CA 时按下面执行。

provisioner 出厂默认 `maxTLSCertDuration=24h`，前端提供最长 99 年选项，需先放宽：

```bash
docker exec -i <CA容器名> sh -c 'cat > /tmp/pw.txt' < secrets/ca_password.txt
docker exec <CA容器名> step ca provisioner update certquay \
  --x509-max-dur=867240h --ca-config=/home/step/config/ca.json --password-file=/tmp/pw.txt
docker exec <CA容器名> rm /tmp/pw.txt
docker kill --signal=HUP <CA容器名>   # 热加载新 claims，无需重启
```

claims 持久化在 `step-data` 卷；**重建 CA 卷后需重新执行**（§3.0 镜像则自动重注入）。

### 3.3b 应用用途模板（只需一次，签发区分服务端/客户端及 O/OU 必需）

> 容器化部署（§3.0）：同理由 CA 镜像自动注入，跳过本节。

step-ca 在 provisioner 未配自定义模板时固定签双 EKU（serverAuth+clientAuth）
且忽略请求里的 templateData。执行以下脚本把 `deploy/leaf-template.json`
注入 `certquay` provisioner 并重启 CA：

```bash
./deploy/apply-ca-template.sh [CA容器名]   # 幂等，可重复执行；需 docker + python3
```

之后签发请求可用 `purpose: server|client|both` 选择 EKU/KU（语义对齐
`test/gen-cert.sh` 的 server_ext / client_ext），并可用
`organization`/`organizationalUnit` 写入 Subject 的 O/OU（对齐 conf 的
`[dn]` 段）。模板同样持久化在 `step-data`
卷，**重建 CA 卷后需与 §3.3 一起重新执行**。未执行时 purpose/O/OU 参数
不报错，但一律签出双用途、Subject 仅 CN 的证书（与旧行为一致）。

### 3.4 启动适配层（开发模式 / 手工路径）

```bash
cd server
go run .        # 无需设指纹：无缓存时自动 TOFU 引导并在日志打印指纹
```

- 引导优先顺序：`server/data/root_ca.pem` 缓存 → `CERTQUAY_ROOT_FINGERPRINT`（若设置）
  → 自动 TOFU（`InsecureSkipVerify` 取 `/roots.pem` 中自签根，打印指纹供核对）。
  容器化部署（§3.0）走自动 TOFU，无需手工设指纹；不受信网络环境应手设
  `CERTQUAY_ROOT_FINGERPRINT` 以严格校验
- 引导成功后缓存 `root_ca.pem`，后续启动直接复用
- 同时自动完成：建 `certquay.db`（WAL）、默认项目 `default`、
  首次托管时生成私钥保管主密钥 `secrets/vault_key.txt`（0600，**请立即离线备份**，
  丢失则托管私钥无法解密；不需要保管功能可设 `CERTQUAY_VAULT_KEY_FILE=off`）

生产建议用 §3.0 容器化，或编译为二进制运行：`go build -o certquay-server .`。

### 3.5 前端

容器化部署无需单独启动前端——`web/dist` 已在 `server/Dockerfile` 构建期内嵌进二进制，
`:8080` 直接提供 UI + API（见 §3.0）。

开发模式改前端时另起 Vite dev server（热更新，代理 `/api` → `:8080`）：

```bash
cd web && npm install && npm run dev    # http://localhost:5173
```

（若要手工把已构建的 `web/dist` 内嵌进本机 `go run`：dist 需位于
`server/internal/webui/dist/`，或 `go run` 时磁盘存在 `web/dist`——适配层会回退读取。）

### 3.6 验证

```bash
curl -s localhost:8080/api/health          # server + CA 均 ok
curl -s localhost:8080/api/roots | grep -c 'BEGIN CERTIFICATE'   # 应为 2（根 + 中间）
```

浏览器打开 **http://localhost:8080**（容器化 / 内嵌前端）或
http://localhost:5173（开发模式），顶栏状态应为 `CA ok · server ok`；
点 🛡️ 信任根应看到 Root CA（根·自签）与 Intermediate CA 两张卡片。

## 4. 环境变量一览（server）

| 变量 | 默认 | 说明 |
|---|---|---|
| `CERTQUAY_CA_URL` | `https://localhost:9000` | step-ca 地址（compose 内为 `https://step-ca:9000`） |
| `CERTQUAY_LISTEN` | `:8080` | 监听地址 |
| `CERTQUAY_DATA_DIR` | `./data` | 台账 DB 与 root 缓存目录 |
| `CERTQUAY_PROVISIONER` | `certquay` | JWK provisioner 名 |
| `CERTQUAY_PROVISIONER_PASSWORD_FILE` | `../secrets/provisioner_password.txt` | provisioner 密码文件 |
| `CERTQUAY_ROOT_FINGERPRINT` | 空 | 首次引导用的 root SHA256 指纹（有缓存后可省略） |
| `CERTQUAY_ROOT_FILE` | `<data>/root_ca.pem` | root 缓存文件 |
| `CERTQUAY_VAULT_KEY_FILE` | `../secrets/vault_key.txt` | 私钥保管主密钥（base64 32 字节，缺失自动生成 0600）；`off` 禁用保管 |

> 容器化部署（§3.0）由 compose 统一设为容器内路径：`CERTQUAY_DATA_DIR=/data`、
> `CERTQUAY_CA_URL=https://step-ca:9000`、密码/密钥文件在 `/secrets/`（bind mount
> 宿主 `./secrets`）。CA 镜像额外读 `CERTQUAY_PROVISIONER` / `CERTQUAY_MAX_DUR`
> （entrypoint 注入 claims 用）。改这些直接编辑 docker-compose.yml 的 `environment`。

## 5. 数据、备份与迁移

| 数据 | 位置 | 丢失后果 | 备份建议 |
|---|---|---|---|
| CA 根/中间密钥、配置、签发 DB | docker 卷 `step-data` | **换根**，全部已签证书失去信任 | `docker run --rm -v certquay_step-data:/d -v $PWD:/b alpine tar czf /b/step-data.tgz -C /d .` |
| CA / provisioner 密码 | `secrets/ca_password.txt`、`provisioner_password.txt` | 无法解密 CA 密钥 / 无法签 OTT | 离线备份（0600） |
| 私钥保管主密钥 | `secrets/vault_key.txt` | 托管私钥密文**不可恢复** | 离线备份（0600），与 DB 分开存放 |
| 台账（证书/项目/信任锚/托管密文） | 容器化：卷 `server-data:/data/certquay.db`；开发模式：`server/data/certquay.db`（均 WAL） | 丢台账（CA 侧证书仍有效，但失去列表/到期跟踪） | 停服后拷贝 db（或 sqlite3 `.backup`）；容器化见下方卷备份 |
| root 缓存 | 容器化：`server-data:/data/root_ca.pem`；开发：`server/data/root_ca.pem` | 可重新自动 TOFU 引导 | 随台账一起备份 |

- 台账 schema **自动迁移**：启动时 `CREATE TABLE IF NOT EXISTS` + 增列
  （`external/issuer/is_ca/subject/key_algorithm/key_escrow/anchor_id`，
  已存在时忽略 duplicate column），旧库直接升级，无需手工 SQL
- 迁移到新机器：恢复 `step-data` 卷 + `server-data` 卷（或 `server/data/`）+
  `secrets/` 三文件，密码一致即可原样 `docker compose up -d`（指纹无需重设；
  root 缓存在 `server-data:/data/root_ca.pem`，缺失时自动 TOFU 重新引导）

卷备份/恢复（容器化部署）：

```bash
# 备份两个数据卷
docker run --rm -v certquay_step-data:/d -v $PWD:/b alpine tar czf /b/step-data.tgz -C /d .
docker run --rm -v certquay_server-data:/d -v $PWD:/b alpine tar czf /b/server-data.tgz -C /d .
# 恢复（先建空卷再解包）
docker run --rm -v certquay_step-data:/d -v $PWD:/b alpine tar xzf /b/step-data.tgz -C /d
```

`secrets/` 三个文件（`ca_password.txt` / `provisioner_password.txt` /
`vault_key.txt`）单独离线备份，**不要**与卷一起存在同一处。

## 6. 非容器化部署（二进制 + systemd，备选）

§3.0 的容器化部署是默认推荐。若需裸机运行（无 Docker）：step-ca 仍需容器或二进制，
server 编译为 `certquay-server` 用 systemd 托管，前端已内嵌进二进制（`go build` 前把
`web/dist` 拷到 `server/internal/webui/dist/` 即可内嵌，否则仅暴露 /api）。

```ini
# /etc/systemd/system/certquay.service
[Unit]
Description=CertQuay adapter
After=docker.service

[Service]
WorkingDirectory=/opt/certquay/server
ExecStart=/opt/certquay/server/certquay-server
Environment=CERTQUAY_DATA_DIR=/opt/certquay/server/data
Environment=CERTQUAY_PROVISIONER_PASSWORD_FILE=/opt/certquay/secrets/provisioner_password.txt
Environment=CERTQUAY_VAULT_KEY_FILE=/opt/certquay/secrets/vault_key.txt
Restart=on-failure
User=certquay

[Install]
WantedBy=multi-user.target
```

前端已内嵌，`:8080` 直接提供 UI + API，通常无需 nginx。若要对外加 TLS / 域名 /
访问控制，仍可用反代套一层（生产务必套 HTTPS，见 §8）：

```nginx
server {
    listen 443 ssl;
    server_name certquay.internal;
    # ssl_certificate     … 可用本系统签发的服务端证书
    # ssl_certificate_key …
    location / { proxy_pass http://127.0.0.1:8080; }   # UI + API 一并转发
}
```

> 注意：`:8080` 是明文 HTTP 且无鉴权，只应绑定回环/内网地址，
> 对外一律经反代加 TLS；`:9000` 是 step-ca 自身的 HTTPS，可保留内网直连
> （ACME / step CLI 客户端需要）。

## 7. 升级与重启

容器化部署：

```bash
git pull
docker compose up -d --build          # 重建镜像 + 滚动重启（数据卷保留）
```

裸机部署：

```bash
cd server && go build -o certquay-server . && systemctl restart certquay
cd web && npm install && npm run build     # 前端产物，构建内嵌时需拷到 webui/dist
```

- server 重启不影响已下发证书；`step-data` 卷保留则根不变
- `docker compose down`（**不加 `-v`**）只删容器不删卷；加 `-v` 会连 CA 与台账一起删
- 升级 step-ca 基础镜像（改 `ca/Dockerfile` 的 `FROM`）前备份卷；provisioner claims
  （99 年上限）与模板存于卷内，随卷保留；entrypoint 每次启动幂等校验，缺失才补写

## 8. 安全边界（部署前必读）

- **无登录鉴权**：任何能访问 `:8080` / 前端的人都能签发、下载托管私钥、吊销。
  仅限本机/可信内网；M2 鉴权落地前不要暴露公网
- `secrets/`、`*.key`、`*.pem`、台账 DB 均已 `.gitignore`，绝不入 git
- 私钥保管为 AES-256-GCM，主密钥与 DB 分离；密文入库、明文不落盘、JSON 不出密文
- provisioner 密码仅适配层持有；OTT 5 分钟有效期 + 唯一 jti 防重放
- 信任锚（🛡️ 面板登记的外部根）**只影响台账链校验结论**，不改变系统 TLS 信任、
  不参与签发；对外分发的信任根始终只有本 CA（`GET /api/roots`，根 + 中间）
- step-ca `/admin` API 默认关闭；开启前先设计 admin 权限模型
- **TOFU 引导的信任模型**：首次无缓存/无指纹时自动跳过 TLS 校验取根并落盘缓存，
  此后严格校验缓存根。这默认信任"首个应答的 CA"，适用于本机/可信内网的 compose
  组网；不可信网络请手设 `CERTQUAY_ROOT_FINGERPRINT` 严格引导，或核对该日志行指纹
  与 CA 侧一致
- **镜像 uid 约定**：CA 镜像（官方基础镜像）与 server 镜像均以 uid/gid **1000** 运行。
  宿主用户非 1000 且用 bind mount `./secrets` 时需给容器加 `user:`，否则读不到密码
  （§3.0 要点）

## 9. 故障排查

| 现象 | 原因与处理 |
|---|---|
| server 启动报 `初始化 CA 客户端失败` | 无 root 缓存且 CA 不可达（`step-ca` 未 healthy）：`docker compose ps`、`curl -k https://localhost:9000/health`；容器化会自动 TOFU 引导，仅严格模式（手设 `CERTQUAY_ROOT_FINGERPRINT`）需核对指纹 |
| server 日志 `TOFU 自动引导…请与 CA 侧核对` | 正常首启行为，打印的即根指纹；与 `docker exec certquay-step-ca step certificate fingerprint /home/step/certs/root_ca.crt` 一致即可，缓存后不再出现 |
| server `permission denied` 读 `/secrets/*.txt` | 容器 uid 1000 与 bind mount `./secrets` 属主不符：给 server 服务加 `user: "UID:GID"`（§3.0 要点） |
| `读取 provisioner 密码失败` | `secrets/provisioner_password.txt` 缺失或路径不对（容器内 `/secrets/…`，见 compose；开发模式相对 server/ 工作目录） |
| CA 容器起不来 / 解密失败 | 密码文件与 `step-data` 卷初始化时不一致；恢复原密码，或（**破坏性**）删卷重新初始化 |
| 重建 `step-data` 卷后签发 403 duration 超限 / purpose 无效 | §3.0 镜像由 `ca/entrypoint.sh` 自动重注入（重启 CA 容器即可）；官方镜像则重跑 §3.3 / §3.3b |
| 用官方 step-ca 镜像签发 403 duration 超限 | 未执行 §3.3 放宽 claims，或重建卷后忘记重跑 |
| OTT 401 `provisioner not found or invalid audience` | JWS 头缺 `kid` 或 audience 带端口；适配层已处理，自写客户端时注意（design.md §4.5） |
| `/api/roots` 只有 1 张证书 | step-ca `/roots` 只返回根；适配层已额外拉 `/intermediates.pem` 拼接，确认 server 为最新代码 |
| 信任根面板 502 | CA 不可达：`docker compose ps step-ca`、`curl -k https://localhost:9000/health` |
| 台账证书无 ⚓ 标记 | 未登记对应根为信任锚，或导入时缺中间链：🛡️ 面板登记根 CA / 补导入链，登记后自动重校验全部台账 |
| docker socket permission denied | 用户不在 docker 组或旧会话未刷新：重新登录 / `newgrp docker` |
| npm 安装卡死 | 公司网络拦截 npmmirror CDN，改官方源（§2） |