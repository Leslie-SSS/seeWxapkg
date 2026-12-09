package service

import (
	"bytes"
	"encoding/binary"
	"fmt"
	"math"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	"github.com/keepbuild/seewxapkg/internal/model"
	"github.com/keepbuild/seewxapkg/tests/testutil"
)

func TestUnpackRejectsPathTraversal(t *testing.T) {
	root := t.TempDir()
	output := filepath.Join(root, "result")
	data := testutil.MustBuildWxapkg(map[string]string{"../escape.js": "bad"})

	if _, err := UnpackWxapkg(data, output, false); err == nil || !strings.Contains(err.Error(), "escapes output directory") {
		t.Fatalf("expected path traversal error, got %v", err)
	}
	if _, err := os.Stat(filepath.Join(root, "escape.js")); !os.IsNotExist(err) {
		t.Fatalf("escaped file was created, stat error=%v", err)
	}
}

func TestUnpackRejectsMalformedPackageBeforeCreatingOutputDir(t *testing.T) {
	output := filepath.Join(t.TempDir(), "not-created")
	if _, err := UnpackWxapkg([]byte("malformed"), output, false); err == nil {
		t.Fatal("expected malformed package to fail")
	}
	if _, err := os.Stat(output); !os.IsNotExist(err) {
		t.Fatalf("malformed package created output dir: stat error=%v", err)
	}
}

func TestUnpackRejectsFileRangesOutsideDeclaredBody(t *testing.T) {
	for _, tc := range []struct {
		name      string
		start     func(uint32) uint32
		size      uint32
		appendEnd bool
	}{
		{name: "header", start: func(uint32) uint32 { return 0 }, size: 1},
		{name: "index", start: func(uint32) uint32 { return 14 }, size: 1},
		{name: "crosses body start", start: func(bodyStart uint32) uint32 { return bodyStart - 1 }, size: 2},
		{name: "crosses body end", start: func(bodyStart uint32) uint32 { return bodyStart + 3 }, size: 2},
		{name: "trailing bytes", start: func(bodyStart uint32) uint32 { return bodyStart + 4 }, size: 1, appendEnd: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			data := buildDuplicatedWxapkg(t, []string{"app.js"}, [][]byte{[]byte("body")})
			entryOffset := 14 + 4 + 4 + len("app.js")
			bodyStart := uint32(14) + binary.BigEndian.Uint32(data[5:9])
			if tc.appendEnd {
				data = append(data, []byte("tail")...)
			}
			binary.BigEndian.PutUint32(data[entryOffset:entryOffset+4], tc.start(bodyStart))
			binary.BigEndian.PutUint32(data[entryOffset+4:entryOffset+8], tc.size)
			output := filepath.Join(t.TempDir(), "out")
			if _, err := UnpackWxapkg(data, output, false); err == nil {
				t.Fatalf("accepted file range in %s section", tc.name)
			}
		})
	}
}

func TestUnpackRejectsWindowsStyleTraversalOnEveryHost(t *testing.T) {
	output := t.TempDir()
	data := testutil.MustBuildWxapkg(map[string]string{`..\..\escape.js`: "bad"})

	if _, err := UnpackWxapkg(data, output, false); err == nil || !strings.Contains(err.Error(), "invalid file path") {
		t.Fatalf("expected Windows-style traversal error, got %v", err)
	}
}

func TestUnpackRejectsOutputParentSymlink(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("symlink permissions differ on Windows")
	}
	root := t.TempDir()
	output := filepath.Join(root, "output")
	outside := filepath.Join(root, "outside")
	if err := os.MkdirAll(output, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(outside, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outside, filepath.Join(output, "pages")); err != nil {
		t.Skipf("symlink unavailable: %v", err)
	}
	data := testutil.MustBuildWxapkg(map[string]string{"pages/new.js": "Page({})"})
	if _, err := UnpackWxapkg(data, output, false); err == nil {
		t.Fatal("expected unpack to reject symlink output parent")
	}
	if _, err := os.Stat(filepath.Join(outside, "new.js")); !os.IsNotExist(err) {
		t.Fatalf("unpack wrote through output symlink: %v", err)
	}
}

func TestUnpackRejectsInRootSymlinkAlias(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("symlink permissions differ on Windows")
	}
	output := t.TempDir()
	if err := os.WriteFile(filepath.Join(output, "unrelated.js"), []byte("keep"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink("unrelated.js", filepath.Join(output, "alias.js")); err != nil {
		t.Skipf("symlink unavailable: %v", err)
	}
	data := testutil.MustBuildWxapkg(map[string]string{"alias.js": "overwrite"})
	if _, err := UnpackWxapkg(data, output, false); err == nil {
		t.Fatal("expected unpack to reject in-root symlink alias")
	}
	if got, err := os.ReadFile(filepath.Join(output, "unrelated.js")); err != nil || string(got) != "keep" {
		t.Fatalf("in-root symlink target changed: content=%q err=%v", got, err)
	}
}

func TestUnpackRejectsNestedInRootSymlinkParent(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("symlink permissions differ on Windows")
	}
	output := t.TempDir()
	outside := filepath.Join(output, "outside")
	if err := os.Mkdir(outside, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink("outside", filepath.Join(output, "pages")); err != nil {
		t.Skipf("symlink unavailable: %v", err)
	}
	data := testutil.MustBuildWxapkg(map[string]string{"pages/home/index.js": "Page({})"})
	if _, err := UnpackWxapkg(data, output, false); err == nil {
		t.Fatal("expected unpack to reject nested in-root symlink parent")
	}
	if entries, err := os.ReadDir(outside); err != nil || len(entries) != 0 {
		t.Fatalf("nested symlink target changed: entries=%v err=%v", entries, err)
	}
}

func TestUnpackRejectsOutputRootSymlink(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("symlink permissions differ on Windows")
	}
	root := t.TempDir()
	realOutput := filepath.Join(root, "real-output")
	output := filepath.Join(root, "output-link")
	if err := os.MkdirAll(realOutput, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(realOutput, output); err != nil {
		t.Skipf("symlink unavailable: %v", err)
	}
	data := testutil.MustBuildWxapkg(map[string]string{"app.js": "App({})"})
	for _, rootPath := range []string{output, output + string(os.PathSeparator), filepath.Join(output, ".")} {
		if _, err := UnpackWxapkg(data, rootPath, false); err == nil {
			t.Errorf("expected unpack to reject output root symlink %q", rootPath)
		}
		entries, err := os.ReadDir(realOutput)
		if err != nil || len(entries) != 0 {
			t.Fatalf("output root symlink target changed: entries=%v err=%v", entries, err)
		}
	}
}

func TestUnpackAcceptsPackageRootPath(t *testing.T) {
	output := t.TempDir()
	data := testutil.MustBuildWxapkg(map[string]string{"/app.js": "App({})"})

	if _, err := UnpackWxapkg(data, output, false); err != nil {
		t.Fatalf("UnpackWxapkg returned error: %v", err)
	}
	if got, err := os.ReadFile(filepath.Join(output, "app.js")); err != nil || string(got) != "App({})" {
		t.Fatalf("unexpected extracted file: content=%q err=%v", got, err)
	}
}

func TestUnpackAcceptsRelativeOutputDir(t *testing.T) {
	output := t.TempDir()
	workingDir, err := os.Getwd()
	if err != nil {
		t.Fatal(err)
	}
	relativeOutput, err := filepath.Rel(workingDir, output)
	if err != nil {
		t.Skipf("cannot express output relative to working directory: %v", err)
	}
	data := testutil.MustBuildWxapkg(map[string]string{"app.js": "App({})"})
	if _, err := UnpackWxapkg(data, relativeOutput, false); err != nil {
		t.Fatalf("UnpackWxapkg with relative output: %v", err)
	}
	if got, err := os.ReadFile(filepath.Join(output, "app.js")); err != nil || string(got) != "App({})" {
		t.Fatalf("unexpected extracted file: content=%q err=%v", got, err)
	}
}

func TestUnpackFileCountIncludesNestedFiles(t *testing.T) {
	output := t.TempDir()
	data := testutil.MustBuildWxapkg(map[string]string{
		"app.js":                  "App({})",
		"pages/home/index.js":     "Page({})",
		"components/card/card.js": "Component({})",
	})

	result, err := UnpackWxapkg(data, output, false)
	if err != nil {
		t.Fatalf("UnpackWxapkg returned error: %v", err)
	}
	if result.FileCount != 3 {
		t.Fatalf("FileCount = %d, want 3", result.FileCount)
	}
}

func TestUnpackRejectsExcessiveFileCountBeforeAllocation(t *testing.T) {
	buf := &bytes.Buffer{}
	buf.WriteByte(0xBE)
	_ = binary.Write(buf, binary.BigEndian, uint32(0))
	_ = binary.Write(buf, binary.BigEndian, uint32(4))
	_ = binary.Write(buf, binary.BigEndian, uint32(0))
	buf.WriteByte(0xED)
	_ = binary.Write(buf, binary.BigEndian, uint32(maxWxapkgFiles+1))

	if _, err := UnpackWxapkg(buf.Bytes(), t.TempDir(), false); err == nil || !strings.Contains(err.Error(), "too many files") {
		t.Fatalf("expected file-count limit error, got %v", err)
	}
}

func TestUnpackRejectsMalformedHeaderAndDeclaredSections(t *testing.T) {
	t.Run("short header", func(t *testing.T) {
		if _, err := UnpackWxapkg([]byte("bad"), t.TempDir(), false); err == nil || !strings.Contains(err.Error(), "file too small") {
			t.Fatalf("expected short header error, got %v", err)
		}
	})

	t.Run("section beyond package", func(t *testing.T) {
		buf := &bytes.Buffer{}
		buf.WriteByte(0xBE)
		_ = binary.Write(buf, binary.BigEndian, uint32(0))
		_ = binary.Write(buf, binary.BigEndian, uint32(64))
		_ = binary.Write(buf, binary.BigEndian, uint32(0))
		buf.WriteByte(0xED)

		if _, err := UnpackWxapkg(buf.Bytes(), t.TempDir(), false); err == nil || !strings.Contains(err.Error(), "sections out of bounds") {
			t.Fatalf("expected declared-section bounds error, got %v", err)
		}
	})
}

func TestUnpackRejectsInvalidFileNameMetadataBeforeAllocation(t *testing.T) {
	for _, tc := range []struct {
		name        string
		nameLength  uint32
		wantMessage string
	}{
		{name: "oversized name", nameLength: maxWxapkgNameSize + 1, wantMessage: "invalid file name length"},
		{name: "entry crosses index", nameLength: 1, wantMessage: "exceeds declared index section"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			buf := &bytes.Buffer{}
			buf.WriteByte(0xBE)
			_ = binary.Write(buf, binary.BigEndian, uint32(0))
			_ = binary.Write(buf, binary.BigEndian, uint32(16))
			_ = binary.Write(buf, binary.BigEndian, uint32(0))
			buf.WriteByte(0xED)
			_ = binary.Write(buf, binary.BigEndian, uint32(1))
			_ = binary.Write(buf, binary.BigEndian, tc.nameLength)
			buf.Write(make([]byte, 8))

			if _, err := UnpackWxapkg(buf.Bytes(), t.TempDir(), false); err == nil || !strings.Contains(err.Error(), tc.wantMessage) {
				t.Fatalf("expected %q error, got %v", tc.wantMessage, err)
			}
		})
	}
}

func TestUnpackRejectsDeclaredExtractionAmplification(t *testing.T) {
	data := wxapkgWithOverlappingEntries(t, 4)
	if _, err := UnpackWxapkg(data, t.TempDir(), false); err == nil || !strings.Contains(err.Error(), "declared extracted data exceeds safe amplification limit") {
		t.Fatalf("expected extraction amplification error, got %v", err)
	}
}

func wxapkgWithOverlappingEntries(t *testing.T, count int) []byte {
	t.Helper()
	files := make(map[string]string, count)
	for index := range count {
		files[fmt.Sprintf("payload-%d.js", index)] = "12345678"
	}
	data := testutil.MustBuildWxapkg(files)
	bodyStart := 14 + int(binary.BigEndian.Uint32(data[5:9]))
	// Keep one physical eight-byte body while mapping every logical entry to it.
	binary.BigEndian.PutUint32(data[9:13], 8)
	data = data[:bodyStart+8]
	cursor := 18
	for range count {
		nameLength := int(binary.BigEndian.Uint32(data[cursor : cursor+4]))
		offsetPos := cursor + 4 + nameLength
		binary.BigEndian.PutUint32(data[offsetPos:offsetPos+4], uint32(bodyStart))
		binary.BigEndian.PutUint32(data[offsetPos+4:offsetPos+8], 8)
		cursor = offsetPos + 8
	}
	return data
}

func TestUnpackExtractionAmplificationBoundary(t *testing.T) {
	// Three logical entries may each reference the same eight physical bytes.
	data := wxapkgWithOverlappingEntries(t, 3)
	if _, err := UnpackWxapkg(data, t.TempDir(), false); err != nil {
		t.Fatalf("exactly 3x extracted data must be accepted: %v", err)
	}

	data = wxapkgWithOverlappingEntries(t, 4)
	if _, err := UnpackWxapkg(data, t.TempDir(), false); err == nil || !strings.Contains(err.Error(), "declared extracted data exceeds safe amplification limit") {
		t.Fatalf("expected extraction amplification error, got %v", err)
	}
}

func TestUnpackRejectsDuplicateNormalizedPathBeforeWriting(t *testing.T) {
	output := t.TempDir()
	data := testutil.MustBuildWxapkg(map[string]string{
		"pages/a.js":      "a",
		"pages/x/../a.js": "b",
	})

	if _, err := UnpackWxapkg(data, output, false); err == nil || !strings.Contains(err.Error(), "duplicate output path") {
		t.Fatalf("expected duplicate normalized path error, got %v", err)
	}
	if _, err := os.Stat(filepath.Join(output, "pages", "a.js")); !os.IsNotExist(err) {
		t.Fatalf("duplicate validation must happen before extraction, stat error=%v", err)
	}
}

func TestExtractFileRejectsUint32Overflow(t *testing.T) {
	entry := model.FileEntry{Name: "app.js", Offset: math.MaxUint32, Size: 2}
	output, err := os.OpenRoot(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer output.Close()
	if err := extractFile([]byte("small"), entry, output, false); err == nil || !strings.Contains(err.Error(), "out of bounds") {
		t.Fatalf("expected bounds error, got %v", err)
	}
}

func TestInitBeautifyServiceReturnsStartupFailureWhenEnabled(t *testing.T) {
	StopBeautifyService()
	t.Setenv("PATH", "")
	if err := InitBeautifyService(true, 1, 1024, 1, false); err == nil {
		t.Fatal("expected enabled beautify service initialization to fail without Node.js")
	}
	if beautifyService != nil {
		t.Fatal("failed initialization must not leave a service instance")
	}
}
