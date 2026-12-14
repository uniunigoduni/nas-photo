package main

import (
	"bytes"
	"compress/gzip"
	"io/fs"
	"mime"
	"net/http"
	"path"
	"strconv"
	"strings"
	"sync"
)

type precompressedAsset struct {
	raw         []byte
	gz          []byte
	contentType string
}

var (
	staticBundleOnce sync.Once
	staticBundleMap  map[string]precompressedAsset
	staticETagRaw    string
)

var bundledCSSFiles = []string{
	"web/theme.css",
	"web/base.css",
	"web/scrollbars.css",
	"web/shell.css",
	"web/gallery.css",
	"web/dialogs.css",
	"web/viewer.css",
	"web/upload.css",
}

var bundledJSFiles = []string{
	"web/m3e.bundle.js",
	"web/layout.js",
	"web/core.js",
	"web/shell.js",
	"web/gallery.js",
	"web/dialogs.js",
	"web/toolbar-popover.js",
	"web/viewer.js",
	"web/viewer-state.js",
	"web/viewer-zoom.js",
	"web/viewer-gestures.js",
	"web/settings.js",
	"web/upload.js",
	"web/runtime.js",
}

func gzipBytesBest(raw []byte) []byte {
	var buf bytes.Buffer
	w, err := gzip.NewWriterLevel(&buf, gzip.BestCompression)
	if err != nil {
		return nil
	}
	if _, err := w.Write(raw); err != nil {
		return nil
	}
	if err := w.Close(); err != nil {
		return nil
	}
	return buf.Bytes()
}

func makePrecompressedAsset(raw []byte, contentType string) precompressedAsset {
	a := precompressedAsset{raw: raw, contentType: contentType}
	if shouldGzipContentType(contentType) && len(raw) >= 128 {
		if gz := gzipBytesBest(raw); len(gz) > 0 && len(gz) < len(raw) {
			a.gz = gz
		}
	}
	return a
}

func initStaticBundle() {
	staticBundleOnce.Do(func() {
		etag := getStaticAssetETag()
		staticETagRaw = strings.Trim(etag, `"`)
		m := make(map[string]precompressedAsset, 32)

		_ = fs.WalkDir(assets, "web", func(p string, d fs.DirEntry, err error) error {
			if err != nil || d.IsDir() {
				return nil
			}
			raw, rerr := assets.ReadFile(p)
			if rerr != nil {
				return nil
			}
			ct := mime.TypeByExtension(path.Ext(p))
			if ct == "" {
				ct = http.DetectContentType(raw)
			}
			urlPath := "/" + strings.TrimPrefix(p, "web/")
			m[urlPath] = makePrecompressedAsset(raw, ct)
			return nil
		})

		var cssBuf bytes.Buffer
		for _, f := range bundledCSSFiles {
			if b, err := assets.ReadFile(f); err == nil {
				cssBuf.Write(b)
				cssBuf.WriteByte('\n')
			}
		}
		m["/app.css"] = makePrecompressedAsset(cssBuf.Bytes(), "text/css; charset=utf-8")

		var jsBuf bytes.Buffer
		for _, f := range bundledJSFiles {
			if b, err := assets.ReadFile(f); err == nil {
				jsBuf.Write(b)
				jsBuf.WriteString("\n;\n")
			}
		}
		m["/app.js"] = makePrecompressedAsset(jsBuf.Bytes(), "text/javascript; charset=utf-8")

		bundledHTML := `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <meta name="theme-color" content="#111827">
  <link rel="icon" href="/icon.svg" type="image/svg+xml">
  <link rel="manifest" href="manifest.webmanifest">
  <link rel="stylesheet" href="/app.css?v=` + staticETagRaw + `">
  <title>NAS-PHOTO</title>
  <script src="/app.js?v=` + staticETagRaw + `" defer></script>
</head>
<body>
  <m3e-theme color="#72a7ff" variant="neutral" scheme="dark" motion="expressive" strong-focus>
    <div id="app"></div>
  </m3e-theme>
  <script>if('serviceWorker'in navigator)navigator.serviceWorker.register('/sw.js')</script>
</body>
</html>
`
		htmlAsset := makePrecompressedAsset([]byte(bundledHTML), "text/html; charset=utf-8")
		m["/"] = htmlAsset
		m["/index.html"] = htmlAsset

		if swRaw, err := assets.ReadFile("web/sw.js"); err == nil {
			swStr := string(swRaw)
			swStr = strings.Replace(swStr, "nas-photo-shell-v59", "nas-photo-shell-"+staticETagRaw, 1)
			if start := strings.Index(swStr, "const SHELL=["); start >= 0 {
				if end := strings.Index(swStr[start:], "];"); end >= 0 {
					bundledShell := "const SHELL=['/','/index.html','/app.css?v=" + staticETagRaw + "','/app.js?v=" + staticETagRaw + "','/manifest.webmanifest','/icon.svg'];"
					swStr = swStr[:start] + bundledShell + swStr[start+end+2:]
				}
			}
			m["/sw.js"] = makePrecompressedAsset([]byte(swStr), "text/javascript; charset=utf-8")
		}

		staticBundleMap = m
	})
}

func serveStaticAsset(w http.ResponseWriter, r *http.Request) {
	initStaticBundle()
	cleanPath := path.Clean("/" + strings.TrimPrefix(r.URL.Path, "/"))
	asset, ok := staticBundleMap[cleanPath]
	if !ok {
		http.NotFound(w, r)
		return
	}

	etag := getStaticAssetETag()
	w.Header().Set("ETag", etag)
	if (cleanPath == "/app.css" || cleanPath == "/app.js") && r.URL.Query().Get("v") == staticETagRaw {
		w.Header().Set("Cache-Control", "public, max-age=31536000, immutable")
	} else if cleanPath == "/" || cleanPath == "/index.html" || cleanPath == "/sw.js" {
		w.Header().Set("Cache-Control", "no-cache")
	} else {
		w.Header().Set("Cache-Control", "public, max-age=3600")
	}

	if r.Header.Get("If-None-Match") == etag {
		w.WriteHeader(http.StatusNotModified)
		return
	}

	w.Header().Set("Content-Type", asset.contentType)
	if len(asset.gz) > 0 && strings.Contains(r.Header.Get("Accept-Encoding"), "gzip") {
		w.Header().Set("Content-Encoding", "gzip")
		w.Header().Set("Vary", "Accept-Encoding")
		w.Header().Set("Content-Length", strconv.Itoa(len(asset.gz)))
		if r.Method == http.MethodHead {
			w.WriteHeader(http.StatusOK)
			return
		}
		_, _ = w.Write(asset.gz)
		return
	}

	w.Header().Set("Content-Length", strconv.Itoa(len(asset.raw)))
	if r.Method == http.MethodHead {
		w.WriteHeader(http.StatusOK)
		return
	}
	_, _ = w.Write(asset.raw)
}
