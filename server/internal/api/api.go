// Package api 实现 CertQuay 业务 HTTP API（/api/*）。
package api

import (
	"bytes"
	"crypto"
	"crypto/ecdsa"
	"crypto/ed25519"
	"crypto/rsa"
	"crypto/x509"
	"encoding/json"
	"encoding/pem"
	"fmt"
	"log"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/certquay/certquay/server/internal/caclient"
	"github.com/certquay/certquay/server/internal/keyvault"
	"github.com/certquay/certquay/server/internal/store"
	"github.com/smallstep/pkcs7"
)

// Server 聚合台账与 CA 客户端。vault 为 nil 时私钥保管关闭（模式 A）。
type Server struct {
	store          *store.Store
	ca             *caclient.Client
	defaultProject *store.Project
	vault          *keyvault.Vault
}

// NewServer 创建 API 服务。
func NewServer(st *store.Store, ca *caclient.Client, defaultProject *store.Project, vault *keyvault.Vault) *Server {
	return &Server{store: st, ca: ca, defaultProject: defaultProject, vault: vault}
}

// Routes 注册全部 /api 路由（Go 1.22+ ServeMux 方法匹配）。
func (s *Server) Routes(mux *http.ServeMux) {
	mux.HandleFunc("GET /api/health", s.handleHealth)
	mux.HandleFunc("GET /api/roots", s.handleRoots)
	mux.HandleFunc("GET /api/roots/info", s.handleRootsInfo)
	mux.HandleFunc("GET /api/anchors", s.handleListAnchors)
	mux.HandleFunc("POST /api/anchors", s.handleAddAnchor)
	mux.HandleFunc("DELETE /api/anchors/{id}", s.handleDeleteAnchor)
	mux.HandleFunc("POST /api/certificates/{id}/verify", s.handleVerifyCert)
	mux.HandleFunc("GET /api/projects", s.handleProjects)
	mux.HandleFunc("POST /api/projects", s.handleCreateProject)
	mux.HandleFunc("PUT /api/projects/{id}", s.handleUpdateProject)
	mux.HandleFunc("DELETE /api/projects/{id}", s.handleDeleteProject)
	mux.HandleFunc("GET /api/projects/{id}/roots", s.handleListProjectRoots)
	mux.HandleFunc("POST /api/projects/{id}/roots", s.handleLinkProjectRoot)
	mux.HandleFunc("DELETE /api/projects/{id}/roots/{fp}", s.handleUnlinkProjectRoot)
	mux.HandleFunc("GET /api/certificates", s.handleListCerts)
	mux.HandleFunc("POST /api/certificates", s.handleSignCert)
	mux.HandleFunc("POST /api/certificates/import", s.handleImportCert)
	mux.HandleFunc("GET /api/certificates/{id}", s.handleGetCert)
	mux.HandleFunc("PUT /api/certificates/{id}/project", s.handleMoveCert)
	mux.HandleFunc("GET /api/certificates/{id}/download", s.handleDownload)
	mux.HandleFunc("POST /api/certificates/{id}/renew", s.handleRenew)
	mux.HandleFunc("POST /api/certificates/{id}/revoke", s.handleRevoke)
	mux.HandleFunc("DELETE /api/certificates/{id}", s.handleDeleteCert)
	mux.HandleFunc("GET /api/certificates/{id}/key", s.handleDownloadKey)
	mux.HandleFunc("PUT /api/certificates/{id}/key", s.handleUploadKey)
	mux.HandleFunc("DELETE /api/certificates/{id}/key", s.handleDeleteKey)
	mux.HandleFunc("GET /api/expiring", s.handleExpiring)
}

func writeJSON(w http.ResponseWriter, code int, v any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(code)
	if err := json.NewEncoder(w).Encode(v); err != nil {
		log.Printf("写响应失败: %v", err)
	}
}

func writeErr(w http.ResponseWriter, code int, msg string) {
	writeJSON(w, code, map[string]string{"error": msg})
}

func (s *Server) handleHealth(w http.ResponseWriter, r *http.Request) {
	h, err := s.ca.Health()
	if err != nil {
		writeJSON(w, http.StatusOK, map[string]any{"server": "ok", "ca": "unreachable", "detail": err.Error(), "keyVault": s.vault != nil})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"server": "ok", "ca": h.Status, "keyVault": s.vault != nil})
}

func (s *Server) handleRoots(w http.ResponseWriter, r *http.Request) {
	pem, err := s.ca.Roots()
	if err != nil {
		writeErr(w, http.StatusBadGateway, err.Error())
		return
	}
	w.Header().Set("Content-Type", "application/x-pem-file")
	w.Header().Set("Content-Disposition", `attachment; filename="certquay-roots.pem"`)
	_, _ = w.Write(pem)
}

func (s *Server) handleProjects(w http.ResponseWriter, r *http.Request) {
	ps, err := s.store.ListProjects()
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, ps)
}

type projectRequest struct {
	Name        string `json:"name"`
	Description string `json:"description"`
}

// handleCreateProject 新建项目（台账分组；M1 共用默认 provisioner 签发）。
func (s *Server) handleCreateProject(w http.ResponseWriter, r *http.Request) {
	var req projectRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeErr(w, http.StatusBadRequest, "请求体不是合法 JSON")
		return
	}
	req.Name = strings.TrimSpace(req.Name)
	if req.Name == "" {
		writeErr(w, http.StatusBadRequest, "项目名称不能为空")
		return
	}
	if _, err := s.store.ProjectByName(req.Name); err == nil {
		writeErr(w, http.StatusConflict, "项目名称已存在")
		return
	}
	p, err := s.store.CreateProject(req.Name, s.defaultProject.Provisioner, strings.TrimSpace(req.Description))
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusCreated, p)
}

// handleUpdateProject 重命名 / 改描述。
func (s *Server) handleUpdateProject(w http.ResponseWriter, r *http.Request) {
	id, err := strconv.ParseInt(r.PathValue("id"), 10, 64)
	if err != nil {
		writeErr(w, http.StatusBadRequest, "id 非法")
		return
	}
	if _, err := s.store.ProjectByID(id); err != nil {
		writeErr(w, http.StatusNotFound, "项目不存在")
		return
	}
	var req projectRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeErr(w, http.StatusBadRequest, "请求体不是合法 JSON")
		return
	}
	req.Name = strings.TrimSpace(req.Name)
	if req.Name == "" {
		writeErr(w, http.StatusBadRequest, "项目名称不能为空")
		return
	}
	if other, err := s.store.ProjectByName(req.Name); err == nil && other.ID != id {
		writeErr(w, http.StatusConflict, "项目名称已存在")
		return
	}
	if err := s.store.UpdateProject(id, req.Name, strings.TrimSpace(req.Description)); err != nil {
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}
	p, _ := s.store.ProjectByID(id)
	writeJSON(w, http.StatusOK, p)
}

// handleDeleteProject 删除项目：默认项目不可删；非空项目需先迁移/移除证书。
func (s *Server) handleDeleteProject(w http.ResponseWriter, r *http.Request) {
	id, err := strconv.ParseInt(r.PathValue("id"), 10, 64)
	if err != nil {
		writeErr(w, http.StatusBadRequest, "id 非法")
		return
	}
	if id == s.defaultProject.ID {
		writeErr(w, http.StatusConflict, "默认项目不能删除")
		return
	}
	if _, err := s.store.ProjectByID(id); err != nil {
		writeErr(w, http.StatusNotFound, "项目不存在")
		return
	}
	n, err := s.store.CountProjectCertificates(id)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}
	if n > 0 {
		writeErr(w, http.StatusConflict, "项目下还有证书，请先移动到其他项目或取消纳管")
		return
	}
	if err := s.store.DeleteProject(id); err != nil {
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"removed": true, "id": id})
}

type moveCertRequest struct {
	ProjectID int64 `json:"projectId"`
}

// handleMoveCert 把证书改属到另一个项目（纯台账操作，不碰证书本身）。
func (s *Server) handleMoveCert(w http.ResponseWriter, r *http.Request) {
	id, err := strconv.ParseInt(r.PathValue("id"), 10, 64)
	if err != nil {
		writeErr(w, http.StatusBadRequest, "id 非法")
		return
	}
	if _, err := s.store.CertificateByID(id); err != nil {
		writeErr(w, http.StatusNotFound, "证书不存在")
		return
	}
	var req moveCertRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil || req.ProjectID <= 0 {
		writeErr(w, http.StatusBadRequest, "projectId 不能为空")
		return
	}
	if _, err := s.store.ProjectByID(req.ProjectID); err != nil {
		writeErr(w, http.StatusBadRequest, "项目不存在")
		return
	}
	if err := s.store.MoveCertificate(id, req.ProjectID); err != nil {
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}
	rec, _ := s.store.CertificateByID(id)
	fillSubjectParts(rec)
	writeJSON(w, http.StatusOK, rec)
}

func (s *Server) handleListCerts(w http.ResponseWriter, r *http.Request) {
	var projectID int64
	if v := r.URL.Query().Get("projectId"); v != "" {
		projectID, _ = strconv.ParseInt(v, 10, 64)
	}
	status := r.URL.Query().Get("status")
	certs, err := s.store.ListCertificates(projectID, status)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}
	if certs == nil {
		certs = []store.Certificate{}
	}
	for i := range certs {
		fillSubjectParts(&certs[i])
	}
	writeJSON(w, http.StatusOK, certs)
}

type signRequest struct {
	CommonName         string   `json:"commonName"`
	Organization       string   `json:"organization"`       // 可选 Subject O
	OrganizationalUnit string   `json:"organizationalUnit"` // 可选 Subject OU
	SANs               []string `json:"sans"`
	Duration           string   `json:"duration"` // Go duration，如 "720h"、"867240h"(99年)；默认 24h；上限受 provisioner maxTLSCertDuration 约束
	ProjectID          int64    `json:"projectId"`
	EscrowKey          *bool    `json:"escrowKey"` // 默认 true（vault 启用时）；false = 仅下发一次不入库
	Purpose            string   `json:"purpose"`   // server / client / both(默认)：服务端 / 客户端 / 通用 EKU
	NotBefore          string   `json:"notBefore"` // 可选 RFC3339 生效时间（允许过去）；缺省 = 现在
}

func (s *Server) handleSignCert(w http.ResponseWriter, r *http.Request) {
	var req signRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeErr(w, http.StatusBadRequest, "请求体不是合法 JSON")
		return
	}
	req.CommonName = strings.TrimSpace(req.CommonName)
	if req.CommonName == "" {
		writeErr(w, http.StatusBadRequest, "commonName 不能为空")
		return
	}
	duration := 24 * time.Hour
	if req.Duration != "" {
		d, err := time.ParseDuration(req.Duration)
		if err != nil || d <= 0 {
			writeErr(w, http.StatusBadRequest, "duration 非法（示例：24h、720h）")
			return
		}
		duration = d
	}
	switch req.Purpose {
	case "", "server", "client", "both":
	default:
		writeErr(w, http.StatusBadRequest, "purpose 非法（server / client / both）")
		return
	}
	var notBefore time.Time
	if req.NotBefore != "" {
		nb, err := time.Parse(time.RFC3339, req.NotBefore)
		if err != nil {
			writeErr(w, http.StatusBadRequest, "notBefore 非法（需 RFC3339，如 2026-01-01T00:00:00Z）")
			return
		}
		if !nb.Add(duration).After(time.Now()) {
			writeErr(w, http.StatusBadRequest, "notBefore + 有效期已整体过期，请调整生效时间或有效期")
			return
		}
		notBefore = nb
	}
	project := s.defaultProject
	if req.ProjectID > 0 {
		p, err := s.store.ProjectByID(req.ProjectID)
		if err != nil {
			writeErr(w, http.StatusBadRequest, "项目不存在")
			return
		}
		project = p
	}

	result, err := s.ca.Sign(caclient.SignRequest{
		CommonName:         req.CommonName,
		Organization:       strings.TrimSpace(req.Organization),
		OrganizationalUnit: strings.TrimSpace(req.OrganizationalUnit),
		SANs:               req.SANs,
		Duration:           duration,
		Purpose:            req.Purpose,
		NotBefore:          notBefore,
	})
	if err != nil {
		writeErr(w, http.StatusBadGateway, err.Error())
		return
	}
	cert := result.Certificate
	rec := &store.Certificate{
		ProjectID:    project.ID,
		Serial:       cert.SerialNumber.String(),
		CommonName:   cert.Subject.CommonName,
		SANs:         collectSANs(cert),
		NotBefore:    cert.NotBefore,
		NotAfter:     cert.NotAfter,
		Status:       "active",
		Fingerprint:  caclient.Fingerprint(cert.Raw),
		CertPEM:      string(result.CertPEM),
		ChainPEM:     string(result.ChainPEM),
		Issuer:       cert.Issuer.String(),
		IsCA:         cert.IsCA,
		Subject:      cert.Subject.String(),
		KeyAlgorithm: keyAlgorithm(cert),
	}
	if err := s.store.AddCertificate(rec); err != nil {
		writeErr(w, http.StatusInternalServerError, "签发成功但台账落库失败: "+err.Error())
		return
	}
	// 自动链校验（本 CA 签发必然命中本 CA 根；失败不阻断签发）
	if chain, err := parseCertPEMs(rec.ChainPEM); err == nil {
		if vr := s.matchTrust(cert, chain); vr.Trusted {
			rec.AnchorID = vr.AnchorID
			_ = s.store.SetCertAnchor(rec.ID, vr.AnchorID)
		}
	}
	// 本 CA 根自动关联到目标项目（幂等；失败不阻断签发）
	if rootPEM, err := s.ca.Roots(); err == nil {
		if cs, err := parseCertPEMs(string(rootPEM)); err == nil && len(cs) > 0 {
			if err := s.store.LinkProjectRoot(project.ID, caclient.Fingerprint(cs[0].Raw)); err != nil {
				log.Printf("自动关联本 CA 根到项目失败（%s）: %v", project.Name, err)
			}
		}
	}
	// 模式 B：默认加密托管私钥（AES-256-GCM，主密钥独立文件）；escrowKey=false 退回模式 A
	escrow := s.vault != nil && (req.EscrowKey == nil || *req.EscrowKey)
	warning := "私钥仅下发这一次，请立即保存；服务端不保存私钥。"
	if escrow {
		enc, err := s.vault.Encrypt(result.PrivateKey)
		if err != nil {
			log.Printf("警告：私钥加密托管失败（%s）: %v", rec.CommonName, err)
		} else if err := s.store.SetKeyEscrow(rec.ID, enc); err != nil {
			log.Printf("警告：私钥密文落库失败（%s）: %v", rec.CommonName, err)
		} else {
			rec.KeyEscrowed = true
			warning = "私钥已加密托管，可随时在台账行下载；本次响应仍请妥善保存。"
		}
	}
	fillSubjectParts(rec)
	writeJSON(w, http.StatusCreated, map[string]any{
		"certificate": rec,
		"privateKey":  string(result.PrivateKey),
		"warning":     warning,
	})
}

func collectSANs(cert *x509.Certificate) []string {
	var sans []string
	sans = append(sans, cert.DNSNames...)
	for _, ip := range cert.IPAddresses {
		sans = append(sans, ip.String())
	}
	sans = append(sans, cert.EmailAddresses...)
	for _, u := range cert.URIs {
		sans = append(sans, u.String())
	}
	return sans
}

// fillSubjectParts 从证书 PEM 解析 Subject 的 O/OU（展示用，不落库；
// 旧记录无 subject 列时一并补齐）。台账列表/详情/签发/导入响应均经此补充。
func fillSubjectParts(rec *store.Certificate) {
	if rec == nil || (len(rec.Organization) > 0 || len(rec.OrganizationalUnit) > 0) {
		return
	}
	certs, err := parseCertPEMs(rec.CertPEM)
	if err != nil || len(certs) == 0 {
		return
	}
	cert := certs[0]
	rec.Organization = cert.Subject.Organization
	rec.OrganizationalUnit = cert.Subject.OrganizationalUnit
	if rec.Subject == "" {
		rec.Subject = cert.Subject.String()
	}
	if rec.KeyAlgorithm == "" {
		rec.KeyAlgorithm = keyAlgorithm(cert)
	}
	if rec.Issuer == "" {
		rec.Issuer = cert.Issuer.String()
		rec.IsCA = cert.IsCA
	}
}

// keyAlgorithm 返回可读的公钥算法描述，如 RSA-2048 / ECDSA-P256 / Ed25519。
func keyAlgorithm(cert *x509.Certificate) string {
	switch cert.PublicKeyAlgorithm {
	case x509.RSA:
		if k, ok := cert.PublicKey.(*rsa.PublicKey); ok {
			return fmt.Sprintf("RSA-%d", k.N.BitLen())
		}
		return "RSA"
	case x509.ECDSA:
		if k, ok := cert.PublicKey.(*ecdsa.PublicKey); ok {
			return fmt.Sprintf("ECDSA-%s", k.Curve.Params().Name)
		}
		return "ECDSA"
	case x509.Ed25519:
		return "Ed25519"
	default:
		return cert.PublicKeyAlgorithm.String()
	}
}

type importRequest struct {
	CertPEM   string `json:"certPem"`   // 必填：叶子证书 PEM（外部项目已有的 mTLS 证书）
	ChainPEM  string `json:"chainPem"`  // 可选：完整链 PEM（含中间证书/根）
	ProjectID int64  `json:"projectId"` // 可选：归属项目，默认 default
}

type importResult struct {
	Imported     []store.Certificate `json:"imported"`
	Skipped      []map[string]string `json:"skipped"`                // {commonName, serial, reason}
	AnchorsAdded []string            `json:"anchorsAdded,omitempty"` // 本次自动登记的信任锚名称
	RootsLinked  []string            `json:"rootsLinked,omitempty"`  // 本次自动关联到项目的信任根名称
}

// handleImportCert 导入外部证书进台账（路线 C：仅纳管，不换发）。
// 支持一次粘贴多张 PEM（如 ca.crt + server.crt + client.crt 拼接）。
// 外部证书标记 external=true，仅列表/到期提醒/下载可用，不能续期/吊销。
func (s *Server) handleImportCert(w http.ResponseWriter, r *http.Request) {
	var req importRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeErr(w, http.StatusBadRequest, "请求体不是合法 JSON")
		return
	}
	if strings.TrimSpace(req.CertPEM) == "" {
		writeErr(w, http.StatusBadRequest, "certPem 不能为空（粘贴 PEM 内容，或上传 crt/cer/der/pem/p7b 文件的 base64 内容）")
		return
	}
	project := s.defaultProject
	if req.ProjectID > 0 {
		p, err := s.store.ProjectByID(req.ProjectID)
		if err != nil {
			writeErr(w, http.StatusBadRequest, "项目不存在")
			return
		}
		project = p
	}

	certs, err := parseCertPEMs(req.CertPEM)
	if err != nil {
		writeErr(w, http.StatusBadRequest, err.Error())
		return
	}
	chainCerts, _ := parseCertPEMs(req.ChainPEM) // 链可选，解析失败不阻断

	// 自动信任根：证书 + 链中出现的自签根 CA 自动登记为信任锚（按指纹去重），
	// 并把命中的根（含本 CA 根）关联到目标项目。失败不阻断导入。
	res := importResult{Imported: []store.Certificate{}, Skipped: []map[string]string{}}
	rootFPs := map[string]string{} // fingerprint → 展示名（去重，保持发现顺序用 slice）
	var rootOrder []string
	noteRoot := func(c *x509.Certificate) {
		fp := caclient.Fingerprint(c.Raw)
		if _, ok := rootFPs[fp]; ok {
			return
		}
		name := c.Subject.CommonName
		if name == "" {
			name = "(无 CN)"
		}
		if c.CheckSignatureFrom(c) == nil && c.IsCA {
			// 自签根：不是本 CA 根则自动登记为信任锚
			isOwn := false
			if rootPEM, err := s.ca.Roots(); err == nil {
				if cs, err := parseCertPEMs(string(rootPEM)); err == nil {
					for _, rc := range cs {
						if caclient.Fingerprint(rc.Raw) == fp {
							isOwn = true
							break
						}
					}
				}
			}
			if !isOwn {
				if _, err := s.store.TrustAnchorByFingerprint(fp); err != nil {
					a := &store.TrustAnchor{
						Name:        name,
						Subject:     c.Subject.String(),
						Fingerprint: fp,
						NotBefore:   c.NotBefore,
						NotAfter:    c.NotAfter,
						CertPEM:     string(pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: c.Raw})),
					}
					if err := s.store.AddTrustAnchor(a); err == nil {
						res.AnchorsAdded = append(res.AnchorsAdded, name)
					} else {
						log.Printf("导入自动登记信任锚失败（%s）: %v", name, err)
					}
				}
			}
			rootFPs[fp] = name
			rootOrder = append(rootOrder, fp)
		}
	}
	for _, c := range certs {
		noteRoot(c)
	}
	for _, c := range chainCerts {
		noteRoot(c)
	}
	for _, cert := range certs {
		serial := cert.SerialNumber.String()
		cn := cert.Subject.CommonName
		if cn == "" {
			cn = "(无 CN)"
		}
		if _, err := s.store.CertificateBySerial(serial); err == nil {
			res.Skipped = append(res.Skipped, map[string]string{
				"commonName": cn, "serial": serial, "reason": "序列号已在台账中（重复导入）"})
			continue
		}
		rec := &store.Certificate{
			ProjectID:    project.ID,
			Serial:       serial,
			CommonName:   cn,
			SANs:         collectSANs(cert),
			NotBefore:    cert.NotBefore,
			NotAfter:     cert.NotAfter,
			Status:       "active",
			Fingerprint:  caclient.Fingerprint(cert.Raw),
			CertPEM:      string(pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: cert.Raw})),
			ChainPEM:     buildImportChain(cert, chainCerts),
			External:     true,
			Issuer:       cert.Issuer.String(),
			IsCA:         cert.IsCA,
			Subject:      cert.Subject.String(),
			KeyAlgorithm: keyAlgorithm(cert),
		}
		if cert.NotAfter.Before(time.Now()) {
			rec.Status = "expired"
		}
		if err := s.store.AddCertificate(rec); err != nil {
			res.Skipped = append(res.Skipped, map[string]string{
				"commonName": cn, "serial": serial, "reason": "落库失败: " + err.Error()})
			continue
		}
		// 自动链校验：命中登记信任锚时记录 anchor_id（未命中不阻断导入）
		if chain, err := parseCertPEMs(rec.ChainPEM); err == nil {
			if vr := s.matchTrust(cert, chain); vr.Trusted {
				rec.AnchorID = vr.AnchorID
				_ = s.store.SetCertAnchor(rec.ID, vr.AnchorID)
			}
		}
		fillSubjectParts(rec)
		res.Imported = append(res.Imported, *rec)
	}
	// 把本次发现的根关联到目标项目（幂等），并重校验存量证书锚标记
	if len(rootOrder) > 0 {
		if len(res.AnchorsAdded) > 0 {
			s.reverifyAll()
		}
		for _, fp := range rootOrder {
			if err := s.store.LinkProjectRoot(project.ID, fp); err == nil {
				res.RootsLinked = append(res.RootsLinked, rootFPs[fp])
			} else {
				log.Printf("导入自动关联信任根到项目失败（%s）: %v", rootFPs[fp], err)
			}
		}
	}
	if len(res.Imported) == 0 {
		writeJSON(w, http.StatusConflict, res)
		return
	}
	writeJSON(w, http.StatusCreated, res)
}

// parseCertPEMs 解析一段可能包含多张证书的文本，兼容 PEM 与 DER：
//   - PEM：任意混合文本中的 CERTIFICATE 块（私钥等其他块忽略，绝不落库）
//   - PEM PKCS#7（-----BEGIN PKCS7-----，常见 .p7b）：取其中全部证书
//   - DER：裸证书（.cer/.der/.crt）或 DER PKCS#7（.p7b）
func parseCertPEMs(text string) ([]*x509.Certificate, error) {
	data := []byte(text)
	var out []*x509.Certificate
	var keyBlocks int
	rest := data
	for {
		var blk *pem.Block
		blk, rest = pem.Decode(rest)
		if blk == nil {
			break
		}
		switch blk.Type {
		case "CERTIFICATE":
			cert, err := x509.ParseCertificate(blk.Bytes)
			if err != nil {
				return nil, fmt.Errorf("解析证书失败: %w", err)
			}
			out = append(out, cert)
		case "PKCS7":
			p7, err := pkcs7.Parse(blk.Bytes)
			if err != nil {
				return nil, fmt.Errorf("解析 PKCS#7 失败: %w", err)
			}
			out = append(out, p7.Certificates...)
		default:
			if strings.Contains(blk.Type, "PRIVATE KEY") {
				keyBlocks++
			}
			// 忽略私钥等其他块，绝不落库
		}
	}
	if len(out) == 0 {
		// 无 PEM 块 → 按 DER 尝试（裸证书或 PKCS#7）
		if cert, err := x509.ParseCertificate(data); err == nil {
			return []*x509.Certificate{cert}, nil
		}
		if p7, err := pkcs7.Parse(data); err == nil && len(p7.Certificates) > 0 {
			return p7.Certificates, nil
		}
		if keyBlocks > 0 {
			return nil, fmt.Errorf("文件中只有私钥，没有证书；台账只收证书，私钥请自行保管")
		}
		return nil, fmt.Errorf("未识别到证书（支持 PEM / DER / PKCS#7；不要上传私钥）")
	}
	return out, nil
}

// buildImportChain 组装导入证书的链 PEM：叶子 + 提供的链中匹配的上级证书。
// 无链输入时仅存叶子本身。
func buildImportChain(leaf *x509.Certificate, provided []*x509.Certificate) string {
	encode := func(c *x509.Certificate) []byte {
		return pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: c.Raw})
	}
	chain := encode(leaf)
	cur := leaf
	for i := 0; i < len(provided); i++ { // 最多走完提供的层数，防环
		if cur.CheckSignatureFrom(cur) == nil {
			break // 自签根，链完整
		}
		var next *x509.Certificate
		for _, p := range provided {
			if p.IsCA && cur.CheckSignatureFrom(p) == nil {
				next = p
				break
			}
		}
		if next == nil {
			break
		}
		chain = append(chain, encode(next)...)
		cur = next
	}
	return string(chain)
}

func (s *Server) handleGetCert(w http.ResponseWriter, r *http.Request) {
	id, err := strconv.ParseInt(r.PathValue("id"), 10, 64)
	if err != nil {
		writeErr(w, http.StatusBadRequest, "id 非法")
		return
	}
	rec, err := s.store.CertificateByID(id)
	if err != nil {
		writeErr(w, http.StatusNotFound, "证书不存在")
		return
	}
	// 旧记录从 PEM 现解析补齐展示字段（subject/算法/O/OU），不落库
	fillSubjectParts(rec)
	writeJSON(w, http.StatusOK, rec)
}

func (s *Server) handleDownload(w http.ResponseWriter, r *http.Request) {
	id, err := strconv.ParseInt(r.PathValue("id"), 10, 64)
	if err != nil {
		writeErr(w, http.StatusBadRequest, "id 非法")
		return
	}
	rec, err := s.store.CertificateByID(id)
	if err != nil {
		writeErr(w, http.StatusNotFound, "证书不存在")
		return
	}
	kind := r.URL.Query().Get("type") // cert | chain
	name := rec.CommonName
	var body string
	switch kind {
	case "chain":
		body = rec.ChainPEM
		name += "-chain"
	default:
		body = rec.CertPEM
	}
	w.Header().Set("Content-Type", "application/x-pem-file")
	w.Header().Set("Content-Disposition", `attachment; filename="`+name+`.pem"`)
	_, _ = w.Write([]byte(body))
}

type renewRequest struct {
	PrivateKey string `json:"privateKey"` // PEM；mTLS 续期需要旧证书对应私钥；已托管时可省略
}

func (s *Server) handleRenew(w http.ResponseWriter, r *http.Request) {
	id, err := strconv.ParseInt(r.PathValue("id"), 10, 64)
	if err != nil {
		writeErr(w, http.StatusBadRequest, "id 非法")
		return
	}
	rec, err := s.store.CertificateByID(id)
	if err != nil {
		writeErr(w, http.StatusNotFound, "证书不存在")
		return
	}
	if rec.External {
		writeErr(w, http.StatusConflict, "外部导入的证书非本 CA 签发，无法续期；请在 CertQuay 重新签发替换")
		return
	}
	if rec.Status == "revoked" {
		writeErr(w, http.StatusConflict, "已吊销的证书不能续期")
		return
	}
	var req renewRequest
	_ = json.NewDecoder(r.Body).Decode(&req)
	keyPEM := strings.TrimSpace(req.PrivateKey)
	if keyPEM == "" && rec.KeyEscrowed {
		// 已托管：直接取密文解密，免上传（自动续期的基础）
		if plain, err := s.escrowedKey(id); err == nil {
			keyPEM = string(plain)
		} else {
			writeErr(w, http.StatusInternalServerError, "读取托管私钥失败: "+err.Error())
			return
		}
	}
	if keyPEM == "" {
		writeErr(w, http.StatusBadRequest, "续期需要该证书对应的私钥（privateKey，PEM；或在台账行托管私钥后免上传）")
		return
	}
	result, err := s.ca.Renew([]byte(rec.ChainPEM), []byte(keyPEM))
	if err != nil {
		writeErr(w, http.StatusBadGateway, err.Error())
		return
	}
	cert := result.Certificate
	if err := s.store.UpdateAfterRenew(rec.ID, cert.SerialNumber.String(),
		caclient.Fingerprint(cert.Raw), string(result.CertPEM), string(result.ChainPEM),
		cert.NotBefore, cert.NotAfter); err != nil {
		writeErr(w, http.StatusInternalServerError, "续期成功但台账更新失败: "+err.Error())
		return
	}
	updated, _ := s.store.CertificateByID(rec.ID)
	fillSubjectParts(updated)
	writeJSON(w, http.StatusOK, map[string]any{"certificate": updated})
}

type revokeRequest struct {
	Reason     string `json:"reason"`
	ReasonCode int    `json:"reasonCode"`
}

func (s *Server) handleRevoke(w http.ResponseWriter, r *http.Request) {
	id, err := strconv.ParseInt(r.PathValue("id"), 10, 64)
	if err != nil {
		writeErr(w, http.StatusBadRequest, "id 非法")
		return
	}
	rec, err := s.store.CertificateByID(id)
	if err != nil {
		writeErr(w, http.StatusNotFound, "证书不存在")
		return
	}
	if rec.External {
		writeErr(w, http.StatusConflict, "外部导入的证书非本 CA 签发，无法通过本 CA 吊销；请在原签发方处理")
		return
	}
	if rec.Status == "revoked" {
		writeErr(w, http.StatusConflict, "证书已是吊销状态")
		return
	}
	var req revokeRequest
	_ = json.NewDecoder(r.Body).Decode(&req)
	if req.Reason == "" {
		req.Reason = "Unspecified"
	}
	if err := s.ca.Revoke(rec.Serial, req.Reason, req.ReasonCode); err != nil {
		writeErr(w, http.StatusBadGateway, err.Error())
		return
	}
	if err := s.store.MarkRevoked(rec.ID); err != nil {
		writeErr(w, http.StatusInternalServerError, "吊销成功但台账更新失败: "+err.Error())
		return
	}
	updated, _ := s.store.CertificateByID(rec.ID)
	fillSubjectParts(updated)
	writeJSON(w, http.StatusOK, updated)
}

// handleDeleteCert 取消纳管：仅从台账移除记录，不影响 CA / 已下发的证书文件。
// 本 CA 签发且仍有效的证书须先吊销再移除，避免“在用却失去追踪”。
func (s *Server) handleDeleteCert(w http.ResponseWriter, r *http.Request) {
	id, err := strconv.ParseInt(r.PathValue("id"), 10, 64)
	if err != nil {
		writeErr(w, http.StatusBadRequest, "id 非法")
		return
	}
	rec, err := s.store.CertificateByID(id)
	if err != nil {
		writeErr(w, http.StatusNotFound, "证书不存在")
		return
	}
	if !rec.External && rec.Status == "active" {
		writeErr(w, http.StatusConflict, "本 CA 签发的有效证书请先吊销，再取消纳管（避免在用证书失去追踪）")
		return
	}
	if err := s.store.DeleteCertificate(id); err != nil {
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"removed": true, "id": id, "commonName": rec.CommonName,
	})
}

// escrowedKey 取出并解密托管私钥。
func (s *Server) escrowedKey(id int64) ([]byte, error) {
	enc, err := s.store.KeyEscrow(id)
	if err != nil {
		return nil, fmt.Errorf("该证书未托管私钥")
	}
	return s.vault.Decrypt(enc)
}

// handleDownloadKey 下载托管私钥（解密后 PEM 下发）。
func (s *Server) handleDownloadKey(w http.ResponseWriter, r *http.Request) {
	id, err := strconv.ParseInt(r.PathValue("id"), 10, 64)
	if err != nil {
		writeErr(w, http.StatusBadRequest, "id 非法")
		return
	}
	rec, err := s.store.CertificateByID(id)
	if err != nil {
		writeErr(w, http.StatusNotFound, "证书不存在")
		return
	}
	if !rec.KeyEscrowed {
		writeErr(w, http.StatusNotFound, "该证书未托管私钥")
		return
	}
	plain, err := s.escrowedKey(id)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}
	w.Header().Set("Content-Type", "application/x-pem-file")
	w.Header().Set("Content-Disposition", `attachment; filename="`+rec.CommonName+`.key.pem"`)
	_, _ = w.Write(plain)
}

type uploadKeyRequest struct {
	PrivateKey string `json:"privateKey"` // PEM（PKCS#8 / PKCS#1 / SEC1）
}

// handleUploadKey 托管私钥：校验与证书公钥匹配后加密入库（外部证书也可托管）。
func (s *Server) handleUploadKey(w http.ResponseWriter, r *http.Request) {
	id, err := strconv.ParseInt(r.PathValue("id"), 10, 64)
	if err != nil {
		writeErr(w, http.StatusBadRequest, "id 非法")
		return
	}
	rec, err := s.store.CertificateByID(id)
	if err != nil {
		writeErr(w, http.StatusNotFound, "证书不存在")
		return
	}
	if s.vault == nil {
		writeErr(w, http.StatusConflict, "私钥保管未启用：请配置主密钥文件（CERTQUAY_VAULT_KEY_FILE，见 README）")
		return
	}
	var req uploadKeyRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil || strings.TrimSpace(req.PrivateKey) == "" {
		writeErr(w, http.StatusBadRequest, "privateKey 不能为空（PEM 文本）")
		return
	}
	priv, err := parsePrivateKeyPEM(req.PrivateKey)
	if err != nil {
		writeErr(w, http.StatusBadRequest, err.Error())
		return
	}
	certs, err := parseCertPEMs(rec.CertPEM)
	if err != nil || len(certs) == 0 {
		writeErr(w, http.StatusInternalServerError, "台账证书解析失败")
		return
	}
	signer, ok := priv.(crypto.Signer)
	if !ok {
		writeErr(w, http.StatusBadRequest, "不支持的私钥类型")
		return
	}
	if !publicKeyEqual(signer.Public(), certs[0].PublicKey) {
		writeErr(w, http.StatusBadRequest, "私钥与该证书的公钥不匹配，请确认是同一对密钥")
		return
	}
	// 统一转 PKCS#8 再加密，下载格式稳定
	pkcs8, err := x509.MarshalPKCS8PrivateKey(priv)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "私钥序列化失败: "+err.Error())
		return
	}
	pemBytes := pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: pkcs8})
	enc, err := s.vault.Encrypt(pemBytes)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}
	if err := s.store.SetKeyEscrow(id, enc); err != nil {
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}
	updated, _ := s.store.CertificateByID(id)
	writeJSON(w, http.StatusOK, updated)
}

// handleDeleteKey 删除托管私钥（只删密文，台账记录保留）。
func (s *Server) handleDeleteKey(w http.ResponseWriter, r *http.Request) {
	id, err := strconv.ParseInt(r.PathValue("id"), 10, 64)
	if err != nil {
		writeErr(w, http.StatusBadRequest, "id 非法")
		return
	}
	if _, err := s.store.CertificateByID(id); err != nil {
		writeErr(w, http.StatusNotFound, "证书不存在")
		return
	}
	if err := s.store.SetKeyEscrow(id, ""); err != nil {
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}
	updated, _ := s.store.CertificateByID(id)
	writeJSON(w, http.StatusOK, updated)
}

// parsePrivateKeyPEM 解析私钥 PEM，兼容 PKCS#8 / PKCS#1(RSA) / SEC1(EC)。
func parsePrivateKeyPEM(text string) (crypto.PrivateKey, error) {
	rest := []byte(text)
	for {
		var blk *pem.Block
		blk, rest = pem.Decode(rest)
		if blk == nil {
			break
		}
		if !strings.Contains(blk.Type, "PRIVATE KEY") {
			continue
		}
		if k, err := x509.ParsePKCS8PrivateKey(blk.Bytes); err == nil {
			return k, nil
		}
		if k, err := x509.ParsePKCS1PrivateKey(blk.Bytes); err == nil {
			return k, nil
		}
		if k, err := x509.ParseECPrivateKey(blk.Bytes); err == nil {
			return k, nil
		}
		return nil, fmt.Errorf("私钥解析失败（支持 PKCS#8 / PKCS#1 / SEC1，不支持带口令加密的私钥）")
	}
	return nil, fmt.Errorf("未找到 PRIVATE KEY PEM 块")
}

// publicKeyEqual 比较私钥导出的公钥与证书公钥是否一致。
func publicKeyEqual(a, b any) bool {
	switch ka := a.(type) {
	case *rsa.PublicKey:
		kb, ok := b.(*rsa.PublicKey)
		return ok && ka.N.Cmp(kb.N) == 0 && ka.E == kb.E
	case *ecdsa.PublicKey:
		kb, ok := b.(*ecdsa.PublicKey)
		return ok && ka.Curve == kb.Curve && ka.X.Cmp(kb.X) == 0 && ka.Y.Cmp(kb.Y) == 0
	case ed25519.PublicKey:
		kb, ok := b.(ed25519.PublicKey)
		return ok && bytes.Equal(ka, kb)
	default:
		return false
	}
}

func (s *Server) handleExpiring(w http.ResponseWriter, r *http.Request) {
	days := 7
	if v := r.URL.Query().Get("days"); v != "" {
		if d, err := strconv.Atoi(v); err == nil && d > 0 {
			days = d
		}
	}
	certs, err := s.store.ExpiringSoon(time.Duration(days) * 24 * time.Hour)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}
	if certs == nil {
		certs = []store.Certificate{}
	}
	writeJSON(w, http.StatusOK, certs)
}
