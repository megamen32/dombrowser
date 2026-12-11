package engine

import "fmt"

// OpenCleanupError reports an unsuccessful open whose native context could not
// yet be disposed. Open still returns a nil usable Session. The caller owns the
// exact cleanup handle and must retry Session.Close or shut down this Engine;
// its admission charge remains until native disposal or browser exit is known.
type OpenCleanupError struct {
	Session *Session
	Err     error
}

func (e *OpenCleanupError) Error() string {
	return fmt.Sprintf("browser open failed with cleanup pending: %v", e.Err)
}
func (e *OpenCleanupError) Unwrap() error { return e.Err }
