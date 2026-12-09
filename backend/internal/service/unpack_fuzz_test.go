package service

import (
	"bytes"
	"encoding/binary"
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"runtime"
	"testing"

	"github.com/keepbuild/seewxapkg/internal/infra/storage"
	"github.com/keepbuild/seewxapkg/internal/model"

	"github.com/keepbuild/seewxapkg/tests/testutil"
)

func FuzzUnpackGeneratedPackageRoundTrip(f *testing.F) {
	f.Add([]byte(""))
	f.Add([]byte("plain package bytes"))
	f.Add(bytes.Repeat([]byte{0, 0xff, '\n'}, 400))
	f.Fuzz(func(t *testing.T, input []byte) {
		if len(input) > 64*1024 {
			input = input[:64*1024]
		}
		count := 1
		if len(input) > 0 {
			count += int(input[0] % 8)
		}
		payload := input
		files := make(map[string]string, count)
		contents := make([][]byte, count)
		for index := 0; index < count; index++ {
			remaining := count - index
			chunkSize := 0
			if len(payload) > 0 {
				chunkSize = (len(payload) + remaining - 1) / remaining
			}
			if chunkSize > len(payload) {
				chunkSize = len(payload)
			}
			contents[index] = append([]byte(nil), payload[:chunkSize]...)
			payload = payload[chunkSize:]
			files[fmt.Sprintf("files/file-%d.bin", index)] = string(contents[index])
		}

		archive, err := testutil.BuildWxapkg(files)
		if err != nil {
			t.Fatalf("build valid generated package: %v", err)
		}
		output := t.TempDir()
		result, err := UnpackWxapkg(archive, output, false)
		if err != nil {
			t.Fatalf("unpack generated package: %v", err)
		}
		if result.FileCount != count || len(result.Files) != count {
			t.Fatalf("unpack count=(%d,%d), want %d", result.FileCount, len(result.Files), count)
		}
		for index, want := range contents {
			got, err := os.ReadFile(filepath.Join(output, "files", fmt.Sprintf("file-%d.bin", index)))
			if err != nil {
				t.Fatalf("read extracted file %d: %v", index, err)
			}
			if !bytes.Equal(got, want) {
				t.Fatalf("file %d changed during package round-trip", index)
			}
		}
	})
}

func FuzzUnpackMalformedBytesNeverEscapeOutputRoot(f *testing.F) {
	valid := testutil.MustBuildWxapkg(map[string]string{"pages/home/index.js": "Page({})"})
	seeds := [][]byte{
		{},
		[]byte("bad package"),
		valid,
		append([]byte(nil), valid[:min(len(valid), 32)]...),
		append([]byte(nil), valid[:14]...),
	}
	for _, seed := range seeds {
		f.Add(seed)
	}
	f.Fuzz(func(t *testing.T, data []byte) {
		if len(data) > 256*1024 {
			data = data[:256*1024]
		}
		parent := t.TempDir()
		output := filepath.Join(parent, "result")
		outside := filepath.Join(parent, "outside-sentinel")
		if err := os.WriteFile(outside, []byte("sentinel"), 0600); err != nil {
			t.Fatal(err)
		}
		outsideBefore := snapshotOutsideOutput(t, parent, output)
		result, err := UnpackWxapkg(data, output, false)
		if err != nil {
			if outputExists, statErr := pathExists(output); statErr != nil {
				t.Fatalf("inspect output after rejected package: %v", statErr)
			} else if outputExists {
				assertOnlyRegularFilesUnderRoot(t, output)
			}
			if got, readErr := os.ReadFile(outside); readErr != nil || string(got) != "sentinel" {
				t.Fatalf("rejected package altered adjacent sentinel: content=%q err=%v", got, readErr)
			}
			assertOutsideOutputUnchanged(t, parent, output, outsideBefore)
			return
		}
		if result == nil || !result.Success || result.FileCount != len(result.Files) {
			t.Fatalf("successful unpack has inconsistent result: %#v", result)
		}
		seen := make(map[string]model.FileEntry, len(result.Files))
		for _, entry := range result.Files {
			target, err := storage.SafePackageOutputPath(output, entry.Name)
			if err != nil {
				t.Fatalf("successful result contains unsafe path %q: %v", entry.Name, err)
			}
			if first, duplicate := seen[target]; duplicate && !sameFileData(data, first, entry) {
				t.Fatalf("successful result aliases %q with divergent content", target)
			}
			seen[target] = entry
			info, err := os.Lstat(target)
			if err != nil || !info.Mode().IsRegular() || info.Mode()&os.ModeSymlink != 0 {
				t.Fatalf("successful result target is not a regular file: path=%q info=%v err=%v", target, info, err)
			}
		}
		assertOnlyRegularFilesUnderRoot(t, output)
		if got, readErr := os.ReadFile(outside); readErr != nil || string(got) != "sentinel" {
			t.Fatalf("package altered adjacent sentinel: content=%q err=%v", got, readErr)
		}
		assertOutsideOutputUnchanged(t, parent, output, outsideBefore)
	})
}

func snapshotOutsideOutput(t *testing.T, parent, output string) map[string]string {
	t.Helper()
	snapshot := map[string]string{}
	err := filepath.WalkDir(parent, func(path string, entry os.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if path == output {
			return filepath.SkipDir
		}
		if path == parent {
			return nil
		}
		relative, err := filepath.Rel(parent, path)
		if err != nil {
			return err
		}
		info, err := entry.Info()
		if err != nil {
			return err
		}
		value := info.Mode().String()
		if info.Mode().IsRegular() {
			content, err := os.ReadFile(path)
			if err != nil {
				return err
			}
			value += ":" + string(content)
		} else if info.Mode()&os.ModeSymlink != 0 {
			target, err := os.Readlink(path)
			if err != nil {
				return err
			}
			value += ":" + target
		}
		snapshot[relative] = value
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	return snapshot
}

func assertOutsideOutputUnchanged(t *testing.T, parent, output string, before map[string]string) {
	t.Helper()
	after := snapshotOutsideOutput(t, parent, output)
	if !reflect.DeepEqual(after, before) {
		t.Fatalf("unpack changed paths outside output root: before=%v after=%v", before, after)
	}
}

func pathExists(path string) (bool, error) {
	_, err := os.Lstat(path)
	if err == nil {
		return true, nil
	}
	if os.IsNotExist(err) {
		return false, nil
	}
	return false, err
}

func FuzzUnpackDuplicateNormalizedPathsByContent(f *testing.F) {
	f.Add(uint8(0), []byte("same"), []byte("same"))
	f.Add(uint8(1), []byte("first"), []byte("other"))
	f.Add(uint8(2), []byte{}, []byte{})
	f.Fuzz(func(t *testing.T, alias uint8, first, second []byte) {
		if len(first) > 2048 || len(second) > 2048 {
			t.Skip()
		}
		names := [][2]string{
			{"pages/a.js", "pages/a.js"},
			{"pages/x/../a.js", "pages/a.js"},
			{"pages/a/../a.js", "pages/a.js"},
		}
		pair := names[int(alias)%len(names)]
		output := t.TempDir()
		target, pathErr := storage.SafePackageOutputPath(output, pair[0])
		if pathErr != nil {
			t.Fatalf("invalid fixed test path: %v", pathErr)
		}
		data := buildDuplicatedWxapkg(t,
			[]string{"app.json", pair[0], pair[1]},
			[][]byte{[]byte(`{"pages":[]}`), first, second},
		)
		result, err := UnpackWxapkg(data, output, false)
		if !bytes.Equal(first, second) {
			if err == nil {
				t.Fatal("divergent duplicate path was accepted")
			}
			return
		}
		if err != nil {
			t.Fatalf("identical duplicate content rejected: %v", err)
		}
		if result.FileCount != 3 || len(result.Files) != 3 {
			t.Fatalf("result count = (%d,%d), want duplicate metadata count 3", result.FileCount, len(result.Files))
		}
		got, err := os.ReadFile(target)
		if err != nil || !bytes.Equal(got, first) {
			t.Fatalf("kept duplicate content = %q, err=%v; want first content %q", got, err, first)
		}
	})
}

func FuzzUnpackAcceptedRangesStayInsideDeclaredBody(f *testing.F) {
	bodyStart := uint32(14 + 4 + 4 + len("app.js") + 8)
	for _, offset := range []uint32{0, 14, bodyStart - 1, bodyStart, bodyStart + 3, bodyStart + 4, ^uint32(0)} {
		for _, size := range []uint32{0, 1, 4, ^uint32(0)} {
			f.Add(offset, size, []byte("tail"))
		}
	}
	f.Fuzz(func(t *testing.T, offset, size uint32, trailing []byte) {
		if len(trailing) > 4096 {
			t.Skip()
		}
		data := testutil.MustBuildWxapkg(map[string]string{"app.js": "body"})
		indexLength := binary.BigEndian.Uint32(data[5:9])
		declaredBodyLength := binary.BigEndian.Uint32(data[9:13])
		bodyStart := uint64(14) + uint64(indexLength)
		bodyEnd := bodyStart + uint64(declaredBodyLength)
		entryOffset := 14 + 4 + 4 + len("app.js")
		binary.BigEndian.PutUint32(data[entryOffset:entryOffset+4], offset)
		binary.BigEndian.PutUint32(data[entryOffset+4:entryOffset+8], size)
		data = append(data, trailing...)

		output := t.TempDir()
		result, err := UnpackWxapkg(data, output, false)
		if err != nil {
			return
		}
		if result == nil || len(result.Files) != 1 {
			t.Fatalf("successful unpack has unexpected result: %#v", result)
		}
		entry := result.Files[0]
		start := uint64(entry.Offset)
		end := start + uint64(entry.Size)
		if start < bodyStart || end > bodyEnd {
			t.Fatalf("accepted entry range [%d,%d) outside declared body [%d,%d)", start, end, bodyStart, bodyEnd)
		}
		got, err := os.ReadFile(filepath.Join(output, "app.js"))
		if err != nil {
			t.Fatal(err)
		}
		if !bytes.Equal(got, data[start:end]) {
			t.Fatalf("extracted content differs from accepted body range: got=%q range=%q", got, data[start:end])
		}
	})
}

func FuzzSameFileDataIsTotalForUint32Ranges(f *testing.F) {
	f.Add(uint32(0), uint32(0), uint32(0), uint32(0), []byte("data"))
	f.Add(uint32(1), uint32(4), uint32(0), uint32(4), []byte("same"))
	f.Add(^uint32(0), ^uint32(0), ^uint32(0), ^uint32(0), []byte("x"))
	f.Fuzz(func(t *testing.T, firstOffset, firstSize, secondOffset, secondSize uint32, data []byte) {
		if len(data) > 4096 {
			t.Skip()
		}
		first := model.FileEntry{Offset: firstOffset, Size: firstSize}
		second := model.FileEntry{Offset: secondOffset, Size: secondSize}
		got := sameFileData(data, first, second)
		firstEnd := uint64(firstOffset) + uint64(firstSize)
		secondEnd := uint64(secondOffset) + uint64(secondSize)
		valid := firstEnd <= uint64(len(data)) && secondEnd <= uint64(len(data))
		want := valid && firstSize == secondSize && bytes.Equal(
			data[int(uint64(firstOffset)):int(firstEnd)],
			data[int(uint64(secondOffset)):int(secondEnd)],
		)
		if got != want {
			t.Fatalf("sameFileData ranges (%d,%d), (%d,%d) over %d bytes = %v, want %v",
				firstOffset, firstSize, secondOffset, secondSize, len(data), got, want)
		}
	})
}

func assertOnlyRegularFilesUnderRoot(t *testing.T, output string) {
	t.Helper()
	if runtime.GOOS == "windows" {
		return
	}
	if err := filepath.Walk(output, func(path string, info os.FileInfo, err error) error {
		if err != nil {
			return err
		}
		if info.Mode()&os.ModeSymlink != 0 {
			t.Fatalf("output contains symlink: %q", path)
		}
		if path != output && !info.IsDir() && !info.Mode().IsRegular() {
			t.Fatalf("output contains non-regular file: %q mode=%v", path, info.Mode())
		}
		return nil
	}); err != nil {
		t.Fatal(err)
	}
}
