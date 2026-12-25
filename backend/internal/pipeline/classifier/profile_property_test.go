package classifier

import (
	"os"
	"path/filepath"
	"strconv"
	"testing"
)

func TestPackageVariantPrecedenceAcrossFeatureCombinations(t *testing.T) {
	markers := []string{"game.js", "game.json", "app-config.json", "app-service.js", "page-frame.html", "page-frame.js", "app-wxss.js", "__APP__/subpackage.js"}
	for mask := 0; mask < 1<<len(markers); mask++ {
		t.Run(strconv.Itoa(mask), func(t *testing.T) {
			dir := t.TempDir()
			for index, marker := range markers {
				if mask&(1<<index) == 0 {
					continue
				}
				path := filepath.Join(dir, filepath.FromSlash(marker))
				if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
					t.Fatal(err)
				}
				if err := os.WriteFile(path, []byte("{}"), 0600); err != nil {
					t.Fatal(err)
				}
			}
			profile, err := DetectPackageProfile([]byte{0xBE, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0xED}, dir)
			if err != nil {
				t.Fatal(err)
			}
			isGame := mask&3 != 0
			hasGameJS := mask&1 != 0
			isSubpackage := mask&128 != 0
			isWechat4x := mask&(4|16|32|64) != 0
			want := "unknown"
			switch {
			case isGame:
				want = "game"
			case isSubpackage:
				want = "subpackage"
			case isWechat4x:
				want = "wechat4x"
			default:
				want = "standard"
			}
			if profile.SuspectedVariant != want || profile.IsGamePackage != isGame || profile.HasGameJS != hasGameJS || profile.IsSubPackage != isSubpackage || profile.IsWeChat4xLike != isWechat4x {
				t.Fatalf("mask %05b profile=%#v, want variant=%s game=%v gameJS=%v subpackage=%v wechat4x=%v", mask, profile, want, isGame, hasGameJS, isSubpackage, isWechat4x)
			}
		})
	}
}
