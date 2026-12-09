package task

import "testing"

func TestTaskStatusClassificationsAreComplete(t *testing.T) {
	seen := make(map[TaskStatus]bool, len(AllTaskStatuses))
	for _, definition := range AllTaskStatuses {
		status := definition.Status
		if status == "" || seen[status] {
			t.Fatalf("task status catalog contains an empty or duplicate status: %q", status)
		}
		seen[status] = true
		if !status.Valid() {
			t.Fatalf("catalog status %q is not valid", status)
		}
		if !definition.Valid() {
			t.Fatalf("status definition %q is incomplete", status)
		}
		if definition.Terminal && (definition.EventType != "complete" && definition.EventType != "partial" && definition.EventType != "error") {
			t.Fatalf("terminal status %q has non-terminal event type %q", status, definition.EventType)
		}
		if !definition.Terminal && definition.EventType != "progress" {
			t.Fatalf("non-terminal status %q has event type %q", status, definition.EventType)
		}
	}
	if len(seen) != 16 {
		t.Fatalf("task status catalog has %d entries, want all 16 declared statuses", len(seen))
	}
	if TaskStatus("unknown").Valid() {
		t.Fatal("unknown task status was accepted")
	}

	terminal := map[TaskStatus]string{
		TaskCompleted: "complete",
		TaskPartial:   "partial",
		TaskFailed:    "error",
	}
	for _, definition := range AllTaskStatuses {
		status := definition.Status
		wantEventType, wantTerminal := terminal[status]
		if status.IsTerminal() != wantTerminal {
			t.Fatalf("status %q terminal = %v, want %v", status, status.IsTerminal(), wantTerminal)
		}
		if wantTerminal {
			if wantEventType == "" {
				t.Fatalf("terminal status %q has no expected event type", status)
			}
		} else {
			wantEventType = "progress"
		}
		if definition.Terminal != wantTerminal || definition.EventType != wantEventType {
			t.Fatalf("status %q catalog semantics are inconsistent: %#v", status, definition)
		}
		if status.EventType() != wantEventType {
			t.Fatalf("status %q event type = %q, want %q", status, status.EventType(), wantEventType)
		}
	}
}

func TestDeclaredStatusConstantsAreInCatalog(t *testing.T) {
	declared := []TaskStatus{
		TaskQueued, TaskClassifying, TaskDecrypting, TaskUnpacking, TaskNormalizing,
		TaskRecoveringManifest, TaskRecoveringJS, TaskRecoveringWXML, TaskRecoveringWXSS,
		TaskFallbackRecovering, TaskFormatting, TaskVerifying, TaskPackaging,
		TaskCompleted, TaskPartial, TaskFailed,
	}
	inCatalog := make(map[TaskStatus]bool, len(AllTaskStatuses))
	for _, definition := range AllTaskStatuses {
		inCatalog[definition.Status] = true
	}
	for _, status := range declared {
		if !inCatalog[status] {
			t.Errorf("declared status %q is missing from AllTaskStatuses", status)
		}
	}
}

func TestTerminalEventTypeCatalog(t *testing.T) {
	for _, eventType := range []string{"complete", "partial", "error"} {
		if !IsTerminalEventType(eventType) {
			t.Errorf("event type %q should be terminal", eventType)
		}
	}
	for _, eventType := range []string{"progress", "", "unknown"} {
		if IsTerminalEventType(eventType) {
			t.Errorf("event type %q should not be terminal", eventType)
		}
	}
}

func TestStatusCatalogHasUniqueNamesAndTerminalEvents(t *testing.T) {
	statuses := make(map[TaskStatus]struct{}, len(AllTaskStatuses))
	eventTypes := make(map[string]struct{})
	terminalCount := 0
	for _, definition := range AllTaskStatuses {
		if _, exists := statuses[definition.Status]; exists {
			t.Fatalf("duplicate status definition: %q", definition.Status)
		}
		statuses[definition.Status] = struct{}{}
		if definition.Terminal {
			terminalCount++
			if _, exists := eventTypes[definition.EventType]; exists {
				t.Fatalf("duplicate terminal event type: %q", definition.EventType)
			}
			eventTypes[definition.EventType] = struct{}{}
		}
	}
	if terminalCount != 3 {
		t.Fatalf("terminal status count = %d, want 3", terminalCount)
	}
}
