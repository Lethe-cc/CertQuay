# CertQuay 部署手册

> 适用范围：开发模式（step-ca 容器 + Go 适配层 + Vite 前端）与内网单机部署。
> 当前**无登录鉴权**，只应部署在本机或可信内网（详见 §8 安全边界）。
> 设计方案见 [design.md](design.md)，日常操作见 [user-guide.md](user-guide.md)。

---

## 1. 组件与端口

| 组件 | 技术 | 端口 | 数据位置 |
|---|---|---|---|
| step-ca | 官方镜像 `smallstep/step-ca`（零定制） | `:9000` HTTPS | docker 卷 `step-data`（`/home/step`：配置、CA 密钥、badger DB） |
| certquay-server | Go 适配层（step-ca SDK + SQLite 台账） | `:8080` HTTP | `server/data/`（`certquay.db` + `root_ca.pem`） |
| web | React + Vite（TS） | `:5173`（dev） | 无状态；dev 代理 `/api` → `:8080` |

```
浏览器 ──/api──▶ certquay-server(:8080) ──HTTPS──▶ step-ca(:9000)
                     │
                     ├─ SQLite 台账（项目/证书/信任锚）
                     └─ secrets/（provisioner 密码 + 私钥保管主密钥）
```

## 2. 前置条件

- **Docker**（含 compose 插件）。Debian/Ubuntu：`sudo apt install docker.io containerd`，
  `sudo usermod -aG docker $USER` 后**重新登录**（组变更不作用于旧会话）
- **Go ≥ 1.24**（go.mod 要求 1.26，本机较旧时自动下载工具链；需要能访问 GOPROXY）
- **Node.js ≥ 18** + npm（仅前端构建/开发需要）
- openssl（生成密码文件）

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

### 3.1 密码文件（secrets/ 不入 git，必须本地生成）

step-ca init 用**同一个密码**加密 CA 密钥和 JWK provisioner 密钥，两个文件内容相同：

```bash
mkdir -p secrets && chmod 700 secrets
(umask 077; openssl rand -base64 24 | tr -d '\n' > secrets/ca_password.txt)
cp secrets/ca_password.txt secrets/provisioner_password.txt
```

> ⚠️ 若复用已有的 `step-data` 卷，密码文件必须与当初初始化时一致，否则 CA 无法解密私钥。

### 3.2 启动 step-ca

```bash
docker compose up -d step-ca
docker compose logs step-ca | grep -i fingerprint   # 记下 Root fingerprint
```

首次启动凭 `DOCKER_STEPCA_INIT_*` 环境变量自动 `step ca init`（见 docker-compose.yml），
数据持久化在 `step-data` 卷。**删卷 = 换根**，所有已签证书立即失去信任——不要随意删。

### 3.3 提高签发有效期上限（只需一次）

provisioner 出厂默认 `maxTLSCertDuration=24h`，前端提供最长 99 年选项，需先放宽：

```bash
docker exec -i certquay-step-ca-1 sh -c 'cat > /tmp/pw.txt' < secrets/ca_password.txt
docker exec certquay-step-ca-1 step ca provisioner update certquay \
  --x509-max-dur=867240h --ca-config=/home/step/config/ca.json --password-file=/tmp/pw.txt
docker exec certquay-step-ca-1 rm /tmp/pw.txt
docker kill --signal=HUP certquay-step-ca-1   # 热加载新 claims，无需重启
```

claims 持久化在 `step-data` 卷；**重建 CA 卷后需重新执行**。

### 3.3b 应用用途模板（只需一次，签发区分服务端/客户端及 O/OU 必需）

step-ca 在 provisioner 未配自定义模板时固定签双 EKU（serverAuth+clientAuth）
且忽略请求里的 templateData。执行以下脚本把 `deploy/leaf-template.json`
注入 `certquay` provisioner 并重启 CA：

```bash
./deploy/apply-ca-template.sh          # 幂等，可重复执行；需 docker + python3
```

之后签发请求可用 `purpose: server|client|both` 选择 EKU/KU（语义对齐
`test/gen-cert.sh` 的 server_ext / client_ext），并可用
`organization`/`organizationalUnit` 写入 Subject 的 O/OU（对齐 conf 的
`[dn]` 段）。模板同样持久化在 `step-data`
卷，**重建 CA 卷后需与 §3.3 一起重新执行**。未执行时 purpose/O/OU 参数
不报错，但一律签出双用途、Subject 仅 CN 的证书（与旧行为一致）。

### 3.4 启动适配层

```bash
cd server
CERTQUAY_ROOT_FINGERPRINT=<3.2 记下的指纹> go run .
```

- 首次用指纹经 `/root/<sha256>` TOFU 引导建立对 CA 的信任，成功后缓存
  `server/data/root_ca.pem`，**之后启动可省略指纹**
- 同时自动完成：建 `server/data/certquay.db`（WAL）、默认项目 `default`、
  生成私钥保管主密钥 `secrets/vault_key.txt`（0600，**请立即离线备份**，
  丢失则托管私钥无法解密；不需要保管功能可设 `CERTQUAY_VAULT_KEY_FILE=off`）

生产建议编译为二进制运行：`go build -o certquay-server .`。

### 3.5 启动前端

```bash
cd web && npm install && npm run dev    # http://localhost:5173，代理 /api → :8080
```

生产构建：`npm run build` → `web/dist/` 静态文件，用任意静态服务器托管，
并把 `/api` 反向代理到 `:8080`（nginx 示例见 §6）。

### 3.6 验证

```bash
curl -s localhost:8080/api/health          # server + CA 均 ok
curl -s localhost:8080/api/roots | grep -c 'BEGIN CERTIFICATE'   # 应为 2（根 + 中间）
```

浏览器打开 http://localhost:5173，顶栏状态应为 `CA ok · server ok`；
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

## 5. 数据、备份与迁移

| 数据 | 位置 | 丢失后果 | 备份建议 |
|---|---|---|---|
| CA 根/中间密钥、配置、签发 DB | docker 卷 `step-data` | **换根**，全部已签证书失去信任 | `docker run --rm -v certquay_step-data:/d -v $PWD:/b alpine tar czf /b/step-data.tgz -C /d .` |
| CA / provisioner 密码 | `secrets/ca_password.txt`、`provisioner_password.txt` | 无法解密 CA 密钥 / 无法签 OTT | 离线备份（0600） |
| 私钥保管主密钥 | `secrets/vault_key.txt` | 托管私钥密文**不可恢复** | 离线备份（0600），与 DB 分开存放 |
| 台账（证书/项目/信任锚/托管密文） | `server/data/certquay.db`（WAL） | 丢台账（CA 侧证书仍有效，但失去列表/到期跟踪） | 停服后拷贝 db（或 sqlite3 `.backup`） |
| root 缓存 | `server/data/root_ca.pem` | 可重新用指纹引导 | 随台账一起备份 |

- 台账 schema **自动迁移**：启动时 `CREATE TABLE IF NOT EXISTS` + 增列
  （`external/issuer/is_ca/subject/key_algorithm/key_escrow/anchor_id`，
  已存在时忽略 duplicate column），旧库直接升级，无需手工 SQL
- 迁移到新机器：恢复 `step-data` 卷 + `secrets/` 三文件 + `server/data/`，
  密码一致即可原样启动（指纹无需重设）

## 6. 内网单机部署（无容器化 server 的现状方案）

`docker-compose.yml` 中的 `server` 服务需要自写 Dockerfile（**M3 待办，尚未提供**），
当前推荐：step-ca 用 compose，server 用二进制 + systemd，前端静态托管。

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

nginx 托管前端并代理 API（生产务必套 HTTPS，见 §8）：

```nginx
server {
    listen 443 ssl;
    server_name certquay.internal;
    # ssl_certificate     … 可用本系统签发的服务端证书
    # ssl_certificate_key …
    root /opt/certquay/web/dist;
    location / { try_files $uri /index.html; }
    location /api/ { proxy_pass http://127.0.0.1:8080; }
}
```

> 注意：`:8080` 是明文 HTTP 且无鉴权，只应绑定回环/内网地址，
> 对外一律经反代加 TLS；`:9000` 是 step-ca 自身的 HTTPS，可保留内网直连
> （ACME / step CLI 客户端需要）。

## 7. 升级与重启

```bash
git pull
cd server && go build -o certquay-server . && systemctl restart certquay
cd web && npm install && npm run build     # 静态文件覆盖发布
docker compose pull step-ca && docker compose up -d step-ca   # CA 镜像升级（数据卷保留）
```

- server 重启不影响已下发证书；`step-data` 卷保留则根不变
- 升级 step-ca 镜像前备份卷；provisioner claims（99 年上限）存于卷内，随卷保留

## 8. 安全边界（部署前必读）

- **无登录鉴权**：任何能访问 `:8080` / 前端的人都能签发、下载托管私钥、吊销。
  仅限本机/可信内网；M2 鉴权落地前不要暴露公网
- `secrets/`、`*.key`、`*.pem`、台账 DB 均已 `.gitignore`，绝不入 git
- 私钥保管为 AES-256-GCM，主密钥与 DB 分离；密文入库、明文不落盘、JSON 不出密文
- provisioner 密码仅适配层持有；OTT 5 分钟有效期 + 唯一 jti 防重放
- 信任锚（🛡️ 面板登记的外部根）**只影响台账链校验结论**，不改变系统 TLS 信任、
  不参与签发；对外分发的信任根始终只有本 CA（`GET /api/roots`，根 + 中间）
- step-ca `/admin` API 默认关闭；开启前先设计 admin 权限模型

## 9. 故障排查

| 现象 | 原因与处理 |
|---|---|
| server 启动报 `初始化 CA 客户端失败` | 无 root 缓存且未设指纹：从 `docker compose logs step-ca` 取 Root fingerprint 设置 `CERTQUAY_ROOT_FINGERPRINT` |
| `读取 provisioner 密码失败` | `secrets/provisioner_password.txt` 缺失或路径不对（相对 server/ 工作目录） |
| CA 容器起不来 / 解密失败 | 密码文件与 `step-data` 卷初始化时不一致；恢复原密码，或（**破坏性**）删卷重新初始化并重跑 3.3 |
| 签发 403 duration 超限 | 未执行 3.3 放宽 claims，或重建卷后忘记重跑 |
| OTT 401 `provisioner not found or invalid audience` | JWS 头缺 `kid` 或 audience 带端口；适配层已处理，自写客户端时注意（design.md §4.5） |
| `/api/roots` 只有 1 张证书 | step-ca `/roots` 只返回根；适配层已额外拉 `/intermediates.pem` 拼接，确认 server 为最新代码 |
| 信任根面板 502 | CA 不可达：`docker compose ps step-ca`、`curl -k https://localhost:9000/health` |
| 台账证书无 ⚓ 标记 | 未登记对应根为信任锚，或导入时缺中间链：🛡️ 面板登记根 CA / 补导入链，登记后自动重校验全部台账 |
| docker socket permission denied | 用户不在 docker 组或旧会话未刷新：重新登录 / `newgrp docker` |
| npm 安装卡死 | 公司网络拦截 npmmirror CDN，改官方源（§2） |