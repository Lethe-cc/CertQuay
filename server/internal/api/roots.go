// 信任根面板（A）与外部信任锚（B）：根信息展示、锚登记、证书链校验。
package api

import (
	"crypto/x509"
	"encoding/json"
	"encoding/pem"
	"fmt"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/certquay/certquay/server/internal/caclient"
	"github.com/certquay/certquay/server/internal/store"
)

// rootInfo 是信任根面板展示用的单张 CA 证书信息。
type rootInfo struct {
	Subject      string    `json:"subject"`
	CommonName   string    `json:"commonName"`
	Fingerprint  string    `json:"fingerprint"`
	NotBefore    time.Time `json:"notBefore"`
	NotAfter     time.Time `json:"notAfter"`
	IsCA         bool      `json:"isCA"`
	SelfSigned   bool      `json:"selfSigned"`
	KeyAlgorithm string    `json:"keyAlgorithm"`
	CertPEM      string    `json:"certPem"`
}

func describeCert(cert *x509.Certificate) rootInfo {
	return rootInfo{
		Subject:      cert.Subject.String(),
		CommonName:   cert.Subject.CommonName,
		Fingerprint:  caclient.Fingerprint(cert.Raw),
		NotBefore:    cert.NotBefore,
		NotAfter:     cert.NotAfter,
		IsCA:         cert.IsCA,
		SelfSigned:   cert.CheckSignatureFrom(cert) == nil,
		KeyAlgorithm: keyAlgorithm(cert),
		CertPEM:      string(pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: cert.Raw})),
	}
}

// handleRootsInfo 返回本 CA 信任链（root + intermediate）的解析信息（只读面板）。
func (s *Server) handleRootsInfo(w http.ResponseWriter, r *http.Request) {
	rootPEM, err := s.ca.Roots()
	if err != nil {
		writeErr(w, http.StatusBadGateway, err.Error())
		return
	}
	certs, err := parseCertPEMs(string(rootPEM))
	if err != nil {
		writeErr(w, http.StatusBadGateway, "信任根解析失败: "+err.Error())
		return
	}
	out := make([]rootInfo, 0, len(certs))
	for _, c := range certs {
		out = append(out, describeCert(c))
	}
	writeJSON(w, http.StatusOK, out)
}

// ---- 项目 ↔ 信任根关联 ----
// 关联把信任根列表中已有的根（本 CA 根或登记锚）插入项目台账：
// 项目根行只读展示（不复制 PEM），删锚/解除关联即移除。

// projectRootRow 是 GET /api/projects/{id}/roots 的一行：指纹 + 解析出的根证书信息。
type projectRootRow struct {
	Fingerprint        string    `json:"fingerprint"`
	Name               string    `json:"name"`
	Source             string    `json:"source"` // ca | anchor
	AnchorID           int64     `json:"anchorId"`
	Subject            string    `json:"subject"`
	CommonName         string    `json:"commonName"`
	Issuer             string    `json:"issuer"`
	Serial             string    `json:"serial"`
	Organization       []string  `json:"organization"`
	OrganizationalUnit []string  `json:"organizationalUnit"`
	SANs               []string  `json:"sans"`
	IsCA               bool      `json:"isCA"`
	SelfSigned         bool      `json:"selfSigned"`
	KeyAlgorithm       string    `json:"keyAlgorithm"`
	CertPEM            string    `json:"certPem"`
	NotBefore          time.Time `json:"notBefore"`
	NotAfter           time.Time `json:"notAfter"`
	CreatedAt          time.Time `json:"createdAt"` // 关联时间
	Missing            bool      `json:"missing"`   // 锚已删除，仅剩孤儿关联
}

// resolveRootCert 按指纹在信任根列表（本 CA 根 + 登记锚）中查找证书。
// 未找到返回 nil（不报错），由调用方决定 404 或标记 missing。
func (s *Server) resolveRootCert(fp string) (*x509.Certificate, string, int64, error) {
	if rootPEM, err := s.ca.Roots(); err == nil {
		if cs, err := parseCertPEMs(string(rootPEM)); err == nil {
			for _, c := range cs {
				if caclient.Fingerprint(c.Raw) == fp {
					return c, "ca", 0, nil
				}
			}
		}
	}
	as, err := s.store.ListTrustAnchors()
	if err != nil {
		return nil, "", 0, err
	}
	for _, a := range as {
		if a.Fingerprint == fp {
			cs, err := parseCertPEMs(a.CertPEM)
			if err != nil || len(cs) == 0 {
				return nil, "", 0, fmt.Errorf("信任锚解析失败: %s", a.Name)
			}
			return cs[0], "anchor", a.ID, nil
		}
	}
	return nil, "", 0, nil
}

func (s *Server) handleListProjectRoots(w http.ResponseWriter, r *http.Request) {
	id, err := strconv.ParseInt(r.PathValue("id"), 10, 64)
	if err != nil || id <= 0 {
		writeErr(w, http.StatusBadRequest, "id 非法")
		return
	}
	if _, err := s.store.ProjectByID(id); err != nil {
		writeErr(w, http.StatusNotFound, "项目不存在")
		return
	}
	links, err := s.store.ListProjectRoots(id)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}
	out := make([]projectRootRow, 0, len(links))
	for _, l := range links {
		row := projectRootRow{Fingerprint: l.Fingerprint, CreatedAt: l.CreatedAt}
		cert, source, anchorID, err := s.resolveRootCert(l.Fingerprint)
		if err != nil {
			writeErr(w, http.StatusInternalServerError, err.Error())
			return
		}
		if cert == nil {
			row.Missing = true // 锚已被删除：前端提示可解除关联
		} else {
			info := describeCert(cert)
			row.Name, row.Source, row.AnchorID = info.CommonName, source, anchorID
			row.Subject, row.CommonName = info.Subject, info.CommonName
			row.KeyAlgorithm, row.CertPEM = info.KeyAlgorithm, info.CertPEM
			row.NotBefore, row.NotAfter = info.NotBefore, info.NotAfter
			// 与证书详情对齐的补充字段（解析自根证书本身，不落库）
			row.Issuer = cert.Issuer.String()
			row.Serial = cert.SerialNumber.String()
			row.Organization = cert.Subject.Organization
			row.OrganizationalUnit = cert.Subject.OrganizationalUnit
			row.SANs = collectSANs(cert)
			row.IsCA, row.SelfSigned = info.IsCA, info.SelfSigned
		}
		out = append(out, row)
	}
	writeJSON(w, http.StatusOK, out)
}

type linkRootRequest struct {
	Fingerprint string `json:"fingerprint"`
}

// handleLinkProjectRoot 把信任根列表中已有的根关联到项目（幂等）。
func (s *Server) handleLinkProjectRoot(w http.ResponseWriter, r *http.Request) {
	id, err := strconv.ParseInt(r.PathValue("id"), 10, 64)
	if err != nil || id <= 0 {
		writeErr(w, http.StatusBadRequest, "id 非法")
		return
	}
	if _, err := s.store.ProjectByID(id); err != nil {
		writeErr(w, http.StatusNotFound, "项目不存在")
		return
	}
	var req linkRootRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeErr(w, http.StatusBadRequest, "请求体不是合法 JSON")
		return
	}
	req.Fingerprint = strings.TrimSpace(strings.ToLower(req.Fingerprint))
	if req.Fingerprint == "" {
		writeErr(w, http.StatusBadRequest, "fingerprint 不能为空")
		return
	}
	cert, _, _, err := s.resolveRootCert(req.Fingerprint)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}
	if cert == nil {
		writeErr(w, http.StatusNotFound, "信任根列表中未找到该指纹对应的根证书")
		return
	}
	if err := s.store.LinkProjectRoot(id, req.Fingerprint); err != nil {
		writeErr(w, http.StatusInternalServerError, "关联落库失败: "+err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) handleUnlinkProjectRoot(w http.ResponseWriter, r *http.Request) {
	id, err := strconv.ParseInt(r.PathValue("id"), 10, 64)
	if err != nil || id <= 0 {
		writeErr(w, http.StatusBadRequest, "id 非法")
		return
	}
	fp := r.PathValue("fp")
	if fp == "" {
		writeErr(w, http.StatusBadRequest, "fingerprint 不能为空")
		return
	}
	if err := s.store.UnlinkProjectRoot(id, fp); err != nil {
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

// ---- 信任锚 CRUD ----

func (s *Server) handleListAnchors(w http.ResponseWriter, r *http.Request) {
	as, err := s.store.ListTrustAnchors()
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}
	if as == nil {
		as = []store.TrustAnchor{}
	}
	writeJSON(w, http.StatusOK, as)
}

type anchorRequest struct {
	Name    string `json:"name"`    // 可选：显示名，默认取证书 CN
	CertPEM string `json:"certPem"` // 必填：自签根 CA 证书 PEM（也接受 DER base64 包装）
}

// handleAddAnchor 登记外部信任锚：仅收单张自签 CA 证书，按 SHA256 指纹去重。
// 登记只影响台账链校验结论，不改变系统 TLS 信任，也不参与签发。
func (s *Server) handleAddAnchor(w http.ResponseWriter, r *http.Request) {
	var req anchorRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeErr(w, http.StatusBadRequest, "请求体不是合法 JSON")
		return
	}
	if strings.TrimSpace(req.CertPEM) == "" {
		writeErr(w, http.StatusBadRequest, "certPem 不能为空")
		return
	}
	certs, err := parseCertPEMs(req.CertPEM)
	if err != nil {
		writeErr(w, http.StatusBadRequest, err.Error())
		return
	}
	if len(certs) != 1 {
		writeErr(w, http.StatusBadRequest, "信任锚必须是单张证书（收到多张，请只粘贴根 CA 证书）")
		return
	}
	cert := certs[0]
	if !cert.IsCA {
		writeErr(w, http.StatusBadRequest, "该证书不是 CA 证书（Basic Constraints CA=FALSE），不能作为信任锚")
		return
	}
	if cert.CheckSignatureFrom(cert) != nil {
		writeErr(w, http.StatusBadRequest, "信任锚必须是自签名的根 CA 证书（该证书由其他 CA 签发）")
		return
	}
	fp := caclient.Fingerprint(cert.Raw)
	if _, err := s.store.TrustAnchorByFingerprint(fp); err == nil {
		writeErr(w, http.StatusConflict, "该信任根已登记（SHA256 指纹相同）")
		return
	}
	name := strings.TrimSpace(req.Name)
	if name == "" {
		name = cert.Subject.CommonName
	}
	if name == "" {
		name = "(无 CN)"
	}
	a := &store.TrustAnchor{
		Name:        name,
		Subject:     cert.Subject.String(),
		Fingerprint: fp,
		NotBefore:   cert.NotBefore,
		NotAfter:    cert.NotAfter,
		CertPEM:     string(pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: cert.Raw})),
	}
	if err := s.store.AddTrustAnchor(a); err != nil {
		writeErr(w, http.StatusInternalServerError, "信任锚落库失败: "+err.Error())
		return
	}
	s.reverifyAll() // 存量证书可能在登记前导入，登记后立即重校验
	writeJSON(w, http.StatusCreated, a)
}

// handleDeleteAnchor 删除信任锚；引用它的证书 anchor_id 归零（记录保留）。
func (s *Server) handleDeleteAnchor(w http.ResponseWriter, r *http.Request) {
	id, err := strconv.ParseInt(r.PathValue("id"), 10, 64)
	if err != nil {
		writeErr(w, http.StatusBadRequest, "id 非法")
		return
	}
	if _, err := s.store.TrustAnchorByID(id); err != nil {
		writeErr(w, http.StatusNotFound, "信任锚不存在")
		return
	}
	if err := s.store.DeleteTrustAnchor(id); err != nil {
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}
	s.reverifyAll() // 可能改挂到其他锚或归零
	writeJSON(w, http.StatusOK, map[string]any{"removed": true, "id": id})
}

// reverifyAll 对全部台账证书重跑链校验并落库 anchor_id。
// 信任锚增删后调用，使存量导入证书立即反映最新信任结论。
func (s *Server) reverifyAll() {
	recs, err := s.store.ListCertificates(0, "")
	if err != nil {
		return
	}
	for _, rec := range recs {
		certs, err := parseCertPEMs(rec.CertPEM)
		if err != nil || len(certs) == 0 {
			continue
		}
		chain, _ := parseCertPEMs(rec.ChainPEM)
		vr := s.matchTrust(certs[0], chain)
		var aid int64
		if vr.Trusted {
			aid = vr.AnchorID
		}
		_ = s.store.SetCertAnchor(rec.ID, aid)
	}
}

// ---- 链校验 ----

// verifyResult 是链校验结论。Trusted 仅表示签名链能到达受信根，
// 不代表有效期/吊销状态（那些由台账状态列单独展示）。
type verifyResult struct {
	Trusted     bool   `json:"trusted"`
	Source      string `json:"source"` // ca = 本 CA 根 | anchor = 登记信任锚 | none
	AnchorID    int64  `json:"anchorId"`
	AnchorName  string `json:"anchorName,omitempty"`
	RootSubject string `json:"rootSubject,omitempty"`
	Detail      string `json:"detail"`
}

// matchTrust 沿签名链走：叶子 → 中间（来自证书自带链 + 本 CA intermediate）→ 受信根。
// 受信根集合 = 本 CA root + 全部登记信任锚。只验签名衔接，不验有效期。
func (s *Server) matchTrust(leaf *x509.Certificate, chain []*x509.Certificate) verifyResult {
	// 受信根：本 CA root（source=ca）
	type trustRoot struct {
		cert     *x509.Certificate
		source   string
		anchorID int64
		name     string
	}
	var roots []trustRoot
	var intermediates []*x509.Certificate
	if rootPEM, err := s.ca.Roots(); err == nil {
		if cs, err := parseCertPEMs(string(rootPEM)); err == nil {
			for _, c := range cs {
				if c.CheckSignatureFrom(c) == nil {
					roots = append(roots, trustRoot{cert: c, source: "ca", name: c.Subject.CommonName})
				} else {
					intermediates = append(intermediates, c)
				}
			}
		}
	}
	if as, err := s.store.ListTrustAnchors(); err == nil {
		for _, a := range as {
			if cs, err := parseCertPEMs(a.CertPEM); err == nil && len(cs) > 0 {
				roots = append(roots, trustRoot{cert: cs[0], source: "anchor", anchorID: a.ID, name: a.Name})
			}
		}
	}
	isRoot := func(c *x509.Certificate) *trustRoot {
		fp := caclient.Fingerprint(c.Raw)
		for i := range roots {
			if caclient.Fingerprint(roots[i].cert.Raw) == fp {
				return &roots[i]
			}
		}
		return nil
	}
	hit := func(tr *trustRoot) verifyResult {
		res := verifyResult{Trusted: true, Source: tr.source, AnchorID: tr.anchorID, AnchorName: tr.name, RootSubject: tr.cert.Subject.String()}
		if tr.source == "ca" {
			res.Detail = "签名链到达本 CA 信任根"
		} else {
			res.Detail = "签名链到达登记信任锚 " + tr.name
		}
		return res
	}
	// 叶子本身就是受信根（导入了根证书）
	if tr := isRoot(leaf); tr != nil {
		return hit(tr)
	}
	// 中间候选：证书自带链 + 本 CA intermediate + 受信根本身
	// （step-ca 签发返回的链不含根，必须把根加入候选才能走完最后一跳）
	pool := append([]*x509.Certificate{}, chain...)
	pool = append(pool, intermediates...)
	for i := range roots {
		pool = append(pool, roots[i].cert)
	}
	cur := leaf
	for depth := 0; depth < 10; depth++ { // 防环/防超长链
		var next *x509.Certificate
		for _, p := range pool {
			if p == cur || !p.IsCA {
				continue
			}
			if cur.CheckSignatureFrom(p) == nil {
				next = p
				break
			}
		}
		if next == nil {
			break
		}
		if tr := isRoot(next); tr != nil {
			return hit(tr)
		}
		cur = next
	}
	return verifyResult{Trusted: false, Source: "none", Detail: "签名链未到达任何受信根（可导入完整链，或登记对应根 CA 为信任锚）"}
}

// handleVerifyCert 校验台账证书的签名链，命中信任锚时写入 anchor_id。
func (s *Server) handleVerifyCert(w http.ResponseWriter, r *http.Request) {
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
	certs, err := parseCertPEMs(rec.CertPEM)
	if err != nil || len(certs) == 0 {
		writeErr(w, http.StatusInternalServerError, "台账证书解析失败")
		return
	}
	chain, _ := parseCertPEMs(rec.ChainPEM)
	res := s.matchTrust(certs[0], chain)
	if err := s.store.SetCertAnchor(id, res.AnchorID); err != nil {
		writeErr(w, http.StatusInternalServerError, "链校验结果落库失败: "+err.Error())
		return
	}
	writeJSON(w, http.StatusOK, res)
}
