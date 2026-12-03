// Package store 实现 SQLite 台账：项目与证书记录（step-ca 无证书列表 API，自建）。
package store

import (
	"database/sql"
	"strings"
	"time"

	_ "modernc.org/sqlite"
)

// Store 是台账数据库。
type Store struct{ db *sql.DB }

// Project 对应一个业务项目。
type Project struct {
	ID          int64     `json:"id"`
	Name        string    `json:"name"`
	Provisioner string    `json:"provisioner"`
	Description string    `json:"description"`
	CreatedAt   time.Time `json:"createdAt"`
}

// TrustAnchor 是登记的外部信任根（自签 CA 证书，台账信任锚）。
// 用于校验导入证书是否链到受信根；不参与本系统签发。
type TrustAnchor struct {
	ID          int64     `json:"id"`
	Name        string    `json:"name"`
	Subject     string    `json:"subject"`
	Fingerprint string    `json:"fingerprint"`
	NotBefore   time.Time `json:"notBefore"`
	NotAfter    time.Time `json:"notAfter"`
	CertPEM     string    `json:"certPem"`
	CreatedAt   time.Time `json:"createdAt"`
}

// Certificate 是台账中的证书记录。私钥不落盘（模式 A）。
type Certificate struct {
	ID                 int64      `json:"id"`
	ProjectID          int64      `json:"projectId"`
	AnchorID           int64      `json:"anchorId"` // 链校验命中的信任锚（0=未命中/未登记）
	Serial             string     `json:"serial"`
	CommonName         string     `json:"commonName"`
	SANs               []string   `json:"sans"`
	NotBefore          time.Time  `json:"notBefore"`
	NotAfter           time.Time  `json:"notAfter"`
	Status             string     `json:"status"` // active | revoked | expired
	Fingerprint        string     `json:"fingerprint"`
	CertPEM            string     `json:"certPem"`
	ChainPEM           string     `json:"chainPem"`
	External           bool       `json:"external"` // 外部导入（非本 CA 签发）：仅台账纳管，不能续期/吊销
	Issuer             string     `json:"issuer"`
	IsCA               bool       `json:"isCA"`
	Subject            string     `json:"subject"`            // 完整 Subject DN（详情展示用）
	Organization       []string   `json:"organization"`       // Subject O（从 PEM 解析，不落库）
	OrganizationalUnit []string   `json:"organizationalUnit"` // Subject OU（从 PEM 解析，不落库）
	KeyAlgorithm       string     `json:"keyAlgorithm"`       // 如 RSA-2048 / ECDSA-P256
	KeyEscrowed        bool       `json:"keyEscrowed"`        // 私钥已加密托管（模式 B）；密文不随 JSON 下发
	CreatedAt          time.Time  `json:"createdAt"`
	RevokedAt          *time.Time `json:"revokedAt,omitempty"`
}

// certCols 是所有证书查询共用的列清单（与 scanCert 一一对应）。
// key_escrow 只取“是否非空”布尔，密文绝不进列表/详情响应。
const certCols = `id, project_id, anchor_id, serial, common_name, sans, not_before, not_after, status, fingerprint, cert_pem, chain_pem, external, issuer, is_ca, subject, key_algorithm, key_escrow != '', created_at, revoked_at`

// Open 打开（或初始化）台账数据库。
func Open(path string) (*Store, error) {
	db, err := sql.Open("sqlite", path+"?_pragma=journal_mode(WAL)&_pragma=busy_timeout(5000)&_pragma=foreign_keys(1)")
	if err != nil {
		return nil, err
	}
	db.SetMaxOpenConns(1) // SQLite 单写者，避免锁竞争
	s := &Store{db: db}
	if err := s.migrate(); err != nil {
		db.Close()
		return nil, err
	}
	return s, nil
}

// Close 关闭数据库。
func (s *Store) Close() error { return s.db.Close() }

func (s *Store) migrate() error {
	_, err := s.db.Exec(`
CREATE TABLE IF NOT EXISTS projects (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	name TEXT NOT NULL UNIQUE,
	provisioner TEXT NOT NULL,
	description TEXT NOT NULL DEFAULT '',
	created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS trust_anchors (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	name TEXT NOT NULL,
	subject TEXT NOT NULL,
	fingerprint TEXT NOT NULL UNIQUE,
	not_before TIMESTAMP NOT NULL,
	not_after TIMESTAMP NOT NULL,
	cert_pem TEXT NOT NULL,
	created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS project_roots (
	project_id INTEGER NOT NULL REFERENCES projects(id),
	fingerprint TEXT NOT NULL,
	created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
	PRIMARY KEY (project_id, fingerprint)
);
CREATE TABLE IF NOT EXISTS certificates (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	project_id INTEGER NOT NULL REFERENCES projects(id),
	serial TEXT NOT NULL UNIQUE,
	common_name TEXT NOT NULL,
	sans TEXT NOT NULL DEFAULT '',
	not_before TIMESTAMP NOT NULL,
	not_after TIMESTAMP NOT NULL,
	status TEXT NOT NULL DEFAULT 'active',
	fingerprint TEXT NOT NULL,
	cert_pem TEXT NOT NULL,
	chain_pem TEXT NOT NULL DEFAULT '',
	external INTEGER NOT NULL DEFAULT 0,
	issuer TEXT NOT NULL DEFAULT '',
	is_ca INTEGER NOT NULL DEFAULT 0,
	subject TEXT NOT NULL DEFAULT '',
	key_algorithm TEXT NOT NULL DEFAULT '',
	key_escrow TEXT NOT NULL DEFAULT '',
	created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
	revoked_at TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_certs_project ON certificates(project_id);
CREATE INDEX IF NOT EXISTS idx_certs_not_after ON certificates(not_after);
`)
	if err != nil {
		return err
	}
	// 旧库升级：补齐外部证书纳管字段（列已存在时报 duplicate column，忽略）
	for _, ddl := range []string{
		`ALTER TABLE certificates ADD COLUMN external INTEGER NOT NULL DEFAULT 0`,
		`ALTER TABLE certificates ADD COLUMN issuer TEXT NOT NULL DEFAULT ''`,
		`ALTER TABLE certificates ADD COLUMN is_ca INTEGER NOT NULL DEFAULT 0`,
		`ALTER TABLE certificates ADD COLUMN subject TEXT NOT NULL DEFAULT ''`,
		`ALTER TABLE certificates ADD COLUMN key_algorithm TEXT NOT NULL DEFAULT ''`,
		`ALTER TABLE certificates ADD COLUMN key_escrow TEXT NOT NULL DEFAULT ''`,
		`ALTER TABLE certificates ADD COLUMN anchor_id INTEGER NOT NULL DEFAULT 0`,
	} {
		if _, err := s.db.Exec(ddl); err != nil && !strings.Contains(err.Error(), "duplicate column") {
			return err
		}
	}
	return nil
}

// EnsureDefaultProject 保证存在默认项目（M1：单 provisioner 映射）。
func (s *Store) EnsureDefaultProject(name, provisioner string) (*Project, error) {
	p, err := s.ProjectByName(name)
	if err == nil {
		return p, nil
	}
	res, err := s.db.Exec(`INSERT INTO projects(name, provisioner) VALUES(?, ?)`, name, provisioner)
	if err != nil {
		return nil, err
	}
	id, _ := res.LastInsertId()
	return s.ProjectByID(id)
}

// ProjectByName 按名称查项目。
func (s *Store) ProjectByName(name string) (*Project, error) {
	row := s.db.QueryRow(`SELECT id, name, provisioner, description, created_at FROM projects WHERE name = ?`, name)
	return scanProject(row)
}

// ProjectByID 按 ID 查项目。
func (s *Store) ProjectByID(id int64) (*Project, error) {
	row := s.db.QueryRow(`SELECT id, name, provisioner, description, created_at FROM projects WHERE id = ?`, id)
	return scanProject(row)
}

func scanProject(row *sql.Row) (*Project, error) {
	var p Project
	if err := row.Scan(&p.ID, &p.Name, &p.Provisioner, &p.Description, &p.CreatedAt); err != nil {
		return nil, err
	}
	return &p, nil
}

// ListProjects 列出全部项目。
func (s *Store) ListProjects() ([]Project, error) {
	rows, err := s.db.Query(`SELECT id, name, provisioner, description, created_at FROM projects ORDER BY id`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []Project
	for rows.Next() {
		var p Project
		if err := rows.Scan(&p.ID, &p.Name, &p.Provisioner, &p.Description, &p.CreatedAt); err != nil {
			return nil, err
		}
		out = append(out, p)
	}
	return out, rows.Err()
}

// CreateProject 新建项目（名称唯一；provisioner 继承默认项目的映射，M1 共用一个）。
func (s *Store) CreateProject(name, provisioner, description string) (*Project, error) {
	res, err := s.db.Exec(`INSERT INTO projects(name, provisioner, description) VALUES(?, ?, ?)`,
		name, provisioner, description)
	if err != nil {
		return nil, err
	}
	id, _ := res.LastInsertId()
	return s.ProjectByID(id)
}

// UpdateProject 更新项目名称/描述。
func (s *Store) UpdateProject(id int64, name, description string) error {
	res, err := s.db.Exec(`UPDATE projects SET name = ?, description = ? WHERE id = ?`, name, description, id)
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return sql.ErrNoRows
	}
	return nil
}

// CountProjectCertificates 统计项目下的证书数（删除项目前检查）。
func (s *Store) CountProjectCertificates(projectID int64) (int, error) {
	var n int
	err := s.db.QueryRow(`SELECT COUNT(*) FROM certificates WHERE project_id = ?`, projectID).Scan(&n)
	return n, err
}

// DeleteProject 删除空项目（调用方保证已无证书且非默认项目）。
func (s *Store) DeleteProject(id int64) error {
	if _, err := s.db.Exec(`DELETE FROM project_roots WHERE project_id = ?`, id); err != nil {
		return err
	}
	res, err := s.db.Exec(`DELETE FROM projects WHERE id = ?`, id)
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return sql.ErrNoRows
	}
	return nil
}

// MoveCertificate 把证书改属到另一个项目（调用方保证目标项目存在）。
func (s *Store) MoveCertificate(id, projectID int64) error {
	res, err := s.db.Exec(`UPDATE certificates SET project_id = ? WHERE id = ?`, projectID, id)
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return sql.ErrNoRows
	}
	return nil
}

// AddCertificate 落库一条签发/导入记录。
func (s *Store) AddCertificate(c *Certificate) error {
	res, err := s.db.Exec(`
INSERT INTO certificates(project_id, anchor_id, serial, common_name, sans, not_before, not_after, status, fingerprint, cert_pem, chain_pem, external, issuer, is_ca, subject, key_algorithm)
VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		c.ProjectID, c.AnchorID, c.Serial, c.CommonName, strings.Join(c.SANs, ","),
		c.NotBefore.UTC(), c.NotAfter.UTC(), c.Status, c.Fingerprint, c.CertPEM, c.ChainPEM,
		c.External, c.Issuer, c.IsCA, c.Subject, c.KeyAlgorithm)
	if err != nil {
		return err
	}
	c.ID, _ = res.LastInsertId()
	return nil
}

// CertificateBySerial 按序列号查证书（导入查重用）。
func (s *Store) CertificateBySerial(serial string) (*Certificate, error) {
	rows, err := s.db.Query(`SELECT `+certCols+` FROM certificates WHERE serial = ?`, serial)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	if !rows.Next() {
		return nil, sql.ErrNoRows
	}
	return scanCert(rows)
}

// ListCertificates 按项目（可选）与状态（可选）列出台账，自动刷新过期状态。
func (s *Store) ListCertificates(projectID int64, status string) ([]Certificate, error) {
	// 过期状态惰性刷新
	_, _ = s.db.Exec(`UPDATE certificates SET status = 'expired' WHERE status = 'active' AND not_after < ?`, time.Now().UTC())

	q := `SELECT ` + certCols + ` FROM certificates`
	var conds []string
	var args []any
	if projectID > 0 {
		conds = append(conds, "project_id = ?")
		args = append(args, projectID)
	}
	if status != "" {
		conds = append(conds, "status = ?")
		args = append(args, status)
	}
	if len(conds) > 0 {
		q += " WHERE " + strings.Join(conds, " AND ")
	}
	q += " ORDER BY not_after ASC"
	rows, err := s.db.Query(q, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []Certificate
	for rows.Next() {
		c, err := scanCert(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, *c)
	}
	return out, rows.Err()
}

// CertificateByID 按台账 ID 查证书。
func (s *Store) CertificateByID(id int64) (*Certificate, error) {
	rows, err := s.db.Query(`SELECT `+certCols+` FROM certificates WHERE id = ?`, id)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	if !rows.Next() {
		return nil, sql.ErrNoRows
	}
	return scanCert(rows)
}

// SetKeyEscrow 保存加密后的私钥密文（空串 = 删除托管）。
func (s *Store) SetKeyEscrow(id int64, enc string) error {
	res, err := s.db.Exec(`UPDATE certificates SET key_escrow = ? WHERE id = ?`, enc, id)
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return sql.ErrNoRows
	}
	return nil
}

// KeyEscrow 读取私钥密文；未托管时返回 sql.ErrNoRows。
func (s *Store) KeyEscrow(id int64) (string, error) {
	var enc string
	if err := s.db.QueryRow(`SELECT key_escrow FROM certificates WHERE id = ?`, id).Scan(&enc); err != nil {
		return "", err
	}
	if enc == "" {
		return "", sql.ErrNoRows
	}
	return enc, nil
}

// SetCertAnchor 更新证书命中的信任锚（链校验结果，0=未命中）。
func (s *Store) SetCertAnchor(id, anchorID int64) error {
	_, err := s.db.Exec(`UPDATE certificates SET anchor_id = ? WHERE id = ?`, anchorID, id)
	return err
}

// MarkRevoked 更新吊销状态。
func (s *Store) MarkRevoked(id int64) error {
	_, err := s.db.Exec(`UPDATE certificates SET status = 'revoked', revoked_at = ? WHERE id = ?`, time.Now().UTC(), id)
	return err
}

// DeleteCertificate 从台账移除记录（取消纳管）。只删台账，不触碰 CA 与证书文件本身。
func (s *Store) DeleteCertificate(id int64) error {
	res, err := s.db.Exec(`DELETE FROM certificates WHERE id = ?`, id)
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return sql.ErrNoRows
	}
	return nil
}

// UpdateAfterRenew 续期后更新台账（序列号/有效期/PEM 变化）。
func (s *Store) UpdateAfterRenew(id int64, serial, fingerprint, certPEM, chainPEM string, notBefore, notAfter time.Time) error {
	_, err := s.db.Exec(`
UPDATE certificates SET serial = ?, fingerprint = ?, cert_pem = ?, chain_pem = ?, not_before = ?, not_after = ?, status = 'active' WHERE id = ?`,
		serial, fingerprint, certPEM, chainPEM, notBefore.UTC(), notAfter.UTC(), id)
	return err
}

func scanCert(rows *sql.Rows) (*Certificate, error) {
	var c Certificate
	var sans string
	var revokedAt sql.NullTime
	if err := rows.Scan(&c.ID, &c.ProjectID, &c.AnchorID, &c.Serial, &c.CommonName, &sans,
		&c.NotBefore, &c.NotAfter, &c.Status, &c.Fingerprint, &c.CertPEM, &c.ChainPEM,
		&c.External, &c.Issuer, &c.IsCA, &c.Subject, &c.KeyAlgorithm, &c.KeyEscrowed, &c.CreatedAt, &revokedAt); err != nil {
		return nil, err
	}
	if sans != "" {
		c.SANs = strings.Split(sans, ",")
	}
	if revokedAt.Valid {
		c.RevokedAt = &revokedAt.Time
	}
	return &c, nil
}

// ExpiringSoon 返回 n 天内到期且仍 active 的证书（到期提醒用）。
func (s *Store) ExpiringSoon(within time.Duration) ([]Certificate, error) {
	deadline := time.Now().UTC().Add(within)
	rows, err := s.db.Query(`
SELECT `+certCols+`
FROM certificates WHERE status = 'active' AND not_after < ? ORDER BY not_after ASC`, deadline)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []Certificate
	for rows.Next() {
		c, err := scanCert(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, *c)
	}
	return out, rows.Err()
}

// ---- 项目 ↔ 信任根关联 ----
// 关联只引用指纹（根证书本体在 trust_anchors 或本 CA roots），不复制 PEM。

// LinkProjectRoot 关联信任根到项目（幂等，重复关联忽略）。
func (s *Store) LinkProjectRoot(projectID int64, fingerprint string) error {
	_, err := s.db.Exec(`INSERT OR IGNORE INTO project_roots(project_id, fingerprint) VALUES(?, ?)`, projectID, fingerprint)
	return err
}

// UnlinkProjectRoot 解除关联。
func (s *Store) UnlinkProjectRoot(projectID int64, fingerprint string) error {
	_, err := s.db.Exec(`DELETE FROM project_roots WHERE project_id = ? AND fingerprint = ?`, projectID, fingerprint)
	return err
}

// ProjectRoot 是项目关联的一条信任根（按关联时间序）。
type ProjectRoot struct {
	Fingerprint string    `json:"fingerprint"`
	CreatedAt   time.Time `json:"createdAt"`
}

// ListProjectRoots 列出项目关联的全部信任根指纹（含关联时间）。
func (s *Store) ListProjectRoots(projectID int64) ([]ProjectRoot, error) {
	rows, err := s.db.Query(`SELECT fingerprint, created_at FROM project_roots WHERE project_id = ? ORDER BY created_at`, projectID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []ProjectRoot
	for rows.Next() {
		var pr ProjectRoot
		if err := rows.Scan(&pr.Fingerprint, &pr.CreatedAt); err != nil {
			return nil, err
		}
		out = append(out, pr)
	}
	return out, rows.Err()
}

// ---- 信任锚 ----

const anchorCols = `id, name, subject, fingerprint, not_before, not_after, cert_pem, created_at`

func scanAnchor(row interface{ Scan(...any) error }) (*TrustAnchor, error) {
	var a TrustAnchor
	if err := row.Scan(&a.ID, &a.Name, &a.Subject, &a.Fingerprint, &a.NotBefore, &a.NotAfter, &a.CertPEM, &a.CreatedAt); err != nil {
		return nil, err
	}
	return &a, nil
}

// AddTrustAnchor 登记信任锚（按 SHA256 指纹去重）。
func (s *Store) AddTrustAnchor(a *TrustAnchor) error {
	res, err := s.db.Exec(`INSERT INTO trust_anchors(name, subject, fingerprint, not_before, not_after, cert_pem) VALUES(?, ?, ?, ?, ?, ?)`,
		a.Name, a.Subject, a.Fingerprint, a.NotBefore.UTC(), a.NotAfter.UTC(), a.CertPEM)
	if err != nil {
		return err
	}
	a.ID, _ = res.LastInsertId()
	return nil
}

// TrustAnchorByFingerprint 按指纹查信任锚（去重用）。
func (s *Store) TrustAnchorByFingerprint(fp string) (*TrustAnchor, error) {
	return scanAnchor(s.db.QueryRow(`SELECT `+anchorCols+` FROM trust_anchors WHERE fingerprint = ?`, fp))
}

// TrustAnchorByID 按 ID 查信任锚。
func (s *Store) TrustAnchorByID(id int64) (*TrustAnchor, error) {
	return scanAnchor(s.db.QueryRow(`SELECT `+anchorCols+` FROM trust_anchors WHERE id = ?`, id))
}

// ListTrustAnchors 列出全部信任锚。
func (s *Store) ListTrustAnchors() ([]TrustAnchor, error) {
	rows, err := s.db.Query(`SELECT ` + anchorCols + ` FROM trust_anchors ORDER BY id`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []TrustAnchor
	for rows.Next() {
		a, err := scanAnchor(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, *a)
	}
	return out, rows.Err()
}

// DeleteTrustAnchor 删除信任锚，并把引用它的证书 anchor_id 归零；
// 同时清理指向该锚指纹的项目关联（避免孤儿引用）。
func (s *Store) DeleteTrustAnchor(id int64) error {
	a, err := s.TrustAnchorByID(id)
	if err != nil {
		return err
	}
	if _, err := s.db.Exec(`UPDATE certificates SET anchor_id = 0 WHERE anchor_id = ?`, id); err != nil {
		return err
	}
	if _, err := s.db.Exec(`DELETE FROM project_roots WHERE fingerprint = ?`, a.Fingerprint); err != nil {
		return err
	}
	res, err := s.db.Exec(`DELETE FROM trust_anchors WHERE id = ?`, id)
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return sql.ErrNoRows
	}
	return nil
}
