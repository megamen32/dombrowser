package engine

import (
	"crypto/rand"
	"encoding/base64"
	"errors"
	"regexp"
	"strings"
)

var routeIDPattern = regexp.MustCompile(`^[a-z0-9][a-z0-9-]{0,62}$`)
var capabilityNoncePattern = regexp.MustCompile(`^[A-Za-z0-9_-]+$`)

func ValidRouteID(id string) bool { return routeIDPattern.MatchString(id) }

// NewCapability preserves the existing gateway's optional route prefix. The
// prefix only selects a worker; possession/signatures authorize the operation.
func NewCapability(routeID string, bytes int) (string, error) {
	if routeID != "" && !ValidRouteID(routeID) {
		return "", errors.New("invalid worker route identity")
	}
	if bytes < 1 || bytes > 64 {
		return "", errors.New("invalid capability size")
	}
	data := make([]byte, bytes)
	if _, err := rand.Read(data); err != nil {
		return "", err
	}
	token := base64.RawURLEncoding.EncodeToString(data)
	if routeID != "" {
		token = routeID + "~" + token
	}
	return token, nil
}
func ValidCapability(value string, nonceLength int) bool {
	if len(value) > 128 || nonceLength < 1 {
		return false
	}
	parts := strings.Split(value, "~")
	nonce := value
	if len(parts) == 2 {
		if !ValidRouteID(parts[0]) {
			return false
		}
		nonce = parts[1]
	} else if len(parts) != 1 {
		return false
	}
	return len(nonce) == nonceLength && capabilityNoncePattern.MatchString(nonce)
}
func WithRouteID(routeID string) Option {
	return func(e *Engine) error {
		if routeID != "" && !ValidRouteID(routeID) {
			return errors.New("invalid worker route identity")
		}
		e.routeID = routeID
		return nil
	}
}
