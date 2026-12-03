# 证书导出与 mTLS 配置指导

回答四个常见问题：**下载证书还是下载链？都是 PEM 有什么不一样？server/client
各自怎么配？还要不要下载 Root CA？**

以 XXE 项目为例：`pres`（服务端证书，EKU=serverAuth）、`pmas`（客户端证书，
EKU=clientAuth），均由 CertQuay CA 签发。

## 1. 先理解 CertQuay 的三级证书链

```mermaid
graph TD
    R["CertQuay Root CA（自签根）"] --> I["CertQuay Intermediate CA（中间 CA）"]
    I --> S["pres（服务端叶子证书）"]
    I --> C["pmas（客户端叶子证书）"]
```

TLS 握手时，**出示方**发送「自己的叶子证书 + 中间 CA」；**验证方**只需持有
根 CA 就能完成 `叶子 → 中间 → 根` 的链校验。这决定了下面每个文件的用途。

## 2. 各下载文件是什么（都是 PEM，区别在装了哪些证书）

PEM 只是编码格式（Base64 + `-----BEGIN CERTIFICATE-----` 包裹），一个 .pem/.crt
文件里可以装 1 个或多个证书。CertQuay 提供 4 种下载：

| 下载入口 | API | 内容 | 块数 |
|---|---|---|---|
| 台账「证书」按钮 | `GET /api/certificates/{id}/download?type=cert` | **仅叶子证书** | 1 |
| 台账「链」按钮 | `GET /api/certificates/{id}/download?type=chain` | **叶子 + 中间 CA**（即 fullchain） | 2 |
| 台账「私钥」按钮 🔐 | `GET /api/certificates/{id}/key` | PKCS#8 私钥（需签发时勾选托管） | — |
| 🛡️ 信任根面板 | `GET /api/roots` | **根 + 中间 CA** | 2 |

自查文件内容（不含私钥，可放心执行）：

```bash
# 列出文件里每个证书的 subject/issuer
openssl crl2pkcs7 -nocrl -certfile xxx.pem | openssl pkcs7 -print_certs -noout
```

**结论：签发给自己的服务用「链」，配信任库用「根」，两者都要下载。**
「证书」（裸叶子）只在个别要求 leaf 与 chain 分开配置的软件里才用得上。

## 3. 服务端配置（以 nginx 为例）

需要 3 个文件：**服务端链 + 服务端私钥 + 根 CA**（用于验客户端）。

```nginx
server {
    listen 443 ssl;
    server_name your-host.example.com;   # 需在服务端证书 SAN 里

    # ① 用「链」下载（叶子+中间）。只配裸叶子会导致客户端验链失败！
    ssl_certificate     pres-chain.pem;
    ssl_certificate_key pres.key;

    # ② mTLS：要求客户端出示证书，用根 CA 验证
    ssl_client_certificate certquay-root.pem;  # 仅根即可
    ssl_verify_client      on;
    ssl_verify_depth       2;                  # ⚠️ 三级链必须是 2，不能是 1

    location / {
        # 可选：把客户端身份传给后端
        proxy_set_header X-Client-DN     $ssl_client_s_dn;
        proxy_set_header X-Client-Verify $ssl_client_verify;
        proxy_pass http://127.0.0.1:8081;
    }
}
```

要点：

- `ssl_certificate` 必须是**链（fullchain）**：nginx 会把握手要发的整条链都从
  这个文件读出来。只放裸叶子 → 客户端收不到中间 CA → `unable to get local
  issuer certificate`。
- `ssl_client_certificate` 放**根**就够：客户端握手时会自己带中间 CA。
  也可以直接用 🛡️ 面板下载的 roots.pem（根+中间），效果相同。
- `ssl_verify_depth 2`：深度按 `叶子(0) → 中间(1) → 根(2)` 计，常见模板里的
  `1` 是给两级链用的，在 CertQuay 下会验证失败。
- 私钥文件权限 `chmod 600`，不要提交进 git。

## 4. 客户端配置

需要 3 个文件：**客户端链 + 客户端私钥 + 根 CA**（用于验服务端）。

### curl

```bash
curl --cacert certquay-root.pem \
     --cert pmas-chain.pem --key pmas.key \
     https://your-host.example.com/
```

### Go

```go
cert, _ := tls.LoadX509KeyPair("pmas-chain.pem", "pmas.key") // 链+私钥
caPEM, _ := os.ReadFile("certquay-root.pem")
pool := x509.NewCertPool()
pool.AppendCertsFromPEM(caPEM)

client := &http.Client{Transport: &http.Transport{
    TLSClientConfig: &tls.Config{
        Certificates: []tls.Certificate{cert},
        RootCAs:      pool,
    },
}}
```

### Python (requests)

```python
requests.get("https://your-host.example.com/",
             cert=("pmas-chain.pem", "pmas.key"),  # 链+私钥
             verify="certquay-root.pem")           # 根
```

### Java / 其他只收单证书的软件

部分客户端库/工具要求 leaf 与私钥分开或需要 PKCS#12，用 openssl 转换：

```bash
openssl pkcs12 -export -inkey pmas.key -in pmas-chain.pem \
    -certfile certquay-root.pem -out pmas.p12
```

## 5. 「还要下载 Root CA 吗？」——要，而且两端都要

| 角色 | 出示（链+私钥） | 信任（验证对方） |
|---|---|---|
| 服务端 | pres 链 + pres.key | certquay-root.pem（验客户端） |
| 客户端 | pmas 链 + pmas.key | certquay-root.pem（验服务端） |

- 信任库里**只需要根**。🛡️ 面板下载的 roots.pem 是「根+中间」拼接，直接整个
  当信任库用也没问题（多信任一个中间 CA 无副作用）；想只取根：
  `awk '/BEGIN CERT/{n++} n==1' roots.pem > certquay-root.pem`
- 若还要兼容**存量 ANNAX 证书**（外部导入、ANNAX 根签发），把 ANNAX 根 PEM
  **追加**到两端信任文件末尾即可（PEM 支持多证书拼接）：
  `cat certquay-roots.pem annax-root.pem > trust-bundle.pem`
  外部根可从 🛡️ 面板「外部信任锚」卡片直接 **下载 PEM**（文件名 = 锚名.pem），
  或 `GET /api/anchors` 取 JSON 里的 `certPem` 字段。
- 注意 EKU 用途分离：serverAuth 证书不能当客户端证书用（nginx/OpenSSL 会按
  用途拒绝），反之亦然。签发时选对「用途」。

## 6. 常见错误速查

| 现象 | 原因 | 处理 |
|---|---|---|
| 客户端报 `unable to get local issuer certificate` | 服务端只配了裸叶子，没带中间链 | `ssl_certificate` 换成「链」下载 |
| 服务端验客户端失败 / handshake failure | `ssl_verify_depth 1` 不够三级链 | 改为 `2` |
| curl exit 60 | 客户端没配 `--cacert`（不信任 CertQuay 根） | 下载 🛡️ 根并配置 |
| HTTP 400 `No required SSL certificate` | 客户端没带 `--cert/--key` | 配客户端链+私钥 |
| 客户端证书被拒但链正确 | 用了 serverAuth 证书当 client | 重新签一张「用途=客户端」 |
| 域名不匹配 | 访问地址不在服务端证书 SAN 里 | TLS 校验 SAN 不看 CN，重签补 SAN |

## 7. 本地一键验证

`test/mtls/run-mtls-test.sh [SERVER_ID] [CLIENT_ID]`（默认 26/34）自动导出
上述全部材料、起本地 nginx（127.0.0.1:8443）并跑 4 个正/负向用例，详见
[openssl 迁移对照 §6.1](openssl-migration.md)。

## 相关文档

- [使用手册 §3 下载与部署](user-guide.md)
- [openssl 迁移对照 §6 XXE 全流程](openssl-migration.md)
- [部署手册](deployment.md)