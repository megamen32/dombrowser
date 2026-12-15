package engine

import (
	"encoding/json"
	"strings"
	"testing"
)

func TestAdmissionSlots(t *testing.T) {
	cfg := AdmissionConfig{Enabled: true, SessionLimit: 100, OwnerLimit: 100, ContextBytes: 256 * MiB, HostReserveBytes: 1024 * MiB, CgroupReserveBytes: 512 * MiB}
	host, group := int64(4096*MiB), int64(2048*MiB)
	h := Headroom{HostAvailableBytes: &host, CgroupAvailableBytes: &group}
	if got := cfg.Slots(2, 2, 1, h); got != 5 {
		t.Fatalf("slots=%d want5", got)
	}
	cfg.OwnerLimit = 4
	if got := cfg.Slots(2, 2, 1, h); got != 2 {
		t.Fatalf("owner slots=%d", got)
	}
	host = 1024 * MiB
	if got := cfg.Slots(2, 2, 1, h); got != 0 {
		t.Fatalf("host reserve slots=%d", got)
	}
	if got := cfg.Slots(2, 2, 1, Headroom{CgroupAvailableBytes: &group}); got != 0 {
		t.Fatalf("unknown host slots=%d", got)
	}
	cfg.Enabled = false
	cfg.OwnerLimit = 5
	if got := cfg.Slots(2, 2, 1, Headroom{}); got != 3 {
		t.Fatalf("standalone slots=%d", got)
	}
	if got := cfg.Slots(101, 2, 0, Headroom{}); got != 0 {
		t.Fatalf("hard cap slots=%d", got)
	}
}

func TestMemoryHeadroomHierarchy(t *testing.T) {
	files := map[string]string{
		"/proc/meminfo":     "MemAvailable: 8192000 kB",
		"/proc/self/cgroup": "0::/slice/service",
		"/sys/fs/cgroup/slice/service/memory.current": "200",
		"/sys/fs/cgroup/slice/service/memory.max":     "1000",
		"/sys/fs/cgroup/slice/memory.current":         "600",
		"/sys/fs/cgroup/slice/memory.max":             "900",
		"/sys/fs/cgroup/memory.current":               "5000",
		"/sys/fs/cgroup/memory.max":                   "max",
	}
	read := func(p string) string { return files[p] }
	h := MemoryHeadroom(read)
	if h.HostAvailableBytes == nil || *h.HostAvailableBytes != 8192000*1024 || h.CgroupAvailableBytes == nil || *h.CgroupAvailableBytes != 300 {
		t.Fatalf("wrong ancestor headroom: %+v", h)
	}
	h = MemoryHeadroom(func(p string) string {
		if p == "/proc/self/cgroup" {
			return "0::/"
		}
		if strings.HasSuffix(p, "memory.current") {
			return "1"
		}
		if strings.HasSuffix(p, "memory.max") {
			return "max"
		}
		return ""
	})
	if h.CgroupAvailableBytes != nil {
		t.Fatalf("unlimited controller=%d", *h.CgroupAvailableBytes)
	}
	h = MemoryHeadroom(func(string) string { return "" })
	if h.CgroupAvailableBytes == nil || *h.CgroupAvailableBytes != 0 {
		t.Fatal("missing controller must fail closed")
	}
}

func TestMemoryHeadroomV1AndContainerNamespace(t *testing.T) {
	files := map[string]string{
		"/proc/meminfo":     "MemAvailable: 4096 kB",
		"/proc/self/cgroup": "5:cpu,cpuacct:/work\n8:memory:/parent/work",
		"/sys/fs/cgroup/memory/parent/work/memory.usage_in_bytes": "700",
		"/sys/fs/cgroup/memory/parent/work/memory.limit_in_bytes": "900",
		"/sys/fs/cgroup/memory/parent/memory.usage_in_bytes":      "850",
		"/sys/fs/cgroup/memory/parent/memory.limit_in_bytes":      "1000",
	}
	h := MemoryHeadroom(func(p string) string { return files[p] })
	if h.CgroupAvailableBytes == nil || *h.CgroupAvailableBytes != 150 {
		t.Fatal("v1 ancestor was not enforced")
	}
	files = map[string]string{
		"/proc/self/cgroup":             "0::/unmounted/host/path",
		"/sys/fs/cgroup/memory.current": "300",
		"/sys/fs/cgroup/memory.max":     "500",
	}
	h = MemoryHeadroom(func(p string) string { return files[p] })
	if h.CgroupAvailableBytes == nil || *h.CgroupAvailableBytes != 200 {
		t.Fatal("container root fallback was not enforced")
	}
}

func TestAdmissionConfiguration(t *testing.T) {
	env := map[string]string{}
	get := func(k string) string { return env[k] }
	cfg, err := AdmissionConfigFromEnv(get, false)
	if err != nil || cfg.Enabled || cfg.SessionLimit != 5 || cfg.OwnerLimit != 5 || cfg.StreamLimit != 16 || cfg.ClientLimit != 4 {
		t.Fatalf("standalone defaults %+v %v", cfg, err)
	}
	cfg, err = AdmissionConfigFromEnv(get, true)
	available := int64(8192 * MiB)
	h := Headroom{HostAvailableBytes: &available}
	if err != nil || cfg.Slots(4, 0, 0, h) != 1 || cfg.Slots(5, 0, 0, h) != 0 {
		t.Fatalf("expected five shared browser slots, got %+v: %v", cfg, err)
	}
	if err != nil || !cfg.Enabled {
		t.Fatal("worker admission must be enabled")
	}
	env["DOM_MIRROR_ADMISSION"] = "1"
	cfg, err = AdmissionConfigFromEnv(get, false)
	if err != nil || !cfg.Enabled {
		t.Fatal("standalone admission opt-in failed")
	}
	for _, bad := range []string{"0", "-1", "1.5", "1001", "NaN"} {
		env["DOM_MIRROR_MAX_SESSIONS"] = bad
		if _, err := AdmissionConfigFromEnv(get, false); err == nil {
			t.Fatalf("accepted limit %q", bad)
		}
	}
	env["DOM_MIRROR_MAX_SESSIONS"] = "32"
	env["DOM_MIRROR_HOST_RESERVE_MIB"] = "0"
	cfg, err = AdmissionConfigFromEnv(get, true)
	if err != nil || cfg.SessionLimit != 32 || cfg.HostReserveBytes != 0 {
		t.Fatalf("configured limits %+v %v", cfg, err)
	}
}

func TestMCPAvailabilityZeroIsExplicit(t *testing.T) {
	zero := 0
	raw, err := json.Marshal(BrowserCapacity{AvailableSlots: 8, MCPAvailableSlots: &zero})
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(raw), `"mcpAvailableSlots":0`) {
		t.Fatalf("saturated MCP capacity omitted: %s", raw)
	}
	raw, err = json.Marshal(BrowserCapacity{AvailableSlots: 8})
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(raw), "mcpAvailableSlots") {
		t.Fatal("legacy optional field unexpectedly present")
	}
}
