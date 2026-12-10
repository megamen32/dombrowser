package main

import "time"

// The caller holds stage.mu from this cutoff through lookup or registration.
// Reject the requested identity before pruning: an expiry crossed while waiting
// for the lock must not erase a tombstone and admit the same operation again.
func (s *stage) admitClientOpenLocked(id string, cutoff time.Time) (time.Time, int, error) {
	expires, code, err := clientOpenExpiry(id, cutoff)
	if err != nil {
		return time.Time{}, code, err
	}
	s.pruneClientOpensAtLocked(cutoff)
	return expires, 0, nil
}

func (s *stage) pruneClientOpensAtLocked(cutoff time.Time) {
	for id, op := range s.clientOpens {
		if !op.expires.After(cutoff) {
			delete(s.clientOpens, id)
			delete(s.clientOpenTerminals, id)
		}
	}
}
