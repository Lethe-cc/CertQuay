// Package api 实现 CertQuay 业务 HTTP API（/api/*）。
package api

import (
	"crypto/x509"
	"encoding/json"
	"log"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/certquay/certquay/server/internal/caclient"
	"github.com/certquay/certquay/server/internal/store"
)

// Server 聚合台账与 CA 客户端。
type Server struct {
	store  *store.Store
	ca     *caclient.Client
	defaultProject *store.Project
}

// NewServer 创建 API 服务。
func NewServer(st *store.Store, ca *caclient.Client, defaultProject *store.Project) *Server {
	return &Server{store: st, ca: ca, defaultProject: defaultProject}
}

// Routes 注册全部 /api 路由（Go 1.22+ ServeMux 方法匹配）。
func (s *Server) Routes(mux *http.ServeMux) {
	mux.HandleFunc("GET /api/health", s.handleHealth)
	mux.HandleFunc("GET /api/roots", s.handleRoots)
	mux.HandleFunc("GET /api/projects", s.handleProjects)
	mux.HandleFunc("GET /api/certificates", s.handleListCerts)
	mux.HandleFunc("POST /api/certificates", s.handleSignCert)
	mux.HandleFunc("GET /api/certificates/{id}", s.handleGetCert)
	mux.HandleFunc("GET /api/certificates/{id}/download", s.handleDownload)
	mux.HandleFunc("POST /api/certificates/{id}/renew", s.handleRenew)
	mux.HandleFunc("POST /api/certificates/{id}/revoke", s.handleRevoke)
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
		writeJSON(w, http.StatusOK, map[string]any{"server": "ok", "ca": "unreachable", "detail": err.Error()})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"server": "ok", "ca": h.Status})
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
	writeJSON(w, http.StatusOK, certs)
}

type signRequest struct {
	CommonName string   `json:"commonName"`
	SANs       []string `json:"sans"`
	Duration   string   `json:"duration"` // Go duration，如 "720h"；默认 24h
	ProjectID  int64    `json:"projectId"`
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
		CommonName: req.CommonName,
		SANs:       req.SANs,
		Duration:   duration,
	})
	if err != nil {
		writeErr(w, http.StatusBadGateway, err.Error())
		return
	}
	cert := result.Certificate
	rec := &store.Certificate{
		ProjectID:   project.ID,
		Serial:      cert.SerialNumber.String(),
		CommonName:  cert.Subject.CommonName,
		SANs:        collectSANs(cert),
		NotBefore:   cert.NotBefore,
		NotAfter:    cert.NotAfter,
		Status:      "active",
		Fingerprint: caclient.Fingerprint(cert.Raw),
		CertPEM:     string(result.CertPEM),
		ChainPEM:    string(result.ChainPEM),
	}
	if err := s.store.AddCertificate(rec); err != nil {
		writeErr(w, http.StatusInternalServerError, "签发成功但台账落库失败: "+err.Error())
		return
	}
	// 私钥仅在本次响应下发一次（模式 A，不落盘）
	writeJSON(w, http.StatusCreated, map[string]any{
		"certificate": rec,
		"privateKey":  string(result.PrivateKey),
		"warning":     "私钥仅下发这一次，请立即保存；服务端不保存私钥。",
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
	PrivateKey string `json:"privateKey"` // PEM；mTLS 续期需要旧证书对应私钥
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
	if rec.Status == "revoked" {
		writeErr(w, http.StatusConflict, "已吊销的证书不能续期")
		return
	}
	var req renewRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil || strings.TrimSpace(req.PrivateKey) == "" {
		writeErr(w, http.StatusBadRequest, "续期需要上传该证书对应的私钥（privateKey，PEM）")
		return
	}
	result, err := s.ca.Renew([]byte(rec.ChainPEM), []byte(req.PrivateKey))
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
	writeJSON(w, http.StatusOK, updated)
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