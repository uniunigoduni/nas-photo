package main

import (
	"errors"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"time"
)

const trashDirName = "_nas-photo-trash"

// isTrashPath checks whether any path segment equals trashDirName (case-insensitive)
// without allocating a slice of segments.
func isTrashPath(path string) bool {
	n := len(path)
	i := 0
	for i < n {
		for i < n && (path[i] == '/' || path[i] == '\\') {
			i++
		}
		start := i
		for i < n && path[i] != '/' && path[i] != '\\' {
			i++
		}
		if i-start == len(trashDirName) && strings.EqualFold(path[start:i], trashDirName) {
			return true
		}
	}
	return false
}

func (a *app) withoutTrash(items []Item, pruneMissing bool) []Item {
	available := map[string]bool{}
	if pruneMissing && a.st != nil {
		a.st.mu.RLock()
		roots := append([]Root(nil), a.st.Roots...)
		a.st.mu.RUnlock()
		for _, root := range roots {
			info, err := os.Stat(root.Path)
			available[root.ID] = err == nil && info.IsDir()
		}
	}

	// Collect unique parent directories for items needing existence verification.
	var dirEntries map[string]map[string]struct{}
	if pruneMissing && len(available) > 0 {
		dirSet := make(map[string]struct{})
		for _, item := range items {
			if isTrashPath(item.Path) || !available[item.RootID] {
				continue
			}
			dirSet[filepath.Dir(item.Path)] = struct{}{}
		}
		if len(dirSet) > 0 {
			dirs := make([]string, 0, len(dirSet))
			for d := range dirSet {
				dirs = append(dirs, d)
			}
			dirEntries = make(map[string]map[string]struct{}, len(dirs))
			workers := runtime.NumCPU()
			if workers > 8 {
				workers = 8
			}
			if workers > len(dirs) {
				workers = len(dirs)
			}
			if workers < 1 {
				workers = 1
			}
			type dirResult struct {
				dir   string
				names map[string]struct{}
			}
			ch := make(chan string, len(dirs))
			for _, d := range dirs {
				ch <- d
			}
			close(ch)
			resCh := make(chan dirResult, len(dirs))
			var wg sync.WaitGroup
			wg.Add(workers)
			for w := 0; w < workers; w++ {
				go func() {
					defer wg.Done()
					for dir := range ch {
						entries, err := os.ReadDir(dir)
						if err != nil {
							if errors.Is(err, os.ErrNotExist) {
								resCh <- dirResult{dir: dir, names: map[string]struct{}{}}
							} else {
								// Fallback: nil signals per-file stat fallback.
								resCh <- dirResult{dir: dir, names: nil}
							}
							continue
						}
						names := make(map[string]struct{}, len(entries))
						for _, e := range entries {
							names[e.Name()] = struct{}{}
						}
						resCh <- dirResult{dir: dir, names: names}
					}
				}()
			}
			wg.Wait()
			close(resCh)
			for res := range resCh {
				dirEntries[res.dir] = res.names
			}
		}
	}

	out := make([]Item, 0, len(items))
	for _, item := range items {
		if isTrashPath(item.Path) {
			continue
		}
		if pruneMissing && available[item.RootID] {
			dir := filepath.Dir(item.Path)
			names, ok := dirEntries[dir]
			if ok && names != nil {
				if _, exists := names[filepath.Base(item.Path)]; !exists {
					continue
				}
			} else {
				if _, err := os.Stat(item.Path); errors.Is(err, os.ErrNotExist) {
					continue
				}
			}
		}
		out = append(out, item)
	}
	return out
}

func (a *app) trashMedia(w http.ResponseWriter, r *http.Request, itemID string) {
	if r.Method != http.MethodPost {
		w.Header().Set("Allow", http.MethodPost)
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	if err := a.moveMediaToTrash(itemID); err != nil {
		a.log.Warn("could not move media to trash", "id", itemID, "error", err)
		http.Error(w, "could not move this file to the trash", http.StatusConflict)
		return
	}
	jsonOut(w, map[string]any{"ok": true, "id": itemID})
}

func (a *app) moveMediaToTrash(itemID string) error {
	a.libraryMu.Lock()
	defer a.libraryMu.Unlock()
	item, found := a.lookupItem(itemID)
	if !found || isTrashPath(item.Path) {
		return os.ErrNotExist
	}
	a.st.mu.RLock()
	var rootPath string
	for _, root := range a.st.Roots {
		if root.ID == item.RootID {
			rootPath = root.Path
			break
		}
	}
	a.st.mu.RUnlock()
	if rootPath == "" || !pathWithin(rootPath, item.Path) {
		return errors.New("file is outside configured media folders")
	}
	resolvedRoot, err := filepath.EvalSymlinks(rootPath)
	if err != nil || isTrashPath(resolvedRoot) {
		return errors.New("media folder is unavailable")
	}
	rel, err := filepath.Rel(rootPath, item.Path)
	if err != nil || !filepath.IsLocal(rel) || isTrashPath(rel) {
		return errors.New("invalid media path")
	}
	// Root confines every filesystem operation even if a parent is a symlink.
	root, err := os.OpenRoot(rootPath)
	if err != nil {
		return err
	}
	defer root.Close()
	info, err := root.Lstat(rel)
	if err != nil {
		return err
	}
	if !info.Mode().IsRegular() || info.Size() != item.Size || !info.ModTime().Equal(item.Modified) {
		return errors.New("file changed; scan the library again")
	}
	if info, err := root.Lstat(trashDirName); err == nil && !info.IsDir() {
		return errors.New("trash path is not a regular directory")
	}
	if err := root.MkdirAll(trashDirName, 0755); err != nil {
		return err
	}
	// An exclusive operation directory prevents Rename from replacing a file.
	entry := filepath.Join(trashDirName, time.Now().Format("20060102-150405")+"-"+id())
	if err := root.Mkdir(entry, 0755); err != nil {
		return err
	}
	target := filepath.Join(entry, rel)
	if err := root.MkdirAll(filepath.Dir(target), 0755); err != nil {
		return err
	}
	if err := root.Rename(rel, target); err != nil {
		// No copy-and-delete fallback: failed moves leave the original intact.
		return err
	}
	if a.db != nil {
		tx, dbErr := a.db.Begin()
		if dbErr == nil {
			for _, statement := range []string{
				`DELETE FROM media_items WHERE id=?`,
				`DELETE FROM scan_entries WHERE id=?`,
				`DELETE FROM content_hashes WHERE id=?`,
			} {
				if _, dbErr = tx.Exec(statement, itemID); dbErr != nil {
					break
				}
			}
			if dbErr == nil {
				dbErr = tx.Commit()
			} else {
				_ = tx.Rollback()
			}
		}
		if dbErr != nil {
			// Roll back the move only while its former path is still empty.
			if _, statErr := root.Lstat(rel); errors.Is(statErr, os.ErrNotExist) {
				if rollbackErr := root.Rename(target, rel); rollbackErr == nil {
					return dbErr
				}
			}
			a.removeMediaFromMemory(itemID)
			return fmt.Errorf("file retained in trash; index update failed: %w", dbErr)
		}
	}
	a.removeMediaFromMemory(itemID)
	return nil
}

func (a *app) removeMediaFromMemory(itemID string) {
	a.scanMu.Lock()
	defer a.scanMu.Unlock()
	for i := range a.items {
		if a.items[i].ID == itemID {
			if a.thumbCache != nil {
				a.thumbCache.Delete(thumbnailKey(a.items[i]))
			}
			copy(a.items[i:], a.items[i+1:])
			a.items[len(a.items)-1] = Item{}
			a.items = a.items[:len(a.items)-1]
			break
		}
	}
	if group, ok := a.duplicateGroups[itemID]; ok {
		delete(a.duplicateGroups, itemID)
		// If only one member remains in this duplicate group, remove it too.
		var soleID string
		count := 0
		for id, g := range a.duplicateGroups {
			if g == group {
				count++
				soleID = id
				if count > 1 {
					break
				}
			}
		}
		if count == 1 {
			delete(a.duplicateGroups, soleID)
		}
	}
	a.publishSnapshotLocked()
}
