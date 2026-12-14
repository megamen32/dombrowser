package main

import (
	"encoding/json"
	"errors"
)

// Ordinary native launch has no transfer, storage, or activation semantics.
func validateServerOpenFields(operation string, body []byte) error {
	if operation != "open-server" && operation != "open-server-status" && operation != "abort-server-open" {
		return errors.New("invalid server open operation")
	}
	var fields map[string]json.RawMessage
	if err := json.Unmarshal(body, &fields); err != nil || fields == nil {
		return errors.New("invalid server open request")
	}
	for key, raw := range fields {
		if key != "open_operation_id" && !(operation == "open-server" && (key == "url" || key == "mode")) {
			return errors.New("server open accepts no transfer or unrelated fields")
		}
		var value string
		if len(raw) == 0 || raw[0] != '"' || json.Unmarshal(raw, &value) != nil {
			return errors.New("server open fields must be strings")
		}
	}
	var id string
	if json.Unmarshal(fields["open_operation_id"], &id) != nil || !timedClientOpenID.MatchString(id) {
		return errors.New("server open requires a timed operation identity")
	}
	return nil
}
