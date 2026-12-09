package task

import (
	"bytes"
	"encoding/json"
	"math"
	"reflect"
	"testing"
	"time"

	pkg "github.com/keepbuild/seewxapkg/internal/domain/pkg"
)

func TestCloneDeepCopiesNestedMutableState(t *testing.T) {
	original := &Task{
		ID:     "clone-source",
		Status: TaskRecoveringJS,
		Diagnostics: []pkg.Diagnostic{{
			Code: "nested",
			Metadata: map[string]interface{}{
				"nested": map[string]interface{}{"value": "original"},
			},
		}},
		StageResults: []StageResult{{
			Stage: string(TaskRecoveringJS),
			Metrics: map[string]interface{}{
				"items": []interface{}{"original"},
			},
			Diagnostics: []pkg.Diagnostic{{
				Metadata: map[string]interface{}{"k": "original"},
			}},
		}},
	}
	clone := original.Clone()
	clone.Diagnostics[0].Metadata["extra"] = true
	clone.Diagnostics[0].Metadata["nested"].(map[string]interface{})["value"] = "changed"
	clone.StageResults[0].Metrics["items"].([]interface{})[0] = "changed"
	clone.StageResults[0].Diagnostics[0].Metadata["k"] = "changed"

	if _, exists := original.Diagnostics[0].Metadata["extra"]; exists {
		t.Fatal("clone metadata map shares the original map")
	}
	if got := original.Diagnostics[0].Metadata["nested"].(map[string]interface{})["value"]; got != "original" {
		t.Fatalf("clone nested metadata changed original: %v", got)
	}
	if got := original.StageResults[0].Metrics["items"].([]interface{})[0]; got != "original" {
		t.Fatalf("clone stage metrics changed original: %v", got)
	}
	if got := original.StageResults[0].Diagnostics[0].Metadata["k"]; got != "original" {
		t.Fatalf("clone stage diagnostics changed original: %v", got)
	}

	empty := &Task{
		Diagnostics:  []pkg.Diagnostic{{Metadata: map[string]interface{}{}}},
		StageResults: []StageResult{{Metrics: map[string]interface{}{}}},
	}
	emptyClone := empty.Clone()
	emptyClone.Diagnostics[0].Metadata["mutated"] = true
	emptyClone.StageResults[0].Metrics["mutated"] = true
	if len(empty.Diagnostics[0].Metadata) != 0 || len(empty.StageResults[0].Metrics) != 0 {
		t.Fatal("empty non-nil maps are still shared")
	}
}

func TestCloneDeepCopiesTypedMetricContainers(t *testing.T) {
	type namedValues []int
	type arrayWithSlice [1][]int
	original := &Task{StageResults: []StageResult{{Metrics: map[string]interface{}{
		"ints":          []int{1, 2},
		"bytes":         []byte("abc"),
		"nested":        map[string][]string{"names": {"before"}},
		"interface":     map[string]interface{}{"values": []uint16{7}},
		"named":         namedValues{4, 5},
		"array":         arrayWithSlice{{11}},
		"nil-interface": nil,
		"empty":         []string{},
	}}}}
	clone := original.Clone()
	cloneMetrics := clone.StageResults[0].Metrics
	cloneMetrics["ints"].([]int)[0] = 9
	cloneMetrics["bytes"].([]byte)[0] = 'z'
	cloneMetrics["nested"].(map[string][]string)["names"][0] = "after"
	cloneMetrics["interface"].(map[string]interface{})["values"].([]uint16)[0] = 8
	cloneMetrics["named"].(namedValues)[0] = 10
	cloneMetrics["array"].(arrayWithSlice)[0][0] = 12
	originalMetrics := original.StageResults[0].Metrics
	if originalMetrics["ints"].([]int)[0] != 1 || string(originalMetrics["bytes"].([]byte)) != "abc" ||
		originalMetrics["nested"].(map[string][]string)["names"][0] != "before" ||
		originalMetrics["interface"].(map[string]interface{})["values"].([]uint16)[0] != 7 ||
		originalMetrics["named"].(namedValues)[0] != 4 || originalMetrics["array"].(arrayWithSlice)[0][0] != 11 {
		t.Fatal("mutating cloned typed metrics changed original state")
	}
	if cloneMetrics["nil-interface"] != nil {
		t.Fatal("nil interface metric changed")
	}
	if cloneMetrics["empty"].([]string) == nil || originalMetrics["empty"].([]string) == nil {
		t.Fatal("empty typed slices must remain non-nil")
	}
}

func TestClonePreservesOverlappingSliceViews(t *testing.T) {
	backing := []int{1, 2, 3}
	original := &Task{StageResults: []StageResult{{Metrics: map[string]interface{}{
		"short": backing[:0],
		"long":  backing[:2],
	}}}}
	clone := original.Clone()
	short := clone.StageResults[0].Metrics["short"].([]int)
	long := clone.StageResults[0].Metrics["long"].([]int)
	if len(short) != 0 || len(long) != 2 || cap(short) != 3 || cap(long) != 3 {
		t.Fatalf("clone changed slice views: short len/cap=%d/%d, long=%d/%d", len(short), cap(short), len(long), cap(long))
	}
	long[0] = 9
	if backing[0] != 1 {
		t.Fatal("cloned overlapping view still shares its original backing array")
	}
}

func TestClonePreservesDynamicContainerCycles(t *testing.T) {
	mapCycle := map[string]interface{}{}
	mapCycle["self"] = mapCycle
	sliceCycle := make([]interface{}, 1)
	sliceCycle[0] = sliceCycle
	original := &Task{Diagnostics: []pkg.Diagnostic{{Metadata: map[string]interface{}{
		"map":   mapCycle,
		"slice": sliceCycle,
	}}}}
	clone := original.Clone()
	clonedMap := clone.Diagnostics[0].Metadata["map"].(map[string]interface{})
	if reflect.ValueOf(clonedMap).Pointer() == reflect.ValueOf(mapCycle).Pointer() {
		t.Fatal("cloned map cycle shares original map")
	}
	if reflect.ValueOf(clonedMap["self"].(map[string]interface{})).Pointer() != reflect.ValueOf(clonedMap).Pointer() {
		t.Fatal("cloned map cycle does not point to clone")
	}
	clonedSlice := clone.Diagnostics[0].Metadata["slice"].([]interface{})
	if reflect.ValueOf(clonedSlice).Pointer() == reflect.ValueOf(sliceCycle).Pointer() {
		t.Fatal("cloned slice cycle shares original slice")
	}
	if reflect.ValueOf(clonedSlice[0].([]interface{})).Pointer() != reflect.ValueOf(clonedSlice).Pointer() {
		t.Fatal("cloned slice cycle does not point to clone")
	}
	clonedMap["added"] = true
	clonedSlice[0] = "changed"
	originalNested, nestedOK := sliceCycle[0].([]interface{})
	if _, exists := mapCycle["added"]; exists || !nestedOK ||
		reflect.ValueOf(originalNested).Pointer() != reflect.ValueOf(sliceCycle).Pointer() {
		t.Fatal("mutating cloned cyclic containers changed original")
	}
}

func TestTaskVersionAndUpdatedAtAdvance(t *testing.T) {
	when := time.Unix(100, 123)
	current := &Task{ID: "version", Status: TaskClassifying, UpdatedAt: when}
	version := current.Version()
	if !version.Valid || version.Status != TaskClassifying || version.UpdatedAtNanos != when.UnixNano() {
		t.Fatalf("unexpected version: %#v", version)
	}

	next := &Task{UpdatedAt: when.Add(-time.Second)}
	AdvanceUpdatedAt(current, next)
	if next.UpdatedAt.UnixNano() != when.UnixNano()+1 {
		t.Fatalf("updatedAt = %d, want %d", next.UpdatedAt.UnixNano(), when.UnixNano()+1)
	}
	if next.UpdatedAt.Location() != time.UTC {
		t.Fatalf("advanced time is not UTC: %v", next.UpdatedAt.Location())
	}

	later := when.Add(time.Second)
	next.UpdatedAt = later
	AdvanceUpdatedAt(current, next)
	if !next.UpdatedAt.Equal(later) {
		t.Fatalf("newer updatedAt changed: %v", next.UpdatedAt)
	}
	AdvanceUpdatedAt(nil, next)
	AdvanceUpdatedAt(current, nil)
	if (*Task)(nil).Clone() != nil {
		t.Fatal("nil task clone must be nil")
	}
}

func TestAdvanceUpdatedAtDoesNotWrapAtNanosecondLimit(t *testing.T) {
	previous := &Task{UpdatedAt: time.Unix(0, math.MaxInt64).UTC()}
	next := &Task{UpdatedAt: time.Unix(0, math.MinInt64).UTC()}
	if err := AdvanceUpdatedAt(previous, next); err != ErrTaskVersionExhausted {
		t.Fatalf("advance error=%v, want ErrTaskVersionExhausted", err)
	}
}

func TestTaskVersionRejectsUnrepresentableTimes(t *testing.T) {
	minimum := time.Unix(0, math.MinInt64).UTC()
	maximum := time.Unix(0, math.MaxInt64).UTC()
	cases := []struct {
		name  string
		value time.Time
		valid bool
	}{
		{name: "zero", value: time.Time{}, valid: false},
		{name: "before minimum", value: minimum.Add(-time.Nanosecond), valid: false},
		{name: "minimum", value: minimum, valid: true},
		{name: "maximum", value: maximum, valid: true},
		{name: "after maximum", value: maximum.Add(time.Nanosecond), valid: false},
	}
	for _, testCase := range cases {
		t.Run(testCase.name, func(t *testing.T) {
			version := (&Task{UpdatedAt: testCase.value}).Version()
			if version.Valid != testCase.valid {
				t.Fatalf("version validity=%v, want %v", version.Valid, testCase.valid)
			}
			next := &Task{UpdatedAt: testCase.value}
			err := AdvanceUpdatedAt(&Task{UpdatedAt: testCase.value}, next)
			if testCase.valid && testCase.value.Equal(maximum) && err != ErrTaskVersionExhausted {
				t.Fatalf("advancing maximum error=%v, want exhausted", err)
			}
			if !testCase.valid && err != ErrTaskVersionExhausted {
				t.Fatalf("advancing unrepresentable time error=%v, want exhausted", err)
			}
		})
	}
}

func TestAdvanceUpdatedAtRejectsUnrepresentableCandidate(t *testing.T) {
	previous := &Task{UpdatedAt: time.Unix(0, 0).UTC()}
	nextTime := time.Date(3000, time.January, 1, 0, 0, 0, 0, time.UTC)
	next := &Task{UpdatedAt: nextTime}
	if err := AdvanceUpdatedAt(previous, next); err != ErrTaskVersionExhausted {
		t.Fatalf("candidate time error=%v, want exhausted", err)
	}
	if !next.UpdatedAt.Equal(nextTime) {
		t.Fatalf("unrepresentable candidate mutated: got %v, want %v", next.UpdatedAt, nextTime)
	}
}

func TestTaskVersionFallsBackToCreatedAtForLegacyRecord(t *testing.T) {
	created := time.Unix(100, 0).UTC()
	legacy := &Task{CreatedAt: created}
	version := legacy.Version()
	if !version.Valid || version.UpdatedAtNanos != created.UnixNano() {
		t.Fatalf("legacy version=%#v", version)
	}
	next := &Task{CreatedAt: created}
	if err := AdvanceUpdatedAt(legacy, next); err != nil {
		t.Fatal(err)
	}
	if next.UpdatedAt.UnixNano() != created.UnixNano()+1 {
		t.Fatalf("updatedAt=%d, want %d", next.UpdatedAt.UnixNano(), created.UnixNano()+1)
	}
}

func FuzzAdvanceUpdatedAtIsStrictlyMonotonic(f *testing.F) {
	f.Add(int64(0), int64(0))
	f.Add(int64(math.MaxInt64), int64(math.MinInt64))
	f.Add(int64(math.MinInt64), int64(math.MaxInt64))
	f.Fuzz(func(t *testing.T, previousNanos, nextNanos int64) {
		previous := &Task{UpdatedAt: time.Unix(0, previousNanos).UTC()}
		next := &Task{UpdatedAt: time.Unix(0, nextNanos).UTC()}
		err := AdvanceUpdatedAt(previous, next)
		if previousNanos == math.MaxInt64 && nextNanos <= previousNanos {
			if err != ErrTaskVersionExhausted {
				t.Fatalf("expected exhausted error, got %v", err)
			}
			return
		}
		if err != nil || next.UpdatedAt.UnixNano() <= previous.UpdatedAt.UnixNano() {
			t.Fatalf("non-monotonic timestamps: previous=%d candidate=%d result=%d err=%v",
				previousNanos, nextNanos, next.UpdatedAt.UnixNano(), err)
		}
	})
}

func FuzzCloneDoesNotShareNestedMutableState(f *testing.F) {
	f.Add([]byte(`{"value":"original","nested":{"items":[1,2]}}`))
	f.Add([]byte(`{"nested":[{"a":"b"}]}`))
	f.Add([]byte(`{}`))
	f.Fuzz(func(t *testing.T, data []byte) {
		if len(data) > 4096 {
			t.Skip()
		}
		var metadata map[string]interface{}
		if err := json.Unmarshal(data, &metadata); err != nil || metadata == nil {
			t.Skip()
		}
		original := &Task{
			Diagnostics:  []pkg.Diagnostic{{Metadata: metadata}},
			StageResults: []StageResult{{Metrics: metadata}},
		}
		before, err := json.Marshal(original)
		if err != nil {
			t.Fatal(err)
		}
		clone := original.Clone()
		clone.Diagnostics[0].Metadata["clone-only"] = true
		mutateFirstMutable(clone.Diagnostics[0].Metadata)
		mutateFirstMutable(clone.StageResults[0].Metrics)
		after, err := json.Marshal(original)
		if err != nil {
			t.Fatal(err)
		}
		if !bytes.Equal(before, after) {
			t.Fatalf("clone mutation changed original:\nbefore=%s\nafter=%s", before, after)
		}
	})
}

func FuzzCloneIsolatesOptionalFields(f *testing.F) {
	f.Add("code", "message", "cause", int64(123))
	f.Add("", "", "", int64(0))
	f.Fuzz(func(t *testing.T, code, message, cause string, nanos int64) {
		completed := time.Unix(0, nanos).UTC()
		original := &Task{ErrorCode: &code, ErrorMessage: &message, FailureCause: &cause, CompletedAt: &completed}
		clone := original.Clone()
		if *clone.ErrorCode != code || *clone.ErrorMessage != message || *clone.FailureCause != cause || !clone.CompletedAt.Equal(completed) {
			t.Fatal("clone changed optional field values")
		}
		if clone.ErrorCode == original.ErrorCode || clone.ErrorMessage == original.ErrorMessage || clone.FailureCause == original.FailureCause || clone.CompletedAt == original.CompletedAt {
			t.Fatal("clone shares optional field pointers")
		}
		*clone.ErrorCode = "changed"
		*clone.ErrorMessage = "changed"
		*clone.FailureCause = "changed"
		*clone.CompletedAt = completed.Add(time.Second)
		if *original.ErrorCode != code || *original.ErrorMessage != message || *original.FailureCause != cause || !original.CompletedAt.Equal(completed) {
			t.Fatal("mutating cloned optional fields changed original state")
		}
		if empty := (&Task{}).Clone(); empty.ErrorCode != nil || empty.ErrorMessage != nil || empty.FailureCause != nil || empty.CompletedAt != nil {
			t.Fatal("clone changed absent optional fields")
		}
	})
}

func mutateFirstMutable(value interface{}) bool {
	switch typed := value.(type) {
	case map[string]interface{}:
		typed["mutated"] = true
		for _, child := range typed {
			if mutateFirstMutable(child) {
				return true
			}
		}
	case []interface{}:
		if len(typed) > 0 {
			typed[0] = "mutated"
			return true
		}
	}
	return false
}
