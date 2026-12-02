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

// Project 对应一个业务项目（M1 阶段与 provisioner 一对一映射）。
type Project struct {
	ID          int64     `json:"id"`
	Name        string    `json:"name"`
	Provisioner string    `json:"provisioner"`
	Description string    `json:"description"`
	CreatedAt   time.Time `json:"createdAt"`
}

// Certificate 是台账中的证书记录。私钥不落盘（模式 A）。
type Certificate struct {
	ID          int64     `json:"id"`
	ProjectID   int64     `json:"projectId"`
	Serial      string    `json:"serial"`
	CommonName  string    `json:"commonName"`
	SANs        []string  `json:"sans"`
	NotBefore   time.Time `json:"notBefore"`
	NotAfter    time.Time `json:"notAfter"`
	Status      string    `json:"status"` // active | revoked | expired
	Fingerprint string    `json:"fingerprint"`
	CertPEM     string    `json:"certPem"`
	ChainPEM    string    `json:"chainPem"`
	CreatedAt   time.Time `json:"createdAt"`
	RevokedAt   *time.Time `json:"revokedAt,omitempty"`
}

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
	created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
	revoked_at TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_certs_project ON certificates(project_id);
CREATE INDEX IF NOT EXISTS idx_certs_not_after ON certificates(not_after);
`)
	return err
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

// AddCertificate 落库一条签发记录。
func (s *Store) AddCertificate(c *Certificate) error {
	res, err := s.db.Exec(`
INSERT INTO certificates(project_id, serial, common_name, sans, not_before, not_after, status, fingerprint, cert_pem, chain_pem)
VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		c.ProjectID, c.Serial, c.CommonName, strings.Join(c.SANs, ","),
		c.NotBefore.UTC(), c.NotAfter.UTC(), c.Status, c.Fingerprint, c.CertPEM, c.ChainPEM)
	if err != nil {
		return err
	}
	c.ID, _ = res.LastInsertId()
	return nil
}

// ListCertificates 按项目（可选）与状态（可选）列出台账，自动刷新过期状态。
func (s *Store) ListCertificates(projectID int64, status string) ([]Certificate, error) {
	// 过期状态惰性刷新
	_, _ = s.db.Exec(`UPDATE certificates SET status = 'expired' WHERE status = 'active' AND not_after < ?`, time.Now().UTC())

	q := `SELECT id, project_id, serial, common_name, sans, not_before, not_after, status, fingerprint, cert_pem, chain_pem, created_at, revoked_at FROM certificates`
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
	rows, err := s.db.Query(`SELECT id, project_id, serial, common_name, sans, not_before, not_after, status, fingerprint, cert_pem, chain_pem, created_at, revoked_at FROM certificates WHERE id = ?`, id)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	if !rows.Next() {
		return nil, sql.ErrNoRows
	}
	return scanCert(rows)
}

// MarkRevoked 更新吊销状态。
func (s *Store) MarkRevoked(id int64) error {
	_, err := s.db.Exec(`UPDATE certificates SET status = 'revoked', revoked_at = ? WHERE id = ?`, time.Now().UTC(), id)
	return err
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
	if err := rows.Scan(&c.ID, &c.ProjectID, &c.Serial, &c.CommonName, &sans,
		&c.NotBefore, &c.NotAfter, &c.Status, &c.Fingerprint, &c.CertPEM, &c.ChainPEM, &c.CreatedAt, &revokedAt); err != nil {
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
SELECT id, project_id, serial, common_name, sans, not_before, not_after, status, fingerprint, cert_pem, chain_pem, created_at, revoked_at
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