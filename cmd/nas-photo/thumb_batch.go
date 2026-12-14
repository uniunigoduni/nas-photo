package main

import (
	"context"
	"encoding/binary"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"time"
)

const maxThumbnailBatchIDs = 120

func (a *app) readOrGenerateThumbnailBytes(it Item, key string) ([]byte, bool) {
	if key == "" {
		key = thumbnailKey(it)
	}
	cache := a.getThumbCache()
	if data, ok := cache.Get(key); ok {
		return data, true
	}
	path := filepath.Join(a.cacheDir, key)
	if data, err := os.ReadFile(path); err == nil {
		cache.Put(key, data)
		return data, true
	}
	makeErr := a.thumbFlight.Do(key, func() error {
		if _, err := os.Stat(path); err == nil {
			return nil
		}
		if it.Kind == "video" {
			ctx, cancel := context.WithTimeout(context.Background(), 45*time.Second)
			defer cancel()
			return makeVideoThumbnail(ctx, it.Path, path)
		}
		return makeImageThumbnail(it.Path, path)
	})
	if makeErr != nil {
		a.log.Warn("thumbnail batch generation failed", "path", it.Path, "error", makeErr)
	}
	data, err := os.ReadFile(path)
	if err != nil {
		return nil, false
	}
	cache.Put(key, data)
	return data, true
}

// thumbnailBatch streams multiple thumbnails in a single HTTP response using a
// simple length-prefixed binary framing:
//   [uint16 BE idLen][id UTF-8 bytes][uint32 BE dataLen][jpeg bytes]
// A dataLen of 0 indicates the thumbnail was unavailable for that ID.
func (a *app) thumbnailBatch(w http.ResponseWriter, r *http.Request) {
	if _, err := r.Cookie("nas_photo_session"); err != nil {
		http.Error(w, "login required", http.StatusUnauthorized)
		return
	}
	if !a.authed(w, r) {
		return
	}
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	rawIDs := strings.TrimSpace(r.URL.Query().Get("ids"))
	if rawIDs == "" {
		w.Header().Set("Content-Type", "application/octet-stream")
		w.WriteHeader(http.StatusOK)
		return
	}

	parts := strings.Split(rawIDs, ",")
	seen := make(map[string]struct{}, len(parts))
	ids := make([]string, 0, min(len(parts), maxThumbnailBatchIDs))
	for _, p := range parts {
		id := strings.TrimSpace(p)
		if id == "" || len(id) > 65535 {
			continue
		}
		if _, dup := seen[id]; dup {
			continue
		}
		seen[id] = struct{}{}
		ids = append(ids, id)
		if len(ids) >= maxThumbnailBatchIDs {
			break
		}
	}

	w.Header().Set("Content-Type", "application/octet-stream")
	w.Header().Set("Cache-Control", "private, no-store")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.WriteHeader(http.StatusOK)
	if r.Method == http.MethodHead {
		return
	}

	flusher, _ := w.(http.Flusher)
	snap := a.snapshot()
	ctx := r.Context()

	var idLenBuf [2]byte
	var dataLenBuf [4]byte

	for i, reqID := range ids {
		if ctx.Err() != nil {
			return
		}
		var data []byte
		if idx, ok := snap.ByID[reqID]; ok {
			it := snap.Items[idx]
			if !isTrashPath(it.Path) {
				if b, ok := a.readOrGenerateThumbnailBytes(it, snap.ThumbKey[idx]); ok {
					data = b
				}
			}
		}

		binary.BigEndian.PutUint16(idLenBuf[:], uint16(len(reqID)))
		binary.BigEndian.PutUint32(dataLenBuf[:], uint32(len(data)))
		if _, err := w.Write(idLenBuf[:]); err != nil {
			return
		}
		if _, err := w.Write([]byte(reqID)); err != nil {
			return
		}
		if _, err := w.Write(dataLenBuf[:]); err != nil {
			return
		}
		if len(data) > 0 {
			if _, err := w.Write(data); err != nil {
				return
			}
		}
		if flusher != nil && (i == 0 || (i+1)%2 == 0 || i == len(ids)-1) {
			flusher.Flush()
		}
	}
}
