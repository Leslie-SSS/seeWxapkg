package classifier

import (
	"io/fs"
	"path/filepath"
	"strings"

	pkg "github.com/keepbuild/seewxapkg/internal/domain/pkg"
	"github.com/keepbuild/seewxapkg/internal/pipeline/decrypt"
)

func DetectPackageProfile(data []byte, extractedDir string) (*pkg.PackageProfile, error) {
	profile := &pkg.PackageProfile{
		IsEncrypted:      decrypt.IsEncrypted(data),
		IsStandardWxapkg: decrypt.IsDecrypted(data),
		IndexFileCount:   countIndexedFiles(data),
	}

	if extractedDir != "" {
		if err := detectExtractedVariant(extractedDir, profile); err != nil {
			return nil, err
		}
	}

	profile.IsWeChat4xLike = profile.HasAppConfigJSON || profile.HasPageFrameHTML || profile.HasPageFrameJS || profile.HasAppWxssJS

	switch {
	case profile.IsGamePackage:
		profile.SuspectedVariant = "game"
	case profile.IsSubPackage:
		profile.SuspectedVariant = "subpackage"
	case profile.IsWeChat4xLike:
		profile.SuspectedVariant = "wechat4x"
	case profile.IsStandardWxapkg:
		profile.SuspectedVariant = "standard"
	case profile.IsEncrypted:
		profile.SuspectedVariant = "encrypted"
	default:
		profile.SuspectedVariant = "unknown"
	}

	return profile, nil
}

func detectExtractedVariant(extractedDir string, profile *pkg.PackageProfile) error {
	hasRootSubpackages := false
	err := filepath.WalkDir(extractedDir, func(path string, entry fs.DirEntry, err error) error {
		if err != nil || entry.IsDir() {
			return err
		}

		rel, err := filepath.Rel(extractedDir, path)
		if err != nil {
			return err
		}
		name := filepath.ToSlash(rel)

		switch name {
		case "app-config.json":
			profile.HasAppConfigJSON = true
		case "app-service.js":
			profile.HasAppServiceJS = true
		case "workers.js":
			profile.HasWorkersJS = true
		case "page-frame.html":
			profile.HasPageFrameHTML = true
		case "page-frame.js":
			profile.HasPageFrameJS = true
		case "app-wxss.js":
			profile.HasAppWxssJS = true
		case "game.json":
			// Mini-game packages ship game.js (often alongside app-config.json),
			// with no page-frame/app-wxss renderer sources.
			profile.IsGamePackage = true
		case "game.js":
			profile.IsGamePackage = true
			profile.HasGameJS = true
		}

		if isLegacySubPackagePath(name) {
			profile.IsSubPackage = true
		} else if isRootSubPackagePath(name) {
			hasRootSubpackages = true
		}
		return nil
	})
	if err != nil {
		return err
	}
	// A root subpackages/ tree is an independent subpackage only when the
	// package lacks a main runtime or native renderer bundle. Full packages
	// can legitimately contain a directory with that name alongside
	// app-service.js/game.js, app-config.json, page-frame files, etc.
	if hasRootSubpackages && !hasMainPackageMarker(profile) {
		profile.IsSubPackage = true
	}
	return nil
}

func hasMainPackageMarker(profile *pkg.PackageProfile) bool {
	return profile.SupportsNativeRecovery() || profile.HasWorkersJS || profile.IsGamePackage
}

func isLegacySubPackagePath(name string) bool {
	return strings.HasPrefix(name, "__APP__/") || strings.Contains(name, "/__APP__/")
}

func isRootSubPackagePath(name string) bool {
	return strings.HasPrefix(name, "subpackages/")
}

func countIndexedFiles(data []byte) int {
	if len(data) < 18 || data[0] != 0xBE {
		return 0
	}
	count := int(data[14])<<24 | int(data[15])<<16 | int(data[16])<<8 | int(data[17])
	if count < 0 {
		return 0
	}
	return count
}
