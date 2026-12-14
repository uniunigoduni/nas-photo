package main

import (
	"database/sql"
	"fmt"
	"strings"
	"time"

	_ "modernc.org/sqlite"
)

const sqliteBatchRows = 50

type contentHashRecord struct {
	ID         string
	Size       int64
	ModifiedNS int64
	Digest     string
}

func openIndexDB(path string) (*sql.DB, error) {
	sep := "?"
	if strings.Contains(path, "?") {
		sep = "&"
	}
	dsn := path + sep +
		"_pragma=journal_mode(WAL)" +
		"&_pragma=synchronous(NORMAL)" +
		"&_pragma=busy_timeout(5000)" +
		"&_pragma=foreign_keys(ON)" +
		"&_pragma=cache_size(-65536)" +
		"&_pragma=temp_store(MEMORY)" +
		"&_pragma=mmap_size(268435456)" +
		"&_pragma=wal_autocheckpoint(10000)"
	db, err := sql.Open("sqlite", dsn)
	if err != nil {
		return nil, err
	}
	db.SetMaxOpenConns(4)
	_, err = db.Exec(`
CREATE TABLE IF NOT EXISTS media_items (
	id TEXT PRIMARY KEY,
	root_id TEXT NOT NULL,
	path TEXT NOT NULL,
	name TEXT NOT NULL,
	kind TEXT NOT NULL,
	size INTEGER NOT NULL,
	modified_ns INTEGER NOT NULL,
	width INTEGER NOT NULL DEFAULT 0,
	height INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS media_items_root ON media_items(root_id);
DROP INDEX IF EXISTS media_items_modified;
DROP INDEX IF EXISTS media_items_name;
CREATE TABLE IF NOT EXISTS scan_entries (
	scan_id TEXT NOT NULL,
	id TEXT NOT NULL,
	root_id TEXT NOT NULL,
	path TEXT NOT NULL,
	name TEXT NOT NULL,
	kind TEXT NOT NULL,
	size INTEGER NOT NULL,
	modified_ns INTEGER NOT NULL,
	width INTEGER NOT NULL DEFAULT 0,
	height INTEGER NOT NULL DEFAULT 0,
	PRIMARY KEY(scan_id, id)
);
CREATE INDEX IF NOT EXISTS scan_entries_root ON scan_entries(scan_id, root_id);
DROP INDEX IF EXISTS scan_entries_id;
CREATE TABLE IF NOT EXISTS content_hashes (
	id TEXT PRIMARY KEY,
	size INTEGER NOT NULL,
	modified_ns INTEGER NOT NULL,
	digest TEXT NOT NULL
);
`)
	if err != nil {
		db.Close()
		return nil, err
	}
	return db, nil
}

func loadIndexedItems(db *sql.DB) ([]Item, error) {
	if db == nil {
		return nil, nil
	}
	var count int
	if err := db.QueryRow(`SELECT COUNT(*) FROM media_items`).Scan(&count); err != nil {
		return nil, err
	}
	rows, err := db.Query(`SELECT id, root_id, path, name, kind, size, modified_ns, width, height FROM media_items`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	items := make([]Item, 0, count)
	intern := make(map[string]string, 16)
	internStr := func(s string) string {
		if v, ok := intern[s]; ok {
			return v
		}
		intern[s] = s
		return s
	}
	for rows.Next() {
		var item Item
		var modified int64
		if err := rows.Scan(&item.ID, &item.RootID, &item.Path, &item.Name, &item.Kind, &item.Size, &modified, &item.Width, &item.Height); err != nil {
			return nil, err
		}
		item.RootID = internStr(item.RootID)
		item.Kind = internStr(item.Kind)
		item.Modified = time.Unix(0, modified)
		items = append(items, item)
	}
	return items, rows.Err()
}

func buildTuplePlaceholders(rows, cols int) string {
	var sb strings.Builder
	sb.Grow(rows * (cols*2 + 2))
	for i := 0; i < rows; i++ {
		if i > 0 {
			sb.WriteByte(',')
		}
		sb.WriteByte('(')
		for c := 0; c < cols; c++ {
			if c > 0 {
				sb.WriteByte(',')
			}
			sb.WriteByte('?')
		}
		sb.WriteByte(')')
	}
	return sb.String()
}

func execMultiRowMediaItems(tx *sql.Tx, prefix, suffix string, items []Item) error {
	if len(items) == 0 {
		return nil
	}
	var fullStmt *sql.Stmt
	if len(items) >= sqliteBatchRows {
		var err error
		fullStmt, err = tx.Prepare(prefix + buildTuplePlaceholders(sqliteBatchRows, 9) + suffix)
		if err != nil {
			return err
		}
		defer fullStmt.Close()
	}
	args := make([]any, 0, sqliteBatchRows*9)
	for start := 0; start < len(items); start += sqliteBatchRows {
		end := start + sqliteBatchRows
		if end > len(items) {
			end = len(items)
		}
		chunk := items[start:end]
		args = args[:0]
		for _, item := range chunk {
			args = append(args, item.ID, item.RootID, item.Path, item.Name, item.Kind, item.Size, item.Modified.UnixNano(), item.Width, item.Height)
		}
		if len(chunk) == sqliteBatchRows && fullStmt != nil {
			if _, err := fullStmt.Exec(args...); err != nil {
				return err
			}
		} else {
			if _, err := tx.Exec(prefix+buildTuplePlaceholders(len(chunk), 9)+suffix, args...); err != nil {
				return err
			}
		}
	}
	return nil
}

func replaceIndexedItems(db *sql.DB, items []Item) error {
	if db == nil {
		return nil
	}
	tx, err := db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if _, err = tx.Exec(`DELETE FROM media_items`); err != nil {
		return err
	}
	if err = execMultiRowMediaItems(tx, `INSERT INTO media_items(id,root_id,path,name,kind,size,modified_ns,width,height) VALUES`, ``, items); err != nil {
		return err
	}
	return tx.Commit()
}

func upsertIndexedItems(db *sql.DB, items []Item) error {
	if db == nil || len(items) == 0 {
		return nil
	}
	tx, err := db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if err = execMultiRowMediaItems(tx,
		`INSERT INTO media_items(id,root_id,path,name,kind,size,modified_ns,width,height) VALUES`,
		` ON CONFLICT(id) DO UPDATE SET root_id=excluded.root_id,path=excluded.path,name=excluded.name,kind=excluded.kind,size=excluded.size,modified_ns=excluded.modified_ns,width=excluded.width,height=excluded.height`,
		items,
	); err != nil {
		return err
	}
	return tx.Commit()
}

func stageIndexedItems(db *sql.DB, scanID string, items []Item) error {
	if db == nil || len(items) == 0 {
		return nil
	}
	tx, err := db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	const prefix = `INSERT OR REPLACE INTO scan_entries(scan_id,id,root_id,path,name,kind,size,modified_ns,width,height) VALUES`
	var fullStmt *sql.Stmt
	if len(items) >= sqliteBatchRows {
		fullStmt, err = tx.Prepare(prefix + buildTuplePlaceholders(sqliteBatchRows, 10))
		if err != nil {
			return err
		}
		defer fullStmt.Close()
	}
	args := make([]any, 0, sqliteBatchRows*10)
	for start := 0; start < len(items); start += sqliteBatchRows {
		end := start + sqliteBatchRows
		if end > len(items) {
			end = len(items)
		}
		chunk := items[start:end]
		args = args[:0]
		for _, item := range chunk {
			args = append(args, scanID, item.ID, item.RootID, item.Path, item.Name, item.Kind, item.Size, item.Modified.UnixNano(), item.Width, item.Height)
		}
		if len(chunk) == sqliteBatchRows && fullStmt != nil {
			if _, err := fullStmt.Exec(args...); err != nil {
				return err
			}
		} else {
			if _, err := tx.Exec(prefix+buildTuplePlaceholders(len(chunk), 10), args...); err != nil {
				return err
			}
		}
	}
	return tx.Commit()
}

func commitScanDelta(db *sql.DB, toUpsert []Item, toDelete []string) error {
	if db == nil || (len(toUpsert) == 0 && len(toDelete) == 0) {
		return nil
	}
	tx, err := db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if len(toUpsert) > 0 {
		if err = execMultiRowMediaItems(tx,
			`INSERT INTO media_items(id,root_id,path,name,kind,size,modified_ns,width,height) VALUES`,
			` ON CONFLICT(id) DO UPDATE SET root_id=excluded.root_id,path=excluded.path,name=excluded.name,kind=excluded.kind,size=excluded.size,modified_ns=excluded.modified_ns,width=excluded.width,height=excluded.height`,
			toUpsert,
		); err != nil {
			return err
		}
	}
	if len(toDelete) > 0 {
		var sb strings.Builder
		args := make([]any, 0, sqliteBatchRows)
		for start := 0; start < len(toDelete); start += sqliteBatchRows {
			end := start + sqliteBatchRows
			if end > len(toDelete) {
				end = len(toDelete)
			}
			chunk := toDelete[start:end]
			sb.Reset()
			args = args[:0]
			for i, id := range chunk {
				if i > 0 {
					sb.WriteByte(',')
				}
				sb.WriteByte('?')
				args = append(args, id)
			}
			placeholders := sb.String()
			if _, err = tx.Exec(`DELETE FROM media_items WHERE id IN (`+placeholders+`)`, args...); err != nil {
				return err
			}
			if _, err = tx.Exec(`DELETE FROM content_hashes WHERE id IN (`+placeholders+`)`, args...); err != nil {
				return err
			}
		}
	}
	return tx.Commit()
}

func loadAllContentHashes(db *sql.DB) (map[string]contentHashRecord, error) {
	if db == nil {
		return nil, nil
	}
	var count int
	if err := db.QueryRow(`SELECT COUNT(*) FROM content_hashes`).Scan(&count); err != nil {
		return nil, err
	}
	rows, err := db.Query(`SELECT id, size, modified_ns, digest FROM content_hashes`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := make(map[string]contentHashRecord, count)
	for rows.Next() {
		var rec contentHashRecord
		if err := rows.Scan(&rec.ID, &rec.Size, &rec.ModifiedNS, &rec.Digest); err != nil {
			return nil, err
		}
		out[rec.ID] = rec
	}
	return out, rows.Err()
}

func saveContentHashesBatch(db *sql.DB, records []contentHashRecord) error {
	if db == nil || len(records) == 0 {
		return nil
	}
	tx, err := db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	const prefix = `WITH incoming(id,size,modified_ns,digest) AS (VALUES `
	const suffix = `) INSERT OR REPLACE INTO content_hashes(id,size,modified_ns,digest) SELECT incoming.id,incoming.size,incoming.modified_ns,incoming.digest FROM incoming WHERE EXISTS (SELECT 1 FROM media_items m WHERE m.id=incoming.id AND m.size=incoming.size AND m.modified_ns=incoming.modified_ns)`
	var sb strings.Builder
	args := make([]any, 0, sqliteBatchRows*4)
	for start := 0; start < len(records); start += sqliteBatchRows {
		end := start + sqliteBatchRows
		if end > len(records) {
			end = len(records)
		}
		chunk := records[start:end]
		sb.Reset()
		sb.Grow(len(prefix) + len(suffix) + len(chunk)*10)
		sb.WriteString(prefix)
		args = args[:0]
		for i, rec := range chunk {
			if i > 0 {
				sb.WriteByte(',')
			}
			sb.WriteString("(?,?,?,?)")
			args = append(args, rec.ID, rec.Size, rec.ModifiedNS, rec.Digest)
		}
		sb.WriteString(suffix)
		if _, err := tx.Exec(sb.String(), args...); err != nil {
			return err
		}
	}
	return tx.Commit()
}

func commitStagedScan(db *sql.DB, scanID string, rootIDs []string) error {
	tx, err := db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	for _, rootID := range rootIDs {
		if _, err = tx.Exec(`DELETE FROM media_items WHERE root_id=?`, rootID); err != nil {
			return err
		}
		if _, err = tx.Exec(`
INSERT INTO media_items(id,root_id,path,name,kind,size,modified_ns,width,height)
SELECT id,root_id,path,name,kind,size,modified_ns,width,height
FROM scan_entries WHERE scan_id=? AND root_id=?`, scanID, rootID); err != nil {
			return err
		}
	}
	return tx.Commit()
}

func discardStagedRoot(db *sql.DB, scanID, rootID string) error {
	_, err := db.Exec(`DELETE FROM scan_entries WHERE scan_id=? AND root_id=?`, scanID, rootID)
	return err
}

func discardScan(db *sql.DB, scanID string) error {
	_, err := db.Exec(`DELETE FROM scan_entries WHERE scan_id=?`, scanID)
	return err
}

func clearStagedScans(db *sql.DB) error {
	_, err := db.Exec(`DELETE FROM scan_entries`)
	return err
}

var _ = fmt.Sprintf
