# 从 openssl 脚本迁移到 CertQuay（gen-cert.sh 对照手册）

本文以 `test/gen-cert.sh` + `test/server-san.conf` / `client-san.conf`（ANNAX mTLS
测试证书脚本）为参照，逐项说明 openssl 配置在 CertQuay 中的对应位置，
便于对照迁移与理解。

> ⚠️ **先看前提：签发 CA 不同**
>
> - 脚本用自签的 **ANNAX Root CA**（`ca.crt`/`ca.key`）直接签发叶子证书；
> - CertQuay 用**自己的** CertQuay Root → Intermediate 签发。ANNAX Root 在
>   CertQuay 里只能登记为**信任锚**（用于导入证书的链校验 ⚓），
>   **不能以 ANNAX 的名义签发**（用外部中间 CA 签发是路线图「路线 B」，未实现）。
>
> 因此迁移分两条路径：
>
> | 场景 | 路径 |
> |---|---|
> | mTLS 两端信任库**可配置**（新部署） | **A：CertQuay 全流程**——按下表签发，两端信任库配 CertQuay 根（🛡️ 面板下载或 `GET /api/roots`）；若还需接受存量 ANNAX 证书，把 ANNAX 根 PEM **追加**进同一信任 bundle 即可（信任是并集） |
> | 对端是**只认 ANNAX 根**的存量设备 | **B：脚本签 + CertQuay 纳管**——继续用 gen-cert.sh 签发，然后在 CertQuay「📥 导入」贴 `证书+中间链` PEM 入台账（自动命中 ⚓ANNAX 锚，跟踪到期；可选行内「托管私钥」加密保管）。外部证书在 CertQuay 里**不能续期/吊销**，到期需回脚本重签再导入 |

## 1. server-san.conf 逐项映射

> 💡 **一键导入**：签发表单顶部「📄 从 OpenSSL 配置导入（san.conf）」可直接选择
> `server-san.conf` / `client-san.conf`，自动填入 CN / O / OU / SANs / 用途，
> 无需逐项手抄（解析 `distinguished_name` 指向的 DN 段、`req_extensions` 指向的
> 扩展段及其 `subjectAltName = @section` 引用；也支持内联 `DNS:…, IP:…` 写法）。
> `default_bits` / `default_md` / `keyUsage` 等由服务端固定策略决定的字段会提示已忽略；
> 有效期 / 生效时间 / 托管不在 conf 里，仍需在表单选择。

| openssl 配置 | CertQuay 对应 |
|---|---|
| `[dn] CN = pres` | 表单 **Common Name** = `pres` |
| `[dn] O = ANNAX` / `OU = Server` | **组织 O** = `ANNAX`，**部门 OU** = `Server`（需已应用用途模板） |
| `[server_san] DNS.1–5`（localhost, pres--a1…d1） | **SANs** 每行一个 DNS 名 |
| `[server_san] IP.1 = 127.0.0.1` | SANs 里继续填 `127.0.0.1`（自动识别 IP 类型） |
| `extendedKeyUsage = serverAuth` | **用途 = 服务端（serverAuth）** |
| `keyUsage = critical, digitalSignature, keyEncipherment` | 同上，用途下拉一并决定（模板产出与 conf 完全一致） |
| `basicConstraints = CA:FALSE` | 叶子证书自动如此 |
| `default_bits = 2048`（RSA） | 忽略：密钥由服务端生成（**ECDSA P-256**），conf 导入时会提示 |
| `default_md = sha256` | CA 自动 SHA256，无需选择 |

## 2. client-san.conf 逐项映射

| openssl 配置 | CertQuay 对应 |
|---|---|
| `[dn] CN = pmas` | Common Name = `pmas` |
| `[dn] O = ANNAX` / `OU = Client` | 组织 O = `ANNAX`，部门 OU = `Client` |
| `[client_san] DNS.1 = localhost` / `DNS.2 = pmas--a1` | SANs 填 `localhost`、`pmas--a1` |
| `extendedKeyUsage = clientAuth` | **用途 = 客户端（clientAuth）** |
| `keyUsage = critical, digitalSignature` | 同上，自动决定 |

## 3. gen-cert.sh 参数映射

| 脚本 | CertQuay 对应 |
|---|---|
| `./gen-cert.sh` 第 1 步（生成自签根 CA） | **不需要**：CA 由部署一次性建好（README 快速开始），或外部根走「导入 + 信任锚」 |
| 第 2–3 步（server CSR + 签发） | 签发表单一次完成（§1 映射） |
| 第 4–5 步（client CSR + 签发） | 同上（§2 映射） |
| `DAYS`（`-days`，默认 36500） | **有效期**下拉；API 用 Go duration，如 36500 天 = `876000h`（上限 99 年 = `867240h`，需部署手册 §3.3 放宽 claims） |
| `NOT_BEFORE`（faketime 冻结时间） | **生效时间**（datetime-local / API `notBefore` RFC3339）——原生支持，**不再需要 faketime**；可回溯过去，但「生效时间 + 有效期」须仍在未来 |
| `certs/*.key` 落盘自行保管 | 默认 **🔐 加密托管**（AES-256-GCM 入库，可随时下载、免上传续期）；取消勾选则私钥仅下发一次 |

> 用途区分与 O/OU 都需 CA 已应用模板：`./deploy/apply-ca-template.sh`（部署手册 §3.3b）。
> 未应用时不报错，但一律签双 EKU（serverAuth+clientAuth）且 O/OU 被忽略（Subject 仅 CN）。

## 4. 与脚本的差异（迁移前必读）

1. **O / OU 已支持，但依赖模板**：表单「组织 O / 部门 OU」或 API
   `organization` / `organizationalUnit` 字段，签出 `O=ANNAX, OU=Server, CN=pres`。
   原理：JWK provisioner 的模板 `.Subject` 只含 token 里的 CN，CSR 中的 O/OU
   不会自动进入证书，必须经 `templateData` 显式传递 + 模板分支写入，
   所以**未应用模板时 O/OU 静默丢失**（Subject 仅 CN）。对 mTLS 握手无影响
   （TLS 只校验链 + SAN + EKU，不看 O/OU），仅影响按 DN 做业务判断的场景。
2. **信任链不同**：见开头前提。脚本是「根直签叶子」两级链；CertQuay 是
   「根 → 中间 → 叶子」三级链，分发时记得带中间链（下载 `type=chain`）。
3. **有效期精度**：openssl `-days` 按天取整；CertQuay 是精确时长
   （`87600h` = 3650 天整），整年对齐无差异。
4. **notBefore 回拨**：CertQuay 不指定生效时间时 CA 默认回拨 1 分钟
   （容错时钟偏差）；显式指定生效时间则严格按指定值，不回拨。脚本 faketime
   是精确冻结，等价于 CertQuay 显式指定。

## 5. 等价 API 示例（路径 A）

```bash
# server 证书：等价 gen-cert.sh 第 2–3 步 + server-san.conf
curl -X POST localhost:8080/api/certificates -H 'Content-Type: application/json' -d '{
  "commonName": "pres",
  "sans": ["localhost","pres--a1","pres--b1","pres--c1","pres--d1","127.0.0.1"],
  "duration": "87600h",
  "purpose": "server",
  "organization": "ANNAX",
  "organizationalUnit": "Server"
}'

# client 证书：等价第 4–5 步 + client-san.conf
curl -X POST localhost:8080/api/certificates -H 'Content-Type: application/json' -d '{
  "commonName": "pmas",
  "sans": ["localhost","pmas--a1"],
  "duration": "87600h",
  "purpose": "client",
  "organization": "ANNAX",
  "organizationalUnit": "Client"
}'

# 带自定义生效时间：等价 ./gen-cert.sh 2026-01-01 3650（不再需要 faketime）
curl -X POST localhost:8080/api/certificates -H 'Content-Type: application/json' -d '{
  "commonName": "pres",
  "sans": ["localhost","127.0.0.1"],
  "duration": "87600h",
  "purpose": "server",
  "notBefore": "2026-01-01T00:00:00Z"
}'

# 两端信任库分发 CertQuay 根（可再追加 ANNAX 根 PEM 以兼容存量证书）
curl -o certquay-root.pem localhost:8080/api/roots
```

响应含 `certificate`（已入台账）与 `privateKey`（默认已加密托管，可随时
`GET /api/certificates/{id}/key` 重新下载）。

## 6. 新项目 mTLS 完整操作流程（以 XXE 为例，路径 A）

1. **建项目**：台账右上「🗂️ 项目」→ 新建 `XXE`
2. **签服务端证书**：CN=`xxe-server`，SANs 填服务端 DNS/IP，
   **用途 = 服务端**，有效期按需，归属项目 = XXE，勾选托管 → 🔏 签发
3. **签客户端证书**：CN=`xxe-client`，**用途 = 客户端**，其余同上
4. **分发信任根**：🛡️ 信任根面板下载 CertQuay 根，配到**两端**：
   - 服务端：「链」下载（叶子+中间，即 fullchain）+ 私钥，`clientCA = CertQuay 根`
   - 客户端：「链」下载 + 私钥，`serverCA = CertQuay 根`
   - 需兼容存量 ANNAX 证书时，把 ANNAX 根 PEM 追加进两端信任 bundle
   - 逐文件配置详解（nginx/curl/Go/Python）见 [导出与 mTLS 配置指导](cert-export-mtls.md)
5. 后续续期（托管私钥一键续）、吊销、到期提醒均在台账行内操作

路径 B（存量 ANNAX 设备）则改为：脚本签发 → 📥 导入（归属 XXE）→
自动命中 ⚓ANNAX 锚 → 可选托管私钥；到期回脚本重签再导入。

### 6.1 导出与本地 mTLS 验证（一键脚本）

台账行内「证书 / 链 / 私钥」按钮即导出；等价 API（`{id}` 为台账 id）：

```bash
curl -o server.crt       "localhost:8080/api/certificates/{id}/download?type=cert"
curl -o server-chain.crt "localhost:8080/api/certificates/{id}/download?type=chain"
curl -o server.key        localhost:8080/api/certificates/{id}/key   # 需已托管
curl -o certquay-roots.pem localhost:8080/api/roots                  # 根+中间
```

> 「链」下载本身就是 fullchain（叶子+中间），服务端/客户端直接用它即可，
> 无需再拼裸叶子；各文件区别与两端配置详解见 [导出与 mTLS 配置指导](cert-export-mtls.md)。

`test/mtls/run-mtls-test.sh [SERVER_ID] [CLIENT_ID]`（默认 26/34）自动完成：
导出上述材料 → 起本地 nginx（`127.0.0.1:8443`，`ssl_verify_client on`，
`ssl_verify_depth 2`，三级链不能用 1）→ 跑 4 个用例后自动退出：

| 用例 | 期望 |
|---|---|
| client 证书 + CertQuay 根 | ✅ 200，`verify=SUCCESS`，回显 client DN |
| 不带客户端证书 | ❌ HTTP 400（No required SSL certificate） |
| 不信任服务端根（无 --cacert） | ❌ curl exit 60（证书校验失败） |
| 用 server 证书冒充 client | ❌ HTTP 400（EKU=serverAuth 不符客户端用途） |

手工 curl 等价命令：

```bash
curl --cacert certquay-root.crt --cert pmas-fullchain.crt --key pmas.key \
     https://localhost:8443/
```

> 注意：`test/` 整目录在 .gitignore 中（本地测试材料不入库）；
> 真实部署时把 `nginx-mtls.conf` 里的路径/端口换成实际值即可
> （参照 `test/mtls-test.conf` 模板，`ssl_verify_depth` 至少 2）。

## 相关文档

- [使用手册 §2 签发证书](user-guide.md) — 表单字段详解
- [部署手册 §3.3 / §3.3b](deployment.md) — 长有效期 claims 放宽 / 用途模板注入
- [设计方案 §4.6](design.md) — EKU 模板与 notBefore 的源码级原理
- [使用手册 §4 / §5](user-guide.md) — 导入外部证书 / 信任锚