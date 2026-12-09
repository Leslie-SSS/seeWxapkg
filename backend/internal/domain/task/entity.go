package task

import (
	"reflect"
	"time"

	pkg "github.com/keepbuild/seewxapkg/internal/domain/pkg"
)

type RequestedOptions struct {
	Beautify  bool `json:"beautify"`
	Decompile bool `json:"decompile"`
	// RemoveGuideHTML drops the WeChat 4.x page-entry `*.html` runtime-guide
	// files from the delivered source tree (they are loader scripts, not
	// templates). Defaults to true via the frontend checkbox.
	RemoveGuideHTML bool `json:"removeGuideHtml"`
}

type ArtifactFile struct {
	Path   string `json:"path"`
	Kind   string `json:"kind"`
	Source string `json:"source"`
}

type ArtifactSummary struct {
	FileCount       int            `json:"fileCount"`
	DownloadURL     string         `json:"downloadUrl,omitempty"`
	ReportURL       string         `json:"reportUrl,omitempty"`
	DiagnosticsURL  string         `json:"diagnosticsUrl,omitempty"`
	ArtifactsURL    string         `json:"artifactsUrl,omitempty"`
	PackageProfile  string         `json:"packageProfileUrl,omitempty"`
	Files           []ArtifactFile `json:"files,omitempty"`
	DownloadReady   bool           `json:"downloadReady"`
	ArchiveSize     int64          `json:"archiveSize,omitempty"`
	SourceBreakdown map[string]int `json:"sourceBreakdown,omitempty"`
	ZipPath         string         `json:"-"`
	ReportPath      string         `json:"-"`
	DiagnosticsPath string         `json:"-"`
	ArtifactsPath   string         `json:"-"`
}

type RecoveryScore struct {
	Overall         int  `json:"overall"`
	Manifest        int  `json:"manifest"`
	JS              int  `json:"js"`
	WXML            int  `json:"wxml"`
	WXSS            int  `json:"wxss"`
	DecompileHit    bool `json:"decompileHit"`
	FallbackUsed    bool `json:"fallbackUsed"`
	GeneratedRatio  int  `json:"generatedRatio"`
	FallbackPenalty int  `json:"fallbackPenalty"`
	VerifierPassed  bool `json:"verifierPassed"`
}

type StageResult struct {
	Stage           string                 `json:"stage"`
	Success         bool                   `json:"success"`
	Partial         bool                   `json:"partial"`
	Status          string                 `json:"status"`
	StartedAt       time.Time              `json:"startedAt"`
	FinishedAt      time.Time              `json:"finishedAt"`
	DurationMs      int64                  `json:"durationMs"`
	Attempt         int                    `json:"attempt,omitempty"`
	Engine          string                 `json:"engine,omitempty"`
	SourceBreakdown map[string]int         `json:"sourceBreakdown,omitempty"`
	Message         string                 `json:"message,omitempty"`
	Metrics         map[string]interface{} `json:"metrics,omitempty"`
	Diagnostics     []pkg.Diagnostic       `json:"diagnostics,omitempty"`
}

type Task struct {
	ID               string               `json:"id"`
	Status           TaskStatus           `json:"status"`
	RequestedOptions RequestedOptions     `json:"requestedOptions"`
	PackageProfile   *pkg.PackageProfile  `json:"profile,omitempty"`
	StageResults     []StageResult        `json:"stages,omitempty"`
	ArtifactSummary  *ArtifactSummary     `json:"artifacts,omitempty"`
	RecoveryScore    *RecoveryScore       `json:"score,omitempty"`
	Diagnostics      []pkg.Diagnostic     `json:"diagnostics,omitempty"`
	ErrorCode        *string              `json:"errorCode,omitempty"`
	ErrorMessage     *string              `json:"errorMessage,omitempty"`
	FailureCause     *string              `json:"failureCause,omitempty"`
	Progress         int                  `json:"progress"`
	CurrentStage     string               `json:"currentStage,omitempty"`
	CurrentMessage   string               `json:"currentMessage,omitempty"`
	CreatedAt        time.Time            `json:"createdAt"`
	UpdatedAt        time.Time            `json:"updatedAt"`
	CompletedAt      *time.Time           `json:"completedAt,omitempty"`
	StageStartedAt   map[string]time.Time `json:"-"`
	StageAttempts    map[string]int       `json:"-"`
}

// Clone returns an independent copy of mutable JSON-shaped task state.
// Dynamic metadata may additionally contain typed maps and slices. Map keys
// retain identity, and aliasing between distinct slice views is not preserved;
// arbitrary pointer or struct payloads inside interface values are opaque.
func (t *Task) Clone() *Task {
	if t == nil {
		return nil
	}

	clone := *t
	clone.ErrorCode = clonePointer(t.ErrorCode)
	clone.ErrorMessage = clonePointer(t.ErrorMessage)
	clone.FailureCause = clonePointer(t.FailureCause)
	clone.CompletedAt = clonePointer(t.CompletedAt)
	if t.PackageProfile != nil {
		profileCopy := *t.PackageProfile
		clone.PackageProfile = &profileCopy
	}
	if t.ArtifactSummary != nil {
		artifactCopy := *t.ArtifactSummary
		if t.ArtifactSummary.Files != nil {
			artifactCopy.Files = append([]ArtifactFile(nil), t.ArtifactSummary.Files...)
		}
		if t.ArtifactSummary.SourceBreakdown != nil {
			artifactCopy.SourceBreakdown = cloneIntMap(t.ArtifactSummary.SourceBreakdown)
		}
		clone.ArtifactSummary = &artifactCopy
	}
	if t.RecoveryScore != nil {
		scoreCopy := *t.RecoveryScore
		clone.RecoveryScore = &scoreCopy
	}
	if t.StageResults != nil {
		clone.StageResults = make([]StageResult, len(t.StageResults))
		copy(clone.StageResults, t.StageResults)
		for i := range clone.StageResults {
			if t.StageResults[i].SourceBreakdown != nil {
				clone.StageResults[i].SourceBreakdown = cloneIntMap(t.StageResults[i].SourceBreakdown)
			}
			if t.StageResults[i].Metrics != nil {
				clone.StageResults[i].Metrics = cloneAnyMap(t.StageResults[i].Metrics)
			}
			if t.StageResults[i].Diagnostics != nil {
				clone.StageResults[i].Diagnostics = cloneDiagnostics(t.StageResults[i].Diagnostics)
			}
		}
	}
	if t.Diagnostics != nil {
		clone.Diagnostics = cloneDiagnostics(t.Diagnostics)
	}
	if t.StageStartedAt != nil {
		clone.StageStartedAt = make(map[string]time.Time, len(t.StageStartedAt))
		for key, value := range t.StageStartedAt {
			clone.StageStartedAt[key] = value
		}
	}
	if t.StageAttempts != nil {
		clone.StageAttempts = cloneIntMap(t.StageAttempts)
	}
	return &clone
}

func clonePointer[T any](value *T) *T {
	if value == nil {
		return nil
	}
	copy := *value
	return &copy
}

func cloneIntMap(input map[string]int) map[string]int {
	output := make(map[string]int, len(input))
	for key, value := range input {
		output[key] = value
	}
	return output
}

func cloneDiagnostics(input []pkg.Diagnostic) []pkg.Diagnostic {
	output := make([]pkg.Diagnostic, len(input))
	copy(output, input)
	for i := range output {
		if input[i].Metadata != nil {
			output[i].Metadata = cloneAnyMap(input[i].Metadata)
		}
	}
	return output
}

func cloneAnyMap(input map[string]interface{}) map[string]interface{} {
	return cloneTypedContainer(reflect.ValueOf(input), make(map[cloneVisit]reflect.Value)).Interface().(map[string]interface{})
}

type cloneVisit struct {
	typ reflect.Type
	ptr uintptr
	len int
	cap int
}

func cloneTypedContainer(value reflect.Value, seen map[cloneVisit]reflect.Value) reflect.Value {
	if !value.IsValid() {
		return value
	}
	switch value.Kind() {
	case reflect.Interface:
		if value.IsNil() {
			return reflect.Zero(value.Type())
		}
		cloned := cloneTypedContainer(value.Elem(), seen)
		result := reflect.New(value.Type()).Elem()
		result.Set(cloned)
		return result
	case reflect.Slice:
		if value.IsNil() {
			return reflect.Zero(value.Type())
		}
		visit := cloneVisit{typ: value.Type(), ptr: value.Pointer(), len: value.Len(), cap: value.Cap()}
		if previous, ok := seen[visit]; ok {
			return previous
		}
		result := reflect.MakeSlice(value.Type(), value.Len(), value.Cap())
		seen[visit] = result
		for index := 0; index < value.Len(); index++ {
			result.Index(index).Set(cloneTypedContainer(value.Index(index), seen))
		}
		return result
	case reflect.Array:
		result := reflect.New(value.Type()).Elem()
		for index := 0; index < value.Len(); index++ {
			result.Index(index).Set(cloneTypedContainer(value.Index(index), seen))
		}
		return result
	case reflect.Map:
		if value.IsNil() {
			return reflect.Zero(value.Type())
		}
		visit := cloneVisit{typ: value.Type(), ptr: value.Pointer()}
		if previous, ok := seen[visit]; ok {
			return previous
		}
		result := reflect.MakeMapWithSize(value.Type(), value.Len())
		seen[visit] = result
		iterator := value.MapRange()
		for iterator.Next() {
			result.SetMapIndex(iterator.Key(), cloneTypedContainer(iterator.Value(), seen))
		}
		return result
	default:
		return value
	}
}
