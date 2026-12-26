// NDJSON archive writer with hourly rotation and gzip finalization
// Writes one raw Kafka message value per line verbatim to
// <dir>/YYYY-MM-DD/HH.ndjson (UTC). The active hour's file stays plain so a
// crash costs at most its last line and a restart can append; each file is
// gzipped to .ndjson.gz when its hour is over. If the clock steps back into an
// hour that already has a .gz, the new lines become another member of that .gz.
package main

import (
	"bufio"
	"bytes"
	"compress/flate"
	"compress/gzip"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"log/slog"
	"os"
	"path/filepath"
	"time"
)

const copyBufferSize = 32 * 1024

// fsyncFile is a variable so tests can observe and fail the fsyncs.
var fsyncFile = (*os.File).Sync

// ArchiveWriter owns the currently open hour file. One instance equals one writer
// process; the directory is single-writer.
type ArchiveWriter struct {
	dir string
	now func() time.Time // injectable clock for tests

	// curKey is the open-or-about-to-open hour ("<YYYY-MM-DD>/<HH>"), set even
	// before the file is opened so the current hour is never finalized.
	curKey  string
	curFile *os.File
	buf     *bufio.Writer
}

// NewArchiveWriter creates the output dir and finalizes (gzips) leftovers from
// previous runs, except the current hour, which a restart may append to.
func NewArchiveWriter(dir string, now func() time.Time) (*ArchiveWriter, error) {
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return nil, fmt.Errorf("create archive dir: %w", err)
	}
	w := &ArchiveWriter{
		dir:    dir,
		now:    now,
		curKey: hourKey(now().UTC())}
	if err := w.finalizeStale(); err != nil {
		return nil, err
	}
	return w, nil
}

// Write appends one message value as a single NDJSON line, rotating files when
// the hour changes.
func (w *ArchiveWriter) Write(value []byte) error {
	key := hourKey(w.now().UTC())
	if key != w.curKey || w.curFile == nil {
		if err := w.rotate(key); err != nil {
			return err
		}
	}
	if _, err := w.buf.Write(value); err != nil {
		return fmt.Errorf("write line: %w", err)
	}
	return w.buf.WriteByte('\n')
}

// Flush pushes buffered data to the OS (fsync). Callers rely on this before
// committing Kafka offsets (nothing is committed until durable).
func (w *ArchiveWriter) Flush() error {
	if w.curFile == nil {
		return nil
	}
	if err := w.buf.Flush(); err != nil {
		return fmt.Errorf("flush buffer: %w", err)
	}
	if err := w.curFile.Sync(); err != nil {
		return fmt.Errorf("fsync: %w", err)
	}
	return nil
}

// Close flushes and closes the active file, leaving it plain: the hour may not
// be over yet, and a plain file can still be appended to after a restart.
func (w *ArchiveWriter) Close() error {
	if w.curFile == nil {
		return nil
	}
	if err := w.buf.Flush(); err != nil {
		return fmt.Errorf("flush buffer: %w", err)
	}
	err := w.curFile.Close()
	w.curFile = nil
	if err != nil {
		return fmt.Errorf("close file: %w", err)
	}
	return nil
}

// rotate closes the current hour (if any) and opens the given hour's file.
func (w *ArchiveWriter) rotate(key string) error {
	if w.curFile != nil {
		if err := w.Close(); err != nil {
			return err
		}
	}

	path := filepath.Join(w.dir, key+".ndjson")
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return fmt.Errorf("create date dir: %w", err)
	}
	if err := dropPartialLine(path); err != nil {
		return err
	}
	f, err := os.OpenFile(path, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o644)
	if err != nil {
		return fmt.Errorf("open hour file: %w", err)
	}

	w.curFile = f
	w.buf = bufio.NewWriter(f)
	w.curKey = key

	// The hour just closed (and any older leftovers) is now stale → gzipped.
	return w.finalizeStale()
}

// finalizeStale gzips every plain hour file except the current hour's.
func (w *ArchiveWriter) finalizeStale() error {
	matches, err := filepath.Glob(filepath.Join(w.dir, "*", "*.ndjson"))
	if err != nil {
		return fmt.Errorf("glob archive files: %w", err)
	}
	for _, path := range matches {
		if path == filepath.Join(w.dir, w.curKey+".ndjson") {
			continue
		}
		if err := gzipFile(path); err != nil {
			return err
		}
	}
	return nil
}

// dropPartialLine cuts whatever follows the last newline, which is what a crash
// in mid-write leaves behind. Appending after it would merge two records. Kafka
// delivers the cut record again, because its offset is only committed after an
// fsync that includes the newline. A missing file is fine.
func dropPartialLine(path string) error {
	size, end, err := lastLineEnd(path)
	if errors.Is(err, fs.ErrNotExist) {
		return nil
	}
	if err != nil {
		return fmt.Errorf("find last line of %s: %w", path, err)
	}
	if end == size {
		return nil
	}

	slog.Warn("dropping incomplete last line, Kafka will redeliver it",
		"file", path, "bytes", size-end)
	if err := os.Truncate(path, end); err != nil {
		return fmt.Errorf("truncate %s: %w", path, err)
	}
	return syncPath(path)
}

// lastLineEnd returns the file size and the offset just after its last newline
// (0 when it has none). It reads backwards, since only the tail matters.
func lastLineEnd(path string) (size, end int64, err error) {
	f, err := os.Open(path)
	if err != nil {
		return 0, 0, err
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil {
		return 0, 0, err
	}

	size = info.Size()
	buf := make([]byte, copyBufferSize)
	for pos := size; pos > 0; {
		n := min(pos, int64(len(buf)))
		pos -= n
		if _, err := f.ReadAt(buf[:n], pos); err != nil {
			return 0, 0, err
		}
		if i := bytes.LastIndexByte(buf[:n], '\n'); i >= 0 {
			return size, pos + int64(i) + 1, nil
		}
	}
	return size, 0, nil
}

// gzipFile stores one plain hour file in <path>.gz and removes the original,
// which stays until the .gz is durable. A .gz that already exists either holds
// these lines (crash between rename and removal) or older ones of the same hour
// (the clock stepped back); in the second case the new lines are added to it.
func gzipFile(path string) error {
	if err := dropPartialLine(path); err != nil {
		return err
	}

	gzPath := path + ".gz"
	existing, err := scanGz(gzPath)
	if isDamagedGz(err) {
		if err := setAside(gzPath); err != nil {
			return err
		}
	} else if err != nil && !errors.Is(err, fs.ErrNotExist) {
		return fmt.Errorf("read %s: %w", gzPath, err)
	}

	stored := false
	if existing.size > 0 {
		if stored, err = gzEndsWith(gzPath, existing.size, path); err != nil {
			return fmt.Errorf("compare %s: %w", path, err)
		}
	}
	if !stored {
		if err := addGzMember(path, gzPath, existing); err != nil {
			return err
		}
	}

	// Both the bytes and the directory entry must survive a power loss before
	// the only other copy goes away.
	if err := syncPath(gzPath); err != nil {
		return err
	}
	if err := syncPath(filepath.Dir(gzPath)); err != nil {
		return err
	}
	return os.Remove(path)
}

// gzContent describes the uncompressed content of an existing .gz. The zero
// value means there is none.
type gzContent struct {
	size          int64
	endsInNewline bool
}

// scanGz reads the whole .gz, which also verifies its checksums.
func scanGz(path string) (gzContent, error) {
	f, err := os.Open(path)
	if err != nil {
		return gzContent{}, err
	}
	defer f.Close()
	gz, err := gzip.NewReader(f)
	if err != nil {
		return gzContent{}, err
	}

	var content gzContent
	buf := make([]byte, copyBufferSize)
	for {
		n, err := gz.Read(buf)
		if n > 0 {
			content.size += int64(n)
			content.endsInNewline = buf[n-1] == '\n'
		}
		if errors.Is(err, io.EOF) {
			return content, nil
		}
		if err != nil {
			return gzContent{}, err
		}
	}
}

// isDamagedGz tells broken content apart from a failure to read the file.
func isDamagedGz(err error) bool {
	var corrupt flate.CorruptInputError
	return errors.Is(err, gzip.ErrHeader) || errors.Is(err, gzip.ErrChecksum) ||
		errors.Is(err, io.EOF) || errors.Is(err, io.ErrUnexpectedEOF) ||
		errors.As(err, &corrupt)
}

// setAside renames a damaged .gz so that it neither hides the plain file nor
// blocks the compaction of its day. It is kept for manual recovery.
func setAside(gzPath string) error {
	kept := fmt.Sprintf("%s.corrupt-%d", gzPath, time.Now().UnixNano())
	slog.Error("damaged gzip set aside", "file", gzPath, "kept_as", kept)
	if err := os.Rename(gzPath, kept); err != nil {
		return fmt.Errorf("set aside %s: %w", gzPath, err)
	}
	return nil
}

// gzEndsWith reports whether the .gz, of gzSize uncompressed bytes, ends with
// the exact content of the plain file.
func gzEndsWith(gzPath string, gzSize int64, plainPath string) (bool, error) {
	plain, err := os.Open(plainPath)
	if err != nil {
		return false, err
	}
	defer plain.Close()
	info, err := plain.Stat()
	if err != nil {
		return false, err
	}
	if info.Size() > gzSize {
		return false, nil
	}

	f, err := os.Open(gzPath)
	if err != nil {
		return false, err
	}
	defer f.Close()
	gz, err := gzip.NewReader(f)
	if err != nil {
		return false, err
	}
	if _, err := io.CopyN(io.Discard, gz, gzSize-info.Size()); err != nil {
		return false, err
	}
	return sameContent(gz, plain)
}

func sameContent(a, b io.Reader) (bool, error) {
	bufA, bufB := make([]byte, copyBufferSize), make([]byte, copyBufferSize)
	for {
		nA, errA := io.ReadFull(a, bufA)
		nB, errB := io.ReadFull(b, bufB)
		if !bytes.Equal(bufA[:nA], bufB[:nB]) {
			return false, nil
		}
		if isEnd(errA) && isEnd(errB) {
			return true, nil
		}
		if errA != nil || errB != nil {
			return false, errors.Join(errA, errB)
		}
	}
}

func isEnd(err error) bool {
	return errors.Is(err, io.EOF) || errors.Is(err, io.ErrUnexpectedEOF)
}

// addGzMember writes the plain file as a new gzip member after the existing
// ones, if any; readers see a multi-member .gz as one stream. It builds a tmp
// file and renames it, so the final name never holds a truncated .gz.
func addGzMember(path, gzPath string, existing gzContent) error {
	tmp := gzPath + ".tmp"
	if err := writeGzMembers(tmp, path, gzPath, existing); err != nil {
		os.Remove(tmp)
		return fmt.Errorf("compress %s: %w", path, err)
	}
	if err := os.Rename(tmp, gzPath); err != nil {
		os.Remove(tmp)
		return fmt.Errorf("rename %s: %w", tmp, err)
	}
	return nil
}

func writeGzMembers(tmp, path, gzPath string, existing gzContent) error {
	dst, err := os.Create(tmp)
	if err != nil {
		return err
	}
	defer dst.Close()

	if existing.size > 0 {
		if err := copyFile(dst, gzPath); err != nil {
			return err
		}
	}
	gz := gzip.NewWriter(dst)
	// Files from before partial lines were dropped can lack the last newline.
	if existing.size > 0 && !existing.endsInNewline {
		if _, err := gz.Write([]byte{'\n'}); err != nil {
			return err
		}
	}
	if err := copyFile(gz, path); err != nil {
		return err
	}
	if err := gz.Close(); err != nil {
		return err
	}
	// Before the rename: otherwise a power loss could leave the final name
	// pointing at missing data.
	if err := fsyncFile(dst); err != nil {
		return err
	}
	return dst.Close()
}

func copyFile(dst io.Writer, path string) error {
	src, err := os.Open(path)
	if err != nil {
		return err
	}
	defer src.Close()
	_, err = io.Copy(dst, src)
	return err
}

// syncPath fsyncs a file or a directory by name.
func syncPath(path string) error {
	f, err := os.Open(path)
	if err != nil {
		return fmt.Errorf("open %s to sync: %w", path, err)
	}
	defer f.Close()
	if err := fsyncFile(f); err != nil {
		return fmt.Errorf("fsync %s: %w", path, err)
	}
	return nil
}

// hourKey formats a UTC time as the relative file path "<YYYY-MM-DD>/<HH>".
func hourKey(t time.Time) string {
	return t.Format("2006-01-02/15")
}
