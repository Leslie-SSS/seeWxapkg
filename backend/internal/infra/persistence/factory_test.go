package persistence

import (
	"strings"
	"testing"

	"github.com/keepbuild/seewxapkg/internal/config"
)

func TestNewTaskRepositoryDispatchesConfiguredDriver(t *testing.T) {
	memory, err := NewTaskRepository(&config.Config{TaskRepoDriver: "memory"})
	if err != nil {
		t.Fatal(err)
	}
	if _, ok := memory.(*memoryTaskRepo); !ok {
		t.Fatalf("memory driver returned %T", memory)
	}

	file, err := NewTaskRepository(&config.Config{TaskRepoDriver: "file", TempDir: t.TempDir()})
	if err != nil {
		t.Fatal(err)
	}
	if _, ok := file.(*fileTaskRepo); !ok {
		t.Fatalf("file driver returned %T", file)
	}

	if _, err := NewTaskRepository(&config.Config{TaskRepoDriver: "unknown"}); err == nil || !strings.Contains(err.Error(), `"unknown"`) {
		t.Fatalf("unknown driver error=%v", err)
	}
}
