package engine

// PendingRequests includes safe-method requests: their responses can still
// update cookies. Requests remain active through redirects until Chromium
// reports completion or failure.
func (s *Session) PendingRequests() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.pendingRequestsLocked()
}

// The caller holds Session.mu; activity listeners use only the tab lock.
func (s *Session) pendingRequestsLocked() int {
	n := 0
	for t := range s.tabs {
		t.activity.mu.Lock()
		n += len(t.activity.requests)
		t.activity.mu.Unlock()
	}
	return n
}
