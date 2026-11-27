# Browser engine

See the [repository README](../README.md) for running the independent MCP service,
native HTTPS/SSE worker, and optional Airlock adapter. Browser state must use a
private directory. The core owns Chromium, DOM mirroring, accessibility, input
and tab lifecycle; adapters do not create a second renderer.
