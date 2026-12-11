package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"os"

	engine "github.com/megamen32/dombrowser/go-engine"
)

// fixtureResourceOption is deliberately available only on the isolated preview
// launcher. It loads bytes, never fetches a network URL or adds a proxy exception.
func fixtureResourceOption(path string, preview bool) (engine.Option, error) {
	if path == "" {
		return nil, nil
	}
	if !preview {
		return nil, errors.New("fixture resources require the isolated preview launcher")
	}
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	body, err := io.ReadAll(io.LimitReader(f, 12*1024*1024+1))
	if err != nil {
		return nil, err
	}
	if len(body) > 12*1024*1024 {
		return nil, errors.New("fixture resource manifest exceeds byte limit")
	}
	var resources map[string]engine.FixtureResource
	d := json.NewDecoder(bytes.NewReader(body))
	d.DisallowUnknownFields()
	if err = d.Decode(&resources); err != nil {
		return nil, err
	}
	if err = d.Decode(new(any)); err != io.EOF {
		return nil, errors.New("fixture resource manifest has trailing data")
	}
	return engine.WithFixtureResources(resources), nil
}
