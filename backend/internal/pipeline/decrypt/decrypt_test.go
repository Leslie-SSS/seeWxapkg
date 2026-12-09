package decrypt

import (
	"bytes"
	"crypto/aes"
	"crypto/cipher"
	"crypto/pbkdf2"
	"crypto/sha1"
	"encoding/binary"
	"errors"
	"sort"
	"strings"
	"testing"

	"github.com/keepbuild/seewxapkg/tests/testutil"
)

const testAppID = "wx0123456789abcdef"

func TestDecryptWxapkgRoundTrip(t *testing.T) {
	plain := testutil.MustBuildWxapkg(map[string]string{
		"app.json":      `{"pages":["pages/a"]}`,
		"pages/a.js":    `Page({})`,
		"pages/blob.js": strings.Repeat("a", 2048),
	})
	encrypted, err := encryptFixture(plain, testAppID)
	if err != nil {
		t.Fatal(err)
	}
	decrypted, err := DecryptWxapkg(encrypted, testAppID)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(decrypted, plain) {
		t.Fatalf("decrypted bytes differ: got %d want %d", len(decrypted), len(plain))
	}
}

func TestDecryptWxapkgErrors(t *testing.T) {
	plain := testutil.MustBuildWxapkg(map[string]string{"app.js": `App({})`, "blob.js": strings.Repeat("b", 2048)})
	encrypted, err := encryptFixture(plain, testAppID)
	if err != nil {
		t.Fatal(err)
	}
	for _, test := range []struct {
		name  string
		data  []byte
		appID string
		want  error
	}{
		{name: "needs appID", data: encrypted, want: ErrNeedAppID},
		{name: "bad appID", data: encrypted, appID: "bad", want: ErrBadAppID},
		{name: "wrong appID", data: encrypted, appID: "wx0123456789abcdee", want: ErrWrongAppID},
		{name: "invalid header", data: []byte("plain"), want: ErrInvalidHeader},
	} {
		t.Run(test.name, func(t *testing.T) {
			if _, err := DecryptWxapkg(test.data, test.appID); !errors.Is(err, test.want) {
				t.Fatalf("error = %v, want %v", err, test.want)
			}
		})
	}
	if got, err := DecryptWxapkg(plain, "bad"); err != nil || !bytes.Equal(got, plain) {
		t.Fatalf("plain package was not returned unchanged: len=%d err=%v", len(got), err)
	}
}

func FuzzDecryptWxapkgNeverPanics(f *testing.F) {
	f.Add([]byte("plain"), "")
	f.Add([]byte("V1MMWX"), testAppID)
	f.Add(bytes.Repeat([]byte{0xBE}, 32), "wx0123456789abcdef")
	f.Fuzz(func(t *testing.T, data []byte, appID string) {
		if len(data) > 128*1024 || len(appID) > 64 {
			t.Skip()
		}
		_, _ = DecryptWxapkg(data, appID)
	})
}

func FuzzValidateWxapkgStructureAcceptedMeansBounded(f *testing.F) {
	f.Add(buildWxapkgForStructureTest(nil))
	f.Add(buildWxapkgForStructureTest(map[string]string{"a.js": "App"}))
	f.Fuzz(func(t *testing.T, data []byte) {
		if len(data) > 128*1024 {
			t.Skip()
		}
		if err := validateWxapkgStructure(data); err != nil {
			return
		}
		if len(data) < 14 || data[0] != 0xBE || data[13] != 0xED {
			t.Fatal("accepted structure without wxapkg markers")
		}
		indexEnd := uint64(14) + uint64(data[5])<<24 + uint64(data[6])<<16 + uint64(data[7])<<8 + uint64(data[8])
		packageEnd := indexEnd + uint64(data[9])<<24 + uint64(data[10])<<16 + uint64(data[11])<<8 + uint64(data[12])
		if packageEnd != uint64(len(data)) || indexEnd > uint64(len(data)) {
			t.Fatal("accepted structure with inconsistent sections")
		}
		index := data[14:int(indexEnd)]
		fileCount := uint64(index[0])<<24 | uint64(index[1])<<16 | uint64(index[2])<<8 | uint64(index[3])
		cursor := 4
		for i := uint64(0); i < fileCount; i++ {
			if cursor+4 > len(index) {
				t.Fatal("accepted structure with truncated name length")
			}
			nameLen := int(uint64(index[cursor])<<24 | uint64(index[cursor+1])<<16 | uint64(index[cursor+2])<<8 | uint64(index[cursor+3]))
			cursor += 4 + nameLen
			if cursor+8 > len(index) {
				t.Fatal("accepted structure with truncated file metadata")
			}
			offset := uint64(index[cursor])<<24 | uint64(index[cursor+1])<<16 | uint64(index[cursor+2])<<8 | uint64(index[cursor+3])
			size := uint64(index[cursor+4])<<24 | uint64(index[cursor+5])<<16 | uint64(index[cursor+6])<<8 | uint64(index[cursor+7])
			cursor += 8
			if offset < indexEnd || offset+size > packageEnd {
				t.Fatal("accepted file range outside package")
			}
		}
		if cursor != len(index) {
			t.Fatal("accepted structure with trailing index bytes")
		}
	})
}

func buildWxapkgForStructureTest(files map[string]string) []byte {
	names := make([]string, 0, len(files))
	for name := range files {
		names = append(names, name)
	}
	sort.Strings(names)
	indexSize := 4
	bodySize := 0
	for _, name := range names {
		indexSize += 4 + len(name) + 8
		bodySize += len(files[name])
	}
	data := make([]byte, 14+indexSize+bodySize)
	data[0] = 0xBE
	binary.BigEndian.PutUint32(data[5:9], uint32(indexSize))
	binary.BigEndian.PutUint32(data[9:13], uint32(bodySize))
	data[13] = 0xED
	binary.BigEndian.PutUint32(data[14:18], uint32(len(names)))
	cursor := 18
	bodyOffset := 14 + indexSize
	for _, name := range names {
		binary.BigEndian.PutUint32(data[cursor:cursor+4], uint32(len(name)))
		cursor += 4
		copy(data[cursor:], name)
		cursor += len(name)
		binary.BigEndian.PutUint32(data[cursor:cursor+4], uint32(bodyOffset))
		binary.BigEndian.PutUint32(data[cursor+4:cursor+8], uint32(len(files[name])))
		cursor += 8
		copy(data[bodyOffset:], files[name])
		bodyOffset += len(files[name])
	}
	return data
}

func TestWxapkgStructureFuzzSeedsAreAccepted(t *testing.T) {
	for name, data := range map[string][]byte{
		"empty":    buildWxapkgForStructureTest(nil),
		"one-file": buildWxapkgForStructureTest(map[string]string{"a.js": "App"}),
	} {
		if err := validateWxapkgStructure(data); err != nil {
			t.Fatalf("%s seed rejected: %v", name, err)
		}
	}
}

func encryptFixture(plain []byte, appID string) ([]byte, error) {
	if len(plain) < 1023 {
		return nil, errors.New("fixture too small")
	}
	key, err := pbkdf2.Key(sha1.New, appID, []byte(Salt), Iterations, KeyLength)
	if err != nil {
		return nil, err
	}
	block, err := aes.NewCipher(key)
	if err != nil {
		return nil, err
	}
	first := make([]byte, 1024)
	copy(first, plain[:1023])
	cipher.NewCBCEncrypter(block, []byte(IV)).CryptBlocks(first, first)
	xorKey := byte(appID[len(appID)-2])
	result := make([]byte, len(FileHeader)+len(first)+len(plain)-1023)
	copy(result, FileHeader)
	copy(result[len(FileHeader):], first)
	for i, value := range plain[1023:] {
		result[len(FileHeader)+len(first)+i] = value ^ xorKey
	}
	return result, nil
}
