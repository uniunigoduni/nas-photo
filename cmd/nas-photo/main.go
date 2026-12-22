package main

import (
	"bufio"
	"compress/gzip"
	"container/list"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"database/sql"
	"embed"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"image"
	"image/color"
	_ "image/gif"
	"image/jpeg"
	_ "image/png"
	"io"
	"io/fs"
	"log/slog"
	"mime"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"sort"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"golang.org/x/crypto/argon2"
	_ "golang.org/x/image/bmp"
	xdraw "golang.org/x/image/draw"
	_ "golang.org/x/image/webp"
)

//go:embed web/*
var assets embed.FS

type Root struct {
	ID   string `json:"id"`
	Path string `json:"path"`
	Name string `json:"name"`
}
type Item struct {
	ID       string    `json:"id"`
	RootID   string    `json:"rootId"`
	Path     string    `json:"-"`
	Name     string    `json:"name"`
	Kind     string    `json:"kind"`
	Size     int64     `json:"size"`
	Modified time.Time `json:"modified"`
	Width    int       `json:"width,omitempty"`
	Height   int       `json:"height,omitempty"`
}
type Settings struct {
	Password  string            `json:"password,omitempty"`
	Roots     []Root            `json:"roots"`
	Shortcuts map[string]string `json:"shortcuts"`
}
type store struct {
	mu   sync.RWMutex
	file string
	Settings
}

type sortCacheKey struct {
	filter, condition, sortBy, order, subSort, seed string
}

type LibrarySnapshot struct {
	Version         uint64
	Items           []Item
	ByID            map[string]int
	NameLower       []string
	DayKey          []int64
	ThumbKey        []string
	DuplicateGroups map[string]string
	dupCounts       map[string]int
	sortCache       sync.Map // sortCacheKey -> []int
	sortCacheCount  atomic.Int32
}

const (
	thumbLRUMaxBytes = 64 << 20 // 64 MiB
	maxSortCacheKeys = 64
)

type thumbLRUEntry struct {
	key  string
	data []byte
}

type thumbLRU struct {
	mu       sync.Mutex
	maxBytes int64
	curBytes int64
	ll       *list.List
	items    map[string]*list.Element
}

func newThumbLRU(maxBytes int64) *thumbLRU {
	return &thumbLRU{
		maxBytes: maxBytes,
		ll:       list.New(),
		items:    make(map[string]*list.Element),
	}
}

func (c *thumbLRU) Get(key string) ([]byte, bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if el, ok := c.items[key]; ok {
		c.ll.MoveToFront(el)
		return el.Value.(*thumbLRUEntry).data, true
	}
	return nil, false
}

func (c *thumbLRU) Put(key string, data []byte) {
	size := int64(len(data))
	if size == 0 || size > c.maxBytes {
		return
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if el, ok := c.items[key]; ok {
		entry := el.Value.(*thumbLRUEntry)
		c.curBytes -= int64(len(entry.data))
		entry.data = data
		c.curBytes += size
		c.ll.MoveToFront(el)
	} else {
		el := c.ll.PushFront(&thumbLRUEntry{key: key, data: data})
		c.items[key] = el
		c.curBytes += size
	}
	for c.curBytes > c.maxBytes {
		back := c.ll.Back()
		if back == nil {
			break
		}
		entry := back.Value.(*thumbLRUEntry)
		c.ll.Remove(back)
		delete(c.items, entry.key)
		c.curBytes -= int64(len(entry.data))
	}
}

func (c *thumbLRU) Delete(key string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if el, ok := c.items[key]; ok {
		entry := el.Value.(*thumbLRUEntry)
		c.ll.Remove(el)
		delete(c.items, key)
		c.curBytes -= int64(len(entry.data))
	}
}

func (c *thumbLRU) Clear() {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.ll.Init()
	clear(c.items)
	c.curBytes = 0
}

type flightCall struct {
	wg  sync.WaitGroup
	err error
}

type thumbSingleflight struct {
	mu    sync.Mutex
	calls map[string]*flightCall
}

func (g *thumbSingleflight) Do(key string, fn func() error) error {
	g.mu.Lock()
	if g.calls == nil {
		g.calls = make(map[string]*flightCall)
	}
	if c, ok := g.calls[key]; ok {
		g.mu.Unlock()
		c.wg.Wait()
		return c.err
	}
	c := &flightCall{}
	c.wg.Add(1)
	g.calls[key] = c
	g.mu.Unlock()

	c.err = fn()
	c.wg.Done()

	g.mu.Lock()
	delete(g.calls, key)
	g.mu.Unlock()
	return c.err
}

type app struct {
	libraryMu                sync.Mutex
	duplicateGroups          map[string]string
	st                       *store
	allowed                  []string
	log                      *slog.Logger
	scanMu                   sync.Mutex
	items                    []Item
	scanning                 bool
	scanDone, scanTotal      int
	scanPhase                string
	scanErrors               []string
	thumbnailing             bool
	thumbDone                int
	thumbTotal               int
	thumbErrors              int
	thumbErrorDetails        []string
	thumbnailCleaning        bool
	thumbCleanupDone         int
	thumbCleanupTotal        int
	thumbCleanupRemoved      int
	thumbCleanupErrors       int
	thumbCleanupErrorDetails []string
	uploadRescanMu           sync.Mutex
	uploadRescanPending      bool
	uploadRescanRunning      bool
	sessions                 map[string]time.Time
	sessionMu                sync.RWMutex
	cacheDir                 string
	catalogFile              string
	db                       *sql.DB
	snap                     atomic.Pointer[LibrarySnapshot]
	snapVer                  atomic.Uint64
	thumbCacheOnce           sync.Once
	thumbCache               *thumbLRU
	thumbFlight              thumbSingleflight
	authLimit                authRateLimiter
}

func (a *app) getThumbCache() *thumbLRU {
	a.thumbCacheOnce.Do(func() {
		if a.thumbCache == nil {
			a.thumbCache = newThumbLRU(thumbLRUMaxBytes)
		}
	})
	return a.thumbCache
}

// publishSnapshotLocked builds a new immutable LibrarySnapshot from a.items and a.duplicateGroups.
// Caller must hold a.scanMu.
func (a *app) publishSnapshotLocked() *LibrarySnapshot {
	n := len(a.items)
	items := make([]Item, n)
	copy(items, a.items)
	byID := make(map[string]int, n)
	nameLower := make([]string, n)
	dayKey := make([]int64, n)
	thumbKey := make([]string, n)
	for i := range items {
		it := &items[i]
		byID[it.ID] = i
		nameLower[i] = strings.ToLower(it.Name)
		dayKey[i] = int64(calendarDayKey(it.Modified))
		thumbKey[i] = thumbnailKey(*it)
	}
	var dupGroups map[string]string
	var dupCounts map[string]int
	if len(a.duplicateGroups) > 0 {
		dupGroups = make(map[string]string, len(a.duplicateGroups))
		for k, v := range a.duplicateGroups {
			dupGroups[k] = v
		}
		dupCounts = make(map[string]int)
		for i := range items {
			if g := dupGroups[items[i].ID]; g != "" && !isTrashPath(items[i].Path) {
				dupCounts[g]++
			}
		}
	}
	s := &LibrarySnapshot{
		Version:         a.snapVer.Add(1),
		Items:           items,
		ByID:            byID,
		NameLower:       nameLower,
		DayKey:          dayKey,
		ThumbKey:        thumbKey,
		DuplicateGroups: dupGroups,
		dupCounts:       dupCounts,
	}
	a.snap.Store(s)
	return s
}

func (a *app) snapshot() *LibrarySnapshot {
	if s := a.snap.Load(); s != nil {
		return s
	}
	a.scanMu.Lock()
	defer a.scanMu.Unlock()
	if s := a.snap.Load(); s != nil {
		return s
	}
	return a.publishSnapshotLocked()
}

func (a *app) lookupItem(itemID string) (Item, bool) {
	snap := a.snapshot()
	if idx, ok := snap.ByID[itemID]; ok {
		return snap.Items[idx], true
	}
	return Item{}, false
}

func (s *LibrarySnapshot) getSortedIndices(filter, condition, sortBy, order, subSort, seed string) []int {
	key := sortCacheKey{
		filter:    filter,
		condition: condition,
		sortBy:    sortBy,
		order:     order,
		subSort:   subSort,
		seed:      seed,
	}
	if cached, ok := s.sortCache.Load(key); ok {
		return cached.([]int)
	}

	duplicatesOnly := condition == "duplicates"
	indices := make([]int, 0, len(s.Items))
	for i := range s.Items {
		it := &s.Items[i]
		if isTrashPath(it.Path) {
			continue
		}
		if duplicatesOnly && s.dupCounts[s.DuplicateGroups[it.ID]] < 2 {
			continue
		}
		if filter == "video" && it.Kind != "video" {
			continue
		}
		if filter == "image" && it.Kind == "video" {
			continue
		}
		indices = append(indices, i)
	}

	if sortBy == "random" {
		hashes := make([]uint64, len(indices))
		for pos, idx := range indices {
			hashes[pos] = deterministicHash64(seed, s.Items[idx].ID)
		}
		type randPair struct {
			idx  int
			hash uint64
		}
		pairs := make([]randPair, len(indices))
		for pos, idx := range indices {
			pairs[pos] = randPair{idx: idx, hash: hashes[pos]}
		}
		sort.SliceStable(pairs, func(i, j int) bool {
			if pairs[i].hash != pairs[j].hash {
				return pairs[i].hash < pairs[j].hash
			}
			return s.Items[pairs[i].idx].ID < s.Items[pairs[j].idx].ID
		})
		for pos, p := range pairs {
			indices[pos] = p.idx
		}
	} else {
		ascending := order == "asc"
		dateSubSort := subSort == "same-day-name" && (sortBy == "captured" || sortBy == "created" || sortBy == "modified")
		sort.SliceStable(indices, func(i, j int) bool {
			li, ri := indices[i], indices[j]
			if dateSubSort {
				leftDay, rightDay := s.DayKey[li], s.DayKey[ri]
				if leftDay != rightDay {
					if ascending {
						return leftDay < rightDay
					}
					return leftDay > rightDay
				}
				if s.NameLower[li] != s.NameLower[ri] {
					return s.NameLower[li] < s.NameLower[ri]
				}
				return s.Items[li].ID < s.Items[ri].ID
			}
			var cmp int
			if sortBy == "name" {
				if s.NameLower[li] < s.NameLower[ri] {
					cmp = -1
				} else if s.NameLower[li] > s.NameLower[ri] {
					cmp = 1
				}
			} else if s.Items[li].Modified.Before(s.Items[ri].Modified) {
				cmp = -1
			} else if s.Items[li].Modified.After(s.Items[ri].Modified) {
				cmp = 1
			} else {
				cmp = strings.Compare(s.Items[li].ID, s.Items[ri].ID)
			}
			if ascending {
				return cmp < 0
			}
			return cmp > 0
		})
	}

	if duplicatesOnly && len(indices) > 0 {
		groupOrder := make([]string, 0)
		byGroup := make(map[string][]int)
		for _, idx := range indices {
			g := s.DuplicateGroups[s.Items[idx].ID]
			if _, ok := byGroup[g]; !ok {
				groupOrder = append(groupOrder, g)
			}
			byGroup[g] = append(byGroup[g], idx)
		}
		grouped := make([]int, 0, len(indices))
		for _, g := range groupOrder {
			grouped = append(grouped, byGroup[g]...)
		}
		indices = grouped
	}

	if seed == "" || s.sortCacheCount.Load() < maxSortCacheKeys {
		if _, loaded := s.sortCache.LoadOrStore(key, indices); !loaded {
			s.sortCacheCount.Add(1)
		}
	}
	return indices
}

func deterministicHash64(seed, itemID string) uint64 {
	// FNV-1a 64-bit over seed + "\x00" + itemID, followed by SplitMix64 finalizer.
	const (
		offset64 = 14695981039346656037
		prime64  = 1099511628211
	)
	var h uint64 = offset64
	for i := 0; i < len(seed); i++ {
		h ^= uint64(seed[i])
		h *= prime64
	}
	h ^= 0
	h *= prime64
	for i := 0; i < len(itemID); i++ {
		h ^= uint64(itemID[i])
		h *= prime64
	}
	// SplitMix64 avalanche for uniform random ordering across any seed.
	h += 0x9e3779b97f4a7c15
	h = (h ^ (h >> 30)) * 0xbf58476d1ce4e5b9
	h = (h ^ (h >> 27)) * 0x94d049bb133111eb
	return h ^ (h >> 31)
}

var (
	staticETagOnce sync.Once
	staticETagVal  string
	gzipWriterPool = sync.Pool{
		New: func() any {
			w, _ := gzip.NewWriterLevel(io.Discard, gzip.DefaultCompression)
			return w
		},
	}
	jsonBufPool = sync.Pool{
		New: func() any {
			return bufio.NewWriterSize(io.Discard, 32*1024)
		},
	}
	thumbRGBAPool = sync.Pool{
		New: func() any {
			return image.NewRGBA(image.Rect(0, 0, 480, 480))
		},
	}
	mediaToolCache sync.Map
)

type mediaToolCacheEntry struct {
	path string
	err  error
}

func getStaticAssetETag() string {
	staticETagOnce.Do(func() {
		h := sha256.New()
		_ = fs.WalkDir(assets, "web", func(p string, d fs.DirEntry, err error) error {
			if err != nil || d.IsDir() {
				return nil
			}
			_, _ = io.WriteString(h, p)
			if data, rerr := assets.ReadFile(p); rerr == nil {
				_, _ = h.Write(data)
			}
			return nil
		})
		staticETagVal = `"` + hex.EncodeToString(h.Sum(nil)[:8]) + `"`
	})
	return staticETagVal
}

type gzipResponseWriter struct {
	http.ResponseWriter
	gz          *gzip.Writer
	decided     bool
	useGzip     bool
	wroteHeader bool
}

func shouldGzipContentType(ct string) bool {
	if ct == "" {
		return false
	}
	lower := strings.ToLower(ct)
	return strings.HasPrefix(lower, "application/json") ||
		strings.HasPrefix(lower, "text/") ||
		strings.HasPrefix(lower, "application/javascript") ||
		strings.HasPrefix(lower, "application/x-javascript") ||
		strings.HasPrefix(lower, "image/svg+xml")
}

func (g *gzipResponseWriter) decide(statusCode int) {
	if g.decided {
		return
	}
	g.decided = true
	if statusCode == http.StatusNoContent || statusCode == http.StatusNotModified || statusCode < 200 {
		return
	}
	if g.Header().Get("Content-Encoding") != "" {
		return
	}
	if shouldGzipContentType(g.Header().Get("Content-Type")) {
		g.useGzip = true
		g.Header().Del("Content-Length")
		g.Header().Set("Content-Encoding", "gzip")
		g.Header().Add("Vary", "Accept-Encoding")
		gw := gzipWriterPool.Get().(*gzip.Writer)
		gw.Reset(g.ResponseWriter)
		g.gz = gw
	}
}

func (g *gzipResponseWriter) WriteHeader(code int) {
	if g.wroteHeader {
		return
	}
	g.wroteHeader = true
	g.decide(code)
	g.ResponseWriter.WriteHeader(code)
}

func (g *gzipResponseWriter) Write(b []byte) (int, error) {
	if !g.wroteHeader {
		if g.Header().Get("Content-Type") == "" {
			g.Header().Set("Content-Type", http.DetectContentType(b))
		}
		g.WriteHeader(http.StatusOK)
	}
	if g.useGzip && g.gz != nil {
		return g.gz.Write(b)
	}
	return g.ResponseWriter.Write(b)
}

func (g *gzipResponseWriter) Flush() {
	if g.useGzip && g.gz != nil {
		_ = g.gz.Flush()
	}
	if f, ok := g.ResponseWriter.(http.Flusher); ok {
		f.Flush()
	}
}

func (g *gzipResponseWriter) Close() {
	if g.gz != nil {
		_ = g.gz.Close()
		g.gz.Reset(io.Discard)
		gzipWriterPool.Put(g.gz)
		g.gz = nil
	}
}

func (g *gzipResponseWriter) Unwrap() http.ResponseWriter {
	return g.ResponseWriter
}

func main() {
	data := flag.String("data-dir", "nas-photo-data", "state directory")
	cache := flag.String("cache-dir", "nas-photo-cache", "thumbnail cache directory")
	addr := flag.String("addr", ":9070", "listen address")
	allowed := flag.String("allowed-root", "", "comma-separated folders allowed for selection")
	flag.Parse()
	if err := os.MkdirAll(*data, 0700); err != nil {
		panic(err)
	}
	if err := os.MkdirAll(*cache, 0700); err != nil {
		panic(err)
	}
	s := &store{file: filepath.Join(*data, "settings.json"), Settings: Settings{Shortcuts: defaults()}}
	_ = s.load()
	indexDB, err := openIndexDB(filepath.Join(*data, "index.db"))
	if err != nil {
		panic(err)
	}
	defer indexDB.Close()
	a := &app{
		st: s, log: slog.Default(), sessions: map[string]time.Time{},
		cacheDir: *cache, catalogFile: filepath.Join(*data, "catalog.json"), db: indexDB,
		thumbCache: newThumbLRU(thumbLRUMaxBytes),
	}
	for _, p := range strings.Split(*allowed, ",") {
		if p = strings.TrimSpace(p); p != "" {
			if q, e := filepath.Abs(p); e == nil {
				a.allowed = append(a.allowed, filepath.Clean(q))
			}
		}
	}
	if len(a.allowed) == 0 {
		a.allowed = defaultAllowedRoots()
	}
	a.loadCatalog()
	go a.rescan(context.Background())
	mux := http.NewServeMux()
	a.routes(mux)
	srv := &http.Server{Addr: *addr, Handler: a.security(mux), ReadHeaderTimeout: 10 * time.Second}
	for _, endpoint := range listenURLs(*addr) {
		a.log.Info("NAS-PHOTO started", "url", endpoint, "data_dir", *data)
	}
	if !a.st.ready() {
		a.log.Warn("first setup required; open the browser on a trusted LAN/VPN")
	}
	if err := srv.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
		panic(err)
	}
}

// listenURLs produces copyable browser URLs for both the local machine and
// other devices on the LAN. It deliberately excludes loopback adapters from
// the LAN list.
func listenURLs(addr string) []string {
	host, port, err := net.SplitHostPort(addr)
	if err != nil {
		return []string{"http://" + addr}
	}
	urls := []string{"http://localhost:" + port}
	if host != "" && host != "0.0.0.0" && host != "::" {
		return append(urls, "http://"+net.JoinHostPort(host, port))
	}
	interfaces, err := net.Interfaces()
	if err != nil {
		return urls
	}
	for _, iface := range interfaces {
		if iface.Flags&net.FlagUp == 0 || iface.Flags&net.FlagLoopback != 0 {
			continue
		}
		addrs, _ := iface.Addrs()
		for _, addr := range addrs {
			ip, _, err := net.ParseCIDR(addr.String())
			if err == nil && ip.To4() != nil && !ip.IsLoopback() {
				urls = append(urls, "http://"+net.JoinHostPort(ip.String(), port))
			}
		}
	}
	return urls
}

func defaultAllowedRoots() []string {
	if runtime.GOOS == "windows" {
		roots := []string{}
		for c := 'A'; c <= 'Z'; c++ {
			p := string(c) + `:\`
			if info, err := os.Stat(p); err == nil && info.IsDir() {
				roots = append(roots, p)
			}
		}
		return roots
	}
	roots := []string{}
	for _, p := range []string{"/mnt", "/media", "/srv"} {
		if info, err := os.Stat(p); err == nil && info.IsDir() {
			roots = append(roots, p)
		}
	}
	if len(roots) == 0 {
		return []string{"/"}
	}
	return roots
}
func defaults() map[string]string {
	return map[string]string{
		"prev1": "KeyQ", "next1": "KeyW",
		"prev2": "KeyA", "next2": "KeyS",
		"loop": "KeyL", "mute": "KeyM", "splitToggle": "KeyE",
	}
}
func (s *store) load() error {
	b, e := os.ReadFile(s.file)
	if e != nil {
		return e
	}
	if e = json.Unmarshal(b, &s.Settings); e != nil {
		return e
	}
	merged := defaults()
	for name, code := range s.Shortcuts {
		merged[name] = code
	}
	s.Shortcuts = merged
	return nil
}
func (s *store) save() error {
	b, e := json.MarshalIndent(s.Settings, "", "  ")
	if e != nil {
		return e
	}
	tmp := s.file + ".tmp"
	if e = os.WriteFile(tmp, b, 0600); e != nil {
		return e
	}
	return os.Rename(tmp, s.file)
}
func (s *store) ready() bool { s.mu.RLock(); defer s.mu.RUnlock(); return s.Password != "" }
func (a *app) routes(m *http.ServeMux) {
	m.HandleFunc("/healthz", func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(204) })
	m.HandleFunc("/readyz", func(w http.ResponseWriter, r *http.Request) {
		if a.st.ready() {
			w.WriteHeader(204)
		} else {
			http.Error(w, "setup required", 503)
		}
	})
	m.HandleFunc("/api/bootstrap/status", a.status)
	m.HandleFunc("/api/bootstrap/complete", a.setup)
	m.HandleFunc("/api/auth/login", a.login)
	m.HandleFunc("/api/auth/logout", a.logout)
	m.HandleFunc("/api/auth/me", a.me)
	m.HandleFunc("/api/folders/browse", a.browse)
	m.HandleFunc("/api/folders/roots", a.roots)
	m.HandleFunc("/api/roots", a.addRoot)
	m.HandleFunc("/api/roots/", a.deleteRoot)
	m.HandleFunc("/api/media", a.media)
	m.HandleFunc("/api/media/", a.mediaByID)
	m.HandleFunc("/api/index/current", a.index)
	m.HandleFunc("/api/index/rescan", a.rescanAPI)
	m.HandleFunc("/api/thumbnails/generate", a.generateThumbnailsAPI)
	m.HandleFunc("/api/thumbnails/regenerate", a.regenerateThumbnailsAPI)
	m.HandleFunc("/api/thumbnails/cleanup", a.cleanupThumbnailsAPI)
	m.HandleFunc("/api/thumbnails/batch", a.thumbnailBatch)
	m.HandleFunc("/api/settings", a.settings)
	m.HandleFunc("/api/settings/shortcuts", a.shortcuts)
	m.HandleFunc("/api/settings/roots", a.settingsRoots)
	m.HandleFunc("/api/settings/reset", a.reset)
	a.uploadRoutes(m)
	initStaticBundle()
	m.HandleFunc("/", serveStaticAsset)
}
func (a *app) security(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("X-Content-Type-Options", "nosniff")
		// SAMEORIGIN (not DENY): split view embeds same-origin iframes (E key).
		w.Header().Set("X-Frame-Options", "SAMEORIGIN")
		w.Header().Set("Referrer-Policy", "same-origin")
		w.Header().Set("Content-Security-Policy", "default-src 'self'; img-src 'self' blob: data:; media-src 'self' blob:; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; frame-ancestors 'self'; base-uri 'self'; form-action 'self'")
		if strings.HasPrefix(r.URL.Path, "/api/") {
			w.Header().Set("Cache-Control", "no-store")
		}
		if strings.Contains(r.Header.Get("Accept-Encoding"), "gzip") &&
			!strings.HasSuffix(r.URL.Path, "/content") &&
			!strings.HasSuffix(r.URL.Path, "/thumbnail") {
			gzw := &gzipResponseWriter{ResponseWriter: w}
			defer gzw.Close()
			next.ServeHTTP(gzw, r)
			return
		}
		next.ServeHTTP(w, r)
	})
}
func jsonOut(w http.ResponseWriter, v any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	bw := jsonBufPool.Get().(*bufio.Writer)
	bw.Reset(w)
	_ = json.NewEncoder(bw).Encode(v)
	_ = bw.Flush()
	bw.Reset(io.Discard)
	jsonBufPool.Put(bw)
}
func body(r *http.Request, v any) error {
	r.Body = http.MaxBytesReader(nil, r.Body, 1<<20)
	defer r.Body.Close()
	return json.NewDecoder(r.Body).Decode(v)
}
func (a *app) status(w http.ResponseWriter, r *http.Request) {
	a.st.mu.RLock()
	setupRequired := a.st.Password == ""
	foldersRequired := !setupRequired && len(a.st.Roots) == 0
	a.st.mu.RUnlock()
	jsonOut(w, map[string]any{"setupRequired": setupRequired, "foldersRequired": foldersRequired, "allowedRoots": a.allowed})
}
func hash(p string) string {
	salt := make([]byte, 16)
	rand.Read(salt)
	h := argon2.IDKey([]byte(p), salt, 3, 64*1024, 4, 32)
	return base64.RawStdEncoding.EncodeToString(salt) + "$" + base64.RawStdEncoding.EncodeToString(h)
}
func verify(encoded, p string) bool {
	z := strings.Split(encoded, "$")
	if len(z) != 2 {
		return false
	}
	salt, e := base64.RawStdEncoding.DecodeString(z[0])
	if e != nil {
		return false
	}
	want, e := base64.RawStdEncoding.DecodeString(z[1])
	if e != nil {
		return false
	}
	got := argon2.IDKey([]byte(p), salt, 3, 64*1024, 4, uint32(len(want)))
	return subtle.ConstantTimeCompare(got, want) == 1
}
func (a *app) setup(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	if a.st.ready() {
		http.Error(w, "already configured", 409)
		return
	}
	var x struct {
		Password, Confirm string
		Roots             []string
	}
	if body(r, &x) != nil {
		http.Error(w, "入力を読み取れませんでした。もう一度入力してください。", 400)
		return
	}
	length := len([]rune(x.Password))
	if length < 8 {
		http.Error(w, "パスワードは8文字以上にしてください。", 400)
		return
	}
	if length > 1024 {
		http.Error(w, "パスワードは1024文字以内にしてください。", 400)
		return
	}
	if x.Password != x.Confirm {
		http.Error(w, "パスワードと確認用パスワードを同じ内容にしてください。", 400)
		return
	}
	hashed := hash(x.Password)
	a.st.mu.Lock()
	if a.st.Password != "" {
		a.st.mu.Unlock()
		http.Error(w, "already configured", 409)
		return
	}
	a.st.Password = hashed
	e := a.st.save()
	a.st.mu.Unlock()
	if e != nil {
		http.Error(w, "could not save settings", 500)
		return
	}
	a.newSession(w, r)
	jsonOut(w, map[string]bool{"ok": true})
}
func (a *app) login(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	ip := clientIP(r)
	now := time.Now()
	if allowed, retryAfter := a.authLimit.check(ip, now); !allowed {
		writeRateLimited(w, retryAfter)
		return
	}
	var x struct{ Password string }
	if body(r, &x) != nil {
		http.Error(w, "invalid credentials", 401)
		return
	}
	a.st.mu.RLock()
	encoded := a.st.Password
	a.st.mu.RUnlock()
	if encoded == "" {
		a.authLimit.recordFailure(ip, now)
		http.Error(w, "invalid credentials", 401)
		return
	}
	ok := verifyWithLimit(encoded, x.Password)
	if !ok {
		a.authLimit.recordFailure(ip, now)
		time.Sleep(300 * time.Millisecond)
		http.Error(w, "invalid credentials", 401)
		return
	}
	a.authLimit.reset(ip)
	a.newSession(w, r)
	jsonOut(w, map[string]bool{"ok": true})
}
func (a *app) newSession(w http.ResponseWriter, r *http.Request) {
	b := make([]byte, 32)
	rand.Read(b)
	t := base64.RawURLEncoding.EncodeToString(b)
	a.sessionMu.Lock()
	a.sessions[t] = time.Now().Add(24 * time.Hour)
	a.sessionMu.Unlock()
	http.SetCookie(w, &http.Cookie{Name: "nas_photo_session", Value: t, Path: "/", HttpOnly: true, Secure: isHTTPSRequest(r), SameSite: http.SameSiteLaxMode, MaxAge: 86400})
}
func (a *app) authed(w http.ResponseWriter, r *http.Request) bool {
	c, e := r.Cookie("nas_photo_session")
	if e != nil {
		http.Error(w, "login required", http.StatusUnauthorized)
		return false
	}
	now := time.Now()
	a.sessionMu.RLock()
	exp, ok := a.sessions[c.Value]
	a.sessionMu.RUnlock()
	if ok && now.After(exp) {
		a.sessionMu.Lock()
		if curExp, still := a.sessions[c.Value]; still && now.After(curExp) {
			delete(a.sessions, c.Value)
		}
		a.sessionMu.Unlock()
		ok = false
	}
	if !ok {
		http.Error(w, "login required", 401)
	}
	return ok
}
func (a *app) logout(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	if c, e := r.Cookie("nas_photo_session"); e == nil {
		a.sessionMu.Lock()
		delete(a.sessions, c.Value)
		a.sessionMu.Unlock()
	}
	http.SetCookie(w, &http.Cookie{Name: "nas_photo_session", Value: "", Path: "/", MaxAge: -1, HttpOnly: true, Secure: isHTTPSRequest(r), SameSite: http.SameSiteLaxMode})
	jsonOut(w, map[string]bool{"ok": true})
}
func (a *app) me(w http.ResponseWriter, r *http.Request) {
	if !a.authed(w, r) {
		return
	}
	jsonOut(w, map[string]bool{"authenticated": true})
}
func (a *app) validRoots(paths []string) ([]Root, error) {
	if len(paths) == 0 {
		return nil, errors.New("at least one folder is required")
	}
	out := []Root{}
	for _, p := range paths {
		q, e := filepath.Abs(p)
		if e != nil {
			return nil, e
		}
		q = filepath.Clean(q)
		if isTrashPath(q) {
			return nil, errors.New("the trash folder cannot be selected")
		}
		if resolved, err := filepath.EvalSymlinks(q); err == nil && isTrashPath(resolved) {
			return nil, errors.New("the trash folder cannot be selected")
		}
		if _, ok := a.isWithinAllowedRoots(q); !ok {
			return nil, fmt.Errorf("folder is outside allowed roots")
		}
		info, e := os.Stat(q)
		if e != nil || !info.IsDir() {
			return nil, fmt.Errorf("folder is not readable")
		}
		for _, r := range out {
			rel, _ := filepath.Rel(r.Path, q)
			back, _ := filepath.Rel(q, r.Path)
			if rel == "." || (!strings.HasPrefix(rel, "..") && !strings.HasPrefix(back, "..")) {
				return nil, errors.New("duplicate or nested folders are not allowed")
			}
		}
		out = append(out, Root{ID: id(), Path: q, Name: filepath.Base(q)})
	}
	return out, nil
}
func (a *app) validRootsPreserving(paths []string, existing []Root) ([]Root, error) {
	roots, err := a.validRoots(paths)
	if err != nil {
		return nil, err
	}
	byPath := map[string]Root{}
	for _, root := range existing {
		byPath[filepath.Clean(root.Path)] = root
	}
	for i := range roots {
		if old, ok := byPath[filepath.Clean(roots[i].Path)]; ok {
			roots[i].ID = old.ID
		}
	}
	return roots, nil
}

func id() string { b := make([]byte, 12); rand.Read(b); return base64.RawURLEncoding.EncodeToString(b) }
func (a *app) browse(w http.ResponseWriter, r *http.Request) {
	// The first-run screen needs this endpoint before a session exists. Once a
	// password is configured, folder names are never exposed without login.
	if a.st.ready() && !a.authed(w, r) {
		return
	}
	p := r.URL.Query().Get("path")
	if p == "" {
		jsonOut(w, map[string]any{"path": "", "parent": "", "folders": a.allowed})
		return
	}
	q, ok := a.isWithinAllowedRoots(p)
	if !ok {
		http.Error(w, "folder is outside allowed roots", http.StatusForbidden)
		return
	}
	entries, e := os.ReadDir(q)
	if e != nil {
		http.Error(w, "cannot read folder", 400)
		return
	}
	dirs := []string{}
	for _, x := range entries {
		if x.IsDir() {
			child := filepath.Join(q, x.Name())
			if _, childOK := a.isWithinAllowedRoots(child); childOK {
				dirs = append(dirs, child)
			}
		}
	}
	sort.Strings(dirs)
	parent := filepath.Dir(q)
	if parent == q {
		parent = ""
	} else if _, parentOK := a.isWithinAllowedRoots(parent); !parentOK {
		parent = ""
	}
	jsonOut(w, map[string]any{"path": q, "parent": parent, "folders": dirs})
}
func (a *app) roots(w http.ResponseWriter, r *http.Request) {
	if !a.authed(w, r) {
		return
	}
	a.st.mu.RLock()
	// A JSON empty array is part of the UI contract. Encoding a nil slice as
	// null made the first-run folder screen fail before any folder was added.
	roots := append([]Root{}, a.st.Roots...)
	a.st.mu.RUnlock()
	jsonOut(w, roots)
}
func (a *app) addRoot(w http.ResponseWriter, r *http.Request) {
	if !a.authed(w, r) {
		return
	}
	var x struct{ Path string }
	if body(r, &x) != nil {
		http.Error(w, "bad request", 400)
		return
	}
	a.libraryMu.Lock()
	a.st.mu.RLock()
	old := append([]Root(nil), a.st.Roots...)
	a.st.mu.RUnlock()
	paths := make([]string, 0, len(old)+1)
	for _, r := range old {
		paths = append(paths, r.Path)
	}
	paths = append(paths, x.Path)
	roots, e := a.validRoots(paths)
	if e != nil {
		a.libraryMu.Unlock()
		http.Error(w, e.Error(), 400)
		return
	}
	a.st.mu.Lock()
	a.st.Roots = roots
	e = a.st.save()
	a.st.mu.Unlock()
	a.libraryMu.Unlock()
	if e != nil {
		http.Error(w, "save failed", 500)
		return
	}
	go a.rescan(context.Background())
	jsonOut(w, roots)
}
func (a *app) deleteRoot(w http.ResponseWriter, r *http.Request) {
	if !a.authed(w, r) {
		return
	}
	key := strings.TrimPrefix(r.URL.Path, "/api/roots/")
	a.libraryMu.Lock()
	a.st.mu.Lock()
	out := make([]Root, 0, len(a.st.Roots))
	for _, x := range a.st.Roots {
		if x.ID != key {
			out = append(out, x)
		}
	}
	a.st.Roots = out
	_ = a.st.save()
	a.st.mu.Unlock()
	a.libraryMu.Unlock()
	go a.rescan(context.Background())
	jsonOut(w, out)
}
func kind(n string) string {
	switch strings.ToLower(filepath.Ext(n)) {
	case ".jpg", ".jpeg", ".png", ".webp", ".bmp":
		return "image"
	case ".gif":
		return "gif"
	case ".mp4", ".mov", ".m4v", ".webm", ".mkv", ".avi":
		return "video"
	}
	return ""
}

type catalogItem struct {
	ID       string    `json:"id"`
	RootID   string    `json:"rootId"`
	Path     string    `json:"path"`
	Name     string    `json:"name"`
	Kind     string    `json:"kind"`
	Size     int64     `json:"size"`
	Modified time.Time `json:"modified"`
	Width    int       `json:"width,omitempty"`
	Height   int       `json:"height,omitempty"`
}

func (a *app) loadCatalog() {
	items, err := loadIndexedItems(a.db)
	if err != nil {
		a.log.Error("could not load media index", "error", err)
		return
	}
	if len(items) == 0 {
		items = a.importLegacyCatalog()
		if len(items) > 0 {
			if replaceIndexedItems(a.db, items) == nil {
				_ = os.Remove(a.catalogFile)
			}
		}
	}
	cleaned := a.withoutTrash(items, true)
	a.scanMu.Lock()
	a.items = cleaned
	a.publishSnapshotLocked()
	a.scanMu.Unlock()
}

func (a *app) importLegacyCatalog() []Item {
	data, err := os.ReadFile(a.catalogFile)
	if err != nil {
		return nil
	}
	var stored []catalogItem
	if json.Unmarshal(data, &stored) != nil {
		return nil
	}
	items := make([]Item, 0, len(stored))
	for _, item := range stored {
		items = append(items, Item{
			ID: item.ID, RootID: item.RootID, Path: item.Path, Name: item.Name,
			Kind: item.Kind, Size: item.Size, Modified: item.Modified,
			Width: item.Width, Height: item.Height,
		})
	}
	return items
}

func (a *app) rescan(ctx context.Context) {
	if !a.beginScan() {
		return
	}
	a.runScan(ctx)
}

func (a *app) beginScan() bool {
	a.scanMu.Lock()
	defer a.scanMu.Unlock()
	if a.scanning {
		return false
	}
	a.scanning = true
	a.scanDone = 0
	a.scanTotal = 0
	a.scanPhase = "discovering"
	a.scanErrors = nil
	return true
}

func (a *app) runScan(ctx context.Context) {
	a.libraryMu.Lock()
	locked := true
	defer func() {
		if locked {
			a.libraryMu.Unlock()
		}
	}()
	defer func() {
		a.scanMu.Lock()
		a.scanning = false
		a.scanPhase = "ready"
		a.scanMu.Unlock()
	}()
	a.st.mu.RLock()
	roots := append([]Root(nil), a.st.Roots...)
	a.st.mu.RUnlock()

	a.scanMu.Lock()
	existing := make(map[string]Item, len(a.items))
	for _, item := range a.items {
		existing[item.ID] = item
	}
	a.scanMu.Unlock()

	configuredRoots := make(map[string]bool, len(roots))
	for _, r := range roots {
		configuredRoots[r.ID] = true
	}

	successfulRoots := make(map[string]bool, len(roots))
	scannedItems := make([]Item, 0, len(existing))
	var scanDoneCount atomic.Int64

	workers := runtime.NumCPU() * 2
	if workers > 16 {
		workers = 16
	}
	if workers < 2 {
		workers = 2
	}

	for _, root := range roots {
		if ctx.Err() != nil {
			break
		}
		info, err := os.Stat(root.Path)
		if err != nil || !info.IsDir() {
			a.addScanError(fmt.Sprintf("%s: unavailable", root.Name))
			continue
		}

		var (
			rootFailed atomic.Bool
			itemsMu    sync.Mutex
			rootItems  []Item
			walkWg     sync.WaitGroup
			dirCh      = make(chan string, 1024)
		)

		enqueue := func(dir string) {
			walkWg.Add(1)
			select {
			case dirCh <- dir:
			default:
				go func(d string) {
					dirCh <- d
				}(dir)
			}
		}

		var workerWg sync.WaitGroup
		workerWg.Add(workers)
		for w := 0; w < workers; w++ {
			go func() {
				defer workerWg.Done()
				for dir := range dirCh {
					func() {
						defer walkWg.Done()
						if ctx.Err() != nil {
							rootFailed.Store(true)
							return
						}
						entries, err := os.ReadDir(dir)
						if err != nil {
							rootFailed.Store(true)
							a.addScanError(fmt.Sprintf("%s: %v", root.Name, err))
							return
						}
						var local []Item
						for _, d := range entries {
							if ctx.Err() != nil {
								rootFailed.Store(true)
								return
							}
							name := d.Name()
							fullPath := filepath.Join(dir, name)
							if d.IsDir() {
								if !isTrashPath(fullPath) {
									enqueue(fullPath)
								}
								continue
							}
							if d.Type()&os.ModeSymlink != 0 || isTrashPath(fullPath) {
								continue
							}
							k := kind(name)
							if k == "" {
								continue
							}
							finfo, err := d.Info()
							if err != nil || !finfo.Mode().IsRegular() {
								continue
							}
							rel, err := filepath.Rel(root.Path, fullPath)
							if err != nil {
								continue
							}
							done := int(scanDoneCount.Add(1))
							if done&63 == 0 {
								a.scanMu.Lock()
								a.scanDone = done
								a.scanMu.Unlock()
							}
							itemID := stableID(root.ID, rel)
							width, height := 0, 0
							if old, ok := existing[itemID]; ok && old.Size == finfo.Size() && old.Modified.Equal(finfo.ModTime()) && old.Width > 0 && old.Height > 0 {
								width, height = old.Width, old.Height
							} else {
								width, height = mediaDimensions(fullPath, k)
							}
							local = append(local, Item{
								ID: itemID, RootID: root.ID, Path: fullPath, Name: name,
								Kind: k, Size: finfo.Size(), Modified: finfo.ModTime(), Width: width, Height: height,
							})
						}
						if len(local) > 0 {
							itemsMu.Lock()
							rootItems = append(rootItems, local...)
							itemsMu.Unlock()
						}
					}()
				}
			}()
		}

		enqueue(root.Path)
		walkWg.Wait()
		close(dirCh)
		workerWg.Wait()

		if !rootFailed.Load() && ctx.Err() == nil {
			successfulRoots[root.ID] = true
			scannedItems = append(scannedItems, rootItems...)
		}
	}

	a.scanMu.Lock()
	a.scanPhase = "committing"
	a.scanDone = int(scanDoneCount.Load())
	a.scanMu.Unlock()

	// Compute delta against existing indexed items while preserving offline/failed roots.
	nextItems := make([]Item, 0, len(scannedItems)+len(existing))
	seenScanned := make(map[string]struct{}, len(scannedItems))
	var toUpsert []Item
	var toDelete []string

	for _, it := range scannedItems {
		seenScanned[it.ID] = struct{}{}
		nextItems = append(nextItems, it)
		old, ok := existing[it.ID]
		if !ok || old.RootID != it.RootID || old.Path != it.Path || old.Name != it.Name ||
			old.Kind != it.Kind || old.Size != it.Size || !old.Modified.Equal(it.Modified) ||
			old.Width != it.Width || old.Height != it.Height {
			toUpsert = append(toUpsert, it)
		}
	}

	if len(roots) == 0 {
		for itemID := range existing {
			toDelete = append(toDelete, itemID)
		}
	} else {
		for itemID, old := range existing {
			if _, ok := seenScanned[itemID]; ok {
				continue
			}
			if !configuredRoots[old.RootID] || successfulRoots[old.RootID] {
				toDelete = append(toDelete, itemID)
			} else {
				// Root was unavailable or failed during scan: preserve previous index entries.
				nextItems = append(nextItems, old)
			}
		}
	}

	if err := commitScanDelta(a.db, toUpsert, toDelete); err != nil {
		a.addScanError(err.Error())
		return
	}

	cleaned := a.withoutTrash(nextItems, false)
	a.scanMu.Lock()
	a.items = cleaned
	a.duplicateGroups = nil
	a.scanDone = len(cleaned)
	a.scanTotal = len(cleaned)
	a.publishSnapshotLocked()
	a.scanMu.Unlock()
	a.libraryMu.Unlock()
	locked = false
	a.refreshDuplicateGroups(ctx)
}

func mediaDimensions(path, mediaKind string) (int, int) {
	if mediaKind == "video" {
		ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cancel()
		return videoDimensions(ctx, path)
	}
	file, err := os.Open(path)
	if err != nil {
		return 0, 0
	}
	defer file.Close()
	config, _, err := image.DecodeConfig(file)
	if err != nil || config.Width <= 0 || config.Height <= 0 {
		return 0, 0
	}
	return config.Width, config.Height
}

func videoDimensions(ctx context.Context, path string) (int, int) {
	ffprobePath, err := findMediaTool("ffprobe")
	if err != nil {
		return 0, 0
	}
	out, err := exec.CommandContext(ctx, ffprobePath,
		"-v", "error", "-select_streams", "v:0",
		"-show_entries", "stream=width,height",
		"-of", "json", path).Output()
	if err != nil {
		return 0, 0
	}
	var result struct {
		Streams []struct {
			Width  int `json:"width"`
			Height int `json:"height"`
		} `json:"streams"`
	}
	if json.Unmarshal(out, &result) != nil || len(result.Streams) == 0 {
		return 0, 0
	}
	return result.Streams[0].Width, result.Streams[0].Height
}

func (a *app) addScanError(message string) {
	a.scanMu.Lock()
	defer a.scanMu.Unlock()
	if len(a.scanErrors) < 20 {
		a.scanErrors = append(a.scanErrors, message)
	}
}

func stableID(root, rel string) string {
	h := sha256.New()
	_, _ = io.WriteString(h, root)
	_, _ = h.Write([]byte{0})
	_, _ = io.WriteString(h, rel)
	var sum [sha256.Size]byte
	h.Sum(sum[:0])
	return base64.RawURLEncoding.EncodeToString(sum[:12])
}
func (a *app) index(w http.ResponseWriter, r *http.Request) {
	if !a.authed(w, r) {
		return
	}
	a.uploadRescanMu.Lock()
	scanPending := a.uploadRescanPending || a.uploadRescanRunning
	a.uploadRescanMu.Unlock()
	a.scanMu.Lock()
	percent := 100
	if a.scanTotal == 0 {
		if a.scanning {
			percent = 0
		}
	} else {
		percent = a.scanDone * 100 / a.scanTotal
	}
	payload := map[string]any{
		"scanning": a.scanning, "scanPending": scanPending, "phase": a.scanPhase, "done": a.scanDone, "total": a.scanTotal,
		"errors":       append([]string(nil), a.scanErrors...),
		"thumbnailing": a.thumbnailing, "thumbnailDone": a.thumbDone,
		"thumbnailTotal": a.thumbTotal, "thumbnailErrors": a.thumbErrors,
		"thumbnailErrorDetails": append([]string(nil), a.thumbErrorDetails...),
		"thumbnailCleaning":     a.thumbnailCleaning, "thumbnailCleanupDone": a.thumbCleanupDone,
		"thumbnailCleanupTotal": a.thumbCleanupTotal, "thumbnailCleanupRemoved": a.thumbCleanupRemoved,
		"thumbnailCleanupErrors":       a.thumbCleanupErrors,
		"thumbnailCleanupErrorDetails": append([]string(nil), a.thumbCleanupErrorDetails...),
		"percent":                      percent,
	}
	a.scanMu.Unlock()
	jsonOut(w, payload)
}
func (a *app) rescanAPI(w http.ResponseWriter, r *http.Request) {
	if !a.authed(w, r) {
		return
	}
	if r.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	if r.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	started := a.beginScan()
	if started {
		go a.runScan(context.Background())
	} else {
		// Run again after the active scan, so this request sees subsequent file changes.
		a.scheduleRescan()
	}
	jsonOut(w, map[string]bool{"ok": true, "started": started})
}
func (a *app) media(w http.ResponseWriter, r *http.Request) {
	if !a.authed(w, r) {
		return
	}
	q := r.URL.Query()
	filter := q.Get("filter")
	condition := q.Get("condition")
	// Keep requests from older cached clients compatible with the split filters.
	if filter == "duplicates" {
		filter = ""
		if !q.Has("condition") {
			condition = "duplicates"
		}
	}
	sortBy := q.Get("sort")
	subSort := q.Get("subsort")
	order := q.Get("order")
	seed := q.Get("seed")

	snap := a.snapshot()
	indices := snap.getSortedIndices(filter, condition, sortBy, order, subSort, seed)
	total := len(indices)

	if q.Get("snapshot") == "1" {
		// Refresh clients can replace the complete list from one consistent snapshot.
		page := make([]Item, total)
		for i, idx := range indices {
			page[i] = snap.Items[idx]
		}
		jsonOut(w, map[string]any{"items": page, "total": total, "nextOffset": -1})
		return
	}
	offset, _ := strconv.Atoi(q.Get("offset"))
	limit, _ := strconv.Atoi(q.Get("limit"))
	if offset < 0 {
		offset = 0
	}
	if limit <= 0 || limit > 500 {
		limit = 200
	}
	if offset > total {
		offset = total
	}
	end := offset + limit
	if end > total {
		end = total
	}
	next := -1
	if end < total {
		next = end
	}
	page := make([]Item, end-offset)
	for i, idx := range indices[offset:end] {
		page[i] = snap.Items[idx]
	}
	jsonOut(w, map[string]any{"items": page, "total": total, "nextOffset": next})
}

func sortItems(items []Item, sortBy, order, seed, subSort string) {
	n := len(items)
	if n <= 1 {
		return
	}
	if sortBy == "random" {
		type randEntry struct {
			hash uint64
			item Item
		}
		entries := make([]randEntry, n)
		for i := range items {
			entries[i] = randEntry{hash: deterministicHash64(seed, items[i].ID), item: items[i]}
		}
		sort.SliceStable(entries, func(i, j int) bool {
			if entries[i].hash != entries[j].hash {
				return entries[i].hash < entries[j].hash
			}
			return entries[i].item.ID < entries[j].item.ID
		})
		for i := range entries {
			items[i] = entries[i].item
		}
		return
	}
	ascending := order == "asc"
	dateSubSort := subSort == "same-day-name" && (sortBy == "captured" || sortBy == "created" || sortBy == "modified")
	if dateSubSort || sortBy == "name" {
		type keyEntry struct {
			day       int
			nameLower string
			item      Item
		}
		entries := make([]keyEntry, n)
		for i := range items {
			e := keyEntry{nameLower: strings.ToLower(items[i].Name), item: items[i]}
			if dateSubSort {
				e.day = calendarDayKey(items[i].Modified)
			}
			entries[i] = e
		}
		sort.SliceStable(entries, func(i, j int) bool {
			if dateSubSort {
				if entries[i].day != entries[j].day {
					if ascending {
						return entries[i].day < entries[j].day
					}
					return entries[i].day > entries[j].day
				}
				if entries[i].nameLower != entries[j].nameLower {
					return entries[i].nameLower < entries[j].nameLower
				}
				return entries[i].item.ID < entries[j].item.ID
			}
			var cmp int
			if entries[i].nameLower < entries[j].nameLower {
				cmp = -1
			} else if entries[i].nameLower > entries[j].nameLower {
				cmp = 1
			}
			if ascending {
				return cmp < 0
			}
			return cmp > 0
		})
		for i := range entries {
			items[i] = entries[i].item
		}
		return
	}
	sort.SliceStable(items, func(i, j int) bool {
		var cmp int
		if items[i].Modified.Before(items[j].Modified) {
			cmp = -1
		} else if items[i].Modified.After(items[j].Modified) {
			cmp = 1
		} else {
			cmp = strings.Compare(items[i].ID, items[j].ID)
		}
		if ascending {
			return cmp < 0
		}
		return cmp > 0
	})
}

func calendarDayKey(value time.Time) int {
	year, month, day := value.Date()
	return year*10000 + int(month)*100 + day
}

func (a *app) mediaByID(w http.ResponseWriter, r *http.Request) {
	if !a.authed(w, r) {
		return
	}
	parts := strings.Split(strings.TrimPrefix(r.URL.Path, "/api/media/"), "/")
	if len(parts) == 0 {
		return
	}
	snap := a.snapshot()
	idx, ok := snap.ByID[parts[0]]
	if !ok {
		http.NotFound(w, r)
		return
	}
	it := snap.Items[idx]
	if isTrashPath(it.Path) {
		http.NotFound(w, r)
		return
	}
	if len(parts) == 2 && parts[1] == "trash" {
		a.trashMedia(w, r, it.ID)
		return
	}
	if len(parts) == 2 && parts[1] == "thumbnail" {
		a.thumbnail(w, r, it, snap.ThumbKey[idx])
		return
	}
	if len(parts) == 2 && parts[1] == "neighbors" {
		a.neighbors(w, r, it.ID)
		return
	}
	if len(parts) == 2 && parts[1] == "content" {
		f, e := os.Open(it.Path)
		if e != nil {
			http.NotFound(w, r)
			return
		}
		defer f.Close()
		info, e := f.Stat()
		if e != nil {
			http.NotFound(w, r)
			return
		}
		typ := mime.TypeByExtension(filepath.Ext(it.Path))
		if typ == "" {
			typ = "application/octet-stream"
		}
		w.Header().Set("Content-Type", typ)
		if r.URL.Query().Get("v") != "" {
			w.Header().Set("Cache-Control", "private, max-age=31536000, immutable")
		} else {
			w.Header().Set("Cache-Control", "private, no-cache")
		}
		w.Header().Set("ETag", `"`+snap.ThumbKey[idx]+`"`)
		if r.URL.Query().Get("download") == "1" {
			w.Header().Set("Content-Disposition", mime.FormatMediaType("attachment", map[string]string{"filename": it.Name}))
		}
		http.ServeContent(w, r, it.Name, info.ModTime(), f)
		return
	}
	if len(parts) == 1 {
		if _, err := os.Stat(it.Path); errors.Is(err, os.ErrNotExist) {
			http.NotFound(w, r)
			return
		}
		jsonOut(w, &it)
		return
	}
	http.NotFound(w, r)
}

func (a *app) thumbnail(w http.ResponseWriter, r *http.Request, it Item, precomputedKey string) {
	key := precomputedKey
	if key == "" {
		key = thumbnailKey(it)
	}
	etag := `"` + key + `"`
	w.Header().Set("ETag", etag)
	if r.URL.Query().Get("v") != "" {
		w.Header().Set("Cache-Control", "private, max-age=31536000, immutable")
	} else {
		w.Header().Set("Cache-Control", "private, max-age=86400")
	}
	if r.Header.Get("If-None-Match") == etag {
		w.WriteHeader(http.StatusNotModified)
		return
	}

	cache := a.getThumbCache()
	if data, ok := cache.Get(key); ok {
		w.Header().Set("Content-Type", "image/jpeg")
		w.Header().Set("Content-Length", strconv.Itoa(len(data)))
		_, _ = w.Write(data)
		return
	}

	path := filepath.Join(a.cacheDir, key)
	if data, err := os.ReadFile(path); err == nil {
		cache.Put(key, data)
		w.Header().Set("Content-Type", "image/jpeg")
		w.Header().Set("Content-Length", strconv.Itoa(len(data)))
		_, _ = w.Write(data)
		return
	}

	// Singleflight generation per thumbnail key; no global lock.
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
		a.log.Warn("thumbnail generation failed", "path", it.Path, "error", makeErr)
	}

	data, err := os.ReadFile(path)
	if err != nil {
		http.NotFound(w, r)
		return
	}
	cache.Put(key, data)
	w.Header().Set("Content-Type", "image/jpeg")
	w.Header().Set("Content-Length", strconv.Itoa(len(data)))
	_, _ = w.Write(data)
}

func thumbnailKey(it Item) string {
	var buf [96]byte
	b := buf[:0]
	b = append(b, it.ID...)
	b = append(b, '-')
	b = strconv.AppendInt(b, it.Size, 10)
	b = append(b, '-')
	b = strconv.AppendInt(b, it.Modified.UnixNano(), 10)
	b = append(b, ".jpg"...)
	return string(b)
}

func (a *app) thumbnailPath(it Item) (string, string) {
	key := thumbnailKey(it)
	return key, filepath.Join(a.cacheDir, key)
}

func (a *app) generateThumbnailsAPI(w http.ResponseWriter, r *http.Request) {
	a.startThumbnailGeneration(w, r, false)
}

func (a *app) regenerateThumbnailsAPI(w http.ResponseWriter, r *http.Request) {
	a.startThumbnailGeneration(w, r, true)
}

func (a *app) startThumbnailGeneration(w http.ResponseWriter, r *http.Request, regenerate bool) {
	if !a.authed(w, r) {
		return
	}
	if r.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	if r.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	a.scanMu.Lock()
	if a.thumbnailCleaning {
		a.scanMu.Unlock()
		http.Error(w, "thumbnail cleanup is running", http.StatusConflict)
		return
	}
	if a.thumbnailing {
		a.scanMu.Unlock()
		jsonOut(w, map[string]bool{"ok": true, "alreadyRunning": true})
		return
	}
	a.thumbnailing = true
	a.thumbDone = 0
	a.thumbTotal = 0
	a.thumbErrors = 0
	a.thumbErrorDetails = nil
	a.scanMu.Unlock()
	go a.generateThumbnails(regenerate)
	jsonOut(w, map[string]bool{"ok": true})
}

func (a *app) cleanupThumbnailsAPI(w http.ResponseWriter, r *http.Request) {
	if !a.authed(w, r) {
		return
	}
	if r.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	if r.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	a.scanMu.Lock()
	if a.thumbnailing {
		a.scanMu.Unlock()
		http.Error(w, "thumbnail generation is running", http.StatusConflict)
		return
	}
	if a.thumbnailCleaning {
		a.scanMu.Unlock()
		jsonOut(w, map[string]bool{"ok": true, "alreadyRunning": true})
		return
	}
	a.thumbnailCleaning = true
	a.thumbCleanupDone = 0
	a.thumbCleanupTotal = 0
	a.thumbCleanupRemoved = 0
	a.thumbCleanupErrors = 0
	a.thumbCleanupErrorDetails = nil
	a.scanMu.Unlock()
	go a.cleanupThumbnails()
	jsonOut(w, map[string]bool{"ok": true})
}

func (a *app) cleanupThumbnails() {
	snap := a.snapshot()
	valid := make(map[string]struct{}, len(snap.ThumbKey))
	for _, key := range snap.ThumbKey {
		valid[key] = struct{}{}
	}
	entries, err := os.ReadDir(a.cacheDir)
	if err != nil {
		a.scanMu.Lock()
		a.thumbCleanupErrors = 1
		a.thumbCleanupErrorDetails = []string{err.Error()}
		a.thumbnailCleaning = false
		a.scanMu.Unlock()
		return
	}
	candidates := make([]os.DirEntry, 0, len(entries))
	for _, entry := range entries {
		if !entry.IsDir() && strings.EqualFold(filepath.Ext(entry.Name()), ".jpg") {
			candidates = append(candidates, entry)
		}
	}
	a.scanMu.Lock()
	a.thumbCleanupTotal = len(candidates)
	a.scanMu.Unlock()

	cache := a.getThumbCache()
	for _, entry := range candidates {
		name := entry.Name()
		_, keep := valid[name]
		var removeErr error
		if !keep {
			removeErr = os.Remove(filepath.Join(a.cacheDir, name))
			cache.Delete(name)
		}
		a.scanMu.Lock()
		a.thumbCleanupDone++
		if !keep && removeErr == nil {
			a.thumbCleanupRemoved++
		}
		if removeErr != nil && !errors.Is(removeErr, os.ErrNotExist) {
			a.thumbCleanupErrors++
			if len(a.thumbCleanupErrorDetails) < 5 {
				a.thumbCleanupErrorDetails = append(a.thumbCleanupErrorDetails, fmt.Sprintf("%s: %v", name, removeErr))
			}
		}
		a.scanMu.Unlock()
	}
	a.scanMu.Lock()
	a.thumbnailCleaning = false
	a.scanMu.Unlock()
}

func (a *app) generateMissingThumbnails() {
	a.generateThumbnails(false)
}

func (a *app) regenerateThumbnails() {
	a.generateThumbnails(true)
}

func (a *app) generateThumbnails(regenerate bool) {
	snap := a.snapshot()
	items := snap.Items
	a.scanMu.Lock()
	a.thumbDone = 0
	a.thumbErrors = 0
	a.thumbErrorDetails = nil
	a.scanMu.Unlock()

	ffmpegPath, ffmpegErr := findMediaTool("ffmpeg")
	targets := items
	if !regenerate {
		existing := make(map[string]struct{})
		if entries, err := os.ReadDir(a.cacheDir); err == nil {
			existing = make(map[string]struct{}, len(entries))
			for _, e := range entries {
				if !e.IsDir() {
					existing[e.Name()] = struct{}{}
				}
			}
		}
		targets = make([]Item, 0, len(items))
		for i, item := range items {
			key := snap.ThumbKey[i]
			if _, ok := existing[key]; !ok {
				targets = append(targets, item)
			}
		}
	}
	a.scanMu.Lock()
	a.thumbTotal = len(targets)
	a.scanMu.Unlock()

	if len(targets) > 0 {
		workers := runtime.NumCPU()
		if workers < 1 {
			workers = 1
		}
		if workers > len(targets) {
			workers = len(targets)
		}
		ch := make(chan Item, len(targets))
		for _, item := range targets {
			ch <- item
		}
		close(ch)

		cache := a.getThumbCache()
		var wg sync.WaitGroup
		wg.Add(workers)
		for w := 0; w < workers; w++ {
			go func() {
				defer wg.Done()
				for item := range ch {
					key, target := a.thumbnailPath(item)
					var err error
					if regenerate {
						err = a.generateThumbnailFile(item, target, true, ffmpegPath, ffmpegErr)
						if err == nil {
							cache.Delete(key)
						}
					} else {
						err = a.thumbFlight.Do(key, func() error {
							if _, statErr := os.Stat(target); statErr == nil {
								return nil
							}
							return a.generateThumbnailFile(item, target, false, ffmpegPath, ffmpegErr)
						})
					}
					a.scanMu.Lock()
					a.thumbDone++
					if err != nil {
						a.thumbErrors++
						if len(a.thumbErrorDetails) < 5 {
							a.thumbErrorDetails = append(a.thumbErrorDetails, fmt.Sprintf("%s: %v", item.Name, err))
						}
						a.log.Warn("bulk thumbnail generation failed", "path", item.Path, "error", err)
					}
					a.scanMu.Unlock()
				}
			}()
		}
		wg.Wait()
	}

	a.scanMu.Lock()
	a.thumbnailing = false
	a.scanMu.Unlock()
}

func (a *app) generateThumbnailFile(item Item, target string, replace bool, ffmpegPath string, ffmpegErr error) error {
	output := target
	if replace {
		temp, err := os.CreateTemp(a.cacheDir, ".thumbnail-*.jpg")
		if err != nil {
			return err
		}
		output = temp.Name()
		if err := temp.Close(); err != nil {
			_ = os.Remove(output)
			return err
		}
		defer os.Remove(output)
	}
	var err error
	if item.Kind == "video" {
		if ffmpegErr != nil {
			return ffmpegErr
		}
		ctx, cancel := context.WithTimeout(context.Background(), 45*time.Second)
		err = makeVideoThumbnailWithTool(ctx, ffmpegPath, item.Path, output)
		cancel()
	} else {
		err = makeImageThumbnail(item.Path, output)
	}
	if err != nil || !replace {
		return err
	}
	if err := os.Remove(target); err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	return os.Rename(output, target)
}

// boxDownscale performs fast integer-factor box averaging to bring large images
// close to the target thumbnail dimensions before final bilinear resampling.
func boxDownscale(src image.Image, factor int) *image.RGBA {
	b := src.Bounds()
	w, h := b.Dx(), b.Dy()
	nw, nh := w/factor, h/factor
	if nw < 1 {
		nw = 1
	}
	if nh < 1 {
		nh = 1
	}
	dst := image.NewRGBA(image.Rect(0, 0, nw, nh))
	area := uint32(factor * factor)

	switch img := src.(type) {
	case *image.RGBA:
		for y := 0; y < nh; y++ {
			sy0 := b.Min.Y + y*factor
			dstRow := y * dst.Stride
			for x := 0; x < nw; x++ {
				sx0 := b.Min.X + x*factor
				var sr, sg, sb, sa uint32
				for dy := 0; dy < factor; dy++ {
					off := img.PixOffset(sx0, sy0+dy)
					for dx := 0; dx < factor; dx++ {
						sr += uint32(img.Pix[off])
						sg += uint32(img.Pix[off+1])
						sb += uint32(img.Pix[off+2])
						sa += uint32(img.Pix[off+3])
						off += 4
					}
				}
				dOff := dstRow + x*4
				dst.Pix[dOff] = uint8(sr / area)
				dst.Pix[dOff+1] = uint8(sg / area)
				dst.Pix[dOff+2] = uint8(sb / area)
				dst.Pix[dOff+3] = uint8(sa / area)
			}
		}
	case *image.YCbCr:
		for y := 0; y < nh; y++ {
			sy0 := b.Min.Y + y*factor
			dstRow := y * dst.Stride
			for x := 0; x < nw; x++ {
				sx0 := b.Min.X + x*factor
				var sr, sg, sb uint32
				for dy := 0; dy < factor; dy++ {
					sy := sy0 + dy
					for dx := 0; dx < factor; dx++ {
						sx := sx0 + dx
						yi := img.YOffset(sx, sy)
						ci := img.COffset(sx, sy)
						r, g, bl := color.YCbCrToRGB(img.Y[yi], img.Cb[ci], img.Cr[ci])
						sr += uint32(r)
						sg += uint32(g)
						sb += uint32(bl)
					}
				}
				dOff := dstRow + x*4
				dst.Pix[dOff] = uint8(sr / area)
				dst.Pix[dOff+1] = uint8(sg / area)
				dst.Pix[dOff+2] = uint8(sb / area)
				dst.Pix[dOff+3] = 255
			}
		}
	default:
		for y := 0; y < nh; y++ {
			sy0 := b.Min.Y + y*factor
			dstRow := y * dst.Stride
			for x := 0; x < nw; x++ {
				sx0 := b.Min.X + x*factor
				var sr, sg, sb, sa uint32
				for dy := 0; dy < factor; dy++ {
					for dx := 0; dx < factor; dx++ {
						r, g, bl, al := src.At(sx0+dx, sy0+dy).RGBA()
						sr += r >> 8
						sg += g >> 8
						sb += bl >> 8
						sa += al >> 8
					}
				}
				dOff := dstRow + x*4
				dst.Pix[dOff] = uint8(sr / area)
				dst.Pix[dOff+1] = uint8(sg / area)
				dst.Pix[dOff+2] = uint8(sb / area)
				dst.Pix[dOff+3] = uint8(sa / area)
			}
		}
	}
	return dst
}

func makeImageThumbnail(source, target string) error {
	f, err := os.Open(source)
	if err != nil {
		return err
	}
	img, _, err := image.Decode(f)
	f.Close()
	if err != nil {
		return err
	}
	b := img.Bounds()
	w, h := b.Dx(), b.Dy()
	if w <= 0 || h <= 0 {
		return errors.New("invalid image dimensions")
	}
	const maxDim = 480
	tw, th := w, h
	if tw > maxDim || th > maxDim {
		if tw >= th {
			th = th * maxDim / tw
			tw = maxDim
		} else {
			tw = tw * maxDim / th
			th = maxDim
		}
	}
	if tw < 1 {
		tw = 1
	}
	if th < 1 {
		th = 1
	}

	// Stage 1: integer box downsampling when scale factor >= 2.
	srcImg := img
	srcBounds := b
	if w >= tw*2 && h >= th*2 {
		factor := w / tw
		if hf := h / th; hf < factor {
			factor = hf
		}
		if factor >= 2 {
			// Pick largest power-of-two factor (2, 4, 8) <= factor to keep sharp detail for BiLinear.
			step := 2
			if factor >= 8 {
				step = 8
			} else if factor >= 4 {
				step = 4
			}
			down := boxDownscale(img, step)
			srcImg = down
			srcBounds = down.Bounds()
		}
	}

	// Stage 2: BiLinear resize into pooled RGBA buffer.
	poolImg := thumbRGBAPool.Get().(*image.RGBA)
	defer thumbRGBAPool.Put(poolImg)
	dst := poolImg.SubImage(image.Rect(0, 0, tw, th)).(*image.RGBA)
	xdraw.BiLinear.Scale(dst, dst.Bounds(), srcImg, srcBounds, xdraw.Src, nil)

	tmp := target + ".tmp." + id()
	out, err := os.Create(tmp)
	if err != nil {
		return err
	}
	bw := bufio.NewWriterSize(out, 64*1024)
	err = jpeg.Encode(bw, dst, &jpeg.Options{Quality: 76})
	flushErr := bw.Flush()
	closeErr := out.Close()
	if err != nil {
		_ = os.Remove(tmp)
		return err
	}
	if flushErr != nil {
		_ = os.Remove(tmp)
		return flushErr
	}
	if closeErr != nil {
		_ = os.Remove(tmp)
		return closeErr
	}
	return os.Rename(tmp, target)
}

func makeVideoThumbnail(ctx context.Context, source, target string) error {
	ffmpegPath, err := findMediaTool("ffmpeg")
	if err != nil {
		return err
	}
	return makeVideoThumbnailWithTool(ctx, ffmpegPath, source, target)
}

func makeVideoThumbnailWithTool(ctx context.Context, ffmpegPath, source, target string) error {
	tmp := target + ".tmp." + id() + ".jpg"
	defer os.Remove(tmp)
	cmd := exec.CommandContext(ctx, ffmpegPath,
		"-nostdin", "-hide_banner", "-loglevel", "error",
		"-noaccurate_seek", "-ss", "1", "-i", source,
		"-threads", "1", "-frames:v", "1",
		"-vf", "scale=480:480:force_original_aspect_ratio=decrease",
		"-q:v", "4", "-y", tmp)
	output, err := cmd.CombinedOutput()
	if err != nil {
		detail := strings.TrimSpace(string(output))
		if detail != "" {
			return fmt.Errorf("ffmpeg failed: %w: %s", err, detail)
		}
		return fmt.Errorf("ffmpeg failed: %w", err)
	}
	return os.Rename(tmp, target)
}

func findMediaTool(name string) (string, error) {
	envName := "NAS_PHOTO_" + strings.ToUpper(name)
	envVal := strings.TrimSpace(os.Getenv(envName))
	cacheKey := name + "\x00" + envVal + "\x00" + os.Getenv("PATH")
	if cached, ok := mediaToolCache.Load(cacheKey); ok {
		e := cached.(mediaToolCacheEntry)
		return e.path, e.err
	}
	path, err := resolveMediaTool(name, envName, envVal)
	mediaToolCache.Store(cacheKey, mediaToolCacheEntry{path: path, err: err})
	return path, err
}

func resolveMediaTool(name, envName, configured string) (string, error) {
	executable := name
	if runtime.GOOS == "windows" {
		executable += ".exe"
	}
	if configured != "" {
		if info, err := os.Stat(configured); err == nil && !info.IsDir() {
			return configured, nil
		}
		return "", fmt.Errorf("%s points to an unavailable file: %s", envName, configured)
	}
	if appPath, err := os.Executable(); err == nil {
		candidate := filepath.Join(filepath.Dir(appPath), executable)
		if info, statErr := os.Stat(candidate); statErr == nil && !info.IsDir() {
			return candidate, nil
		}
	}
	if path, err := exec.LookPath(executable); err == nil {
		return path, nil
	}
	if runtime.GOOS == "windows" {
		if localAppData := os.Getenv("LOCALAPPDATA"); localAppData != "" {
			candidates := []string{filepath.Join(localAppData, "Microsoft", "WinGet", "Links", executable)}
			matches, _ := filepath.Glob(filepath.Join(localAppData, "Microsoft", "WinGet", "Packages", "Gyan.FFmpeg_*", "ffmpeg-*", "bin", executable))
			candidates = append(candidates, matches...)
			for _, candidate := range candidates {
				if info, err := os.Stat(candidate); err == nil && !info.IsDir() {
					return candidate, nil
				}
			}
		}
	}
	return "", fmt.Errorf("%s was not found; install FFmpeg, place %s next to NAS-PHOTO, or set %s", executable, executable, envName)
}
func (a *app) neighbors(w http.ResponseWriter, r *http.Request, current string) {
	q := r.URL.Query()
	snap := a.snapshot()
	indices := snap.getSortedIndices("", "", q.Get("sort"), q.Get("order"), q.Get("subsort"), q.Get("seed"))
	for i, idx := range indices {
		if snap.Items[idx].ID == current {
			v := map[string]any{}
			if i > 0 {
				v["previous"] = snap.Items[indices[i-1]]
			}
			if i+1 < len(indices) {
				v["next"] = snap.Items[indices[i+1]]
			}
			jsonOut(w, v)
			return
		}
	}
	http.NotFound(w, r)
}
func (a *app) settings(w http.ResponseWriter, r *http.Request) {
	if !a.authed(w, r) {
		return
	}
	a.st.mu.RLock()
	shortcuts := make(map[string]string, len(a.st.Shortcuts))
	for k, v := range a.st.Shortcuts {
		shortcuts[k] = v
	}
	roots := append([]Root{}, a.st.Roots...)
	a.st.mu.RUnlock()
	jsonOut(w, map[string]any{"shortcuts": shortcuts, "roots": roots})
}

func (a *app) settingsRoots(w http.ResponseWriter, r *http.Request) {
	if !a.authed(w, r) {
		return
	}
	if r.Method != http.MethodPatch {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	var payload struct {
		Paths []string `json:"paths"`
	}
	if body(r, &payload) != nil {
		http.Error(w, "入力を読み取れませんでした。", http.StatusBadRequest)
		return
	}
	a.libraryMu.Lock()
	a.st.mu.RLock()
	existing := append([]Root(nil), a.st.Roots...)
	a.st.mu.RUnlock()
	roots, err := a.validRootsPreserving(payload.Paths, existing)
	if err != nil {
		a.libraryMu.Unlock()
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}
	a.st.mu.Lock()
	a.st.Roots = roots
	err = a.st.save()
	if err != nil {
		a.st.Roots = existing
	}
	a.st.mu.Unlock()
	a.libraryMu.Unlock()
	if err != nil {
		http.Error(w, "設定を保存できませんでした。", http.StatusInternalServerError)
		return
	}
	go a.rescan(context.Background())
	jsonOut(w, roots)
}

func (a *app) shortcuts(w http.ResponseWriter, r *http.Request) {
	if !a.authed(w, r) {
		return
	}
	if r.Method != http.MethodPatch {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	var values map[string]string
	if body(r, &values) != nil {
		http.Error(w, "入力を読み取れませんでした。", 400)
		return
	}
	required := []string{"prev1", "next1", "prev2", "next2", "loop", "mute", "splitToggle"}
	seen := map[string]bool{}
	for _, name := range required {
		code := values[name]
		if code == "" {
			http.Error(w, "すべてのショートカットを設定してください。", 400)
			return
		}
		if seen[code] {
			http.Error(w, "同じキーを複数の操作へ設定できません。", 400)
			return
		}
		seen[code] = true
	}
	a.st.mu.Lock()
	a.st.Shortcuts = values
	err := a.st.save()
	a.st.mu.Unlock()
	if err != nil {
		http.Error(w, "設定を保存できませんでした。", 500)
		return
	}
	jsonOut(w, values)
}
func (a *app) reset(w http.ResponseWriter, r *http.Request) {
	if !a.authed(w, r) {
		return
	}
	if r.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	ip := clientIP(r)
	now := time.Now()
	if allowed, retryAfter := a.authLimit.check(ip, now); !allowed {
		writeRateLimited(w, retryAfter)
		return
	}
	var x struct{ Password string }
	if body(r, &x) != nil {
		http.Error(w, "bad request", 400)
		return
	}
	a.st.mu.RLock()
	encoded := a.st.Password
	a.st.mu.RUnlock()
	if !verifyWithLimit(encoded, x.Password) {
		a.authLimit.recordFailure(ip, now)
		time.Sleep(300 * time.Millisecond)
		http.Error(w, "invalid password", 401)
		return
	}
	a.authLimit.reset(ip)
	a.libraryMu.Lock()
	defer a.libraryMu.Unlock()
	a.st.mu.Lock()
	a.st.Settings = Settings{Shortcuts: defaults()}
	_ = a.st.save()
	a.st.mu.Unlock()
	a.scanMu.Lock()
	a.items = nil
	a.duplicateGroups = nil
	a.scanErrors = nil
	a.publishSnapshotLocked()
	a.scanMu.Unlock()
	a.getThumbCache().Clear()
	_ = replaceIndexedItems(a.db, nil)
	_ = clearStagedScans(a.db)
	_, _ = a.db.Exec(`DELETE FROM content_hashes`)
	_ = os.Remove(a.catalogFile)
	if entries, err := os.ReadDir(a.cacheDir); err == nil {
		for _, entry := range entries {
			if !entry.IsDir() {
				_ = os.Remove(filepath.Join(a.cacheDir, entry.Name()))
			}
		}
	}
	a.sessionMu.Lock()
	a.sessions = map[string]time.Time{}
	a.sessionMu.Unlock()
	http.SetCookie(w, &http.Cookie{Name: "nas_photo_session", Value: "", Path: "/", MaxAge: -1})
	jsonOut(w, map[string]bool{"ok": true})
}

var _ = io.EOF
