//go:build windows

package persistence

func lockTaskStateScrub(_ string) (func(), error) {
	return func() {}, nil
}
