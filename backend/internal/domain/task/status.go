package task

type TaskStatus string

const (
	TaskQueued             TaskStatus = "queued"
	TaskClassifying        TaskStatus = "classifying"
	TaskDecrypting         TaskStatus = "decrypting"
	TaskUnpacking          TaskStatus = "unpacking"
	TaskNormalizing        TaskStatus = "normalizing"
	TaskRecoveringManifest TaskStatus = "recovering_manifest"
	TaskRecoveringJS       TaskStatus = "recovering_js"
	TaskRecoveringWXML     TaskStatus = "recovering_wxml"
	TaskRecoveringWXSS     TaskStatus = "recovering_wxss"
	TaskFallbackRecovering TaskStatus = "fallback_recovering"
	TaskFormatting         TaskStatus = "formatting"
	TaskVerifying          TaskStatus = "verifying"
	TaskPackaging          TaskStatus = "packaging"
	TaskCompleted          TaskStatus = "completed"
	TaskPartial            TaskStatus = "partial"
	TaskFailed             TaskStatus = "failed"
)

// AllTaskStatuses is the single source of truth for task status semantics.
var AllTaskStatuses = []StatusDefinition{
	{Status: TaskQueued, EventType: "progress"},
	{Status: TaskClassifying, EventType: "progress"},
	{Status: TaskDecrypting, EventType: "progress"},
	{Status: TaskUnpacking, EventType: "progress"},
	{Status: TaskNormalizing, EventType: "progress"},
	{Status: TaskRecoveringManifest, EventType: "progress"},
	{Status: TaskRecoveringJS, EventType: "progress"},
	{Status: TaskRecoveringWXML, EventType: "progress"},
	{Status: TaskRecoveringWXSS, EventType: "progress"},
	{Status: TaskFallbackRecovering, EventType: "progress"},
	{Status: TaskFormatting, EventType: "progress"},
	{Status: TaskVerifying, EventType: "progress"},
	{Status: TaskPackaging, EventType: "progress"},
	{Status: TaskCompleted, EventType: "complete", Terminal: true},
	{Status: TaskPartial, EventType: "partial", Terminal: true},
	{Status: TaskFailed, EventType: "error", Terminal: true},
}

type StatusDefinition struct {
	Status    TaskStatus
	EventType string
	Terminal  bool
}

func (d StatusDefinition) Valid() bool {
	return d.Status != "" && d.EventType != ""
}

func (s TaskStatus) definition() (StatusDefinition, bool) {
	for _, definition := range AllTaskStatuses {
		if definition.Status == s {
			return definition, true
		}
	}
	return StatusDefinition{}, false
}

func (s TaskStatus) Valid() bool {
	_, ok := s.definition()
	return ok
}

func (s TaskStatus) IsTerminal() bool {
	definition, ok := s.definition()
	return ok && definition.Terminal
}

func (s TaskStatus) EventType() string {
	definition, ok := s.definition()
	if !ok {
		return "progress"
	}
	return definition.EventType
}

func IsTerminalEventType(eventType string) bool {
	for _, definition := range AllTaskStatuses {
		if definition.Terminal && definition.EventType == eventType {
			return true
		}
	}
	return false
}
