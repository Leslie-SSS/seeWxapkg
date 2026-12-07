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

var AllTaskStatuses = []TaskStatus{
	TaskQueued,
	TaskClassifying,
	TaskDecrypting,
	TaskUnpacking,
	TaskNormalizing,
	TaskRecoveringManifest,
	TaskRecoveringJS,
	TaskRecoveringWXML,
	TaskRecoveringWXSS,
	TaskFallbackRecovering,
	TaskFormatting,
	TaskVerifying,
	TaskPackaging,
	TaskCompleted,
	TaskPartial,
	TaskFailed,
}

func (s TaskStatus) Valid() bool {
	for _, candidate := range AllTaskStatuses {
		if s == candidate {
			return true
		}
	}
	return false
}

func (s TaskStatus) IsTerminal() bool {
	return s == TaskCompleted || s == TaskPartial || s == TaskFailed
}

func (s TaskStatus) EventType() string {
	switch s {
	case TaskCompleted:
		return "complete"
	case TaskPartial:
		return "partial"
	case TaskFailed:
		return "error"
	default:
		return "progress"
	}
}
