package decrypt

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/pbkdf2"
	"crypto/sha1"
	"encoding/binary"
	"errors"
	"fmt"
	"regexp"
)

const (
	Salt              = "saltiest"
	IV                = "the iv: 16 bytes"
	FileHeader        = "V1MMWX"
	DefaultXORKey     = 0x66
	Iterations        = 1000
	KeyLength         = 32
	maxWxapkgFiles    = 100_000
	maxWxapkgNameSize = 4 * 1024
)

var (
	ErrNeedAppID     = errors.New("encrypted package requires appID")
	ErrBadAppID      = errors.New("invalid appID format")
	ErrInvalidHeader = errors.New("invalid wxapkg header")
	ErrWrongAppID    = errors.New("appID does not match encrypted package")
	appIDPattern     = regexp.MustCompile(`^wx[a-f0-9]{16}$`)
)

type EncryptionMode string

const (
	EncryptionUnknown   EncryptionMode = "unknown"
	EncryptionEncrypted EncryptionMode = "encrypted"
	EncryptionPlain     EncryptionMode = "plain"
)

func DetectEncryptionMode(data []byte) EncryptionMode {
	switch {
	case IsEncrypted(data):
		return EncryptionEncrypted
	case IsDecrypted(data):
		return EncryptionPlain
	default:
		return EncryptionUnknown
	}
}

func IsDecrypted(data []byte) bool {
	if len(data) < 14 {
		return false
	}
	return data[0] == 0xBE && data[13] == 0xED
}

func IsEncrypted(data []byte) bool {
	if len(data) < len(FileHeader) {
		return false
	}
	return string(data[:len(FileHeader)]) == FileHeader
}

func ValidateHeader(data []byte) error {
	if len(data) < len(FileHeader) {
		return ErrInvalidHeader
	}
	if string(data[:len(FileHeader)]) != FileHeader {
		return ErrInvalidHeader
	}
	return nil
}

func ValidateAppID(appID string) error {
	if !appIDPattern.MatchString(appID) {
		return ErrBadAppID
	}
	return nil
}

func DecryptWxapkg(data []byte, appID string) ([]byte, error) {
	if IsDecrypted(data) {
		return data, nil
	}
	if IsEncrypted(data) && appID == "" {
		return nil, ErrNeedAppID
	}
	if appID != "" {
		if err := ValidateAppID(appID); err != nil {
			return nil, err
		}
	}
	if err := ValidateHeader(data); err != nil {
		return nil, err
	}

	salt := []byte(Salt)
	iv := []byte(IV)
	key, err := pbkdf2.Key(sha1.New, appID, salt, Iterations, KeyLength)
	if err != nil {
		return nil, fmt.Errorf("derive decryption key: %w", err)
	}

	headerLen := len(FileHeader)
	if len(data) < headerLen+1024 {
		return nil, fmt.Errorf("file too small to decrypt")
	}

	block, err := aes.NewCipher(key)
	if err != nil {
		return nil, fmt.Errorf("AES cipher creation failed: %w", err)
	}

	mode := cipher.NewCBCDecrypter(block, iv)
	decrypted1024 := make([]byte, 1024)
	mode.CryptBlocks(decrypted1024, data[headerLen:headerLen+1024])

	xorKey := DefaultXORKey
	if len(appID) >= 2 {
		xorKey = int(appID[len(appID)-2])
	}

	remainingLen := len(data) - 1024 - headerLen
	result := make([]byte, 1023+remainingLen)
	copy(result, decrypted1024[:1023])
	for i := 0; i < remainingLen; i++ {
		result[1023+i] = data[1024+headerLen+i] ^ byte(xorKey)
	}
	if err := validateWxapkgStructure(result); err != nil {
		// AES-CBC does not authenticate the ciphertext. A structurally invalid
		// plaintext therefore means either a wrong AppID or a damaged package;
		// keep both cases under the same user-visible classification.
		return nil, fmt.Errorf("%w: decrypted wxapkg structure is invalid: %v", ErrWrongAppID, err)
	}

	return result, nil
}

// validateWxapkgStructure checks enough of the decrypted package to reject
// random AES-CBC output before it reaches the filesystem unpacker. The full
// extractor still performs its own validation and remains the final authority.
func validateWxapkgStructure(data []byte) error {
	if len(data) < 14 || data[0] != 0xBE || data[13] != 0xED {
		return ErrInvalidHeader
	}
	indexInfoLength := binary.BigEndian.Uint32(data[5:9])
	bodyInfoLength := binary.BigEndian.Uint32(data[9:13])
	if indexInfoLength < 4 {
		return fmt.Errorf("invalid index length: %d", indexInfoLength)
	}
	indexEnd := uint64(14) + uint64(indexInfoLength)
	packageEnd := indexEnd + uint64(bodyInfoLength)
	if indexEnd > uint64(len(data)) || packageEnd != uint64(len(data)) {
		return fmt.Errorf("package sections do not match decrypted data length")
	}

	index := data[14:int(indexEnd)]
	fileCount := binary.BigEndian.Uint32(index[:4])
	if fileCount > maxWxapkgFiles || uint64(fileCount)*12 > uint64(len(index)-4) {
		return fmt.Errorf("invalid file count: %d", fileCount)
	}
	cursor := 4
	for i := uint32(0); i < fileCount; i++ {
		if cursor+4 > len(index) {
			return fmt.Errorf("truncated file name length at index %d", i)
		}
		nameLen := binary.BigEndian.Uint32(index[cursor : cursor+4])
		cursor += 4
		if nameLen == 0 || nameLen > maxWxapkgNameSize || uint64(nameLen)+8 > uint64(len(index)-cursor) {
			return fmt.Errorf("invalid file name metadata at index %d", i)
		}
		cursor += int(nameLen)
		offset := binary.BigEndian.Uint32(index[cursor : cursor+4])
		size := binary.BigEndian.Uint32(index[cursor+4 : cursor+8])
		cursor += 8
		fileEnd := uint64(offset) + uint64(size)
		if uint64(offset) < indexEnd || fileEnd > packageEnd {
			return fmt.Errorf("file data range is outside package at index %d", i)
		}
	}
	if cursor != len(index) {
		return fmt.Errorf("index contains %d trailing bytes", len(index)-cursor)
	}
	return nil
}
