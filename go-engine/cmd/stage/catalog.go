package main

import (
	"encoding/json"

	"github.com/modelcontextprotocol/go-sdk/mcp"
)

var fixtureCatalog []byte

type catalogTool struct {
	mcp.Tool
	PageAction bool `json:"pageAction"`
}

// Re-decode for each endpoint: site and connection policies narrow their own copy.
func (s *stage) catalog() []catalogTool {
	var tools []catalogTool
	data := s.toolCatalog
	if data == nil {
		data = fixtureCatalog
	}
	if json.Unmarshal(data, &tools) != nil || len(tools) == 0 {
		panic("invalid viewer tool catalog")
	}
	return tools
}
