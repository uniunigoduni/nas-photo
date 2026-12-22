package main

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestAuthedReturns401WithoutCookie(t *testing.T) {
	_, srv, _ := newAuthenticatedTestApp(t, nil, t.TempDir())
	for _, endpoint := range []string{"/api/auth/me", "/api/media", "/api/settings", "/api/folders/roots", "/api/thumbnails/batch?ids=a"} {
		resp, err := srv.Client().Get(srv.URL + endpoint)
		if err != nil {
			t.Fatalf("GET %s: %v", endpoint, err)
		}
		resp.Body.Close()
		if resp.StatusCode != http.StatusUnauthorized {
			t.Fatalf("GET %s without cookie: got %d, want 401", endpoint, resp.StatusCode)
		}
	}
}

func TestBrowseEnforcesAllowedRootsAndSymlinks(t *testing.T) {
	base := t.TempDir()
	allowed := filepath.Join(base, "allowed")
	sub := filepath.Join(allowed, "sub")
	outside := filepath.Join(base, "outside")
	for _, d := range []string{allowed, sub, outside} {
		if err := os.MkdirAll(d, 0755); err != nil {
			t.Fatal(err)
		}
	}
	escapeLink := filepath.Join(allowed, "escape")
	if err := os.Symlink(outside, escapeLink); err != nil {
		t.Skipf("symlink unavailable: %v", err)
	}

	a, srv, cookie := newAuthenticatedTestApp(t, nil, t.TempDir())
	a.allowed = []string{allowed}

	// Browsing outside allowed roots is rejected with 403.
	req, _ := http.NewRequest("GET", srv.URL+"/api/folders/browse?path="+outside, nil)
	req.AddCookie(cookie)
	resp, err := srv.Client().Do(req)
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("browse outside allowed: got %d, want 403", resp.StatusCode)
	}

	// Browsing symlink pointing outside allowed roots is rejected with 403.
	req, _ = http.NewRequest("GET", srv.URL+"/api/folders/browse?path="+escapeLink, nil)
	req.AddCookie(cookie)
	resp, err = srv.Client().Do(req)
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("browse escape symlink: got %d, want 403", resp.StatusCode)
	}

	// Browsing allowed root succeeds, omits escape symlink, and clears parent.
	req, _ = http.NewRequest("GET", srv.URL+"/api/folders/browse?path="+allowed, nil)
	req.AddCookie(cookie)
	resp, err = srv.Client().Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("browse allowed root: got %d, want 200", resp.StatusCode)
	}
	var payload struct {
		Parent  string   `json:"parent"`
		Folders []string `json:"folders"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&payload); err != nil {
		t.Fatal(err)
	}
	if payload.Parent != "" {
		t.Fatalf("expected empty parent at allowed root, got %q", payload.Parent)
	}
	for _, f := range payload.Folders {
		if filepath.Base(f) == "escape" {
			t.Fatalf("escape symlink leaked into browse folders: %v", payload.Folders)
		}
	}
}

func TestValidRootsRejectsSymlinkEscape(t *testing.T) {
	base := t.TempDir()
	allowed := filepath.Join(base, "allowed")
	outside := filepath.Join(base, "outside")
	if err := os.MkdirAll(allowed, 0755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(outside, 0755); err != nil {
		t.Fatal(err)
	}
	escapeLink := filepath.Join(allowed, "escape")
	if err := os.Symlink(outside, escapeLink); err != nil {
		t.Skipf("symlink unavailable: %v", err)
	}
	a := &app{allowed: []string{allowed}}
	if _, err := a.validRoots([]string{escapeLink}); err == nil {
		t.Fatalf("validRoots accepted symlink pointing outside allowed root")
	}
}

func TestLoginRateLimitingReturns429(t *testing.T) {
	a := &app{}
	now := time.Now()
	ip := "192.0.2.10"
	for i := 0; i < authRateMaxFailures; i++ {
		if ok, _ := a.authLimit.check(ip, now); !ok {
			t.Fatalf("rate limited too early at attempt %d", i)
		}
		a.authLimit.recordFailure(ip, now)
	}
	ok, retry := a.authLimit.check(ip, now)
	if ok || retry <= 0 {
		t.Fatalf("expected rate limit after %d failures, got ok=%v retry=%v", authRateMaxFailures, ok, retry)
	}
	a.authLimit.reset(ip)
	if ok, _ := a.authLimit.check(ip, now); !ok {
		t.Fatalf("expected rate limit cleared after reset")
	}
}

func TestStateChangingRoutesRejectGET(t *testing.T) {
	_, srv, cookie := newAuthenticatedTestApp(t, nil, t.TempDir())
	for _, ep := range []string{
		"/api/bootstrap/complete",
		"/api/auth/login",
		"/api/auth/logout",
		"/api/index/rescan",
		"/api/thumbnails/generate",
		"/api/thumbnails/regenerate",
		"/api/thumbnails/cleanup",
		"/api/settings/reset",
	} {
		req, _ := http.NewRequest(http.MethodGet, srv.URL+ep, nil)
		req.AddCookie(cookie)
		resp, err := srv.Client().Do(req)
		if err != nil {
			t.Fatalf("GET %s: %v", ep, err)
		}
		resp.Body.Close()
		if resp.StatusCode != http.StatusMethodNotAllowed {
			t.Fatalf("GET %s: got %d, want 405", ep, resp.StatusCode)
		}
	}
}

func TestUploadMagicByteAndSizeValidation(t *testing.T) {
	useUploadTempRoot(t)
	root := t.TempDir()
	batch := validTestUploadBatch(root, 12)
	batch.ID = "magic-spoof"
	if err := saveUploadBatch(batch); err != nil {
		t.Fatal(err)
	}
	// Spoofed plain text / script disguised as photo.jpg must be rejected.
	req := httptest.NewRequest(http.MethodPut, "/api/uploads/batches/"+batch.ID+"/files/0", bytes.NewReader([]byte("not-a-jpeg!!")))
	rec := httptest.NewRecorder()
	(&app{}).receiveUploadFile(rec, req, batch.ID, 0)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 for spoofed JPEG magic bytes, got %d", rec.Code)
	}
}

func TestSecurityHeadersPresent(t *testing.T) {
	_, srv, _ := newAuthenticatedTestApp(t, nil, t.TempDir())
	resp, err := srv.Client().Get(srv.URL + "/")
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if got := resp.Header.Get("X-Frame-Options"); got != "SAMEORIGIN" {
		t.Fatalf("X-Frame-Options = %q, want SAMEORIGIN", got)
	}
	if got := resp.Header.Get("Content-Security-Policy"); !strings.Contains(got, "frame-ancestors 'self'") {
		t.Fatalf("CSP missing frame-ancestors 'self': %q", got)
	}
}
