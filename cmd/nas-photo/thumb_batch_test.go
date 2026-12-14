package main

import (
	"bytes"
	"encoding/binary"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

func newAuthenticatedTestApp(t *testing.T, items []Item, cacheDir string) (*app, *httptest.Server, *http.Cookie) {
	t.Helper()
	st := &store{Settings: Settings{Password: "test-hash", Shortcuts: defaults()}}
	a := &app{
		st:         st,
		log:        slog.New(slog.NewTextHandler(io.Discard, nil)),
		sessions:   map[string]time.Time{"bench-token": time.Now().Add(time.Hour)},
		cacheDir:   cacheDir,
		items:      items,
		thumbCache: newThumbLRU(thumbLRUMaxBytes),
	}
	a.publishSnapshotLocked()

	mux := http.NewServeMux()
	a.routes(mux)
	srv := httptest.NewServer(a.security(mux))
	t.Cleanup(srv.Close)
	return a, srv, &http.Cookie{Name: "nas_photo_session", Value: "bench-token"}
}

func readBatchFrames(r io.Reader, origin time.Time) (map[string][]byte, time.Duration, error) {
	out := make(map[string][]byte)
	var firstFrameAt time.Duration
	var idLenBuf [2]byte
	var dataLenBuf [4]byte
	for {
		_, err := io.ReadFull(r, idLenBuf[:])
		if err == io.EOF {
			return out, firstFrameAt, nil
		}
		if err != nil {
			return nil, firstFrameAt, err
		}
		idLen := int(binary.BigEndian.Uint16(idLenBuf[:]))
		idBuf := make([]byte, idLen)
		if _, err := io.ReadFull(r, idBuf); err != nil {
			return nil, firstFrameAt, err
		}
		if _, err := io.ReadFull(r, dataLenBuf[:]); err != nil {
			return nil, firstFrameAt, err
		}
		dataLen := int(binary.BigEndian.Uint32(dataLenBuf[:]))
		var data []byte
		if dataLen > 0 {
			data = make([]byte, dataLen)
			if _, err := io.ReadFull(r, data); err != nil {
				return nil, firstFrameAt, err
			}
		}
		if firstFrameAt == 0 {
			firstFrameAt = time.Since(origin)
		}
		out[string(idBuf)] = data
	}
}

func TestThumbnailBatchEndpoint(t *testing.T) {
	dir := t.TempDir()
	cacheDir := filepath.Join(dir, "cache")
	if err := os.MkdirAll(cacheDir, 0755); err != nil {
		t.Fatal(err)
	}
	items := make([]Item, 3)
	now := time.Now().UTC().Truncate(time.Second)
	for i := range items {
		p := filepath.Join(dir, fmt.Sprintf("img_%d.jpg", i))
		writeTestJPEG(t, p, 320, 240)
		info, err := os.Stat(p)
		if err != nil {
			t.Fatal(err)
		}
		items[i] = Item{
			ID:       fmt.Sprintf("item-%d", i),
			RootID:   "r1",
			Path:     p,
			Name:     filepath.Base(p),
			Kind:     "image",
			Size:     info.Size(),
			Modified: now,
			Width:    320,
			Height:   240,
		}
	}

	_, srv, cookie := newAuthenticatedTestApp(t, items, cacheDir)
	client := srv.Client()

	// Unauthenticated request is rejected.
	resp, err := client.Get(srv.URL + "/api/thumbnails/batch?ids=item-0")
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("expected 401 without cookie, got %d", resp.StatusCode)
	}

	// Fetch individual thumbnails for byte-for-byte comparison.
	expected := make(map[string][]byte, len(items))
	for _, it := range items {
		req, _ := http.NewRequest("GET", srv.URL+"/api/media/"+it.ID+"/thumbnail", nil)
		req.AddCookie(cookie)
		r, err := client.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		b, _ := io.ReadAll(r.Body)
		r.Body.Close()
		if r.StatusCode != 200 || len(b) == 0 {
			t.Fatalf("individual thumb %s failed: status=%d len=%d", it.ID, r.StatusCode, len(b))
		}
		expected[it.ID] = b
	}

	// Batch fetch with duplicate + nonexistent ID.
	req, _ := http.NewRequest("GET", srv.URL+"/api/thumbnails/batch?ids=item-0,item-1,item-0,missing-id,item-2", nil)
	req.AddCookie(cookie)
	r, err := client.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer r.Body.Close()
	if r.StatusCode != 200 {
		t.Fatalf("batch status=%d", r.StatusCode)
	}
	got, _, err := readBatchFrames(r.Body, time.Now())
	if err != nil {
		t.Fatalf("readBatchFrames: %v", err)
	}
	if len(got) != 4 {
		t.Fatalf("expected 4 unique frames, got %d", len(got))
	}
	if len(got["missing-id"]) != 0 {
		t.Fatalf("expected 0 bytes for missing-id, got %d", len(got["missing-id"]))
	}
	for id, want := range expected {
		if !bytes.Equal(got[id], want) {
			t.Fatalf("byte mismatch for %s: got %d bytes, want %d bytes", id, len(got[id]), len(want))
		}
	}
}

type rttRoundTripper struct {
	base http.RoundTripper
	rtt  time.Duration
}

func (rt *rttRoundTripper) RoundTrip(req *http.Request) (*http.Response, error) {
	if rt.rtt > 0 {
		time.Sleep(rt.rtt)
	}
	return rt.base.RoundTrip(req)
}

func TestBenchmarkThumbnailBatchVsIndividual(t *testing.T) {
	if testing.Short() {
		t.Skip("skipping benchmark in short mode")
	}

	// Use real cached thumbnails if NAS_PHOTO_BENCH_CACHE is set, else synthesize 100 JPEGs.
	realCache := os.Getenv("NAS_PHOTO_BENCH_CACHE")
	var items []Item
	cacheDir := t.TempDir()

	if entries, err := os.ReadDir(realCache); realCache != "" && err == nil && len(entries) >= 100 {
		cacheDir = realCache
		now := time.Now().UTC()
		for _, e := range entries {
			if len(items) >= 100 || e.IsDir() || !strings.HasSuffix(e.Name(), ".jpg") {
				continue
			}
			// Filename format: <id>-<size>-<mtime_ns>.jpg
			base := strings.TrimSuffix(e.Name(), ".jpg")
			lastDash := strings.LastIndex(base, "-")
			if lastDash <= 0 {
				continue
			}
			prevDash := strings.LastIndex(base[:lastDash], "-")
			if prevDash <= 0 {
				continue
			}
			var size int64
			var mtimeNs int64
			if _, err := fmt.Sscanf(base[prevDash+1:lastDash], "%d", &size); err != nil {
				continue
			}
			if _, err := fmt.Sscanf(base[lastDash+1:], "%d", &mtimeNs); err != nil {
				continue
			}
			id := base[:prevDash]
			items = append(items, Item{
				ID:       id,
				RootID:   "r1",
				Path:     "/virtual/" + id + ".jpg",
				Name:     id + ".jpg",
				Kind:     "image",
				Size:     size,
				Modified: time.Unix(0, mtimeNs),
				Width:    480,
				Height:   360,
			})
			_ = now
		}
	}
	if len(items) < 100 {
		cacheDir = t.TempDir()
		items = items[:0]
		now := time.Now().UTC().Truncate(time.Second)
		for i := 0; i < 100; i++ {
			p := filepath.Join(cacheDir, fmt.Sprintf("src_%d.jpg", i))
			writeTestJPEG(t, p, 480, 360)
			info, _ := os.Stat(p)
			it := Item{
				ID:       fmt.Sprintf("syn-%03d", i),
				RootID:   "r1",
				Path:     p,
				Name:     filepath.Base(p),
				Kind:     "image",
				Size:     info.Size(),
				Modified: now,
				Width:    480,
				Height:   360,
			}
			key := thumbnailKey(it)
			b, _ := os.ReadFile(p)
			_ = os.WriteFile(filepath.Join(cacheDir, key), b, 0644)
			items = append(items, it)
		}
	}

	a, srv, cookie := newAuthenticatedTestApp(t, items, cacheDir)

	runPair := func(label string, count int, rtt time.Duration, warmLRU bool) {
		subset := items[:count]
		ids := make([]string, count)
		for i, it := range subset {
			ids[i] = it.ID
		}
		if !warmLRU {
			a.getThumbCache().Clear()
		}

		tr := &http.Transport{
			MaxConnsPerHost:     6,
			MaxIdleConnsPerHost: 6,
			DisableCompression:  true,
		}
		defer tr.CloseIdleConnections()
		client := &http.Client{Transport: &rttRoundTripper{base: tr, rtt: rtt}}

		// BEFORE: N individual HTTP/1.1 requests with browser 6-connection concurrency limit.
		if !warmLRU {
			a.getThumbCache().Clear()
		}
		t0 := time.Now()
		sem := make(chan struct{}, 6)
		var wg sync.WaitGroup
		var totalBytesBefore int64
		var mu sync.Mutex
		var firstBefore time.Duration
		for _, it := range subset {
			wg.Add(1)
			go func(id string) {
				defer wg.Done()
				sem <- struct{}{}
				defer func() { <-sem }()
				req, _ := http.NewRequest("GET", srv.URL+"/api/media/"+id+"/thumbnail?v=1", nil)
				req.AddCookie(cookie)
				resp, err := client.Do(req)
				if err != nil {
					t.Errorf("individual err: %v", err)
					return
				}
				n, _ := io.Copy(io.Discard, resp.Body)
				resp.Body.Close()
				mu.Lock()
				if firstBefore == 0 {
					firstBefore = time.Since(t0)
				}
				totalBytesBefore += n
				mu.Unlock()
			}(it.ID)
		}
		wg.Wait()
		beforeDur := time.Since(t0)

		// AFTER: 1 streaming batch request (chunk size 48, matching gallery.js).
		if !warmLRU {
			a.getThumbCache().Clear()
		}
		t1 := time.Now()
		var totalBytesAfter int64
		var firstAfter time.Duration
		batchReqs := 0
		var bwg sync.WaitGroup
		for start := 0; start < len(ids); start += 48 {
			end := min(start+48, len(ids))
			chunk := ids[start:end]
			batchReqs++
			bwg.Add(1)
			go func(c []string) {
				defer bwg.Done()
				req, _ := http.NewRequest("GET", srv.URL+"/api/thumbnails/batch?ids="+strings.Join(c, ","), nil)
				req.AddCookie(cookie)
				resp, err := client.Do(req)
				if err != nil {
					t.Errorf("batch err: %v", err)
					return
				}
				defer resp.Body.Close()
				frames, firstFrame, err := readBatchFrames(resp.Body, t1)
				if err != nil {
					t.Errorf("readBatchFrames err: %v", err)
					return
				}
				var bytesSum int64
				for _, b := range frames {
					bytesSum += int64(len(b))
				}
				mu.Lock()
				if firstAfter == 0 || firstFrame < firstAfter {
					firstAfter = firstFrame
				}
				totalBytesAfter += bytesSum
				mu.Unlock()
			}(chunk)
		}
		bwg.Wait()
		afterDur := time.Since(t1)

		speedup := float64(beforeDur) / float64(afterDur)
		t.Logf("%-28s | BEFORE: %3d reqs, 1st=%6.2fms, all=%7.2fms (%d KB) | AFTER: %d reqs, 1st=%6.2fms, all=%7.2fms (%d KB) | %.2fx faster",
			label, count, float64(firstBefore.Microseconds())/1000, float64(beforeDur.Microseconds())/1000, totalBytesBefore/1024,
			batchReqs, float64(firstAfter.Microseconds())/1000, float64(afterDur.Microseconds())/1000, totalBytesAfter/1024, speedup)
	}

	// Warm up once
	runPair("40 tiles / 0ms RTT (cold)", 40, 0, false)
	runPair("40 tiles / 0ms RTT (warm)", 40, 0, true)
	runPair("100 tiles / 0ms RTT (warm)", 100, 0, true)
	runPair("40 tiles / 10ms LAN (warm)", 40, 10*time.Millisecond, true)
	runPair("100 tiles / 10ms LAN (warm)", 100, 10*time.Millisecond, true)
	runPair("40 tiles / 25ms WiFi (warm)", 40, 25*time.Millisecond, true)
}
