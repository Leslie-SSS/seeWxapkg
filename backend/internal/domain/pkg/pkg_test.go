package pkg

import "testing"

func TestSupportsNativeRecoveryIsAnyOfFiveMarkers(t *testing.T) {
	markers := []struct {
		name string
		set  func(*PackageProfile)
	}{
		{"app-config", func(p *PackageProfile) { p.HasAppConfigJSON = true }},
		{"app-service", func(p *PackageProfile) { p.HasAppServiceJS = true }},
		{"page-frame-html", func(p *PackageProfile) { p.HasPageFrameHTML = true }},
		{"page-frame-js", func(p *PackageProfile) { p.HasPageFrameJS = true }},
		{"app-wxss", func(p *PackageProfile) { p.HasAppWxssJS = true }},
	}
	for mask := 0; mask < 1<<len(markers); mask++ {
		var profile PackageProfile
		want := false
		for index, marker := range markers {
			if mask&(1<<index) != 0 {
				marker.set(&profile)
				want = true
			}
		}
		if got := profile.SupportsNativeRecovery(); got != want {
			t.Fatalf("mask=%d got=%v want=%v", mask, got, want)
		}
	}
	unrelated := PackageProfile{HasWorkersJS: true}
	if unrelated.SupportsNativeRecovery() {
		t.Fatal("workers.js alone must not enable native recovery")
	}
}

func TestSupportsFallbackRecoveryRequiresMainRuntimeEntry(t *testing.T) {
	cases := []struct {
		name    string
		profile PackageProfile
		want    bool
	}{
		{"empty", PackageProfile{}, false},
		{"workers-only", PackageProfile{HasWorkersJS: true}, false},
		{"config-only", PackageProfile{HasAppConfigJSON: true}, false},
		{"app-service", PackageProfile{HasAppServiceJS: true}, true},
		{"game-js", PackageProfile{HasGameJS: true, IsGamePackage: true}, true},
	}
	for _, tc := range cases {
		if got := tc.profile.SupportsFallbackRecovery(); got != tc.want {
			t.Fatalf("%s: SupportsFallbackRecovery()=%v want %v", tc.name, got, tc.want)
		}
	}
}

func TestNewManifestIRInitializesIndependentMaps(t *testing.T) {
	first := NewManifestIR()
	second := NewManifestIR()
	maps := []map[string]interface{}{
		first.Window,
		first.TabBar,
		first.NetworkTimeout,
		first.Plugins,
		first.Permission,
		first.PreloadRule,
		first.Original,
	}
	for index, value := range maps {
		if value == nil {
			t.Fatalf("map %d is nil", index)
		}
	}
	if first.UsingComponents == nil || first.Sources == nil || first.Confidence == nil {
		t.Fatal("typed maps must be initialized")
	}
	first.Window["shared"] = true
	first.UsingComponents["x"] = "x"
	if len(second.Window) != 0 || len(second.UsingComponents) != 0 {
		t.Fatal("NewManifestIR calls share mutable maps")
	}
}

func TestDiagnosticConstructors(t *testing.T) {
	for name, build := range map[string]func() Diagnostic{
		"info":  func() Diagnostic { return Info("c", "m", "s", "f") },
		"warn":  func() Diagnostic { return Warn("c", "m", "s", "f") },
		"error": func() Diagnostic { return Error("c", "m", "s", "f") },
	} {
		got := build()
		if got.Code != "c" || got.Message != "m" || got.Stage != "s" || got.File != "f" {
			t.Fatalf("%s diagnostic fields mismatch: %#v", name, got)
		}
	}
	if Info("c", "m", "s", "f").Severity != SeverityInfo ||
		Warn("c", "m", "s", "f").Severity != SeverityWarn ||
		Error("c", "m", "s", "f").Severity != SeverityError {
		t.Fatal("diagnostic severity mismatch")
	}
}
