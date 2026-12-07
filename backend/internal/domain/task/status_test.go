package task

import "testing"

func TestTaskStatusClassificationsAreComplete(t *testing.T) {
	seen := make(map[TaskStatus]bool, len(AllTaskStatuses))
	for _, status := range AllTaskStatuses {
		if status == "" || seen[status] {
			t.Fatalf("task status catalog contains an empty or duplicate status: %q", status)
		}
		seen[status] = true
		if !status.Valid() {
			t.Fatalf("catalog status %q is not valid", status)
		}
	}
	if TaskStatus("unknown").Valid() {
		t.Fatal("unknown task status was accepted")
	}

	terminal := map[TaskStatus]string{
		TaskCompleted: "complete",
		TaskPartial:   "partial",
		TaskFailed:    "error",
	}
	for _, status := range AllTaskStatuses {
		eventType, wantTerminal := terminal[status]
		if status.IsTerminal() != wantTerminal {
			t.Fatalf("status %q terminal = %v, want %v", status, status.IsTerminal(), wantTerminal)
		}
		if wantTerminal && status.EventType() != eventType {
			t.Fatalf("status %q event type = %q, want %q", status, status.EventType(), eventType)
		}
		if !wantTerminal && status.EventType() != "progress" {
			t.Fatalf("status %q event type = %q, want progress", status, status.EventType())
		}
	}
}
