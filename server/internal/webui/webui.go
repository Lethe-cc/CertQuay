// Package webui 托管 Vite 构建产物，使 server 单端口同时提供 UI 与 /api。
//
// 优先级：
//  1. 构建期注入到 internal/webui/dist 的内嵌产物（Docker/发布构建）
//  2. 磁盘 ../../web/dist（go run 开发模式且执行过 npm run build）
//  3. 都不存在时 no-op（仅 API；开发模式用 vite dev server 代理）
package webui

import (
	"bytes"
	"embed"
	"io/fs"
	"log"
	"net/http"
	"os"
	"path"
	"strings"
	"time"
)

//go:embed all:dist
var embeddedFS embed.FS

const diskDistDir = "../../web/dist"

// Register 挂载前端路由。必须在 /api/* 路由之后注册（Go 1.22 ServeMux
// 更具体的 pattern 优先，"GET /api/..." 始终优先于 "GET /"）。
func Register(mux *http.ServeMux) {
	if fsys, ok := loadEmbedded(); ok {
		serve(mux, fsys, "内嵌 dist")
		return
	}
	if st, err := os.Stat(diskDistDir); err == nil && st.IsDir() {
		if _, err := os.Stat(path.Join(diskDistDir, "index.html")); err == nil {
			serve(mux, os.DirFS(diskDistDir), diskDistDir)
			return
		}
	}
	log.Printf("前端未打包（无内嵌 dist，%s 也不存在），仅提供 /api", diskDistDir)
}

func loadEmbedded() (fs.FS, bool) {
	sub, err := fs.Sub(embeddedFS, "dist")
	if err != nil {
		return nil, false
	}
	if _, err := fs.Stat(sub, "index.html"); err != nil {
		return nil, false // 目录只有占位文件
	}
	return sub, true
}

func serve(mux *http.ServeMux, fsys fs.FS, label string) {
	fileServer := http.FileServerFS(fsys)
	mux.HandleFunc("GET /", func(w http.ResponseWriter, r *http.Request) {
		p := path.Clean("/" + r.URL.Path)
		if rel := strings.TrimPrefix(p, "/"); rel != "" && rel != "index.html" {
			if f, err := fsys.Open(rel); err == nil {
				f.Close()
				assetHeaders(w, rel)
				fileServer.ServeHTTP(w, r)
				return
			}
		}
		// SPA 回退：未知路径一律交给 index.html
		serveIndex(w, r, fsys, fileServer)
	})
	log.Printf("前端已由 server 提供服务（来源: %s）", label)
}

func assetHeaders(w http.ResponseWriter, rel string) {
	if strings.HasPrefix(rel, "assets/") {
		// Vite 产物带内容哈希，可长期缓存
		w.Header().Set("Cache-Control", "public, max-age=31536000, immutable")
	} else if strings.HasSuffix(rel, ".html") {
		w.Header().Set("Cache-Control", "no-cache")
	}
}

func serveIndex(w http.ResponseWriter, r *http.Request, fsys fs.FS, fileServer http.Handler) {
	if _, err := fs.Stat(fsys, "index.html"); err != nil {
		http.NotFound(w, r)
		return
	}
	w.Header().Set("Cache-Control", "no-cache")
	b, err := fs.ReadFile(fsys, "index.html")
	if err != nil {
		http.NotFound(w, r)
		return
	}
	http.ServeContent(w, r, "index.html", time.Time{}, bytes.NewReader(b))
}
