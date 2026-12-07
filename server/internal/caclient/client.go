// Package caclient 封装 step-ca SDK：信任根引导、OTT 生成、签发/续期/吊销。
package caclient

import (
	"bytes"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/hex"
	"encoding/json"
	"encoding/pem"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"

	"github.com/smallstep/certificates/api"
	"github.com/smallstep/certificates/authority/provisioner"
	"github.com/smallstep/certificates/ca"
	"go.step.sm/crypto/jose"
	"go.step.sm/crypto/pemutil"
)

// Config 是适配层连接 CA 所需的配置。
type Config struct {
	URL                 string // CA 地址，如 https://localhost:9000
	RootFingerprint     string // root CA SHA256 指纹（首次引导用，来自容器日志）
	ProvisionerName     string // JWK provisioner 名
	ProvisionerPassword string // provisioner 密码（解密 encryptedKey）
}

// Client 封装 ca.Client 与 provisioner 签名密钥。
type Client struct {
	cfg    Config
	client *ca.Client
	pool   *x509.CertPool

	mu     sync.Mutex // 保护 signer 懒加载
	signer *provisionerSigner
}

type provisionerSigner struct {
	name   string
	kid    string
	key    *jose.JSONWebKey
	signer jose.Signer
}

// New 创建客户端。提供 RootFingerprint 时按指纹引导信任（TOFU），
// 否则要求 RootFile 已存在（由调用方通过 WithRootFile 语义处理）。
func New(cfg Config, rootPEM []byte) (*Client, error) {
	var pool *x509.CertPool
	var tr http.RoundTripper

	if len(rootPEM) > 0 {
		pool = x509.NewCertPool()
		if !pool.AppendCertsFromPEM(rootPEM) {
			return nil, fmt.Errorf("解析 root PEM 失败")
		}
		tr = &http.Transport{TLSClientConfig: &tls.Config{RootCAs: pool, MinVersion: tls.VersionTLS12}}
	} else if cfg.RootFingerprint != "" {
		// 用指纹通过 /root/<sha256> 引导（SDK 内部校验指纹）
		c, err := ca.NewClient(cfg.URL, ca.WithRootSHA256(cfg.RootFingerprint))
		if err != nil {
			return nil, fmt.Errorf("按指纹引导 CA 客户端失败: %w", err)
		}
		return &Client{cfg: cfg, client: c, pool: c.GetRootCAs()}, nil
	} else {
		return nil, fmt.Errorf("必须提供 root PEM 或 root 指纹")
	}

	c, err := ca.NewClient(cfg.URL, ca.WithTransport(tr))
	if err != nil {
		return nil, err
	}
	return &Client{cfg: cfg, client: c, pool: pool}, nil
}

// Health 透传 CA 健康检查。
func (c *Client) Health() (*api.HealthResponse, error) { return c.client.Health() }

// Roots 返回信任链 PEM（root + intermediate）。
// step-ca 的 /roots 只含根，中间 CA 需从 /intermediates.pem 单独取。
func (c *Client) Roots() ([]byte, error) {
	resp, err := c.client.Roots()
	if err != nil {
		return nil, err
	}
	var buf []byte
	for _, crt := range resp.Certificates {
		buf = append(buf, pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: crt.Raw})...)
	}
	buf = append(buf, c.intermediatesPEM()...)
	return buf, nil
}

// intermediatesPEM 取 CA 的中间证书链（SDK 无对应方法，直接请求）。
func (c *Client) intermediatesPEM() []byte {
	tr := &http.Transport{TLSClientConfig: &tls.Config{RootCAs: c.pool, MinVersion: tls.VersionTLS12}}
	if c.pool == nil {
		// 指纹引导时取 SDK 内部的根池
		if p := c.client.GetRootCAs(); p != nil {
			tr.TLSClientConfig.RootCAs = p
		}
	}
	hc := &http.Client{Transport: tr, Timeout: 10 * time.Second}
	resp, err := hc.Get(strings.TrimSuffix(c.cfg.URL, "/") + "/intermediates.pem")
	if err != nil {
		return nil
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return nil
	}
	body, err := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if err != nil || !bytes.Contains(body, []byte("BEGIN CERTIFICATE")) {
		return nil
	}
	return body
}

// RootPEM 返回当前信任的 root 证书 PEM（用于落盘缓存）。
func (c *Client) RootPEM() []byte {
	resp, err := c.client.Roots()
	if err != nil {
		return nil
	}
	var buf []byte
	for _, crt := range resp.Certificates {
		buf = append(buf, pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: crt.Raw})...)
	}
	return buf
}

// loadSigner 懒加载 provisioner 签名密钥：
// /provisioners 找到 kid → /provisioners/<kid>/encrypted-key 取 JWE →
// 密码解密 → ES256 私钥。
func (c *Client) loadSigner() (*provisionerSigner, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.signer != nil {
		return c.signer, nil
	}

	resp, err := c.client.Provisioners()
	if err != nil {
		return nil, fmt.Errorf("获取 provisioners 失败: %w", err)
	}
	var kid string
	for _, p := range resp.Provisioners {
		if p.GetName() == c.cfg.ProvisionerName && p.GetType() == provisioner.TypeJWK {
			kid, _, _ = p.GetEncryptedKey()
			break
		}
	}
	if kid == "" {
		return nil, fmt.Errorf("未找到 JWK provisioner %q", c.cfg.ProvisionerName)
	}

	keyResp, err := c.client.ProvisionerKey(kid)
	if err != nil {
		return nil, fmt.Errorf("获取 encryptedKey 失败: %w", err)
	}
	raw, err := jose.Decrypt([]byte(keyResp.Key), jose.WithPassword([]byte(c.cfg.ProvisionerPassword)))
	if err != nil {
		return nil, fmt.Errorf("解密 provisioner key 失败（检查密码）: %w", err)
	}
	var key jose.JSONWebKey
	if err := json.Unmarshal(raw, &key); err != nil {
		return nil, fmt.Errorf("解析 provisioner JWK 失败: %w", err)
	}
	if key.KeyID == "" {
		key.KeyID = kid
	}
	signer, err := jose.NewSigner(jose.SigningKey{Algorithm: jose.ES256, Key: key.Key},
		(&jose.SignerOptions{}).WithHeader(jose.HeaderKey("kid"), kid))
	if err != nil {
		return nil, fmt.Errorf("创建 JWT signer 失败: %w", err)
	}
	c.signer = &provisionerSigner{name: c.cfg.ProvisionerName, kid: kid, key: &key, signer: signer}
	return c.signer, nil
}

// audience 构造 OTT 的 aud：https://<host>/1.0/sign（无端口，与 CA 端
// GetAudiences 的 stripPort 匹配规则一致；host 取 CA URL 的主机名）。
func (c *Client) audience(path string) (string, error) {
	u, err := url.Parse(c.cfg.URL)
	if err != nil {
		return "", err
	}
	return "https://" + u.Hostname() + "/1.0/" + path, nil
}

// token 生成一次性 OTT。sub 为证书主体，sans 为 SAN 列表。
func (c *Client) token(sub string, sans []string, action string) (string, error) {
	s, err := c.loadSigner()
	if err != nil {
		return "", err
	}
	aud, err := c.audience(action)
	if err != nil {
		return "", err
	}
	jti, err := randomHex(16)
	if err != nil {
		return "", err
	}
	now := time.Now().UTC()
	claims := map[string]any{
		"iss": s.name,
		"sub": sub,
		"aud": []string{aud},
		"exp": now.Add(5 * time.Minute).Unix(),
		"nbf": now.Add(-1 * time.Minute).Unix(),
		"iat": now.Unix(),
		"jti": jti,
	}
	if action == "sign" && len(sans) > 0 {
		claims["sans"] = sans
	}
	tok, err := jose.Signed(s.signer).Claims(claims).CompactSerialize()
	if err != nil {
		return "", fmt.Errorf("签发 OTT 失败: %w", err)
	}
	return tok, nil
}

// SignRequest 是签发入参。
type SignRequest struct {
	CommonName         string
	Organization       string   // 可选：Subject O（如 ANNAX）
	OrganizationalUnit string   // 可选：Subject OU（如 Server / Client）
	SANs               []string // DNS 名 / IP / email / URI
	Duration           time.Duration
	Purpose            string    // "server" / "client" / "both"(默认)：经模板变量选择 EKU/KU，需 CA 已配置 deploy/leaf-template.json
	NotBefore          time.Time // 可选：自定义生效时间（允许过去，替代 faketime 场景）；零值 = 现在
}

// SignResult 是签发出参。私钥仅在此响应中出现一次（模式 A，不落盘）。
type SignResult struct {
	CertPEM     []byte
	ChainPEM    []byte // leaf + intermediates
	PrivateKey  []byte // PKCS#8 PEM
	Certificate *x509.Certificate
}

// Sign 生成 ECDSA P-256 密钥对 + CSR → OTT → CA /sign。
func (c *Client) Sign(req SignRequest) (*SignResult, error) {
	if req.CommonName == "" {
		return nil, fmt.Errorf("commonName 不能为空")
	}
	if req.Duration <= 0 {
		req.Duration = 24 * time.Hour
	}
	priv, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		return nil, err
	}
	sans := req.SANs
	if len(sans) == 0 {
		sans = []string{req.CommonName}
	}
	tmpl := &x509.CertificateRequest{Subject: pkix.Name{CommonName: req.CommonName}}
	if req.Organization != "" {
		tmpl.Subject.Organization = []string{req.Organization}
	}
	if req.OrganizationalUnit != "" {
		tmpl.Subject.OrganizationalUnit = []string{req.OrganizationalUnit}
	}
	for _, s := range sans {
		switch {
		case net.ParseIP(s) != nil:
			tmpl.IPAddresses = append(tmpl.IPAddresses, net.ParseIP(s))
		case strings.Contains(s, "@"):
			tmpl.EmailAddresses = append(tmpl.EmailAddresses, s)
		case strings.Contains(s, "://"):
			if u, err := url.Parse(s); err == nil {
				tmpl.URIs = append(tmpl.URIs, u)
			}
		default:
			tmpl.DNSNames = append(tmpl.DNSNames, s)
		}
	}
	csrDER, err := x509.CreateCertificateRequest(rand.Reader, tmpl, priv)
	if err != nil {
		return nil, err
	}
	csr, err := x509.ParseCertificateRequest(csrDER)
	if err != nil {
		return nil, err
	}
	ott, err := c.token(req.CommonName, sans, "sign")
	if err != nil {
		return nil, err
	}
	// NotAfter 相对 NotBefore 计算：显式指定生效时间时，有效期从该时刻起算
	notBefore := req.NotBefore
	if notBefore.IsZero() {
		notBefore = time.Now()
	}
	signReq := &api.SignRequest{
		CsrPEM:   api.CertificateRequest{CertificateRequest: csr},
		OTT:      ott,
		NotAfter: api.NewTimeDuration(notBefore.Add(req.Duration)),
	}
	if !req.NotBefore.IsZero() {
		signReq.NotBefore = api.NewTimeDuration(req.NotBefore)
	}
	// 用途 / O / OU 经模板变量传给 CA（provisioner 需已配置自定义模板，否则 step-ca 会忽略此字段）。
	// 注意：JWK provisioner 的模板 .Subject 只含 token 的 CN（CreateTemplateData），
	// CSR 里的 O/OU 不会进入模板数据，必须经 templateData 显式传递。
	switch req.Purpose {
	case "", "server", "client", "both":
	default:
		return nil, fmt.Errorf("purpose 非法（server / client / both）: %s", req.Purpose)
	}
	tdMap := map[string]string{}
	if req.Purpose == "server" || req.Purpose == "client" {
		tdMap["purpose"] = req.Purpose
	}
	if req.Organization != "" {
		tdMap["organization"] = req.Organization
	}
	if req.OrganizationalUnit != "" {
		tdMap["organizationalUnit"] = req.OrganizationalUnit
	}
	if len(tdMap) > 0 {
		td, err := json.Marshal(tdMap)
		if err != nil {
			return nil, err
		}
		signReq.TemplateData = td
	}
	resp, err := c.client.Sign(signReq)
	if err != nil {
		return nil, fmt.Errorf("CA 签发失败: %w", err)
	}
	keyPEM, err := pemutil.Serialize(priv, pemutil.WithPKCS8(true))
	if err != nil {
		return nil, err
	}
	leaf := resp.ServerPEM.Certificate
	var chain []byte
	for _, crt := range resp.CertChainPEM {
		chain = append(chain, pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: crt.Raw})...)
	}
	if len(chain) == 0 {
		chain = pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: leaf.Raw})
	}
	return &SignResult{
		CertPEM:     pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: leaf.Raw}),
		ChainPEM:    chain,
		PrivateKey:  pem.EncodeToMemory(keyPEM),
		Certificate: leaf,
	}, nil
}

// Renew 用台账中的证书 + 客户端上传的私钥走 mTLS /renew（续期不换钥）。
func (c *Client) Renew(certPEM, keyPEM []byte) (*SignResult, error) {
	cert, err := tls.X509KeyPair(certPEM, keyPEM)
	if err != nil {
		return nil, fmt.Errorf("证书/私钥不匹配: %w", err)
	}
	tr := &http.Transport{TLSClientConfig: &tls.Config{
		RootCAs:      c.pool,
		Certificates: []tls.Certificate{cert},
		MinVersion:   tls.VersionTLS12,
	}}
	resp, err := c.client.Renew(tr)
	if err != nil {
		return nil, fmt.Errorf("CA 续期失败: %w", err)
	}
	leaf := resp.ServerPEM.Certificate
	var chain []byte
	for _, crt := range resp.CertChainPEM {
		chain = append(chain, pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: crt.Raw})...)
	}
	return &SignResult{
		CertPEM:     pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: leaf.Raw}),
		ChainPEM:    chain,
		Certificate: leaf,
	}, nil
}

// Revoke 用 OTT 被动吊销（入 CRL/OCSP）。sub 必须为序列号（十进制）。
func (c *Client) Revoke(serial, reason string, reasonCode int) error {
	ott, err := c.token(serial, nil, "revoke")
	if err != nil {
		return err
	}
	_, err = c.client.Revoke(&api.RevokeRequest{
		Serial:     serial,
		OTT:        ott,
		Reason:     reason,
		ReasonCode: reasonCode,
		Passive:    true,
	}, nil)
	return err
}

func randomHex(n int) (string, error) {
	b := make([]byte, n)
	if _, err := rand.Read(b); err != nil {
		return "", err
	}
	return hex.EncodeToString(b), nil
}

// Fingerprint 计算证书 SHA256 指纹（hex）。
func Fingerprint(der []byte) string {
	sum := sha256.Sum256(der)
	return hex.EncodeToString(sum[:])
}

// FetchRootTOFU 无校验地取回 CA root 证书 PEM（首次引导用，TOFU 模式：
// 取回后计算并打印指纹，由运维核对）。仅在无缓存且无指纹的引导场景使用。
func FetchRootTOFU(caURL string) ([]byte, error) {
	tr := &http.Transport{TLSClientConfig: &tls.Config{InsecureSkipVerify: true, MinVersion: tls.VersionTLS12}}
	hc := &http.Client{Transport: tr, Timeout: 10 * time.Second}
	resp, err := hc.Get(strings.TrimSuffix(caURL, "/") + "/roots.pem")
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	body, err := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if err != nil {
		return nil, err
	}
	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("GET /roots.pem: %d", resp.StatusCode)
	}
	// 取第一张自签证书作为 root
	for rest := body; len(rest) > 0; {
		var blk *pem.Block
		blk, rest = pem.Decode(rest)
		if blk == nil {
			break
		}
		crt, err := x509.ParseCertificate(blk.Bytes)
		if err != nil {
			return nil, err
		}
		if crt.Subject.String() == crt.Issuer.String() {
			return pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: crt.Raw}), nil
		}
	}
	return nil, fmt.Errorf("roots.pem 中未找到自签根证书")
}

// TOFUVerify 打印 root PEM 的 SHA256 指纹供人工核对，返回指纹字符串。
func TOFUVerify(rootPEM []byte) string {
	blk, _ := pem.Decode(rootPEM)
	if blk == nil {
		return ""
	}
	sum := sha256.Sum256(blk.Bytes)
	return hex.EncodeToString(sum[:])
}
