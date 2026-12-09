package queue

import (
	"path/filepath"
	"strings"
	"testing"

	"github.com/keepbuild/seewxapkg/internal/config"
)

func TestNewJobQueueDispatchesAndSizesConfiguredDriver(t *testing.T) {
	inMemory, err := NewJobQueue(&config.Config{QueueDriver: "inmem", MaxConcurrentTasks: 3})
	if err != nil {
		t.Fatal(err)
	}
	memoryQueue, ok := inMemory.(*InMemoryQueue)
	if !ok || cap(memoryQueue.ch) != 12 {
		t.Fatalf("in-memory queue = %#v", inMemory)
	}

	tempDir := t.TempDir()
	file, err := NewJobQueue(&config.Config{QueueDriver: "file", TempDir: tempDir})
	if err != nil {
		t.Fatal(err)
	}
	fileQueue, ok := file.(*FileQueue)
	if !ok || fileQueue.queueDir != filepath.Join(tempDir, "queue", "pending") {
		t.Fatalf("file queue = %#v", file)
	}

	if _, err := NewJobQueue(&config.Config{QueueDriver: "unknown"}); err == nil || !strings.Contains(err.Error(), `"unknown"`) {
		t.Fatalf("unknown driver error=%v", err)
	}
}
