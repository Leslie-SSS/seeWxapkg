package service

import (
	"os"
	"path/filepath"
	"strconv"
	"sync"
	"sync/atomic"
	"testing"
)

func BenchmarkRawWriteFiveThousandSmallFiles(b *testing.B) {
	root := b.TempDir()
	payload := []byte("Page({data:{value:1}})\n")
	b.ResetTimer()
	for iteration := 0; iteration < b.N; iteration++ {
		b.StopTimer()
		destination := filepath.Join(root, strconv.Itoa(iteration))
		if err := os.MkdirAll(destination, 0700); err != nil {
			b.Fatal(err)
		}
		b.StartTimer()
		for page := 0; page < 1000; page++ {
			directory := filepath.Join(destination, "pages", "p"+strconv.Itoa(page))
			if err := os.MkdirAll(directory, 0700); err != nil {
				b.Fatal(err)
			}
			for file := 0; file < 5; file++ {
				if err := os.WriteFile(filepath.Join(directory, "f"+strconv.Itoa(file)+".txt"), payload, 0600); err != nil {
					b.Fatal(err)
				}
			}
		}
		b.StopTimer()
		if err := os.RemoveAll(destination); err != nil {
			b.Fatal(err)
		}
		b.StartTimer()
	}
}

func BenchmarkRawParallelWriteFiveThousandSmallFiles(b *testing.B) {
	root := b.TempDir()
	payload := []byte("Page({data:{value:1}})\n")
	b.ResetTimer()
	for iteration := 0; iteration < b.N; iteration++ {
		b.StopTimer()
		destination := filepath.Join(root, strconv.Itoa(iteration))
		if err := os.MkdirAll(destination, 0700); err != nil {
			b.Fatal(err)
		}
		b.StartTimer()
		var next int64
		var wg sync.WaitGroup
		errs := make(chan error, 10)
		for worker := 0; worker < 10; worker++ {
			wg.Add(1)
			go func() {
				defer wg.Done()
				for {
					page := int(atomic.AddInt64(&next, 1) - 1)
					if page >= 1000 {
						return
					}
					directory := filepath.Join(destination, "pages", "p"+strconv.Itoa(page))
					if err := os.MkdirAll(directory, 0700); err != nil {
						errs <- err
						return
					}
					for file := 0; file < 5; file++ {
						if err := os.WriteFile(filepath.Join(directory, "f"+strconv.Itoa(file)+".txt"), payload, 0600); err != nil {
							errs <- err
							return
						}
					}
				}
			}()
		}
		wg.Wait()
		close(errs)
		for err := range errs {
			b.Fatal(err)
		}
		b.StopTimer()
		if err := os.RemoveAll(destination); err != nil {
			b.Fatal(err)
		}
		b.StartTimer()
	}
}
