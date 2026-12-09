package beautify

import (
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func TestCircuitBreakerHalfOpenAllowsOneProbe(t *testing.T) {
	cb := NewCircuitBreakerWithConfig(CircuitBreakerConfig{
		FailureThreshold: 1,
		SuccessThreshold: 1,
		Timeout:          time.Millisecond,
	})
	cb.RecordFailure()
	time.Sleep(2 * time.Millisecond)

	var allowed atomic.Int32
	var wg sync.WaitGroup
	start := make(chan struct{})
	for range 32 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			<-start
			if !cb.IsOpen() {
				allowed.Add(1)
			}
		}()
	}
	close(start)
	wg.Wait()

	if got := allowed.Load(); got != 1 {
		t.Fatalf("half-open allowed %d probes, want 1", got)
	}
	cb.RecordSuccess()
	if cb.IsOpen() {
		t.Fatal("circuit should close after the successful probe")
	}
}

func TestCircuitBreakerHalfOpenFailureReopens(t *testing.T) {
	cb := NewCircuitBreakerWithConfig(CircuitBreakerConfig{
		FailureThreshold: 1,
		SuccessThreshold: 2,
		Timeout:          time.Millisecond,
	})
	cb.RecordFailure()
	time.Sleep(2 * time.Millisecond)
	if cb.IsOpen() {
		t.Fatal("expected one half-open probe")
	}
	cb.RecordFailure()
	if !cb.IsOpen() {
		t.Fatal("failed half-open probe must reopen the circuit")
	}
}

func FuzzCircuitBreakerStateInvariants(f *testing.F) {
	f.Add([]byte{0, 0, 2, 1, 1, 0, 2})
	f.Add([]byte{0, 0, 0, 0, 1, 2, 1})
	f.Add([]byte{2, 2, 1, 0, 0, 1})
	f.Fuzz(func(t *testing.T, actions []byte) {
		if len(actions) > 256 {
			t.Skip()
		}
		cb := NewCircuitBreakerWithConfig(CircuitBreakerConfig{
			FailureThreshold: 2,
			SuccessThreshold: 2,
			Timeout:          time.Second,
		})
		for step, action := range actions {
			switch action % 3 {
			case 0:
				cb.RecordFailure()
			case 1:
				cb.RecordSuccess()
			case 2:
				cb.mu.Lock()
				if cb.state == StateOpen {
					cb.lastFailure = time.Now().Add(-2 * time.Second)
				}
				cb.mu.Unlock()
				cb.IsOpen()
			}
			cb.mu.RLock()
			state, failures, successes, probeInFlight := cb.state, cb.failures, cb.successes, cb.probeInFlight
			cb.mu.RUnlock()
			if state < StateClosed || state > StateHalfOpen {
				t.Fatalf("step %d: invalid state %v", step, state)
			}
			if probeInFlight && state != StateHalfOpen {
				t.Fatalf("step %d: probe in flight outside half-open state", step)
			}
			if state != StateHalfOpen && successes != 0 {
				t.Fatalf("step %d: successes=%d outside half-open state", step, successes)
			}
			if successes < 0 || successes >= cb.successThreshold {
				t.Fatalf("step %d: invalid successes=%d", step, successes)
			}
			if failures < 0 {
				t.Fatalf("step %d: negative failures=%d", step, failures)
			}
		}
	})
}

func FuzzCircuitBreakerConfigurationIsNormalized(f *testing.F) {
	f.Add(int64(-10), int64(0), int64(-1))
	f.Add(int64(1), int64(1), int64(0))
	f.Add(int64(5), int64(2), int64(30))
	f.Fuzz(func(t *testing.T, failureThreshold, successThreshold, timeoutNanos int64) {
		if failureThreshold > int64(^uint(0)>>1) || failureThreshold < -int64(^uint(0)>>1)-1 ||
			successThreshold > int64(^uint(0)>>1) || successThreshold < -int64(^uint(0)>>1)-1 {
			t.Skip()
		}
		cb := NewCircuitBreakerWithConfig(CircuitBreakerConfig{
			FailureThreshold: int(failureThreshold),
			SuccessThreshold: int(successThreshold),
			Timeout:          time.Duration(timeoutNanos),
		})
		if cb.failureThreshold < 1 || cb.successThreshold < 1 || cb.timeout < 0 {
			t.Fatalf("configuration not normalized: failure=%d success=%d timeout=%s", cb.failureThreshold, cb.successThreshold, cb.timeout)
		}
	})
}

func FuzzCircuitBreakerMatchesReferenceModel(f *testing.F) {
	f.Add([]byte{0, 0, 2, 1, 2, 0, 1})
	f.Add([]byte{0, 0, 2, 2, 1, 1, 0})
	f.Add([]byte{1, 1, 0, 2, 0, 2, 1})
	f.Fuzz(func(t *testing.T, actions []byte) {
		if len(actions) > 256 {
			t.Skip()
		}
		const failureThreshold, successThreshold = 2, 2
		cb := NewCircuitBreakerWithConfig(CircuitBreakerConfig{
			FailureThreshold: failureThreshold,
			SuccessThreshold: successThreshold,
			Timeout:          time.Second,
		})
		model := circuitBreakerModel{state: StateClosed}
		for step, action := range actions {
			switch action % 3 {
			case 0:
				cb.RecordFailure()
				model.recordFailure(failureThreshold)
			case 1:
				cb.RecordSuccess()
				model.recordSuccess(successThreshold)
			case 2:
				cb.mu.Lock()
				if cb.state == StateOpen {
					cb.lastFailure = time.Now().Add(-2 * time.Second)
				}
				cb.mu.Unlock()
				gotAllowed := !cb.IsOpen()
				wantAllowed := model.allowProbe()
				if gotAllowed != wantAllowed {
					t.Fatalf("step %d: probe allowed=%v, model wants %v", step, gotAllowed, wantAllowed)
				}
			}
			cb.mu.RLock()
			gotState, gotFailures, gotSuccesses, gotProbe := cb.state, cb.failures, cb.successes, cb.probeInFlight
			cb.mu.RUnlock()
			if gotState != model.state || gotFailures != model.failures || gotSuccesses != model.successes || gotProbe != model.probeInFlight {
				t.Fatalf("step %d action %d: breaker=(%v,%d,%d,%v) model=(%v,%d,%d,%v)",
					step, action%3, gotState, gotFailures, gotSuccesses, gotProbe,
					model.state, model.failures, model.successes, model.probeInFlight)
			}
		}
	})
}

type circuitBreakerModel struct {
	state         State
	failures      int
	successes     int
	probeInFlight bool
}

func (model *circuitBreakerModel) allowProbe() bool {
	switch model.state {
	case StateOpen:
		model.state = StateHalfOpen
		model.successes = 0
		model.probeInFlight = true
		return true
	case StateHalfOpen:
		if model.probeInFlight {
			return false
		}
		model.probeInFlight = true
		return true
	default:
		return true
	}
}

func (model *circuitBreakerModel) recordFailure(failureThreshold int) {
	switch model.state {
	case StateClosed:
		model.failures++
		if model.failures >= failureThreshold {
			model.state = StateOpen
		}
	case StateHalfOpen:
		model.state = StateOpen
		model.probeInFlight = false
		model.successes = 0
	}
}

func (model *circuitBreakerModel) recordSuccess(successThreshold int) {
	model.failures = 0
	if model.state != StateHalfOpen {
		return
	}
	model.probeInFlight = false
	model.successes++
	if model.successes >= successThreshold {
		model.state = StateClosed
		model.successes = 0
	}
}
