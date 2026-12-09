package storage

import (
	"fmt"
	"os"
	"path/filepath"
	"testing"
)

func BenchmarkZipDirWithPrefixEntries(b *testing.B) {
	source := filepath.Join(b.TempDir(), "source")
	payload := make([]byte, 1024)
	for index := range payload {
		payload[index] = byte('a' + index%26)
	}
	for page := 0; page < 500; page++ {
		directory := filepath.Join(source, "pages", fmt.Sprintf("p%04d", page))
		if err := os.MkdirAll(directory, 0700); err != nil {
			b.Fatal(err)
		}
		for _, ext := range []string{"js", "wxml", "wxss", "json"} {
			if err := os.WriteFile(filepath.Join(directory, "index."+ext), payload, 0600); err != nil {
				b.Fatal(err)
			}
		}
	}
	destinationRoot := b.TempDir()
	b.ResetTimer()
	for index := 0; index < b.N; index++ {
		b.StopTimer()
		destination := filepath.Join(destinationRoot, fmt.Sprintf("result-%d.zip", index))
		b.StartTimer()
		if _, err := ZipDirWithPrefixEntries(source, destination, "src"); err != nil {
			b.Fatal(err)
		}
		b.StopTimer()
		_ = os.Remove(destination)
		b.StartTimer()
	}
}
