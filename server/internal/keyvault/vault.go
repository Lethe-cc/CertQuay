// Package keyvault 实现私钥加密保管（设计 §6 模式 B）。
// 私钥用主密钥 AES-256-GCM 加密后才落台账 DB；主密钥保存在独立文件（secrets/，
// 权限 0600，不入 git、不入 DB）。没有主密钥文件时保管功能整体关闭（退回模式 A）。
package keyvault

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"encoding/base64"
	"fmt"
	"os"
	"path/filepath"
)

// Vault 持有主密钥；nil 表示保管功能未启用。
type Vault struct{ key []byte }

// Load 读取主密钥文件（base64 编码的 32 字节）。
// 文件不存在时返回 (nil, nil) —— 功能关闭而非报错，兼容旧部署（模式 A）。
func Load(path string) (*Vault, error) {
	raw, err := os.ReadFile(path)
	if os.IsNotExist(err) {
		return nil, nil
	}
	if err != nil {
		return nil, fmt.Errorf("读取私钥保管主密钥失败（%s）: %w", path, err)
	}
	key, err := base64.StdEncoding.DecodeString(trimSpace(string(raw)))
	if err != nil || len(key) != 32 {
		return nil, fmt.Errorf("主密钥文件 %s 非法：应为 base64 编码的 32 字节（openssl rand -base64 32）", path)
	}
	return &Vault{key: key}, nil
}

// EnsureFile 主密钥文件不存在时生成一个（0600），存在则加载。
// 便于开发环境开箱即用；生产建议自行生成并离线备份。
func EnsureFile(path string) (*Vault, error) {
	if v, err := Load(path); err != nil || v != nil {
		return v, err
	}
	key := make([]byte, 32)
	if _, err := rand.Read(key); err != nil {
		return nil, err
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return nil, err
	}
	if err := os.WriteFile(path, []byte(base64.StdEncoding.EncodeToString(key)), 0o600); err != nil {
		return nil, fmt.Errorf("写入主密钥文件失败: %w", err)
	}
	return &Vault{key: key}, nil
}

// Encrypt 加密私钥 PEM，输出 base64(nonce || ciphertext)。v 为 nil 时返回错误。
func (v *Vault) Encrypt(plain []byte) (string, error) {
	if v == nil {
		return "", fmt.Errorf("私钥保管未启用（缺少主密钥文件）")
	}
	gcm, err := v.gcm()
	if err != nil {
		return "", err
	}
	nonce := make([]byte, gcm.NonceSize())
	if _, err := rand.Read(nonce); err != nil {
		return "", err
	}
	sealed := gcm.Seal(nonce, nonce, plain, nil)
	return base64.StdEncoding.EncodeToString(sealed), nil
}

// Decrypt 解密 Encrypt 的输出，还原私钥 PEM。
func (v *Vault) Decrypt(enc string) ([]byte, error) {
	if v == nil {
		return nil, fmt.Errorf("私钥保管未启用（缺少主密钥文件）")
	}
	data, err := base64.StdEncoding.DecodeString(enc)
	if err != nil {
		return nil, fmt.Errorf("私钥密文非法: %w", err)
	}
	gcm, err := v.gcm()
	if err != nil {
		return nil, err
	}
	if len(data) < gcm.NonceSize() {
		return nil, fmt.Errorf("私钥密文长度非法")
	}
	plain, err := gcm.Open(nil, data[:gcm.NonceSize()], data[gcm.NonceSize():], nil)
	if err != nil {
		return nil, fmt.Errorf("私钥解密失败（主密钥不匹配或数据损坏）: %w", err)
	}
	return plain, nil
}

func (v *Vault) gcm() (cipher.AEAD, error) {
	block, err := aes.NewCipher(v.key)
	if err != nil {
		return nil, err
	}
	return cipher.NewGCM(block)
}

func trimSpace(s string) string {
	for len(s) > 0 && (s[len(s)-1] == '\n' || s[len(s)-1] == '\r' || s[len(s)-1] == ' ' || s[len(s)-1] == '\t') {
		s = s[:len(s)-1]
	}
	for len(s) > 0 && (s[0] == '\n' || s[0] == '\r' || s[0] == ' ' || s[0] == '\t') {
		s = s[1:]
	}
	return s
}
