package recover

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	pkg "github.com/keepbuild/seewxapkg/internal/domain/pkg"
)

func TestRecoverJSGameWithoutWorkersDoesNotFailPerPage(t *testing.T) {
	outDir := t.TempDir()
	reportsDir := t.TempDir()
	normalized := &pkg.NormalizedPackage{
		Profile: pkg.PackageProfile{IsGamePackage: true},
		Pages: []pkg.PageIR{
			{Path: "pages/game/index"},
			{Path: "pages/home/index"},
		},
		Scripts: []pkg.ScriptIR{{Path: "game.js", Content: "GameGlobal.init()", Source: "native"}},
	}

	result, err := RecoverJS(normalized, outDir, reportsDir)
	if err != nil {
		t.Fatal(err)
	}
	if !result.Success {
		t.Fatalf("game package without workers was marked failed: %#v", result)
	}
	if result.Recovered != 1 || result.Native != 1 || len(result.Files) != 1 || result.Files[0].Path != "game.js" {
		t.Fatalf("game.js recovery counts/files = recovered %d native %d files %#v, want one recovered game.js", result.Recovered, result.Native, result.Files)
	}
	if !result.Partial {
		t.Fatalf("game package with page scripts absent must remain partial: %#v", result)
	}
	missingPagesDiagnostic := false
	for _, diagnostic := range result.Diagnostics {
		if diagnostic.Code == "recover.js.game.pages_missing" {
			missingPagesDiagnostic = true
		}
		if diagnostic.Code == "recover.js.page.missing" || diagnostic.Code == "recover.js.page.missing_runtime" {
			t.Fatalf("game package emitted per-page missing-JS diagnostic instead of a summary: %#v", diagnostic)
		}
	}
	if !missingPagesDiagnostic {
		t.Fatalf("game missing-page summary diagnostic absent: %#v", result.Diagnostics)
	}
	if data, err := os.ReadFile(filepath.Join(outDir, "game.js")); err != nil || string(data) != "GameGlobal.init()" {
		t.Fatalf("game.js output = %q, err=%v", data, err)
	}
}

func TestRecoverJSGameMissingEntryDoesNotClaimSuccess(t *testing.T) {
	result, err := RecoverJS(&pkg.NormalizedPackage{Profile: pkg.PackageProfile{IsGamePackage: true}, Pages: []pkg.PageIR{{Path: "page"}}, Scripts: []pkg.ScriptIR{{Path: "utils.js", Content: "x", Source: "native"}}}, t.TempDir(), t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	if result.Success || !result.Partial {
		t.Fatalf("missing entry must not succeed: %#v", result)
	}
}

func TestRecoverJSDiagnosticPreservesGamePageAndChunk(t *testing.T) {
	result, err := RecoverJS(&pkg.NormalizedPackage{Profile: pkg.PackageProfile{IsGamePackage: true}, Pages: []pkg.PageIR{{Path: "p", RuntimeChunk: "c1"}, {Path: "q", RuntimeChunk: "c2"}}, Scripts: []pkg.ScriptIR{{Path: "game.js", Content: "x", Source: "native"}}}, t.TempDir(), t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	if len(result.Diagnostics) != 2 || result.Diagnostics[0].File != "p" || result.Diagnostics[1].File != "q" || result.Diagnostics[0].Metadata["runtimeChunk"] != "c1" || result.Diagnostics[1].Metadata["runtimeChunk"] != "c2" {
		t.Fatalf("page diagnostics lost: %#v", result.Diagnostics)
	}
}

func TestRecoverJSGameWithoutScriptsKeepsFailureAndUsesNeutralDiagnostic(t *testing.T) {
	result, err := RecoverJS(&pkg.NormalizedPackage{
		Profile: pkg.PackageProfile{IsGamePackage: true},
		Pages:   []pkg.PageIR{{Path: "pages/game/index"}},
	}, t.TempDir(), t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	if result.Success || result.Recovered != 0 {
		t.Fatalf("game without scripts must remain unsuccessful with zero recovered files: %#v", result)
	}
	if !result.Partial {
		t.Fatalf("game without page JS should be partial: %#v", result)
	}
	if len(result.Diagnostics) != 2 || result.Diagnostics[0].Code != "recover.js.game.entry_missing" || result.Diagnostics[1].Message != "小游戏页面 JS 未恢复" || result.Diagnostics[1].File != "pages/game/index" {
		t.Fatalf("game without game.js must use truthful entry and page diagnostics: %#v", result.Diagnostics)
	}
}

func TestRecoverJSReportMatchesFailureWithNoScripts(t *testing.T) {
	dir := t.TempDir()
	result, err := RecoverJS(&pkg.NormalizedPackage{Profile: pkg.PackageProfile{IsGamePackage: true}, Pages: []pkg.PageIR{{Path: "page"}}}, t.TempDir(), dir)
	if err != nil {
		t.Fatal(err)
	}
	data, err := os.ReadFile(result.ReportPath)
	if err != nil {
		t.Fatal(err)
	}
	var persisted JSRecoveryResult
	if err := json.Unmarshal(data, &persisted); err != nil {
		t.Fatal(err)
	}
	if persisted.Success != result.Success {
		t.Fatalf("report success=%v, result success=%v", persisted.Success, result.Success)
	}
}

func TestRecoverJSGameDoesNotClaimUnrelatedExistingEntry(t *testing.T) {
	out := t.TempDir()
	if err := os.WriteFile(filepath.Join(out, "game.js"), []byte("old"), 0600); err != nil {
		t.Fatal(err)
	}
	result, err := RecoverJS(&pkg.NormalizedPackage{Profile: pkg.PackageProfile{IsGamePackage: true}, Pages: []pkg.PageIR{{Path: "page"}}}, out, t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	if len(result.Diagnostics) != 2 || result.Diagnostics[0].Code != "recover.js.game.entry_missing" || result.Diagnostics[1].Message != "小游戏页面 JS 未恢复" {
		t.Fatalf("unrelated file must not claim entry recovered: %#v", result.Diagnostics)
	}
}

func TestRecoverJSGameWithEmptyGameJSUsesNeutralDiagnostic(t *testing.T) {
	result, err := RecoverJS(&pkg.NormalizedPackage{
		Profile: pkg.PackageProfile{IsGamePackage: true},
		Pages:   []pkg.PageIR{{Path: "pages/game/index"}},
		Scripts: []pkg.ScriptIR{{Path: "game.js", Content: "", Source: "native"}},
	}, t.TempDir(), t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	if result.Success || result.Recovered != 0 {
		t.Fatalf("empty game.js must not count as recovered: %#v", result)
	}
	if len(result.Diagnostics) != 2 || result.Diagnostics[0].Code != "recover.js.game.entry_missing" || result.Diagnostics[1].Message != "小游戏页面 JS 未恢复" || result.Diagnostics[1].File != "pages/game/index" {
		t.Fatalf("empty game.js must use truthful entry and page diagnostics: %#v", result.Diagnostics)
	}
}

func TestRecoverJSGameWithWorkersKeepsRecoveredFilesAndPartial(t *testing.T) {
	outDir := t.TempDir()
	normalized := &pkg.NormalizedPackage{
		Profile: pkg.PackageProfile{IsGamePackage: true},
		Pages:   []pkg.PageIR{{Path: "pages/game/index"}},
		Scripts: []pkg.ScriptIR{
			{Path: "game.js", Content: "GameGlobal.init()", Source: "native"},
			{Path: "workers.js", Content: "worker()", Source: "native"},
		},
	}

	result, err := RecoverJS(normalized, outDir, t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	if !result.Success || result.Recovered != 2 || result.Native != 2 || !result.Partial {
		t.Fatalf("game with workers should succeed with recovered scripts and partial app entry: %#v", result)
	}
}

func TestRecoverJSGameMissingEntryWithoutPagesFails(t *testing.T) {
	result, err := RecoverJS(&pkg.NormalizedPackage{
		Profile: pkg.PackageProfile{IsGamePackage: true},
		Scripts: []pkg.ScriptIR{{Path: "utils.js", Content: "x", Source: "native"}},
	}, t.TempDir(), t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	if result.Success || !result.Partial {
		t.Fatalf("game without entry must fail even with no inferred pages: %#v", result)
	}
}

func TestRecoverJSNonGameWorkersRuntimeKeepsMissingAppPartial(t *testing.T) {
	result, err := RecoverJS(&pkg.NormalizedPackage{
		Pages: []pkg.PageIR{{Path: "pages/home", ScriptPath: "pages/home.js"}},
		Scripts: []pkg.ScriptIR{
			{Path: "pages/home.js", Content: "Page({})", Source: "native"},
			{Path: "workers.js", Content: "worker()", Source: "native"},
		},
	}, t.TempDir(), t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	if !result.Success || !result.Partial {
		t.Fatalf("workers runtime with missing app.js must preserve partial semantics: %#v", result)
	}
	found := false
	for _, diagnostic := range result.Diagnostics {
		if diagnostic.Code == "recover.js.app.missing" {
			found = true
		}
	}
	if !found {
		t.Fatalf("missing app.js diagnostic absent: %#v", result.Diagnostics)
	}
}

func TestRecoverJSGameWithWorkersDoesNotRequireAppEntry(t *testing.T) {
	result, err := RecoverJS(&pkg.NormalizedPackage{
		Profile: pkg.PackageProfile{IsGamePackage: true},
		Scripts: []pkg.ScriptIR{
			{Path: "game.js", Content: "GameGlobal.init()", Source: "native"},
			{Path: "workers.js", Content: "worker()", Source: "native"},
		},
	}, t.TempDir(), t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	for _, diagnostic := range result.Diagnostics {
		if diagnostic.Code == "recover.js.app.missing" {
			t.Fatalf("game must not require app.js: %#v", result.Diagnostics)
		}
	}
}

func TestRecoverJSNonGameWorkersRuntimeDoesNotClaimMissingPageEntry(t *testing.T) {
	result, err := RecoverJS(&pkg.NormalizedPackage{
		Pages: []pkg.PageIR{{Path: "pages/home", ScriptPath: "pages/home.js"}},
		Scripts: []pkg.ScriptIR{
			{Path: "pages/home.js", Content: "Page({})", Source: "native"},
			{Path: "workers.js", Content: "worker()", Source: "native"},
		},
	}, t.TempDir(), t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	for _, diagnostic := range result.Diagnostics {
		if diagnostic.Code == "recover.js.app.missing" && strings.Contains(diagnostic.Message, "页面入口") {
			t.Fatalf("workers-only diagnostic must not claim page entry missing: %#v", diagnostic)
		}
	}
}

func TestRecoverJSNonGameMissingPageWithoutRuntimeStillFails(t *testing.T) {
	outDir := t.TempDir()
	normalized := &pkg.NormalizedPackage{
		Pages: []pkg.PageIR{
			{Path: "pages/home/index", ScriptPath: "pages/home/index.js"},
			{Path: "pages/missing/index"},
		},
		Scripts: []pkg.ScriptIR{{Path: "pages/home/index.js", Content: "Page({})", Source: "native"}},
	}

	result, err := RecoverJS(normalized, outDir, t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	if result.Success || !result.Partial {
		t.Fatalf("ordinary package with missing page and no runtime must remain failed/partial: %#v", result)
	}
	found := false
	for _, diagnostic := range result.Diagnostics {
		if diagnostic.Code == "recover.js.page.missing" {
			found = true
		}
	}
	if !found {
		t.Fatalf("ordinary package missing page diagnostic absent: %#v", result.Diagnostics)
	}
}
