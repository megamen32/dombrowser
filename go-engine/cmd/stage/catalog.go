package main

import (
	"encoding/json"
	"slices"

	"github.com/modelcontextprotocol/go-sdk/mcp"
)

var fixtureCatalog []byte

type catalogTool struct {
	mcp.Tool
	PageAction bool   `json:"pageAction"`
	Audience   string `json:"audience"`
}

// Re-decode for each endpoint: site and connection policies narrow their own copy.
func (s *stage) catalog(scoped bool) []catalogTool {
	var tools []catalogTool
	data := s.toolCatalog
	if data == nil {
		data = fixtureCatalog
	}
	if json.Unmarshal(data, &tools) != nil || len(tools) == 0 {
		panic("invalid viewer tool catalog")
	}
	audience := "direct"
	if scoped {
		audience = "connections"
	}
	return slices.DeleteFunc(tools, func(tool catalogTool) bool {
		return tool.Audience != "" && tool.Audience != audience
	})
}
