package service

import (
	"bytes"
	"testing"
)

func TestIsTextFileBoundaries(t *testing.T) {
	for _, test := range []struct {
		name string
		data []byte
		want bool
	}{
		{"empty", nil, true},
		{"text", []byte("a\tb\nc\r"), true},
		{"utf8", []byte("页面"), true},
		{"nul", []byte{'a', 0}, false},
		{"escape", []byte{'a', 0x1b}, false},
		{"control-after-512", append(bytes.Repeat([]byte{'a'}, 512), 0), true},
	} {
		t.Run(test.name, func(t *testing.T) {
			if got := isTextFile(test.data); got != test.want {
				t.Fatalf("isTextFile=%v want %v", got, test.want)
			}
		})
	}
}

func TestBeautifyContentDoesNotMutateBinaryOrUnknownFiles(t *testing.T) {
	previous := beautifyService
	beautifyService = nil
	t.Cleanup(func() { beautifyService = previous })

	binary := []byte{'a', 0, 'b'}
	if got := beautifyContent(binary, "page.js"); !bytes.Equal(got, binary) {
		t.Fatalf("binary content changed: %v", got)
	}
	unknown := []byte("plain text")
	if got := beautifyContent(unknown, "page.bin"); !bytes.Equal(got, unknown) {
		t.Fatalf("unknown extension changed: %q", got)
	}
	js := []byte("Page({})")
	if got := beautifyContent(js, "page.js"); !bytes.Equal(got, js) {
		t.Fatalf("disabled formatter changed JS: %q", got)
	}
	formatted := beautifyContent([]byte(`{"a":1}`), "page.json")
	if !bytes.Contains(formatted, []byte("\n")) {
		t.Fatalf("JSON was not formatted: %q", formatted)
	}
}

func TestBeautifyStatusWithoutSidecar(t *testing.T) {
	previous := beautifyService
	beautifyService = nil
	t.Cleanup(func() { beautifyService = previous })
	status := BeautifyStatus()
	if status["enabled"] != false || status["healthy"] != false {
		t.Fatalf("unexpected disabled status: %#v", status)
	}
}
