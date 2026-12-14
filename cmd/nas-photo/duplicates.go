package main

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"sync"
	"sync/atomic"
)

const (
	copyBufferSize       = 512 * 1024
	partialHashChunkSize = 16 * 1024
)

var copyBufPool = sync.Pool{
	New: func() any {
		b := make([]byte, copyBufferSize)
		return &b
	},
}

var partialBufPool = sync.Pool{
	New: func() any {
		b := make([]byte, partialHashChunkSize*3)
		return &b
	},
}

func contentDigest(path string, size, modifiedNS int64) (string, error) {
	f, err := os.Open(path)
	if err != nil {
		return "", err
	}
	defer f.Close()
	before, err := f.Stat()
	if err != nil {
		return "", err
	}
	if !before.Mode().IsRegular() || before.Size() != size || before.ModTime().UnixNano() != modifiedNS {
		return "", errors.New("file changed before hashing")
	}
	h := sha256.New()
	bufPtr := copyBufPool.Get().(*[]byte)
	n, err := io.CopyBuffer(h, f, *bufPtr)
	copyBufPool.Put(bufPtr)
	if err != nil {
		return "", err
	}
	after, err := f.Stat()
	if err != nil {
		return "", err
	}
	if n != size || after.Size() != size || !after.ModTime().Equal(before.ModTime()) {
		return "", errors.New("file changed while hashing")
	}
	return hex.EncodeToString(h.Sum(nil)), nil
}

// partialContentDigest hashes up to 48KB (first 16KB + middle 16KB + last 16KB)
// to quickly eliminate non-matching same-size files before full hashing.
func partialContentDigest(path string, size int64) ([sha256.Size]byte, error) {
	var zero [sha256.Size]byte
	f, err := os.Open(path)
	if err != nil {
		return zero, err
	}
	defer f.Close()
	bufPtr := partialBufPool.Get().(*[]byte)
	defer partialBufPool.Put(bufPtr)
	buf := *bufPtr

	if size <= partialHashChunkSize*3 {
		slice := buf[:size]
		if _, err := io.ReadFull(f, slice); err != nil {
			return zero, err
		}
		return sha256.Sum256(slice), nil
	}

	if _, err := f.ReadAt(buf[:partialHashChunkSize], 0); err != nil {
		return zero, err
	}
	midOffset := (size - partialHashChunkSize) / 2
	if _, err := f.ReadAt(buf[partialHashChunkSize:partialHashChunkSize*2], midOffset); err != nil {
		return zero, err
	}
	if _, err := f.ReadAt(buf[partialHashChunkSize*2:partialHashChunkSize*3], size-partialHashChunkSize); err != nil {
		return zero, err
	}
	return sha256.Sum256(buf[:partialHashChunkSize*3]), nil
}

func (a *app) itemDigest(item Item) (string, error) {
	if a.db != nil && item.ID != "" {
		var digest string
		err := a.db.QueryRow(`SELECT digest FROM content_hashes WHERE id=? AND size=? AND modified_ns=?`,
			item.ID, item.Size, item.Modified.UnixNano()).Scan(&digest)
		if err == nil {
			return digest, nil
		}
		if !errors.Is(err, sql.ErrNoRows) {
			return "", err
		}
	}
	digest, err := contentDigest(item.Path, item.Size, item.Modified.UnixNano())
	if err == nil && a.db != nil && item.ID != "" {
		_, err = a.db.Exec(`INSERT OR REPLACE INTO content_hashes(id,size,modified_ns,digest)
SELECT ?,?,?,? WHERE EXISTS (SELECT 1 FROM media_items WHERE id=? AND size=? AND modified_ns=?)`,
			item.ID, item.Size, item.Modified.UnixNano(), digest, item.ID, item.Size, item.Modified.UnixNano())
	}
	return digest, err
}

func duplicateCounts(items []Item, groups map[string]string) map[string]int {
	counts := map[string]int{}
	for _, item := range items {
		if group := groups[item.ID]; group != "" && !isTrashPath(item.Path) {
			counts[group]++
		}
	}
	return counts
}

func groupDuplicateItems(items []Item, groups map[string]string) []Item {
	order := []string{}
	byGroup := map[string][]Item{}
	for _, item := range items {
		group := groups[item.ID]
		if _, ok := byGroup[group]; !ok {
			order = append(order, group)
		}
		byGroup[group] = append(byGroup[group], item)
	}
	out := make([]Item, 0, len(items))
	for _, group := range order {
		out = append(out, byGroup[group]...)
	}
	return out
}

func (a *app) refreshDuplicateGroups(ctx context.Context) {
	snap := a.snapshot()
	items := snap.Items
	a.scanMu.Lock()
	a.scanPhase = "duplicates"
	a.scanDone = 0
	a.scanTotal = 0
	a.scanMu.Unlock()

	bySize := make(map[int64][]int)
	for i := range items {
		if !isTrashPath(items[i].Path) {
			bySize[items[i].Size] = append(bySize[items[i].Size], i)
		}
	}
	sizeGroups := make([][]int, 0)
	total := 0
	for _, indices := range bySize {
		if len(indices) > 1 {
			sizeGroups = append(sizeGroups, indices)
			total += len(indices)
		}
	}
	a.scanMu.Lock()
	a.scanTotal = total
	a.scanMu.Unlock()

	if len(sizeGroups) == 0 {
		a.scanMu.Lock()
		a.duplicateGroups = map[string]string{}
		a.publishSnapshotLocked()
		a.scanMu.Unlock()
		return
	}

	cachedHashes, err := loadAllContentHashes(a.db)
	if err != nil {
		cachedHashes = map[string]contentHashRecord{}
	}

	workers := runtime.NumCPU()
	if workers > 8 {
		workers = 8
	}
	if workers < 1 {
		workers = 1
	}

	var (
		groupsMu   sync.Mutex
		groups     = map[string]string{}
		newHashes  []contentHashRecord
		doneCount  atomic.Int64
		groupTasks = make(chan []int, len(sizeGroups))
	)
	for _, g := range sizeGroups {
		groupTasks <- g
	}
	close(groupTasks)

	var wg sync.WaitGroup
	numWorkers := workers
	if numWorkers > len(sizeGroups) {
		numWorkers = len(sizeGroups)
	}
	wg.Add(numWorkers)
	for w := 0; w < numWorkers; w++ {
		go func() {
			defer wg.Done()
			var localNew []contentHashRecord
			localGroups := make(map[string]string)
			for indices := range groupTasks {
				if ctx.Err() != nil {
					return
				}
				// Check whether all items in this size group already have valid cached digests.
				allCached := true
				for _, idx := range indices {
					it := items[idx]
					rec, ok := cachedHashes[it.ID]
					if !ok || rec.Size != it.Size || rec.ModifiedNS != it.Modified.UnixNano() {
						allCached = false
						break
					}
				}

				candidates := indices
				if !allCached {
					// Stage 2: fast partial pre-hash (first 16KB + middle 16KB + last 16KB)
					byPartial := make(map[[sha256.Size]byte][]int, len(indices))
					partialFailed := make([]int, 0)
					for _, idx := range indices {
						if ctx.Err() != nil {
							return
						}
						it := items[idx]
						ph, phErr := partialContentDigest(it.Path, it.Size)
						if phErr != nil {
							partialFailed = append(partialFailed, idx)
							continue
						}
						byPartial[ph] = append(byPartial[ph], idx)
					}
					filtered := make([]int, 0, len(indices))
					skipped := 0
					for _, sub := range byPartial {
						if len(sub) >= 2 {
							filtered = append(filtered, sub...)
						} else {
							skipped += len(sub)
						}
					}
					filtered = append(filtered, partialFailed...)
					if skipped > 0 {
						done := int(doneCount.Add(int64(skipped)))
						a.scanMu.Lock()
						a.scanDone = done
						a.scanMu.Unlock()
					}
					candidates = filtered
				}

				// Stage 3: full hash + byte-for-byte verification
				byDigest := make(map[string][]int, len(candidates))
				for _, idx := range candidates {
					if ctx.Err() != nil {
						return
					}
					it := items[idx]
					var digest string
					var derr error
					if rec, ok := cachedHashes[it.ID]; ok && rec.Size == it.Size && rec.ModifiedNS == it.Modified.UnixNano() {
						digest = rec.Digest
					} else {
						digest, derr = contentDigest(it.Path, it.Size, it.Modified.UnixNano())
						if derr == nil && it.ID != "" {
							localNew = append(localNew, contentHashRecord{
								ID:         it.ID,
								Size:       it.Size,
								ModifiedNS: it.Modified.UnixNano(),
								Digest:     digest,
							})
						}
					}
					if derr == nil {
						matched := false
						for _, repIdx := range byDigest[digest] {
							rep := items[repIdx]
							equal, compareErr := uploadFilesEqual(it.Path, rep.Path, it.Size)
							if compareErr != nil {
								derr = compareErr
								continue
							}
							if equal {
								localGroups[it.ID] = rep.ID
								localGroups[rep.ID] = rep.ID
								matched = true
								break
							}
						}
						if !matched {
							byDigest[digest] = append(byDigest[digest], idx)
						}
					}
					if derr != nil {
						a.addScanError(fmt.Sprintf("%s: duplicate check: %v", it.Name, derr))
					}
					done := int(doneCount.Add(1))
					a.scanMu.Lock()
					a.scanDone = done
					a.scanMu.Unlock()
				}
			}
			if len(localGroups) > 0 || len(localNew) > 0 {
				groupsMu.Lock()
				for k, v := range localGroups {
					groups[k] = v
				}
				newHashes = append(newHashes, localNew...)
				groupsMu.Unlock()
			}
		}()
	}
	wg.Wait()

	if ctx.Err() != nil {
		return
	}

	if len(newHashes) > 0 && a.db != nil {
		_ = saveContentHashesBatch(a.db, newHashes)
	}

	// A trash operation may have completed during hashing. Only publish IDs
	// that still refer to the same indexed file.
	a.scanMu.Lock()
	current := make(map[string]string, len(groups))
	for _, item := range a.items {
		if oldIdx, ok := snap.ByID[item.ID]; ok {
			old := items[oldIdx]
			if old.Path == item.Path && old.Size == item.Size && old.Modified.Equal(item.Modified) {
				if group := groups[item.ID]; group != "" {
					current[item.ID] = group
				}
			}
		}
	}
	a.duplicateGroups = current
	a.publishSnapshotLocked()
	a.scanMu.Unlock()
}

// Use the current filesystem, including files not indexed by the last scan.
// Only files of an incoming size are read, and trash is never a candidate.
func (a *app) uploadDuplicateCandidates(ctx context.Context, batch *uploadBatch) map[string][]Item {
	sizes := make(map[int64]bool, len(batch.Files))
	for _, file := range batch.Files {
		sizes[file.Size] = true
	}
	a.st.mu.RLock()
	roots := append([]Root(nil), a.st.Roots...)
	a.st.mu.RUnlock()

	cachedHashes, err := loadAllContentHashes(a.db)
	if err != nil {
		cachedHashes = map[string]contentHashRecord{}
	}

	// Parallel directory walk across all roots to collect size-matching files.
	type dirJob struct {
		root Root
		dir  string
	}
	var (
		matchedMu sync.Mutex
		matched   []Item
		walkWg    sync.WaitGroup
		dirCh     = make(chan dirJob, 1024)
	)
	workers := runtime.NumCPU()
	if workers > 8 {
		workers = 8
	}
	if workers < 1 {
		workers = 1
	}

	enqueueDir := func(job dirJob) {
		walkWg.Add(1)
		select {
		case dirCh <- job:
		default:
			// Run inline if queue is full to avoid deadlock.
			go func(j dirJob) {
				dirCh <- j
			}(job)
		}
	}

	var workerWg sync.WaitGroup
	workerWg.Add(workers)
	for w := 0; w < workers; w++ {
		go func() {
			defer workerWg.Done()
			for job := range dirCh {
				func() {
					defer walkWg.Done()
					if ctx.Err() != nil {
						return
					}
					entries, err := os.ReadDir(job.dir)
					if err != nil {
						return
					}
					var local []Item
					for _, entry := range entries {
						if ctx.Err() != nil {
							return
						}
						name := entry.Name()
						fullPath := filepath.Join(job.dir, name)
						if entry.IsDir() {
							if !isTrashPath(fullPath) {
								enqueueDir(dirJob{root: job.root, dir: fullPath})
							}
							continue
						}
						if kind(name) == "" || isTrashPath(fullPath) {
							continue
						}
						info, err := entry.Info()
						if err != nil || !info.Mode().IsRegular() || !sizes[info.Size()] {
							continue
						}
						rel, err := filepath.Rel(job.root.Path, fullPath)
						if err != nil {
							continue
						}
						local = append(local, Item{
							ID:       stableID(job.root.ID, rel),
							RootID:   job.root.ID,
							Path:     fullPath,
							Size:     info.Size(),
							Modified: info.ModTime(),
						})
					}
					if len(local) > 0 {
						matchedMu.Lock()
						matched = append(matched, local...)
						matchedMu.Unlock()
					}
				}()
			}
		}()
	}

	for _, root := range roots {
		if !isTrashPath(root.Path) {
			enqueueDir(dirJob{root: root, dir: root.Path})
		}
	}
	walkWg.Wait()
	close(dirCh)
	workerWg.Wait()

	candidates := make(map[string][]Item)
	if len(matched) == 0 {
		return candidates
	}

	// Parallel hashing of size-matching candidates.
	type hashOut struct {
		key  string
		item Item
		rec  *contentHashRecord
	}
	itemCh := make(chan Item, len(matched))
	for _, it := range matched {
		itemCh <- it
	}
	close(itemCh)
	resCh := make(chan hashOut, len(matched))

	hWorkers := workers
	if hWorkers > len(matched) {
		hWorkers = len(matched)
	}
	var hWg sync.WaitGroup
	hWg.Add(hWorkers)
	for w := 0; w < hWorkers; w++ {
		go func() {
			defer hWg.Done()
			for it := range itemCh {
				if ctx.Err() != nil {
					return
				}
				var digest string
				var recPtr *contentHashRecord
				if rec, ok := cachedHashes[it.ID]; ok && rec.Size == it.Size && rec.ModifiedNS == it.Modified.UnixNano() {
					digest = rec.Digest
				} else {
					d, derr := contentDigest(it.Path, it.Size, it.Modified.UnixNano())
					if derr != nil {
						continue
					}
					digest = d
					if it.ID != "" {
						recPtr = &contentHashRecord{
							ID:         it.ID,
							Size:       it.Size,
							ModifiedNS: it.Modified.UnixNano(),
							Digest:     digest,
						}
					}
				}
				key := strconv.FormatInt(it.Size, 10) + ":" + digest
				resCh <- hashOut{key: key, item: it, rec: recPtr}
			}
		}()
	}
	hWg.Wait()
	close(resCh)

	var newHashes []contentHashRecord
	for r := range resCh {
		candidates[r.key] = append(candidates[r.key], r.item)
		if r.rec != nil {
			newHashes = append(newHashes, *r.rec)
		}
	}
	if len(newHashes) > 0 && a.db != nil {
		_ = saveContentHashesBatch(a.db, newHashes)
	}
	return candidates
}

func (a *app) markDuplicateUploads(ctx context.Context, batch *uploadBatch, destination string) error {
	candidates := a.uploadDuplicateCandidates(ctx, batch)
	for i := range batch.Files {
		if err := ctx.Err(); err != nil {
			return err
		}
		file := &batch.Files[i]
		file.Skipped = false
		file.duplicatePath = ""
		part, _, err := uploadPartPaths(batch.ID, i)
		if err != nil {
			return err
		}
		info, err := os.Stat(part)
		if err != nil {
			return err
		}
		digest, err := contentDigest(part, file.Size, info.ModTime().UnixNano())
		if err != nil {
			return err
		}
		key := strconv.FormatInt(file.Size, 10) + ":" + digest
		// A partially committed retry keeps ownership of its planned file.
		reused := false
		if file.TargetName != "" {
			reused, _ = uploadFilesEqual(part, filepath.Join(destination, file.TargetName), file.Size)
		}
		if !reused {
			for _, candidate := range candidates[key] {
				equal, err := uploadFilesEqual(part, candidate.Path, file.Size)
				if err == nil && equal {
					file.Skipped = true
					file.duplicatePath = candidate.Path
					break
				}
			}
		}
		if !file.Skipped {
			candidates[key] = append(candidates[key], Item{Path: part, Size: file.Size})
		}
	}
	return nil
}

func verifySkippedUploads(batch *uploadBatch, destination string) error {
	committed := map[string]string{}
	for i, file := range batch.Files {
		if !file.Skipped {
			part, _, _ := uploadPartPaths(batch.ID, i)
			committed[part] = filepath.Join(destination, file.TargetName)
		}
	}
	for i, file := range batch.Files {
		if !file.Skipped {
			continue
		}
		candidate := file.duplicatePath
		if final, ok := committed[candidate]; ok {
			candidate = final
		}
		part, _, err := uploadPartPaths(batch.ID, i)
		if err != nil {
			return err
		}
		equal, err := uploadFilesEqual(part, candidate, file.Size)
		if err != nil {
			return err
		}
		if !equal {
			return errors.New("duplicate changed before upload completed")
		}
	}
	return nil
}
