package engine

import "testing"

func TestFailedBeforeCommit(t *testing.T) {
	for _, c := range []struct{ failed, committed, blank, errorPage, want bool }{
		{false, false, true, false, false}, {true, true, false, true, false}, {true, false, false, false, false},
		{true, false, true, false, true}, {true, false, false, true, true},
	} {
		if failedBeforeCommit(c.failed, c.committed, c.blank, c.errorPage) != c.want {
			t.Errorf("unexpected failure classification: %+v", c)
		}
	}
}
