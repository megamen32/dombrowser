package engine

// Admission matches the optional worker-pool contract used by the original
// gateway. Decisions remain local and synchronous at browser allocation.
import (
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"strings"
)

const MiB = 1024 * 1024

type AdmissionConfig struct {
	Enabled                                            bool
	SessionLimit, OwnerLimit, StreamLimit, ClientLimit int
	ContextBytes, HostReserveBytes, CgroupReserveBytes int64
}

func AdmissionConfigFromEnv(getenv func(string) string, worker bool) (AdmissionConfig, error) {
	if getenv == nil {
		getenv = os.Getenv
	}
	cfg := AdmissionConfig{Enabled: worker || getenv("DOM_MIRROR_ADMISSION") == "1"}
	integer := func(name string, fallback, low, high int) (int, error) {
		raw := getenv(name)
		if raw == "" {
			return fallback, nil
		}
		n, err := strconv.Atoi(raw)
		if err != nil || n < low || n > high {
			return 0, fmt.Errorf("invalid %s", name)
		}
		return n, nil
	}
	settings := []struct {
		name                string
		fallback, low, high int
		target              *int
	}{
		{"DOM_MIRROR_MAX_SESSIONS", 16, 1, 1000, &cfg.SessionLimit},
		{"DOM_MIRROR_MAX_SESSIONS_PER_OWNER", 5, 1, 1000, &cfg.OwnerLimit},
		{"DOM_MIRROR_MAX_STREAMS", 16, 1, 2000, &cfg.StreamLimit},
		{"CLIENT_FIRST_MAX_SESSIONS", 4, 1, 1000, &cfg.ClientLimit},
	}
	for _, s := range settings {
		n, err := integer(s.name, s.fallback, s.low, s.high)
		if err != nil {
			return AdmissionConfig{}, err
		}
		*s.target = n
	}
	bytes := []struct {
		name                string
		fallback, low, high int
		target              *int64
	}{
		{"DOM_MIRROR_CONTEXT_MIB", 256, 64, 8192, &cfg.ContextBytes},
		{"DOM_MIRROR_HOST_RESERVE_MIB", 2048, 0, 1048576, &cfg.HostReserveBytes},
		{"DOM_MIRROR_CGROUP_RESERVE_MIB", 512, 0, 1048576, &cfg.CgroupReserveBytes},
	}
	for _, s := range bytes {
		n, err := integer(s.name, s.fallback, s.low, s.high)
		if err != nil {
			return AdmissionConfig{}, err
		}
		*s.target = int64(n) * MiB
	}
	return cfg, nil
}

type Headroom struct {
	HostAvailableBytes   *int64 `json:"hostAvailableBytes"`
	CgroupAvailableBytes *int64 `json:"cgroupAvailableBytes"`
}
type BrowserCapacity struct {
	Headroom
	ClientHandoff     bool `json:"clientHandoff,omitempty"`
	Sessions          int  `json:"sessions"`
	Pending           int  `json:"pending"`
	AvailableSlots    int  `json:"availableSlots"`
	MCPAvailableSlots *int `json:"mcpAvailableSlots,omitempty"`
	SessionLimit      int  `json:"sessionLimit"`
	OwnerLimit        int  `json:"ownerLimit"`
}

// MemoryHeadroom reads the tightest visible cgroup ancestor. nil host means
// unknown; nil cgroup means a known unlimited controller. An unreadable
// controller returns zero so enabled admission fails closed.
func MemoryHeadroom(read func(string) string) Headroom {
	if read == nil {
		read = func(p string) string {
			b, err := os.ReadFile(p)
			if err != nil {
				return ""
			}
			return strings.TrimSpace(string(b))
		}
	}
	number := func(raw string) (int64, bool) {
		n, err := strconv.ParseInt(strings.TrimSpace(raw), 10, 64)
		return n, err == nil && n >= 0
	}
	h := Headroom{}
	for _, line := range strings.Split(read("/proc/meminfo"), "\n") {
		fields := strings.Fields(line)
		if len(fields) == 3 && fields[0] == "MemAvailable:" && fields[2] == "kB" {
			n, ok := number(fields[1])
			if ok && n <= (1<<63-1)/1024 {
				n *= 1024
				h.HostAvailableBytes = &n
			}
			break
		}
	}
	membership := read("/proc/self/cgroup")
	root, maxName, currentName := "/sys/fs/cgroup/memory", "memory.limit_in_bytes", "memory.usage_in_bytes"
	groupPath := "/"
	for _, line := range strings.Split(membership, "\n") {
		fields := strings.SplitN(line, ":", 3)
		if len(fields) != 3 {
			continue
		}
		if fields[0] == "0" && fields[1] == "" {
			root, maxName, currentName = "/sys/fs/cgroup", "memory.max", "memory.current"
			groupPath = fields[2]
			break
		}
		for _, controller := range strings.Split(fields[1], ",") {
			if controller == "memory" {
				groupPath = fields[2]
				break
			}
		}
	}
	path := filepath.Clean(root + "/" + strings.TrimPrefix(groupPath, "/"))
	if path != root && !strings.HasPrefix(path, root+"/") {
		path = root
	}
	if strings.TrimSpace(read(path+"/"+currentName)) == "" {
		path = root
	}
	known := false
	var limit *int64
	for {
		current, okCurrent := number(read(path + "/" + currentName))
		rawMax := strings.TrimSpace(read(path + "/" + maxName))
		maximum, okMax := number(rawMax)
		if okCurrent && (rawMax == "max" || okMax) {
			known = true
			if okMax && maximum < 1<<60 {
				free := max(int64(0), maximum-current)
				if limit == nil || free < *limit {
					copyFree := free
					limit = &copyFree
				}
			}
		}
		if path == root {
			break
		}
		path = filepath.Dir(path)
	}
	if !known {
		zero := int64(0)
		limit = &zero
	}
	h.CgroupAvailableBytes = limit
	return h
}

// Sessions includes opening reservations; pending is charged once against
// resource headroom because its full browser cost may not yet be visible.
func (c AdmissionConfig) Slots(sessions, owned, pending int, h Headroom) int {
	slots := max(0, min(c.SessionLimit-sessions, c.OwnerLimit-owned))
	if !c.Enabled {
		return slots
	}
	if h.HostAvailableBytes == nil || c.ContextBytes <= 0 {
		return 0
	}
	resourceSlots := func(available, reserve int64) int64 {
		if available <= reserve {
			return 0
		}
		return max(int64(0), (available-reserve)/c.ContextBytes-int64(pending))
	}
	slots = int(min(int64(slots), resourceSlots(*h.HostAvailableBytes, c.HostReserveBytes)))
	if h.CgroupAvailableBytes != nil {
		slots = int(min(int64(slots), resourceSlots(*h.CgroupAvailableBytes, c.CgroupReserveBytes)))
	}
	return max(0, slots)
}
func (c AdmissionConfig) Capacity(sessions, owned, pending int) BrowserCapacity {
	h := Headroom{}
	if c.Enabled {
		h = MemoryHeadroom(nil)
	}
	return BrowserCapacity{Headroom: h, Sessions: sessions, Pending: pending, AvailableSlots: c.Slots(sessions, owned, pending, h), SessionLimit: c.SessionLimit, OwnerLimit: c.OwnerLimit}
}
