package httpapi

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/gin-gonic/gin"
	"github.com/keepbuild/seewxapkg/internal/app"
	"github.com/keepbuild/seewxapkg/internal/config"
	"github.com/keepbuild/seewxapkg/internal/domain/task"
	"github.com/keepbuild/seewxapkg/internal/infra/events"
)

type createFailingRepository struct {
	err error
}

func (r createFailingRepository) Create(context.Context, *task.Task) error {
	return r.err
}

func (r createFailingRepository) Update(context.Context, *task.Task) error {
	return nil
}

func (r createFailingRepository) UpdateIfVersion(context.Context, task.TaskVersion, *task.Task) (bool, error) {
	return true, nil
}

func (r createFailingRepository) UpdateTerminalIfVersion(context.Context, task.TaskVersion, *task.Task) (bool, error) {
	return true, nil
}

func (r createFailingRepository) UpdateWithVersion(_ context.Context, _ string, _ task.TaskVersion, mutate func(*task.Task) error) (bool, error) {
	return true, mutate(&task.Task{})
}

func (r createFailingRepository) Retry(context.Context, task.TaskVersion, *task.Task) (bool, error) {
	return false, nil
}

func (r createFailingRepository) Get(context.Context, string) (*task.Task, error) {
	return nil, errors.New("task not found")
}

func TestHealthCheckDoesNotExposeReadinessPath(t *testing.T) {
	missingDir := filepath.Join("/app", "private-health-"+filepath.Base(t.TempDir()))
	service := app.NewCompileService(&config.Config{
		TempDir:   missingDir,
		OutputDir: t.TempDir(),
	}, createFailingRepository{}, events.NewBroker(), nil)
	handler := NewCompileHandler(service, 1024)
	router := newCompileTestRouter(handler)

	response := httptest.NewRecorder()
	request := httptest.NewRequest(http.MethodGet, "/health", nil)
	router.ServeHTTP(response, request)

	if response.Code != http.StatusServiceUnavailable {
		t.Fatalf("health status = %d, want %d: %s", response.Code, http.StatusServiceUnavailable, response.Body.String())
	}
	assertGenericServerFailure(t, response.Body.String(), "error", "服务依赖尚未就绪", missingDir)
}

func TestCompileDoesNotExposeTaskCreationPath(t *testing.T) {
	tempDir := t.TempDir()
	outputDir := t.TempDir()
	rawCause := errors.New(`create /data/tasks/task-1; write /data/output/task-1.zip; load /Users/person/app.js; start /workspace/bin; windows C:\private\task.db`)
	service := app.NewCompileService(&config.Config{
		TempDir:   tempDir,
		OutputDir: outputDir,
	}, createFailingRepository{err: rawCause}, events.NewBroker(), nil)
	handler := NewCompileHandler(service, 1024)
	router := newCompileTestRouter(handler)

	body := &bytes.Buffer{}
	writer := multipart.NewWriter(body)
	filePart, err := writer.CreateFormFile("file", "sample.wxapkg")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := filePart.Write([]byte("test package")); err != nil {
		t.Fatal(err)
	}
	if err := writer.Close(); err != nil {
		t.Fatal(err)
	}

	response := httptest.NewRecorder()
	request := httptest.NewRequest(http.MethodPost, "/compile", body)
	request.Header.Set("Content-Type", writer.FormDataContentType())
	router.ServeHTTP(response, request)

	if response.Code != http.StatusInternalServerError {
		t.Fatalf("compile status = %d, want %d: %s", response.Code, http.StatusInternalServerError, response.Body.String())
	}
	assertGenericServerFailure(t, response.Body.String(), "message", "任务创建失败，请稍后重试", rawCause.Error())
}

func TestCompileDoesNotEchoMultipartParserErrors(t *testing.T) {
	service := app.NewCompileService(&config.Config{
		TempDir:   t.TempDir(),
		OutputDir: t.TempDir(),
	}, createFailingRepository{}, events.NewBroker(), nil)
	handler := NewCompileHandler(service, 1024)
	router := newCompileTestRouter(handler)

	response := httptest.NewRecorder()
	request := httptest.NewRequest(http.MethodPost, "/compile", strings.NewReader("not multipart"))
	request.Header.Set("Content-Type", "text/plain")
	router.ServeHTTP(response, request)

	if response.Code != http.StatusBadRequest {
		t.Fatalf("compile status = %d, want %d: %s", response.Code, http.StatusBadRequest, response.Body.String())
	}
	assertGenericServerFailure(t, response.Body.String(), "message", "上传请求格式错误，请重新选择文件后重试", "request Content-Type")
}

func TestCompileRemovesMultipartTemporaryFiles(t *testing.T) {
	tempDir := t.TempDir()
	t.Setenv("TMPDIR", tempDir)
	service := app.NewCompileService(&config.Config{
		TempDir:   t.TempDir(),
		OutputDir: t.TempDir(),
	}, createFailingRepository{err: errors.New("expected create failure")}, events.NewBroker(), nil)
	handler := NewCompileHandler(service, 4096)
	router := newCompileTestRouter(handler)
	router.MaxMultipartMemory = 1

	body := &bytes.Buffer{}
	writer := multipart.NewWriter(body)
	filePart, err := writer.CreateFormFile("file", "sample.wxapkg")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := filePart.Write(bytes.Repeat([]byte("x"), 2048)); err != nil {
		t.Fatal(err)
	}
	if err := writer.Close(); err != nil {
		t.Fatal(err)
	}
	request := httptest.NewRequest(http.MethodPost, "/compile", body)
	request.Header.Set("Content-Type", writer.FormDataContentType())
	router.ServeHTTP(httptest.NewRecorder(), request)

	entries, err := os.ReadDir(tempDir)
	if err != nil {
		t.Fatal(err)
	}
	if len(entries) != 0 {
		t.Fatalf("multipart temporary files were retained: %v", entries)
	}
}

func newCompileTestRouter(handler *CompileHandler) *gin.Engine {
	gin.SetMode(gin.TestMode)
	router := gin.New()
	router.GET("/health", handler.HealthCheck)
	router.POST("/compile", handler.Compile)
	return router
}

func assertGenericServerFailure(t *testing.T, body, messageField, expectedMessage string, privateValues ...string) {
	t.Helper()
	var payload map[string]interface{}
	if err := json.Unmarshal([]byte(body), &payload); err != nil {
		t.Fatalf("decode response: %v: %s", err, body)
	}
	serialized := body
	if message, _ := payload[messageField].(string); message != expectedMessage {
		t.Fatalf("%s = %q, want %q: %s", messageField, message, expectedMessage, serialized)
	}
	for _, privateValue := range privateValues {
		if privateValue != "" && strings.Contains(serialized, privateValue) {
			t.Fatalf("response exposed private value %q: %s", privateValue, serialized)
		}
	}
	for _, prefix := range []string{"/app/", "/data/", "/Users/", "/mnt/", "/srv/", "/workspace/", `C:\`} {
		if strings.Contains(serialized, prefix) {
			t.Fatalf("response exposed internal path prefix %q: %s", prefix, serialized)
		}
	}
}

func TestRemoveGuideHTMLDefaultsOn(t *testing.T) {
	if !removeGuideHTML("") {
		t.Fatal("omitted field must default to removing guide html")
	}
	if !removeGuideHTML("true") {
		t.Fatal("explicit true must remove guide html")
	}
	if removeGuideHTML("false") {
		t.Fatal("explicit false must keep guide html")
	}
}

func TestParseCompileRequestBooleanFieldsIndependentOfMultipartOrder(t *testing.T) {
	fields := []struct {
		name  string
		value string
	}{
		{name: "appId", value: "wx0123456789abcdef"},
		{name: "beautify", value: "true"},
		{name: "decompile", value: "true"},
		{name: "removeGuideHtml", value: "false"},
	}
	for _, order := range permutations(len(fields)) {
		body := &bytes.Buffer{}
		writer := multipart.NewWriter(body)
		for _, index := range order {
			field := fields[index]
			if err := writer.WriteField(field.name, field.value); err != nil {
				t.Fatal(err)
			}
		}
		file, err := writer.CreateFormFile("file", "sample.wxapkg")
		if err != nil {
			t.Fatal(err)
		}
		if _, err := file.Write([]byte("package")); err != nil {
			t.Fatal(err)
		}
		if err := writer.Close(); err != nil {
			t.Fatal(err)
		}
		request := httptest.NewRequest(http.MethodPost, "/compile", body)
		request.Header.Set("Content-Type", writer.FormDataContentType())
		context, _ := gin.CreateTestContext(httptest.NewRecorder())
		context.Request = request

		dto, header, err := parseCompileRequest(context)
		if err != nil {
			t.Fatalf("order %v parse error: %v", order, err)
		}
		if dto.AppID != "wx0123456789abcdef" || !dto.Beautify || !dto.Decompile || dto.RemoveGuideHTML || header.Filename != "sample.wxapkg" {
			t.Fatalf("order %v parsed DTO=%#v file=%#v", order, dto, header)
		}
	}
}

func permutations(length int) [][]int {
	values := make([]int, length)
	for index := range values {
		values[index] = index
	}
	var result [][]int
	var generate func(int)
	generate = func(position int) {
		if position == len(values) {
			result = append(result, append([]int(nil), values...))
			return
		}
		for index := position; index < len(values); index++ {
			values[position], values[index] = values[index], values[position]
			generate(position + 1)
			values[position], values[index] = values[index], values[position]
		}
	}
	generate(0)
	return result
}

func FuzzParseCompileRequestBooleanValues(f *testing.F) {
	f.Add("true", "false", "false")
	f.Add("", "", "")
	f.Add("TRUE", "true", "False")
	f.Fuzz(func(t *testing.T, beautify, decompile, removeGuide string) {
		if len(beautify)+len(decompile)+len(removeGuide) > 4096 {
			t.Skip()
		}
		body := &bytes.Buffer{}
		writer := multipart.NewWriter(body)
		for name, value := range map[string]string{"beautify": beautify, "decompile": decompile, "removeGuideHtml": removeGuide} {
			if err := writer.WriteField(name, value); err != nil {
				t.Fatal(err)
			}
		}
		if _, err := writer.CreateFormFile("file", "sample.wxapkg"); err != nil {
			t.Fatal(err)
		}
		if err := writer.Close(); err != nil {
			t.Fatal(err)
		}
		request := httptest.NewRequest(http.MethodPost, "/compile", body)
		request.Header.Set("Content-Type", writer.FormDataContentType())
		context, _ := gin.CreateTestContext(httptest.NewRecorder())
		context.Request = request
		dto, _, err := parseCompileRequest(context)
		if err != nil {
			t.Fatalf("multipart parse failed: %v", err)
		}
		if dto.Beautify != (beautify == "true") || dto.Decompile != (decompile == "true") || dto.RemoveGuideHTML != (removeGuide != "false") {
			t.Fatalf("unexpected values: DTO=%#v, raw=(%q,%q,%q)", dto, beautify, decompile, removeGuide)
		}
	})
}

func TestParseCompileRequestBooleanTruthTableAndOmission(t *testing.T) {
	values := []string{"", "true", "false", "TRUE", "1", "yes"}
	for _, beautify := range values {
		for _, decompile := range values {
			for _, removeGuide := range values {
				t.Run(fmt.Sprintf("%q/%q/%q", beautify, decompile, removeGuide), func(t *testing.T) {
					dto := parseBooleanMultipartFields(t, map[string]string{
						"beautify": beautify, "decompile": decompile, "removeGuideHtml": removeGuide,
					})
					if dto.Beautify != (beautify == "true") || dto.Decompile != (decompile == "true") || dto.RemoveGuideHTML != (removeGuide != "false") {
						t.Fatalf("unexpected parsed booleans for (%q,%q,%q): %#v", beautify, decompile, removeGuide, dto)
					}
				})
			}
		}
	}
	t.Run("omitted fields", func(t *testing.T) {
		dto := parseBooleanMultipartFields(t, nil)
		if dto.Beautify || dto.Decompile || !dto.RemoveGuideHTML {
			t.Fatalf("unexpected defaults: %#v", dto)
		}
	})
}

func TestParseCompileRequestUsesFirstValueForDuplicateMultipartFields(t *testing.T) {
	for _, values := range []struct {
		name   string
		first  string
		second string
		want   func(CompileRequestDTO) bool
	}{
		{name: "appId", first: "wx0123456789abcdef", second: "invalid", want: func(dto CompileRequestDTO) bool { return dto.AppID == "wx0123456789abcdef" }},
		{name: "beautify", first: "true", second: "false", want: func(dto CompileRequestDTO) bool { return dto.Beautify }},
		{name: "decompile", first: "false", second: "true", want: func(dto CompileRequestDTO) bool { return !dto.Decompile }},
		{name: "removeGuideHtml", first: "false", second: "true", want: func(dto CompileRequestDTO) bool { return !dto.RemoveGuideHTML }},
	} {
		for _, reverse := range []bool{false, true} {
			t.Run(fmt.Sprintf("%s/reverse=%v", values.name, reverse), func(t *testing.T) {
				first, second := values.first, values.second
				if reverse {
					first, second = second, first
				}
				body := &bytes.Buffer{}
				writer := multipart.NewWriter(body)
				if err := writer.WriteField(values.name, first); err != nil {
					t.Fatal(err)
				}
				if err := writer.WriteField(values.name, second); err != nil {
					t.Fatal(err)
				}
				if _, err := writer.CreateFormFile("file", "sample.wxapkg"); err != nil {
					t.Fatal(err)
				}
				if err := writer.Close(); err != nil {
					t.Fatal(err)
				}
				request := httptest.NewRequest(http.MethodPost, "/compile", body)
				request.Header.Set("Content-Type", writer.FormDataContentType())
				context, _ := gin.CreateTestContext(httptest.NewRecorder())
				context.Request = request
				parsed, _, err := parseCompileRequest(context)
				if err != nil {
					t.Fatalf("parse request: %v", err)
				}
				if values.want(parsed) != (first == values.first) {
					t.Fatalf("duplicate %s values %q then %q parsed unexpectedly: %#v", values.name, first, second, parsed)
				}
			})
		}
	}
}

func parseBooleanMultipartFields(t *testing.T, fields map[string]string) CompileRequestDTO {
	t.Helper()
	body := &bytes.Buffer{}
	writer := multipart.NewWriter(body)
	for _, name := range []string{"beautify", "decompile", "removeGuideHtml"} {
		value, exists := fields[name]
		if !exists {
			continue
		}
		if err := writer.WriteField(name, value); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := writer.CreateFormFile("file", "sample.wxapkg"); err != nil {
		t.Fatal(err)
	}
	if err := writer.Close(); err != nil {
		t.Fatal(err)
	}
	request := httptest.NewRequest(http.MethodPost, "/compile", body)
	request.Header.Set("Content-Type", writer.FormDataContentType())
	context, _ := gin.CreateTestContext(httptest.NewRecorder())
	context.Request = request
	dto, _, err := parseCompileRequest(context)
	if err != nil {
		t.Fatalf("parseCompileRequest: %v", err)
	}
	return dto
}
