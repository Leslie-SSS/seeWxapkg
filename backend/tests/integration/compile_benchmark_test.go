package integration

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/keepbuild/seewxapkg/internal/app"
	"github.com/keepbuild/seewxapkg/internal/config"
	"github.com/keepbuild/seewxapkg/internal/domain/task"
	"github.com/keepbuild/seewxapkg/internal/infra/events"
	"github.com/keepbuild/seewxapkg/internal/infra/persistence"
	"github.com/keepbuild/seewxapkg/internal/infra/storage"
	"github.com/keepbuild/seewxapkg/tests/testutil"
)

func BenchmarkCompilePipelineSynthetic(b *testing.B) {
	const pages = 1000
	files := map[string]string{
		"app.json": `{"pages":[]}`,
		"app.js":   `App({})`,
		"app.wxss": `page {}`,
	}
	pageList := make([]string, pages)
	for i := 0; i < pages; i++ {
		page := fmt.Sprintf("pages/p%04d/index", i)
		pageList[i] = page
		files[page+".js"] = fmt.Sprintf(`Page({data:{id:%d}})`, i)
		files[page+".wxml"] = fmt.Sprintf(`<view>{{%d}}</view>`, i)
		files[page+".wxss"] = `.page { display: block; }`
		files[page+".json"] = `{"navigationBarTitleText":"fixture"}`
	}
	var manifest string
	for i, page := range pageList {
		if i > 0 {
			manifest += ","
		}
		manifest += `"` + page + `"`
	}
	files["app.json"] = `{"pages":[` + manifest + `]}`
	fixture := testutil.MustBuildWxapkg(files)

	tempDir := b.TempDir()
	outputDir := b.TempDir()
	cfg := &config.Config{
		TempDir:                tempDir,
		OutputDir:              outputDir,
		NativeRecoverEnabled:   true,
		VerificationEnabled:    true,
		ReportEnabled:          true,
		NodeExecTimeoutSeconds: 10,
		NodeExecMemoryMB:       256,
	}
	repo := persistence.NewMemoryTaskRepo()
	service := app.NewCompileService(cfg, repo, events.NewBroker(), nil)
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		b.StopTimer()
		id := fmt.Sprintf("bench-%d", i)
		now := time.Now()
		current := &task.Task{ID: id, Status: task.TaskQueued, CreatedAt: now, UpdatedAt: now}
		if err := repo.Create(context.Background(), current); err != nil {
			b.Fatal(err)
		}
		dirs, err := storage.EnsureTaskDirs(tempDir, id)
		if err != nil {
			b.Fatal(err)
		}
		if err := os.WriteFile(storage.InputFilePath(dirs), fixture, 0600); err != nil {
			b.Fatal(err)
		}
		b.StartTimer()
		if err := service.RunTask(context.Background(), id); err != nil {
			b.Fatal(err)
		}
		b.StopTimer()
		_ = os.RemoveAll(filepath.Join(tempDir, id))
		_ = os.Remove(filepath.Join(outputDir, id+".zip"))
		b.StartTimer()
	}
}
