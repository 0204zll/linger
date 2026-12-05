package localmodels

import (
	"archive/tar"
	"bufio"
	"bytes"
	"compress/gzip"
	"crypto/rand"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
)

const (
	maxKitUnpackedBytes      int64 = 1024 * 1024 * 1024
	maxKitUnpackedEntries          = 50_000
	maxKitBootstrapFileBytes int64 = 4 << 20
	kitStagingDirName              = ".staging"
)

var (
	pycFilenamePattern         = regexp.MustCompile(`^(.+)\.cpython-\d+(?:\.opt-\d+)?\.pyc$`)
	windowsReservedNamePattern = regexp.MustCompile(`^(?i)(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)`)
)

type unpackedFileHash struct {
	sha256 string
	bytes  int64
}

type unpackedKitResult struct {
	KitDir          string
	Python          string
	ModuleDirectory string
	SourceCommit    string
}

// verifyExistingKitDir checks whether an already-unpacked <toolsRoot>/<sha256>
// kit directory passes full tool.json, asset SHA-256, and optional
// bootstrap.sha256 verification so it can be reused without re-downloading.
func verifyExistingKitDir(toolsRoot, target string, kit KitManifestTarget) (unpackedKitResult, error) {
	cleanRoot := filepath.Clean(strings.TrimSpace(toolsRoot))
	finalKitDir := filepath.Join(cleanRoot, kit.SHA256)
	if err := privatefs.CheckPath(finalKitDir, "directory", false); err != nil {
		return unpackedKitResult{}, err
	}
	resolvedRoot, err := filepath.EvalSymlinks(cleanRoot)
	if err != nil {
		return unpackedKitResult{}, fmt.Errorf("resolve tools root: %w", err)
	}
	resolvedKit, err := filepath.EvalSymlinks(finalKitDir)
	if err != nil {
		return unpackedKitResult{}, fmt.Errorf("resolve kit directory: %w", err)
	}
	if !samePathString(resolvedKit, filepath.Join(resolvedRoot, kit.SHA256)) {
		return unpackedKitResult{}, errors.New("kit directory escapes tools root")
	}
	doc, err := verifyKitDirectoryAssets(finalKitDir, target, kit, nil)
	if err != nil {
		return unpackedKitResult{}, err
	}
	pythonPath := filepath.Join(finalKitDir, filepath.FromSlash(doc.Python))
	moduleDir := filepath.Join(finalKitDir, filepath.FromSlash(doc.ModuleDir))
	return unpackedKitResult{
		KitDir:          finalKitDir,
		Python:          pythonPath,
		ModuleDirectory: moduleDir,
		SourceCommit:    doc.SourceCommit,
	}, nil
}

// unpackAndVerifyKitArchive safely extracts a SHA-256-verified npm-package-v1
// localmodels kit tarball into <toolsRoot>/.staging/<sha256>.unpack/, validates
// tool.json (schemaVersion, target, sourceCommit, manifestSha256, and every
// asset SHA-256) plus optional bootstrap.sha256, enforces owner-writable
// 0700/0600 POSIX permissions and PEP 552 .pyc source mtime alignment, and
// atomically publishes it at <toolsRoot>/<sha256>.
func unpackAndVerifyKitArchive(archivePath, toolsRoot, target string, kit KitManifestTarget) (unpackedKitResult, error) {
	cleanRoot := filepath.Clean(strings.TrimSpace(toolsRoot))
	if cleanRoot == "" || cleanRoot == "." {
		return unpackedKitResult{}, errors.New("tools root is required")
	}
	if err := privatefs.EnsureDir(cleanRoot); err != nil {
		return unpackedKitResult{}, fmt.Errorf("prepare tools root: %w", err)
	}
	stagingRoot := filepath.Join(cleanRoot, kitStagingDirName)
	if err := privatefs.EnsureDir(stagingRoot); err != nil {
		return unpackedKitResult{}, fmt.Errorf("prepare kit staging dir: %w", err)
	}

	unpackDir := filepath.Join(stagingRoot, kit.SHA256+".unpack")
	if err := removeSealedKitDir(unpackDir); err != nil && !errors.Is(err, os.ErrNotExist) {
		return unpackedKitResult{}, fmt.Errorf("clear stale staging dir: %w", err)
	}
	if err := privatefs.EnsureDir(unpackDir); err != nil {
		return unpackedKitResult{}, fmt.Errorf("create staging dir: %w", err)
	}
	defer func() { _ = removeSealedKitDir(unpackDir) }()

	streamedHashes, err := extractKitTarball(archivePath, unpackDir)
	if err != nil {
		return unpackedKitResult{}, err
	}

	stagedKitDir := filepath.Join(unpackDir, "package")
	info, err := os.Lstat(stagedKitDir)
	if err != nil || !info.IsDir() || info.Mode()&os.ModeSymlink != 0 {
		return unpackedKitResult{}, errors.New("kit archive missing package/ directory")
	}

	doc, err := verifyKitDirectoryAssets(stagedKitDir, target, kit, streamedHashes)
	if err != nil {
		return unpackedKitResult{}, err
	}

	if err := finalizeStagedKitPermissions(stagedKitDir, doc.Python); err != nil {
		return unpackedKitResult{}, fmt.Errorf("finalize staged kit permissions: %w", err)
	}

	finalKitDir := filepath.Join(cleanRoot, kit.SHA256)
	if _, statErr := os.Lstat(finalKitDir); statErr == nil {
		if existing, verifyErr := verifyExistingKitDir(cleanRoot, target, kit); verifyErr == nil {
			return existing, nil
		}
		if err := quarantineInvalidKitDir(stagingRoot, finalKitDir, kit.SHA256); err != nil {
			return unpackedKitResult{}, fmt.Errorf("quarantine damaged kit dir: %w", err)
		}
	}

	if err := renameDirRetrying(stagedKitDir, finalKitDir); err != nil {
		// Another process may have published the same content-addressed kit concurrently.
		if existing, verifyErr := verifyExistingKitDir(cleanRoot, target, kit); verifyErr == nil {
			return existing, nil
		}
		return unpackedKitResult{}, fmt.Errorf("publish staged kit: %w", err)
	}

	if err := privatefs.CheckPath(finalKitDir, "directory", false); err != nil {
		return unpackedKitResult{}, fmt.Errorf("verify published kit dir: %w", err)
	}
	return unpackedKitResult{
		KitDir:          finalKitDir,
		Python:          filepath.Join(finalKitDir, filepath.FromSlash(doc.Python)),
		ModuleDirectory: filepath.Join(finalKitDir, filepath.FromSlash(doc.ModuleDir)),
		SourceCommit:    doc.SourceCommit,
	}, nil
}

func quarantineInvalidKitDir(stagingRoot, dir, shaHex string) error {
	var nonce [8]byte
	_, _ = rand.Read(nonce[:])
	quarantined := filepath.Join(stagingRoot, fmt.Sprintf("%s.invalid-%s", shaHex, hex.EncodeToString(nonce[:])))
	if runtime.GOOS != "windows" {
		_ = os.Chmod(dir, 0o700) //nolint:gosec // G302: owner write/exec needed to rename and remove damaged kit root
	}
	if err := renameDirRetrying(dir, quarantined); err != nil {
		return removeSealedKitDir(dir)
	}
	return removeSealedKitDir(quarantined)
}

func renameDirRetrying(src, dst string) error {
	var lastErr error
	for attempt := range 6 {
		err := os.Rename(src, dst)
		if err == nil {
			return nil
		}
		lastErr = err
		if runtime.GOOS != "windows" {
			break
		}
		time.Sleep(time.Duration(attempt+1) * 50 * time.Millisecond)
	}
	return lastErr
}

func extractKitTarball(archivePath, destDir string) (map[string]unpackedFileHash, error) {
	file, err := os.Open(archivePath)
	if err != nil {
		return nil, fmt.Errorf("open kit archive: %w", err)
	}
	defer file.Close()

	gz, err := gzip.NewReader(file)
	if err != nil {
		return nil, fmt.Errorf("decompress kit archive: %w", err)
	}
	defer gz.Close()

	tr := tar.NewReader(gz)
	var totalBytes int64
	entryCount := 0
	seenFiles := make(map[string]struct{})
	streamedHashes := make(map[string]unpackedFileHash)

	for {
		hdr, err := tr.Next()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			return nil, fmt.Errorf("read kit tar entry: %w", err)
		}
		entryCount++
		if entryCount > maxKitUnpackedEntries {
			return nil, errors.New("kit archive exceeds maximum entry count")
		}
		switch hdr.Typeflag {
		case tar.TypeDir, tar.TypeReg, tar.TypeRegA:
		default:
			return nil, fmt.Errorf("kit archive contains unsupported entry type %q for %q", hdr.Typeflag, hdr.Name)
		}
		if hdr.Size < 0 {
			return nil, errors.New("kit archive entry has negative size")
		}

		relPath, isRoot, ok := normalizeArchiveEntryPath(hdr.Name, hdr.Typeflag == tar.TypeDir)
		if !ok {
			return nil, fmt.Errorf("kit archive contains unsafe path %q", hdr.Name)
		}
		if isRoot {
			continue
		}

		if hdr.Typeflag == tar.TypeDir {
			if err := ensureNoSymlinkDir(destDir, relPath); err != nil {
				return nil, err
			}
			continue
		}

		if _, duplicate := seenFiles[relPath]; duplicate {
			return nil, fmt.Errorf("kit archive contains duplicate file %q", relPath)
		}
		seenFiles[relPath] = struct{}{}

		remaining := maxKitUnpackedBytes - totalBytes
		if hdr.Size > remaining {
			return nil, errors.New("kit archive exceeds maximum uncompressed size")
		}

		if parent := pathDirSlash(relPath); parent != "" {
			if err := ensureNoSymlinkDir(destDir, parent); err != nil {
				return nil, err
			}
		}

		targetPath := filepath.Join(destDir, filepath.FromSlash(relPath))
		mode := os.FileMode(0o600)
		if hdr.Mode&0o111 != 0 {
			mode = 0o700
		}
		outFile, err := openNewStagedFile(targetPath, mode)
		if err != nil {
			return nil, fmt.Errorf("create staged file %q: %w", relPath, err)
		}

		hasher := sha256.New()
		written, copyErr := io.Copy(io.MultiWriter(outFile, hasher), io.LimitReader(tr, remaining+1))
		closeErr := outFile.Close()
		if copyErr != nil {
			return nil, fmt.Errorf("extract staged file %q: %w", relPath, copyErr)
		}
		if closeErr != nil {
			return nil, fmt.Errorf("close staged file %q: %w", relPath, closeErr)
		}
		if written > remaining || written != hdr.Size {
			return nil, fmt.Errorf("staged file %q size mismatch", relPath)
		}
		totalBytes += written

		if trimmed, hasPkg := strings.CutPrefix(relPath, "package/"); hasPkg && trimmed != "" {
			streamedHashes[trimmed] = unpackedFileHash{
				sha256: hex.EncodeToString(hasher.Sum(nil)),
				bytes:  written,
			}
		}
	}
	return streamedHashes, nil
}

func normalizeArchiveEntryPath(raw string, isDir bool) (normalized string, isRoot bool, ok bool) {
	if raw == "" {
		return "", false, false
	}
	if strings.Contains(raw, "\\") || strings.Contains(raw, ":") || strings.HasPrefix(raw, "/") {
		return "", false, false
	}
	cleaned := strings.TrimPrefix(raw, "./")
	if isDir {
		cleaned = strings.TrimSuffix(cleaned, "/")
	}
	if cleaned == "" || cleaned == "." {
		if isDir {
			return "", true, true
		}
		return "", false, false
	}
	if !isSafeKitRelativePath(cleaned) {
		return "", false, false
	}
	return cleaned, false, true
}

func isSafeKitRelativePath(raw string) bool {
	if !safeRelativeKitPath(raw) {
		return false
	}
	for seg := range strings.SplitSeq(raw, "/") {
		if windowsReservedNamePattern.MatchString(seg) {
			return false
		}
	}
	return true
}

func pathDirSlash(rel string) string {
	idx := strings.LastIndexByte(rel, '/')
	if idx < 0 {
		return ""
	}
	return rel[:idx]
}

func ensureNoSymlinkDir(root, relSlash string) error {
	current := root
	for seg := range strings.SplitSeq(relSlash, "/") {
		if seg == "" || seg == "." || seg == ".." {
			return errors.New("unsafe directory path")
		}
		current = filepath.Join(current, seg)
		info, err := os.Lstat(current)
		if errors.Is(err, os.ErrNotExist) {
			if mkErr := os.Mkdir(current, 0o700); mkErr != nil {
				return mkErr
			}
			continue
		}
		if err != nil {
			return err
		}
		if info.Mode()&os.ModeSymlink != 0 || !info.IsDir() {
			return fmt.Errorf("unsafe non-directory or symlink at %q", seg)
		}
	}
	return nil
}

func verifyKitDirectoryAssets(kitDir, target string, kit KitManifestTarget, precomputed map[string]unpackedFileHash) (kitToolManifest, error) {
	toolJSONPath, err := verifyRelativeKitEntry(kitDir, "tool.json", false)
	if err != nil {
		return kitToolManifest{}, fmt.Errorf("verify tool.json entry: %w", err)
	}
	manifestBytes, err := readRegularBounded(toolJSONPath, maxToolManifestBytes)
	if err != nil {
		return kitToolManifest{}, fmt.Errorf("read tool.json: %w", err)
	}
	sum := sha256.Sum256(manifestBytes)
	if hex.EncodeToString(sum[:]) != kit.ManifestSHA256 {
		return kitToolManifest{}, errors.New("kit tool.json manifestSha256 mismatch")
	}

	var doc kitToolManifest
	if err := json.Unmarshal(manifestBytes, &doc); err != nil {
		return kitToolManifest{}, fmt.Errorf("parse tool.json: %w", err)
	}
	if doc.SchemaVersion != 1 ||
		doc.Platform+"-"+doc.Arch != target ||
		doc.SourceCommit != kit.SourceCommit ||
		!isSafeKitRelativePath(doc.Python) ||
		!isSafeKitRelativePath(doc.ModuleDir) ||
		len(doc.Assets) == 0 ||
		doc.Assets[doc.Python] == "" {
		return kitToolManifest{}, errors.New("kit tool.json metadata mismatch")
	}

	if _, err := verifyRelativeKitEntry(kitDir, doc.ModuleDir, true); err != nil {
		return kitToolManifest{}, fmt.Errorf("verify kit moduleDir: %w", err)
	}

	for rel, expected := range doc.Assets {
		if !isSafeKitRelativePath(rel) || !kitHex64Pattern.MatchString(expected) {
			return kitToolManifest{}, fmt.Errorf("invalid tool.json asset entry %q", rel)
		}
		if err := verifyKitAssetChecksum(kitDir, rel, expected, precomputed); err != nil {
			return kitToolManifest{}, err
		}
	}

	if err := verifyOptionalBootstrapSHA256(kitDir, kit.ManifestSHA256, precomputed); err != nil {
		return kitToolManifest{}, err
	}
	return doc, nil
}

func verifyKitAssetChecksum(kitDir, rel, expected string, precomputed map[string]unpackedFileHash) error {
	assetPath, err := verifyRelativeKitEntry(kitDir, rel, false)
	if err != nil {
		return fmt.Errorf("verify kit asset %q: %w", rel, err)
	}
	info, err := os.Lstat(assetPath)
	if err != nil {
		return err
	}
	if precomputed != nil {
		if hash, ok := precomputed[rel]; ok && hash.bytes == info.Size() {
			if hash.sha256 != expected {
				return fmt.Errorf("kit asset %q checksum mismatch", rel)
			}
			return nil
		}
	}
	actual, err := sha256RegularFile(assetPath)
	if err != nil {
		return fmt.Errorf("hash kit asset %q: %w", rel, err)
	}
	if actual != expected {
		return fmt.Errorf("kit asset %q checksum mismatch", rel)
	}
	return nil
}

func verifyOptionalBootstrapSHA256(kitDir, expectedManifestSHA string, precomputed map[string]unpackedFileHash) error {
	bootstrapPath := filepath.Join(kitDir, "bootstrap.sha256")
	info, err := os.Lstat(bootstrapPath)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return fmt.Errorf("stat bootstrap.sha256: %w", err)
	}
	if info.Mode()&os.ModeSymlink != 0 || !info.Mode().IsRegular() {
		return errors.New("bootstrap.sha256 must be a regular non-symlink file")
	}
	raw, err := readRegularBounded(bootstrapPath, maxKitBootstrapFileBytes)
	if err != nil {
		return fmt.Errorf("read bootstrap.sha256: %w", err)
	}
	scanner := bufio.NewScanner(bytes.NewReader(raw))
	scanner.Buffer(make([]byte, 0, 4096), 64*1024)
	sawEntries := 0
	for scanner.Scan() {
		line := strings.TrimSpace(scanner.Text())
		if line == "" {
			continue
		}
		fields := strings.Fields(line)
		if len(fields) != 2 {
			return errors.New("malformed bootstrap.sha256 line")
		}
		expectedHex := strings.ToLower(fields[0])
		rel := strings.TrimPrefix(fields[1], "*")
		rel = strings.TrimPrefix(rel, "./")
		if !kitHex64Pattern.MatchString(expectedHex) || !isSafeKitRelativePath(rel) {
			return fmt.Errorf("invalid bootstrap.sha256 entry %q", rel)
		}
		if rel == "tool.json" && expectedHex != expectedManifestSHA {
			return errors.New("bootstrap.sha256 tool.json digest does not match manifestSha256")
		}
		if err := verifyKitAssetChecksum(kitDir, rel, expectedHex, precomputed); err != nil {
			return fmt.Errorf("bootstrap.sha256: %w", err)
		}
		sawEntries++
	}
	if err := scanner.Err(); err != nil {
		return fmt.Errorf("scan bootstrap.sha256: %w", err)
	}
	if sawEntries == 0 {
		return errors.New("bootstrap.sha256 is empty")
	}
	return nil
}

func readRegularBounded(path string, maxBytes int64) ([]byte, error) {
	file, err := openNoFollowReadOnly(path)
	if err != nil {
		return nil, err
	}
	defer file.Close()
	info, err := file.Stat()
	if err != nil {
		return nil, err
	}
	if !info.Mode().IsRegular() {
		return nil, errors.New("path is not a regular file")
	}
	data, err := io.ReadAll(io.LimitReader(file, maxBytes+1))
	if err != nil {
		return nil, err
	}
	if int64(len(data)) > maxBytes {
		return nil, errors.New("file exceeds maximum size")
	}
	return data, nil
}

func sha256RegularFile(path string) (string, error) {
	file, err := openNoFollowReadOnly(path)
	if err != nil {
		return "", err
	}
	defer file.Close()
	info, err := file.Stat()
	if err != nil {
		return "", err
	}
	if !info.Mode().IsRegular() {
		return "", errors.New("path is not a regular file")
	}
	hasher := sha256.New()
	if _, err := io.Copy(hasher, io.LimitReader(file, maxKitUnpackedBytes+1)); err != nil {
		return "", err
	}
	return hex.EncodeToString(hasher.Sum(nil)), nil
}

// preserveKitBytecodeFile mirrors packages/local-installation/src/kit-bytecode.ts:
// aligns a .py source file's mtime with the PEP 552 timestamp header inside its
// sibling __pycache__/<name>.cpython-XY[.opt-N].pyc file so isolated Python
// never tries to rewrite cached bytecode.
func preserveKitBytecodeFile(cachePath string) error {
	if filepath.Base(filepath.Dir(cachePath)) != "__pycache__" {
		return nil
	}
	match := pycFilenamePattern.FindStringSubmatch(filepath.Base(cachePath))
	if len(match) != 2 {
		return nil
	}
	sourcePath := filepath.Join(filepath.Dir(filepath.Dir(cachePath)), match[1]+".py")
	sourceInfo, err := os.Lstat(sourcePath)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	if !isOwnedSingleRegularFile(sourceInfo) {
		return nil
	}

	cacheFile, err := openNoFollowReadOnly(cachePath)
	if err != nil {
		return err
	}
	var header [16]byte
	n, readErr := io.ReadFull(cacheFile, header[:])
	_ = cacheFile.Close()
	if readErr != nil || n != len(header) {
		return nil //nolint:nilerr // short or non-standard .pyc headers are left untouched, matching kit-bytecode.ts
	}

	flags := binary.LittleEndian.Uint32(header[4:8])
	headerMtime := binary.LittleEndian.Uint32(header[8:12])
	headerSize := binary.LittleEndian.Uint32(header[12:16])
	if flags != 0 {
		return nil
	}
	if sourceInfo.Size() < 0 || uint64(sourceInfo.Size()) > math.MaxUint32 || uint32(sourceInfo.Size()) != headerSize {
		return nil
	}
	if sourceInfo.ModTime().Unix() == int64(headerMtime) {
		return nil
	}
	return setSourceFileMtimeNoFollow(sourcePath, sourceInfo, time.Unix(int64(headerMtime), 0))
}
