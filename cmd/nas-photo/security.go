package main

import (
	"bytes"
	"errors"
	"io"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"
)

const (
	authRateWindow          = 5 * time.Minute
	authRateMaxFailures     = 10
	argon2MaxConcurrency    = 4
	uploadMaximumFileSize   = int64(4) << 30  // 4 GiB per file
	uploadMaximumBatchBytes = int64(20) << 30 // 20 GiB per batch
)

var argon2Sem = make(chan struct{}, argon2MaxConcurrency)

func verifyWithLimit(encoded, p string) bool {
	argon2Sem <- struct{}{}
	defer func() { <-argon2Sem }()
	return verify(encoded, p)
}

type authRateLimiter struct {
	mu      sync.Mutex
	entries map[string][]time.Time
}

func (l *authRateLimiter) check(ip string, now time.Time) (bool, time.Duration) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.entries == nil {
		return true, 0
	}
	cutoff := now.Add(-authRateWindow)
	times := l.entries[ip]
	kept := times[:0]
	for _, ts := range times {
		if ts.After(cutoff) {
			kept = append(kept, ts)
		}
	}
	if len(kept) == 0 {
		delete(l.entries, ip)
		return true, 0
	}
	l.entries[ip] = kept
	if len(kept) >= authRateMaxFailures {
		retryAfter := kept[0].Add(authRateWindow).Sub(now)
		if retryAfter < time.Second {
			retryAfter = time.Second
		}
		return false, retryAfter
	}
	return true, 0
}

func (l *authRateLimiter) recordFailure(ip string, now time.Time) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.entries == nil {
		l.entries = make(map[string][]time.Time)
	}
	// Periodically bound map size if many distinct IPs hit the server.
	if len(l.entries) > 1024 {
		cutoff := now.Add(-authRateWindow)
		for k, times := range l.entries {
			if len(times) == 0 || !times[len(times)-1].After(cutoff) {
				delete(l.entries, k)
			}
		}
	}
	l.entries[ip] = append(l.entries[ip], now)
}

func (l *authRateLimiter) reset(ip string) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.entries != nil {
		delete(l.entries, ip)
	}
}

func clientIP(r *http.Request) string {
	host, _, err := net.SplitHostPort(strings.TrimSpace(r.RemoteAddr))
	if err == nil && host != "" {
		return host
	}
	if r.RemoteAddr != "" {
		return r.RemoteAddr
	}
	return "unknown"
}

func isHTTPSRequest(r *http.Request) bool {
	if r == nil {
		return false
	}
	if r.TLS != nil {
		return true
	}
	return strings.EqualFold(strings.TrimSpace(r.Header.Get("X-Forwarded-Proto")), "https")
}

func writeRateLimited(w http.ResponseWriter, retryAfter time.Duration) {
	secs := int(retryAfter.Seconds())
	if secs < 1 {
		secs = 1
	}
	w.Header().Set("Retry-After", strconv.Itoa(secs))
	http.Error(w, "too many attempts; please try again later", http.StatusTooManyRequests)
}

func (a *app) isWithinAllowedRoots(target string) (string, bool) {
	abs, err := filepath.Abs(target)
	if err != nil {
		return "", false
	}
	abs = filepath.Clean(abs)
	resolved, err := filepath.EvalSymlinks(abs)
	if err != nil {
		return "", false
	}
	for _, base := range a.allowed {
		baseResolved, err := filepath.EvalSymlinks(base)
		if err != nil {
			baseResolved = filepath.Clean(base)
		}
		rel, err := filepath.Rel(baseResolved, resolved)
		if err == nil && rel != ".." && !strings.HasPrefix(rel, ".."+string(os.PathSeparator)) {
			return abs, true
		}
	}
	return "", false
}

func validateUploadedMediaMagic(path, name string) error {
	f, err := os.Open(path)
	if err != nil {
		return err
	}
	defer f.Close()

	var header [64]byte
	n, err := io.ReadFull(f, header[:])
	if err != nil && !errors.Is(err, io.EOF) && !errors.Is(err, io.ErrUnexpectedEOF) {
		return err
	}
	buf := header[:n]
	ext := strings.ToLower(filepath.Ext(name))

	switch ext {
	case ".jpg", ".jpeg":
		if len(buf) >= 3 && buf[0] == 0xFF && buf[1] == 0xD8 && buf[2] == 0xFF {
			return nil
		}
	case ".png":
		if len(buf) >= 8 && bytes.Equal(buf[:8], []byte{0x89, 'P', 'N', 'G', '\r', '\n', 0x1A, '\n'}) {
			return nil
		}
	case ".gif":
		if len(buf) >= 6 && (bytes.HasPrefix(buf, []byte("GIF87a")) || bytes.HasPrefix(buf, []byte("GIF89a"))) {
			return nil
		}
	case ".webp":
		if len(buf) >= 12 && bytes.Equal(buf[:4], []byte("RIFF")) && bytes.Equal(buf[8:12], []byte("WEBP")) {
			return nil
		}
	case ".bmp":
		if len(buf) >= 2 && buf[0] == 'B' && buf[1] == 'M' {
			return nil
		}
	case ".mp4", ".mov", ".m4v":
		if len(buf) >= 8 {
			box := buf[4:8]
			if bytes.Equal(box, []byte("ftyp")) || bytes.Equal(box, []byte("moov")) ||
				bytes.Equal(box, []byte("mdat")) || bytes.Equal(box, []byte("wide")) ||
				bytes.Equal(box, []byte("free")) {
				return nil
			}
		}
	case ".webm", ".mkv":
		if len(buf) >= 4 && bytes.Equal(buf[:4], []byte{0x1A, 0x45, 0xDF, 0xA3}) {
			return nil
		}
	case ".avi":
		if len(buf) >= 12 && bytes.Equal(buf[:4], []byte("RIFF")) && bytes.Equal(buf[8:12], []byte("AVI ")) {
			return nil
		}
	}
	return errors.New("file content does not match allowed media format")
}
