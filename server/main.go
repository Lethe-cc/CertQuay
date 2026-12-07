// CertQuay 适配层：封装 step-ca API + SQLite 台账。
package main

import (
	"log"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/certquay/certquay/server/internal/api"
	"github.com/certquay/certquay/server/internal/caclient"
	"github.com/certquay/certquay/server/internal/keyvault"
	"github.com/certquay/certquay/server/internal/store"
	"github.com/certquay/certquay/server/internal/webui"
)

func env(key, def string) string {
	if v := os.Getenv(key); v != "" {
		return v
	}
	return def
}

func main() {
	caURL := env("CERTQUAY_CA_URL", "https://localhost:9000")
	listen := env("CERTQUAY_LISTEN", ":8080")
	dataDir := env("CERTQUAY_DATA_DIR", "./data")
	provisionerName := env("CERTQUAY_PROVISIONER", "certquay")
	rootFingerprint := env("CERTQUAY_ROOT_FINGERPRINT", "")
	rootFile := env("CERTQUAY_ROOT_FILE", filepath.Join(dataDir, "root_ca.pem"))
	passwordFile := env("CERTQUAY_PROVISIONER_PASSWORD_FILE", "../secrets/provisioner_password.txt")
	vaultKeyFile := env("CERTQUAY_VAULT_KEY_FILE", "../secrets/vault_key.txt")

	if err := os.MkdirAll(dataDir, 0o700); err != nil {
		log.Fatalf("创建数据目录失败: %v", err)
	}

	// 私钥保管主密钥（模式 B）：首次启动自动生成，请离线备份；
	// 设 CERTQUAY_VAULT_KEY_FILE="off" 可关闭保管功能（退回模式 A）
	var vault *keyvault.Vault
	if vaultKeyFile != "off" {
		v, err := keyvault.EnsureFile(vaultKeyFile)
		if err != nil {
			log.Fatalf("初始化私钥保管失败: %v", err)
		}
		vault = v
		log.Printf("私钥保管已启用（主密钥: %s，AES-256-GCM；请离线备份，丢失则托管私钥无法解密）", vaultKeyFile)
	} else {
		log.Printf("私钥保管已关闭（CERTQUAY_VAULT_KEY_FILE=off，模式 A：私钥仅下发一次）")
	}

	// provisioner 密码
	pwBytes, err := os.ReadFile(passwordFile)
	if err != nil {
		log.Fatalf("读取 provisioner 密码失败（%s）: %v", passwordFile, err)
	}
	password := strings.TrimSpace(string(pwBytes))

	// 信任根：优先已缓存的 root 文件，其次指纹引导；都没有时尝试 TOFU 自动引导
	// （仅限可信内网/本机部署；compose 单镜像场景免手工设指纹）
	var rootPEM []byte
	if b, err := os.ReadFile(rootFile); err == nil && len(b) > 0 {
		rootPEM = b
	}
	cfg := caclient.Config{
		URL:                 caURL,
		RootFingerprint:     rootFingerprint,
		ProvisionerName:     provisionerName,
		ProvisionerPassword: password,
	}
	if len(rootPEM) == 0 && rootFingerprint == "" {
		// 引导场景（无缓存、无指纹）：TOFU 取回 root 并打印指纹供核对。
		// 适用于 compose 单机部署；不受信网络环境应手设 CERTQUAY_ROOT_FINGERPRINT。
		if pem, err := caclient.FetchRootTOFU(caURL); err == nil {
			rootPEM = pem
			log.Printf("TOFU 自动引导 CA 信任根，SHA256 指纹: %s（请与 CA 侧核对）", caclient.TOFUVerify(pem))
		} else {
			log.Printf("TOFU 引导失败: %v（可手设 CERTQUAY_ROOT_FINGERPRINT）", err)
		}
	}
	client, err := caclient.New(cfg, rootPEM)
	if err != nil {
		log.Fatalf("初始化 CA 客户端失败: %v\n提示：首次运行请设置 CERTQUAY_ROOT_FINGERPRINT（见 step-ca 容器日志）", err)
	}
	if len(rootPEM) == 0 {
		// 引导成功后缓存 root，后续启动免指纹
		if pem := client.RootPEM(); len(pem) > 0 {
			if err := os.WriteFile(rootFile, pem, 0o644); err != nil {
				log.Printf("警告：缓存 root 证书失败: %v", err)
			} else {
				log.Printf("已缓存 CA 信任根到 %s", rootFile)
			}
		}
	}

	// 台账
	st, err := store.Open(filepath.Join(dataDir, "certquay.db"))
	if err != nil {
		log.Fatalf("打开台账失败: %v", err)
	}
	defer st.Close()
	project, err := st.EnsureDefaultProject("default", provisionerName)
	if err != nil {
		log.Fatalf("初始化默认项目失败: %v", err)
	}

	srv := api.NewServer(st, client, project, vault)
	mux := http.NewServeMux()
	srv.Routes(mux)
	webui.Register(mux) // 单端口提供 UI + API（dist 缺失时自动跳过）

	httpSrv := &http.Server{
		Addr:              listen,
		Handler:           logMiddleware(mux),
		ReadHeaderTimeout: 10 * time.Second,
	}
	log.Printf("CertQuay server 监听 %s（CA: %s, provisioner: %s）", listen, caURL, provisionerName)
	if err := httpSrv.ListenAndServe(); err != nil {
		log.Fatal(err)
	}
}

func logMiddleware(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		start := time.Now()
		next.ServeHTTP(w, r)
		log.Printf("%s %s %s", r.Method, r.URL.Path, time.Since(start).Round(time.Millisecond))
	})
}
