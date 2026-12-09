package httpapi

import (
	"errors"
	"testing"

	"github.com/keepbuild/seewxapkg/internal/domain/task"
)

func TestHTTPErrorPreservesMessageAndType(t *testing.T) {
	err := httpError("bad request")
	if err.Error() != "bad request" {
		t.Fatalf("message=%q", err.Error())
	}
	var badRequest badRequestError
	if !errors.As(err, &badRequest) || badRequest.message != "bad request" {
		t.Fatalf("error type/message not preserved: %#v", err)
	}
}

func TestTerminalTaskEventRecognizesTypeOrStatus(t *testing.T) {
	for _, event := range []task.TaskEvent{
		{Type: "complete"},
		{Type: "partial"},
		{Type: "error"},
		{Type: "progress", Status: string(task.TaskCompleted)},
		{Type: "progress", Status: string(task.TaskPartial)},
		{Type: "progress", Status: string(task.TaskFailed)},
	} {
		if !isTerminalTaskEvent(event) {
			t.Fatalf("terminal event not recognized: %#v", event)
		}
	}
	for _, event := range []task.TaskEvent{
		{},
		{Type: "progress", Status: string(task.TaskVerifying)},
		{Type: "other", Status: "unknown"},
	} {
		if isTerminalTaskEvent(event) {
			t.Fatalf("nonterminal event recognized as terminal: %#v", event)
		}
	}
}
