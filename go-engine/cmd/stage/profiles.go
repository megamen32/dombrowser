package main

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	engine "github.com/megamen32/dombrowser/go-engine"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"time"
)

const maxProfileBytes = 64 * 1024 * 1024

var profileNamePattern = regexp.MustCompile(`^[a-z0-9][a-z0-9_-]{0,47}$`)
var profileOwner = func() string {
	hash := sha256.Sum256([]byte("dombrowser:single-tenant:v1"))
	return hex.EncodeToString(hash[:])
}()

type savedProfile struct {
	Version      int                 `json:"version"`
	StorageState engine.StorageState `json:"storageState"`
	Tabs         []string            `json:"tabs"`
	Active       int                 `json:"active"`
	Scope        string              `json:"scope"`
}
type lastProfile struct {
	Version int    `json:"version"`
	Scope   string `json:"scope"`
	URL     string `json:"url"`
}
type profileLock struct {
	mu    sync.Mutex
	users int
}
type profileStore struct {
	root     string
	mu       sync.Mutex
	locks    map[string]*profileLock
	versions map[string][32]byte
}

func newProfileStore(getenv func(string) string) *profileStore {
	if getenv == nil {
		getenv = os.Getenv
	}
	root := getenv("DOM_MIRROR_PROFILE_DIR")
	if root == "" && getenv("STATE_DIRECTORY") != "" {
		root = filepath.Join(getenv("STATE_DIRECTORY"), "profiles")
	}
	return &profileStore{root: root, locks: map[string]*profileLock{}, versions: map[string][32]byte{}}
}
func profileFileKey(name, scope string) string {
	body, _ := json.Marshal([]string{profileOwner, name, scope})
	digest := sha256.Sum256(body)
	return hex.EncodeToString(digest[:])
}
func validateProfileName(name string) error {
	if !profileNamePattern.MatchString(name) {
		return errors.New("invalid browser profile name")
	}
	return nil
}
func (p *profileStore) lock(name string) (func(), error) {
	if err := validateProfileName(name); err != nil {
		return nil, err
	}
	p.mu.Lock()
	lock := p.locks[name]
	if lock == nil {
		lock = &profileLock{}
		p.locks[name] = lock
	}
	lock.users++
	p.mu.Unlock()
	lock.mu.Lock()
	var once sync.Once
	return func() {
		once.Do(func() {
			lock.mu.Unlock()
			p.mu.Lock()
			lock.users--
			if lock.users == 0 {
				delete(p.locks, name)
			}
			p.mu.Unlock()
		})
	}, nil
}
func (p *profileStore) filename(name, scope string) (string, error) {
	if err := validateProfileName(name); err != nil {
		return "", err
	}
	if p.root == "" {
		return "", errors.New("persistent profiles are not configured on this browser host")
	}
	if err := os.MkdirAll(p.root, 0700); err != nil {
		return "", errors.New("browser profile directory is unavailable")
	}
	info, err := os.Lstat(p.root)
	if err != nil || !info.IsDir() || info.Mode()&os.ModeSymlink != 0 || info.Mode().Perm()&0077 != 0 {
		return "", errors.New("browser profile directory must be private")
	}
	return filepath.Join(p.root, profileFileKey(name, scope)+".json"), nil
}
func readPrivateProfile(filename string) ([]byte, error) {
	info, err := os.Lstat(filename)
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, errors.New("browser profile is unavailable")
	}
	if !info.Mode().IsRegular() || info.Mode()&os.ModeSymlink != 0 || info.Mode().Perm()&0077 != 0 || info.Size() > maxProfileBytes {
		return nil, errors.New("invalid private browser profile file")
	}
	file, err := os.Open(filename)
	if err != nil {
		return nil, errors.New("browser profile is unreadable")
	}
	defer file.Close()
	current, err := file.Stat()
	if err != nil || !os.SameFile(info, current) {
		return nil, errors.New("browser profile changed while opening")
	}
	body, err := io.ReadAll(io.LimitReader(file, maxProfileBytes+1))
	if err != nil || len(body) > maxProfileBytes {
		return nil, errors.New("browser profile exceeds storage limit")
	}
	return body, nil
}
func strictProfileJSON(body []byte, value any) error {
	decoder := json.NewDecoder(bytes.NewReader(body))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(value); err != nil {
		return errors.New("unsupported or unreadable browser profile; refusing to overwrite it")
	}
	var extra any
	if decoder.Decode(&extra) != io.EOF {
		return errors.New("invalid browser profile data")
	}
	return nil
}
func validateSavedProfile(value *savedProfile, scope string) error {
	if value == nil || (value.Version != 1 && value.Version != 2) || value.Scope != scope || !siteNamePattern.MatchString(scope) || value.Tabs == nil || len(value.Tabs) == 0 || len(value.Tabs) > 8 || value.Active < 0 || value.Active >= len(value.Tabs) || value.StorageState.Cookies == nil || value.StorageState.Origins == nil {
		return errors.New("invalid browser profile data")
	}
	if (value.Version == 1 && value.StorageState.StorageVersion != 0) || (value.Version == 2 && value.StorageState.StorageVersion != engine.StorageTransferVersion) {
		return errors.New("unsupported browser profile storage version")
	}
	for _, raw := range value.Tabs {
		if len(raw) > 8192 {
			return errors.New("invalid saved tab URL")
		}
		if raw != "about:blank" {
			if _, err := siteOrigin(raw); err != nil {
				return errors.New("invalid saved tab URL")
			}
		}
	}
	for _, origin := range value.StorageState.Origins {
		if origin.LocalStorage == nil {
			return errors.New("invalid stored localStorage data")
		}
	}
	if err := engine.ValidateStorageState(value.StorageState, scope != "demo"); err != nil {
		return fmt.Errorf("browser profile cannot be restored: %w", err)
	}
	return nil
}
func decodeSavedProfile(body []byte, scope string) (*savedProfile, error) {
	if body == nil {
		return nil, nil
	}
	var value savedProfile
	if err := strictProfileJSON(body, &value); err != nil {
		return nil, err
	}
	if err := validateSavedProfile(&value, scope); err != nil {
		return nil, err
	}
	return &value, nil
}
func decodeLastProfile(body []byte) (*lastProfile, error) {
	if body == nil {
		return nil, nil
	}
	var value lastProfile
	if err := strictProfileJSON(body, &value); err != nil {
		return nil, err
	}
	if value.Version != 1 || !siteNamePattern.MatchString(value.Scope) || value.URL == "" || len(value.URL) > 8192 {
		return nil, errors.New("invalid browser profile resume pointer")
	}
	if value.URL != "about:blank" {
		if _, err := siteOrigin(value.URL); err != nil {
			return nil, errors.New("invalid browser profile resume URL")
		}
	}
	return &value, nil
}
func (p *profileStore) remember(filename string, body []byte) {
	p.mu.Lock()
	p.versions[filename] = sha256.Sum256(body)
	p.mu.Unlock()
}
func (p *profileStore) load(name, scope string) (*savedProfile, error) {
	filename, err := p.filename(name, "site:"+scope)
	if err != nil {
		return nil, err
	}
	body, err := readPrivateProfile(filename)
	if err != nil {
		return nil, err
	}
	value, err := decodeSavedProfile(body, scope)
	if err != nil {
		return nil, err
	}
	p.remember(filename, body)
	return value, nil
}
func (p *profileStore) loadLast(name string) (*lastProfile, error) {
	filename, err := p.filename(name, "last")
	if err != nil {
		return nil, err
	}
	body, err := readPrivateProfile(filename)
	if err != nil {
		return nil, err
	}
	value, err := decodeLastProfile(body)
	if err != nil {
		return nil, err
	}
	p.remember(filename, body)
	return value, nil
}
func (p *profileStore) store(filename string, body []byte, validateOld func([]byte) error) error {
	if len(body) > maxProfileBytes {
		return errors.New("browser profile exceeds storage limit")
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	old, err := readPrivateProfile(filename)
	if err != nil {
		return err
	}
	if err = validateOld(old); err != nil {
		return err
	}
	if expected, known := p.versions[filename]; known && expected != sha256.Sum256(old) {
		return errors.New("browser profile changed outside this session; refusing to overwrite it")
	}
	temp, err := os.CreateTemp(p.root, filepath.Base(filename)+".*.tmp")
	if err != nil {
		return errors.New("could not create private browser profile")
	}
	defer os.Remove(temp.Name())
	defer temp.Close()
	if _, err = temp.Write(body); err != nil {
		return errors.New("could not write browser profile")
	}
	if err = temp.Sync(); err != nil {
		return errors.New("could not sync browser profile")
	}
	if err = temp.Close(); err != nil {
		return errors.New("could not close browser profile")
	}
	current, err := readPrivateProfile(filename)
	if err != nil {
		return err
	}
	if sha256.Sum256(current) != sha256.Sum256(old) {
		return errors.New("browser profile changed while saving")
	}
	if err = os.Rename(temp.Name(), filename); err != nil {
		return errors.New("could not replace browser profile")
	}
	p.versions[filename] = sha256.Sum256(body)
	directory, err := os.Open(p.root)
	if err == nil {
		err = directory.Sync()
		directory.Close()
	}
	if err != nil {
		return errors.New("could not sync browser profile directory")
	}
	return nil
}
func (p *profileStore) save(name, scope string, value *savedProfile) error {
	if err := validateSavedProfile(value, scope); err != nil {
		return err
	}
	filename, err := p.filename(name, "site:"+scope)
	if err != nil {
		return err
	}
	body, err := json.Marshal(value)
	if err != nil {
		return errors.New("invalid browser profile data")
	}
	return p.store(filename, body, func(old []byte) error { _, err := decodeSavedProfile(old, scope); return err })
}
func (p *profileStore) saveLast(name, scope, raw string) error {
	value := lastProfile{Version: 1, Scope: scope, URL: raw}
	body, err := json.Marshal(value)
	if err != nil {
		return err
	}
	if _, err = decodeLastProfile(body); err != nil {
		return err
	}
	filename, err := p.filename(name, "last")
	if err != nil {
		return err
	}
	return p.store(filename, body, func(old []byte) error { _, err := decodeLastProfile(old); return err })
}

// Legacy Node and Go consumers resolve a public profile from an HTTP(S) URL
// before reading its saved tabs. Keep that hint usable while the saved active
// tab remains about:blank; neither creating nor resuming Go needs to fetch it.
func profileResumeURL(plan sitePlan, current string, previous *lastProfile) string {
	if current == "about:blank" {
		current = plan.Start
	}
	if plan.Name == "public" && current == "about:blank" {
		if previous != nil && previous.Scope == "public" && engine.ValidatePublicURL(previous.URL) == nil {
			return previous.URL
		}
		// This was the legacy public start URL. It is only a restore hint,
		// not a destination loaded by the current blank session.
		return "https://example.com/"
	}
	return current
}

func (s *stage) openMCP(a toolArgs) (string, *session, error) {
	store := s.profiles
	var previous *lastProfile
	if a.Profile != "" {
		if store == nil {
			return "", nil, errors.New("persistent profiles are not configured")
		}
		release, err := store.lock(a.Profile)
		if err != nil {
			return "", nil, err
		}
		defer release()
		previous, err = store.loadLast(a.Profile)
		if err != nil {
			return "", nil, err
		}
		if a.Resume != nil && *a.Resume && a.URL == "" && a.Service == "" && previous != nil {
			a.Service = previous.Scope
			if previous.Scope == "public" {
				saved, err := store.load(a.Profile, "public")
				if err != nil {
					return "", nil, err
				}
				a.URL = previous.URL
				if saved != nil {
					// Go understands a blank public start. The saved active tab
					// is authoritative; keep the HTTP compatibility hint only
					// in lastProfile, never in the runtime navigation plan.
					a.URL = saved.Tabs[saved.Active]
				}
			}
		}
	}
	plan, err := s.sites.resolve(a.Service, a.URL)
	if err != nil {
		return "", nil, err
	}
	origins := []string(nil)
	if plan.Restricted {
		origins = plan.Origins
	}
	resume := a.Resume != nil && *a.Resume
	if a.Profile == "" {
		id, st, err := s.createWithPolicy(true, plan.URL, nil, nil, origins, plan.Public)
		if err == nil {
			st.mu.Lock()
			st.siteName, st.startURL = plan.Name, plan.Start
			st.mu.Unlock()
		}
		return id, st, err
	}
	s.mu.Lock()
	for key, lease := range s.localProfiles {
		if time.Now().After(lease.until) {
			delete(s.localProfiles, key)
			continue
		}
		if lease.profile == a.Profile && plan.Name == "public" {
			s.mu.Unlock()
			return "", nil, errors.New("profile is active in Local")
		}
	}
	sessions := make(map[string]*session, len(s.sessions))
	for id, st := range s.sessions {
		sessions[id] = st
	}
	s.mu.Unlock()
	for id, st := range sessions {
		st.mu.Lock()
		if st.closed || !st.mcpOwned || st.profile != a.Profile || st.profileScope != plan.Name {
			st.mu.Unlock()
			continue
		}
		if err := st.checkMCPTransfer(); err != nil {
			st.mu.Unlock()
			return "", nil, err
		}
		st.syncTabs()
		if st.tabs[st.active] == nil {
			st.active, err = st.addURL(plan.URL)
			if err != nil {
				st.mu.Unlock()
				return "", nil, err
			}
		}
		active := st.tabs[st.active]
		st.last = time.Now()
		if !resume {
			current, e := active.URL()
			if e != nil {
				st.mu.Unlock()
				return "", nil, e
			}
			if current != plan.URL {
				if e = active.Navigate(plan.URL); e != nil {
					st.mu.Unlock()
					return "", nil, e
				}
			}
		}
		if err = s.saveSessionProfile(st); err == nil {
			active = st.tabs[st.active]
			if active == nil {
				err = errors.New("profile has no active tab")
			} else {
				var current string
				current, err = active.URL()
				if err == nil {
					err = store.saveLast(a.Profile, plan.Name, profileResumeURL(plan, current, previous))
				}
			}
		}
		st.mu.Unlock()
		if err != nil {
			return "", nil, err
		}
		return id, st, nil
	}
	saved, err := store.load(a.Profile, plan.Name)
	if err != nil {
		return "", nil, err
	}
	urls := []string{}
	activeIndex := 0
	if saved != nil {
		for _, raw := range saved.Tabs {
			if !plan.allows(raw) {
				return "", nil, errors.New("saved profile tab is outside its registered scope")
			}
			urls = append(urls, raw)
		}
		activeIndex = saved.Active
	}
	start := plan.URL
	if resume && len(urls) > 0 {
		start = urls[activeIndex]
	}
	var storage *engine.StorageState
	if saved != nil {
		storage = &saved.StorageState
	}
	id, st, err := s.createWithPolicy(true, start, storage, nil, origins, plan.Public)
	if err != nil {
		return "", nil, err
	}
	st.mu.Lock()
	defer st.mu.Unlock()
	failed := func(err error) (string, *session, error) { st.profile = ""; s.expire(id, st); return "", nil, err }
	restoredOrder := make([]string, len(urls))
	if len(urls) > 0 {
		restoredOrder[activeIndex] = st.active
	}
	for i, raw := range urls {
		if i == activeIndex {
			continue
		}
		tabID, err := st.addURL(raw)
		if err != nil {
			return failed(fmt.Errorf("could not restore a saved tab: %w", err))
		}
		restoredOrder[i] = tabID
	}
	if len(restoredOrder) > 0 {
		st.order = restoredOrder
	}
	st.profile, st.profileScope, st.siteName = a.Profile, plan.Name, plan.Name
	st.localEligible = s.clientEnabled && plan.Public && plan.Name == "public" && !plan.Restricted
	st.startURL = plan.Start
	if err = s.saveSessionProfile(st); err != nil {
		return failed(err)
	}
	active := st.tabs[st.active]
	if active == nil {
		return failed(errors.New("profile has no active tab"))
	}
	current, err := active.URL()
	if err != nil {
		return failed(err)
	}
	if err = store.saveLast(a.Profile, plan.Name, profileResumeURL(plan, current, previous)); err != nil {
		return failed(err)
	}
	return id, st, nil
}

// Caller holds the session lock. A failure leaves browser ownership and every
// previous profile file intact; expire must not dispose that running context.
// Keep ordinary snapshots readable by the retained v1 Node profile loader.
// This downgrade changes only the outer version marker; rich origin scopes,
// IndexedDB schemas and partitioned-cookie metadata always require v2.
func profileStorageFormat(state engine.StorageState) (int, engine.StorageState) {
	if state.StorageVersion != engine.StorageTransferVersion {
		return 1, state
	}
	for _, origin := range state.Origins {
		raw := strings.TrimSpace(string(origin.IndexedDB))
		if origin.Partition != nil || (raw != "" && raw != "[]" && raw != "null") {
			return 2, state
		}
	}
	for _, cookie := range state.Cookies {
		if len(cookie.PartitionKey) != 0 || cookie.CrossSiteAncestor != nil {
			return 2, state
		}
	}
	state.StorageVersion = 0
	return 1, state
}

func (s *stage) saveSessionProfile(st *session) error {
	if st.profile == "" || st.closed {
		return nil
	}
	st.syncTabs()
	if s.profiles == nil {
		return errors.New("persistent profiles are not configured")
	}
	state, err := st.browser.StorageState()
	if err != nil {
		return err
	}
	version, state := profileStorageFormat(state)
	value := &savedProfile{Version: version, Scope: st.profileScope, StorageState: state, Tabs: []string{}, Active: 0}
	for _, id := range st.order {
		tab := st.tabs[id]
		if tab == nil {
			continue
		}
		raw, err := tab.URL()
		if err != nil {
			return err
		}
		if id == st.active {
			value.Active = len(value.Tabs)
		}
		value.Tabs = append(value.Tabs, raw)
	}
	if len(value.Tabs) == 0 {
		// A script may close its last window before the final checkpoint.
		// StorageState above still captures that live context's latest data.
		// Save a restore destination without opening or navigating a new tab.
		fallback := st.startURL
		if fallback == "" {
			fallback = "about:blank"
		}
		value.Tabs = append(value.Tabs, fallback)
	}
	return s.profiles.save(st.profile, st.profileScope, value)
}
