package main

// CST1 journals acknowledged supported snapshots. It does not reconstruct a
// renderer or an unobserved terminal write after an OS/browser failure.
import (
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
)

const committedStorageTransferVersion = 1
const maxTransferPayload int64 = 8 * 1024 * 1024
const defaultTransferEntries = 1024
const defaultTransferBytes int64 = 512 * 1024 * 1024
const transferAdmissionLifetime = 12 * time.Hour

var transferTimedID = regexp.MustCompile(`^op-([0-9]{13})-[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$`)
var transferDigestPattern = regexp.MustCompile(`^[a-f0-9]{64}$`)

type transferStoreOptions struct {
	MaxEntries int
	MaxBytes   int64
	Now        func() time.Time
}
type transferBinding struct {
	SourceInstance        string `json:"source_instance"`
	StorageScope          string `json:"storage_scope"`
	OwnerCapabilityDigest string `json:"owner_capability_digest"`
}
type transferOwner struct {
	ID, JournalID, Token string
	Binding              transferBinding
}
type transferNativeCopy struct {
	Grant           string `json:"grant,omitempty"`
	Profile         string `json:"profile,omitempty"`
	StartURL        string `json:"start_url,omitempty"`
	OperationID     string `json:"operation_id,omitempty"`
	SessionID       string `json:"session_id,omitempty"`
	ActivationToken string `json:"activation_token,omitempty"`
	InstanceID      string `json:"instance_id,omitempty"`
	Generation      uint64 `json:"generation,omitempty"`
}
type transferRecord struct {
	ID                   string             `json:"id"`
	JournalID            string             `json:"journal_id"`
	CommitToken          string             `json:"commit_token"`
	Direction            string             `json:"direction"`
	Phase                string             `json:"phase"`
	Revision             uint64             `json:"revision"`
	CommitRevision       uint64             `json:"commit_revision,omitempty"`
	FinalRevision        uint64             `json:"final_revision,omitempty"`
	FinalGeneration      uint64             `json:"final_generation,omitempty"`
	Binding              transferBinding    `json:"binding"`
	BaselineDigest       string             `json:"baseline_digest"`
	FinalOperationID     string             `json:"final_operation_id,omitempty"`
	FinalDigest          string             `json:"final_digest,omitempty"`
	Source               transferNativeCopy `json:"source"`
	Baseline             transferNativeCopy `json:"baseline"`
	Destination          transferNativeCopy `json:"destination"`
	DestinationScope     string             `json:"destination_scope,omitempty"`
	BaselineDisposed     bool               `json:"baseline_disposed,omitempty"`
	SourceRetired        bool               `json:"source_retired,omitempty"`
	SourceClosed         bool               `json:"source_closed,omitempty"`
	ProfileResumed       bool               `json:"profile_resumed,omitempty"`
	DestinationActivated bool               `json:"destination_activated,omitempty"`
	PrecommitExpiresAt   int64              `json:"precommit_expires_at"`
	CommittedAt          int64              `json:"committed_at,omitempty"`
	TerminalExpiresAt    int64              `json:"terminal_expires_at,omitempty"`
	FinalEvidence        json.RawMessage    `json:"final_evidence,omitempty"`
	DestinationProof     json.RawMessage    `json:"destination_proof,omitempty"`
	PayloadRetained      bool               `json:"payload_retained"`
}
type transferCatalog struct {
	Version       int                       `json:"version"`
	JournalID     string                    `json:"journal_id"`
	InitializedAt int64                     `json:"initialized_at"`
	HighWater     int64                     `json:"high_water"`
	MaxEntries    int                       `json:"max_entries"`
	MaxBytes      int64                     `json:"max_bytes"`
	Records       map[string]transferRecord `json:"records"`
}
type transferStore struct {
	mu      sync.Mutex
	dir     string
	lock    *os.File
	catalog transferCatalog
	now     func() time.Time
	closed  bool
	failed  error
}
type transferError struct {
	status  int
	message string
}

func (e *transferError) Error() string                 { return e.message }
func transferFailure(status int, message string) error { return &transferError{status, message} }
func transferStatusCode(err error) int {
	var e *transferError
	if errors.As(err, &e) {
		return e.status
	}
	return 503
}
func transferHash(raw []byte) string { sum := sha256.Sum256(raw); return hex.EncodeToString(sum[:]) }
func transferToken() (string, error) {
	var raw [32]byte
	if _, err := rand.Read(raw[:]); err != nil {
		return "", err
	}
	return base64.RawURLEncoding.EncodeToString(raw[:]), nil
}
func transferSame(a, b string) bool {
	return a != "" && subtle.ConstantTimeCompare([]byte(a), []byte(b)) == 1
}
func validTransferBinding(b transferBinding) bool {
	return b.SourceInstance != "" && len(b.SourceInstance) <= 256 && b.StorageScope != "" && len(b.StorageScope) <= 256 &&
		!strings.ContainsAny(b.SourceInstance+b.StorageScope, "\x00\r\n") && transferDigestPattern.MatchString(b.OwnerCapabilityDigest)
}
func transferBindingEqual(a, b transferBinding) bool {
	return a.SourceInstance == b.SourceInstance && a.StorageScope == b.StorageScope && transferSame(a.OwnerCapabilityDigest, b.OwnerCapabilityDigest)
}
func transferDeadline(id string) (int64, error) {
	match := transferTimedID.FindStringSubmatch(id)
	if match == nil {
		return 0, transferFailure(400, "CST1 requires a timestamped operation identity")
	}
	issued, err := strconv.ParseInt(match[1], 10, 64)
	if err != nil {
		return 0, err
	}
	return issued + transferAdmissionLifetime.Milliseconds(), nil
}
func transferPrivateInfo(info os.FileInfo, directory bool) bool {
	stat, ok := info.Sys().(*syscall.Stat_t)
	return ok && int(stat.Uid) == os.Geteuid() && info.Mode().Perm()&0077 == 0 && info.Mode()&os.ModeSymlink == 0 &&
		(directory && info.IsDir() || !directory && info.Mode().IsRegular())
}
func transferPrivateDir(dir string, create bool) error {
	if !filepath.IsAbs(dir) {
		return errors.New("transfer journal path must be absolute")
	}
	if create {
		if err := os.MkdirAll(dir, 0700); err != nil {
			return err
		}
	}
	info, err := os.Lstat(dir)
	if err != nil {
		return err
	}
	if !transferPrivateInfo(info, true) {
		return errors.New("transfer journal must be a private owned directory")
	}
	return nil
}
func transferOpenPrivate(path string, flags int) (*os.File, error) {
	fd, err := syscall.Open(path, flags|syscall.O_NOFOLLOW, 0600)
	if err != nil {
		return nil, err
	}
	f := os.NewFile(uintptr(fd), path)
	info, err := f.Stat()
	if err != nil || !transferPrivateInfo(info, false) {
		_ = f.Close()
		return nil, errors.New("transfer journal file is not private and owned")
	}
	return f, nil
}
func transferReadPrivate(path string, limit int64) ([]byte, error) {
	f, err := transferOpenPrivate(path, syscall.O_RDONLY)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil || info.Size() > limit {
		return nil, errors.New("transfer journal file exceeds its bound")
	}
	return io.ReadAll(io.LimitReader(f, limit+1))
}
func transferSyncDir(dir string) error {
	f, err := os.Open(dir)
	if err != nil {
		return err
	}
	defer f.Close()
	return f.Sync()
}
func transferAtomic(dir, name string, raw []byte, exclusive bool) error {
	token, err := transferToken()
	if err != nil {
		return err
	}
	tmp := filepath.Join(dir, ".pending-"+token)
	f, err := transferOpenPrivate(tmp, syscall.O_WRONLY|syscall.O_CREAT|syscall.O_EXCL)
	if err != nil {
		return err
	}
	defer os.Remove(tmp)
	_, err = f.Write(raw)
	if err == nil {
		err = f.Sync()
	}
	closeErr := f.Close()
	if err == nil {
		err = closeErr
	}
	if err != nil {
		return err
	}
	target := filepath.Join(dir, name)
	if exclusive {
		err = os.Link(tmp, target)
	} else {
		err = os.Rename(tmp, target)
	}
	if err != nil {
		return err
	}
	return transferSyncDir(dir)
}
func transferLock(dir string) (*os.File, error) {
	f, err := transferOpenPrivate(filepath.Join(dir, "writer.lock"), syscall.O_RDWR|syscall.O_CREAT)
	if err != nil {
		return nil, err
	}
	if err = syscall.Flock(int(f.Fd()), syscall.LOCK_EX|syscall.LOCK_NB); err != nil {
		_ = f.Close()
		return nil, errors.New("transfer journal already has a writer")
	}
	return f, nil
}
func initializeTransferJournal(dir string, opts transferStoreOptions) error {
	if err := transferPrivateDir(dir, true); err != nil {
		return err
	}
	lock, err := transferLock(dir)
	if err != nil {
		return err
	}
	defer lock.Close()
	if opts.MaxEntries == 0 {
		opts.MaxEntries = defaultTransferEntries
	}
	if opts.MaxBytes == 0 {
		opts.MaxBytes = defaultTransferBytes
	}
	if opts.Now == nil {
		opts.Now = time.Now
	}
	if opts.MaxEntries < 1 || opts.MaxEntries > defaultTransferEntries || opts.MaxBytes < 2*maxTransferPayload {
		return errors.New("invalid transfer journal capacity")
	}
	id, err := transferToken()
	if err != nil {
		return err
	}
	now := opts.Now().UnixMilli()
	if now <= 0 {
		return errors.New("invalid transfer journal clock")
	}
	cat := transferCatalog{Version: 1, JournalID: "cst1-" + id, InitializedAt: now, HighWater: now, MaxEntries: opts.MaxEntries, MaxBytes: opts.MaxBytes, Records: map[string]transferRecord{}}
	raw, err := json.Marshal(cat)
	if err != nil {
		return err
	}
	return transferAtomic(dir, "catalog.json", raw, true)
}
func openTransferStore(dir string, opts transferStoreOptions) (*transferStore, error) {
	if err := transferPrivateDir(dir, false); err != nil {
		return nil, err
	}
	lock, err := transferLock(dir)
	if err != nil {
		return nil, err
	}
	s := &transferStore{dir: dir, lock: lock, now: opts.Now}
	if s.now == nil {
		s.now = time.Now
	}
	fail := func(err error) (*transferStore, error) { _ = lock.Close(); return nil, err }
	raw, err := transferReadPrivate(filepath.Join(dir, "catalog.json"), 32*1024*1024)
	if err != nil {
		return fail(err)
	}
	if err = json.Unmarshal(raw, &s.catalog); err != nil {
		return fail(err)
	}
	cat := s.catalog
	if cat.Version != 1 || !strings.HasPrefix(cat.JournalID, "cst1-") || len(cat.JournalID) != 48 || cat.InitializedAt <= 0 || cat.HighWater < cat.InitializedAt || cat.MaxEntries < 1 || cat.MaxEntries > defaultTransferEntries || cat.MaxBytes < 2*maxTransferPayload || cat.Records == nil || len(cat.Records) > cat.MaxEntries {
		return fail(errors.New("invalid transfer journal catalog"))
	}
	for id, r := range cat.Records {
		deadline, e := transferDeadline(id)
		if e != nil || id != r.ID || r.JournalID != cat.JournalID || !validTransferBinding(r.Binding) || len(r.CommitToken) != 43 || r.Revision < 1 || r.PrecommitExpiresAt != deadline || !transferDigestPattern.MatchString(r.BaselineDigest) || (r.Direction != "to-go" && r.Direction != "to-local") {
			return fail(errors.New("invalid transfer journal record"))
		}
		switch r.Phase {
		case "prepared", "committed", "final-ready", "staging", "final-prepared", "activation-pending", "activated", "acknowledged", "aborted":
		default:
			return fail(errors.New("invalid transfer phase"))
		}
		if r.FinalDigest != "" && (!transferDigestPattern.MatchString(r.FinalDigest) || r.FinalOperationID == "" || r.FinalGeneration == 0 || !r.SourceRetired) {
			return fail(errors.New("invalid final snapshot lineage"))
		}
		if r.PayloadRetained {
			for _, digest := range []string{r.BaselineDigest, r.FinalDigest} {
				if digest != "" {
					if _, e = s.readPayloadLocked(digest); e != nil {
						return fail(e)
					}
				}
			}
		}
	}
	if err = s.collectOrphansLocked(); err != nil {
		return fail(err)
	}
	return s, nil
}
func (s *transferStore) Close() error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return nil
	}
	s.closed = true
	return s.lock.Close()
}
func (s *transferStore) JournalID() string {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed || s.failed != nil {
		return ""
	}
	return s.catalog.JournalID
}
func (s *transferStore) healthyLocked() error {
	if s == nil || s.closed || s.failed != nil {
		return errors.New("durable transfer journal is unavailable")
	}
	return nil
}
func (s *transferStore) publishLocked(cat transferCatalog) error {
	raw, err := json.Marshal(cat)
	if err == nil {
		err = transferAtomic(s.dir, "catalog.json", raw, false)
	}
	if err != nil {
		s.failed = err
		return err
	}
	s.catalog = cat
	return nil
}
func (s *transferStore) copyCatalogLocked() transferCatalog {
	cat := s.catalog
	cat.Records = make(map[string]transferRecord, len(s.catalog.Records))
	for id, r := range s.catalog.Records {
		cat.Records[id] = r
	}
	return cat
}
func (s *transferStore) collectOrphansLocked() error {
	used := map[string]bool{}
	for _, r := range s.catalog.Records {
		if r.PayloadRetained {
			used[r.BaselineDigest] = true
			if r.FinalDigest != "" {
				used[r.FinalDigest] = true
			}
		}
	}
	entries, err := os.ReadDir(s.dir)
	if err != nil {
		return err
	}
	changed := false
	for _, e := range entries {
		if !strings.HasSuffix(e.Name(), ".snapshot") {
			continue
		}
		digest := strings.TrimSuffix(e.Name(), ".snapshot")
		if !transferDigestPattern.MatchString(digest) || used[digest] {
			continue
		}
		if err = os.Remove(filepath.Join(s.dir, e.Name())); err != nil {
			return err
		}
		changed = true
	}
	if changed {
		return transferSyncDir(s.dir)
	}
	return nil
}
func (s *transferStore) tickLocked() error {
	if err := s.healthyLocked(); err != nil {
		return err
	}
	now := s.now().UnixMilli()
	if now < s.catalog.HighWater {
		now = s.catalog.HighWater
	}
	cat := s.copyCatalogLocked()
	changed := now != cat.HighWater
	cat.HighWater = now
	for id, r := range cat.Records {
		expires := r.PrecommitExpiresAt
		if r.TerminalExpiresAt > expires {
			expires = r.TerminalExpiresAt
		}
		if (r.Phase == "prepared" || r.Phase == "aborted" || r.Phase == "acknowledged") && expires <= now {
			delete(cat.Records, id)
			changed = true
		}
	}
	if changed {
		if err := s.publishLocked(cat); err != nil {
			return err
		}
		if err := s.collectOrphansLocked(); err != nil {
			s.failed = err
			return err
		}
	}
	return nil
}
func (s *transferStore) freshIDLocked(id string) (int64, error) {
	deadline, err := transferDeadline(id)
	if err != nil {
		return 0, err
	}
	issued := deadline - transferAdmissionLifetime.Milliseconds()
	if issued <= s.catalog.InitializedAt || deadline <= s.catalog.HighWater {
		return 0, transferFailure(410, "transfer preparation identity expired")
	}
	if issued > s.catalog.HighWater {
		return 0, transferFailure(400, "transfer identity is ahead of the journal clock")
	}
	return deadline, nil
}
func (s *transferStore) readPayloadLocked(digest string) (json.RawMessage, error) {
	if !transferDigestPattern.MatchString(digest) {
		return nil, errors.New("snapshot digest is missing")
	}
	raw, err := transferReadPrivate(filepath.Join(s.dir, digest+".snapshot"), maxTransferPayload)
	if err != nil {
		return nil, err
	}
	if transferHash(raw) != digest || !json.Valid(raw) {
		return nil, errors.New("durable snapshot digest mismatch")
	}
	return json.RawMessage(raw), nil
}
func (s *transferStore) writePayloadLocked(raw json.RawMessage) (string, error) {
	if len(raw) == 0 || int64(len(raw)) > maxTransferPayload || !json.Valid(raw) {
		return "", transferFailure(400, "invalid or excessive supported snapshot")
	}
	digest := transferHash(raw)
	path := filepath.Join(s.dir, digest+".snapshot")
	if _, err := os.Lstat(path); err == nil {
		_, err = s.readPayloadLocked(digest)
		return digest, err
	} else if !errors.Is(err, os.ErrNotExist) {
		return "", err
	}
	if err := transferAtomic(s.dir, digest+".snapshot", raw, true); err != nil {
		s.failed = err
		return "", err
	}
	return digest, nil
}
func (s *transferStore) ownerLocked(o transferOwner) (transferRecord, error) {
	r, ok := s.catalog.Records[o.ID]
	if !ok {
		return transferRecord{}, transferFailure(404, "unknown transfer operation")
	}
	if o.JournalID != r.JournalID || !transferSame(o.Token, r.CommitToken) || !transferBindingEqual(o.Binding, r.Binding) {
		return transferRecord{}, transferFailure(409, "transfer owner or journal changed")
	}
	return r, nil
}
func cloneTransferRecord(r transferRecord) transferRecord {
	r.FinalEvidence = append(json.RawMessage(nil), r.FinalEvidence...)
	r.DestinationProof = append(json.RawMessage(nil), r.DestinationProof...)
	return r
}
func (s *transferStore) saveLocked(r transferRecord) (transferRecord, error) {
	r.Revision++
	cat := s.copyCatalogLocked()
	cat.Records[r.ID] = r
	if err := s.publishLocked(cat); err != nil {
		return transferRecord{}, err
	}
	return cloneTransferRecord(r), nil
}
func (s *transferStore) Prepare(id, direction string, binding transferBinding, baseline json.RawMessage, source transferNativeCopy) (transferRecord, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := s.tickLocked(); err != nil {
		return transferRecord{}, err
	}
	if !validTransferBinding(binding) || (direction != "to-go" && direction != "to-local") {
		return transferRecord{}, transferFailure(400, "invalid transfer owner or direction")
	}
	digest := transferHash(baseline)
	if old, ok := s.catalog.Records[id]; ok {
		if !transferBindingEqual(old.Binding, binding) || old.Direction != direction || old.BaselineDigest != digest || old.Source != source {
			return transferRecord{}, transferFailure(409, "baseline transfer payload or owner changed")
		}
		return cloneTransferRecord(old), nil
	}
	deadline, err := s.freshIDLocked(id)
	if err != nil {
		return transferRecord{}, err
	}
	retained := int64(0)
	for _, r := range s.catalog.Records {
		if r.PayloadRetained {
			retained += 2 * maxTransferPayload
		}
	}
	if len(s.catalog.Records) >= s.catalog.MaxEntries || retained+2*maxTransferPayload > s.catalog.MaxBytes {
		return transferRecord{}, transferFailure(503, "durable transfer capacity reached; existing committed snapshots retained")
	}
	digest, err = s.writePayloadLocked(baseline)
	if err != nil {
		return transferRecord{}, err
	}
	token, err := transferToken()
	if err != nil {
		return transferRecord{}, err
	}
	r := transferRecord{ID: id, JournalID: s.catalog.JournalID, CommitToken: token, Direction: direction, Phase: "prepared", Binding: binding, BaselineDigest: digest, Source: source, PrecommitExpiresAt: deadline, PayloadRetained: true}
	return s.saveLocked(r)
}
func (s *transferStore) Status(id string, binding transferBinding) (transferRecord, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := s.tickLocked(); err != nil {
		return transferRecord{}, err
	}
	r, ok := s.catalog.Records[id]
	if !ok {
		return transferRecord{}, transferFailure(404, "unknown transfer operation")
	}
	if !transferBindingEqual(r.Binding, binding) {
		return transferRecord{}, transferFailure(409, "transfer owner changed")
	}
	return cloneTransferRecord(r), nil
}
func (s *transferStore) Payload(owner transferOwner, kind string) (json.RawMessage, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := s.tickLocked(); err != nil {
		return nil, err
	}
	r, err := s.ownerLocked(owner)
	if err != nil {
		return nil, err
	}
	if !r.PayloadRetained {
		return nil, transferFailure(410, "transfer recovery data was acknowledged or aborted")
	}
	digest := r.BaselineDigest
	if kind == "final" {
		digest = r.FinalDigest
	} else if kind != "baseline" {
		return nil, transferFailure(400, "unknown transfer snapshot kind")
	}
	return s.readPayloadLocked(digest)
}
func (s *transferStore) change(owner transferOwner, apply func(*transferRecord) error) (transferRecord, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := s.tickLocked(); err != nil {
		return transferRecord{}, err
	}
	r, err := s.ownerLocked(owner)
	if err != nil {
		return transferRecord{}, err
	}
	before, _ := json.Marshal(r)
	if err = apply(&r); err != nil {
		return transferRecord{}, err
	}
	after, _ := json.Marshal(r)
	if string(before) == string(after) {
		return cloneTransferRecord(r), nil
	}
	return s.saveLocked(r)
}
func (s *transferStore) Commit(owner transferOwner, baselineDigest string) (transferRecord, error) {
	return s.change(owner, func(r *transferRecord) error {
		if baselineDigest != r.BaselineDigest {
			return transferFailure(409, "baseline digest changed")
		}
		if r.Phase == "aborted" {
			return transferFailure(409, "transfer preparation was aborted")
		}
		if r.CommitRevision != 0 {
			return nil
		}
		if r.Phase != "prepared" {
			return transferFailure(409, "transfer cannot commit from this phase")
		}
		r.Phase = "committed"
		r.CommittedAt = s.catalog.HighWater
		r.CommitRevision = r.Revision + 1
		return nil
	})
}
func (s *transferStore) Finalize(owner transferOwner, finalID string, final, evidence json.RawMessage) (transferRecord, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := s.tickLocked(); err != nil {
		return transferRecord{}, err
	}
	r, err := s.ownerLocked(owner)
	if err != nil {
		return transferRecord{}, err
	}
	digest := transferHash(final)
	if r.FinalDigest != "" {
		if r.FinalOperationID != finalID || r.FinalDigest != digest {
			return transferRecord{}, transferFailure(409, "immutable final snapshot changed")
		}
		return cloneTransferRecord(r), nil
	}
	if r.Phase != "committed" || r.CommitRevision == 0 {
		return transferRecord{}, transferFailure(409, "source retirement has not committed")
	}
	if finalID == r.ID {
		return transferRecord{}, transferFailure(409, "final snapshot needs a distinct operation identity")
	}
	if r.FinalOperationID != "" {
		if r.FinalOperationID != finalID {
			return transferRecord{}, transferFailure(409, "planned final operation identity changed")
		}
	} else if _, err = s.freshIDLocked(finalID); err != nil {
		return transferRecord{}, err
	}
	var proof struct {
		SourceRetired bool `json:"source_retired"`
	}
	if len(evidence) > 64*1024 || json.Unmarshal(evidence, &proof) != nil || !proof.SourceRetired {
		return transferRecord{}, transferFailure(400, "native source retirement evidence is required")
	}
	digest, err = s.writePayloadLocked(final)
	if err != nil {
		return transferRecord{}, err
	}
	r.FinalOperationID = finalID
	r.FinalDigest = digest
	r.FinalGeneration = 1
	r.FinalEvidence = append(json.RawMessage(nil), evidence...)
	r.SourceRetired = true
	r.Phase = "final-ready"
	r.FinalRevision = r.Revision + 1
	return s.saveLocked(r)
}
func (s *transferStore) SetBaseline(owner transferOwner, copy transferNativeCopy) (transferRecord, error) {
	return s.change(owner, func(r *transferRecord) error {
		if r.Direction != "to-go" || r.Phase != "prepared" || r.BaselineDisposed {
			return transferFailure(409, "baseline staging is fenced")
		}
		if r.Baseline.InstanceID != "" && r.Baseline.InstanceID != copy.InstanceID {
			return transferFailure(409, "baseline native process changed")
		}
		if r.Baseline.SessionID != "" {
			if r.Baseline != copy {
				return transferFailure(409, "baseline copy changed")
			}
			return nil
		}
		if copy.OperationID != r.ID || copy.SessionID == "" || copy.ActivationToken == "" || copy.InstanceID == "" || copy.Generation != 0 {
			return transferFailure(400, "invalid baseline copy identity")
		}
		r.Baseline = copy
		return nil
	})
}
func (s *transferStore) ConfirmBaselineDisposed(owner transferOwner, copy transferNativeCopy) (transferRecord, error) {
	return s.change(owner, func(r *transferRecord) error {
		if r.Baseline != copy {
			return transferFailure(409, "baseline disposal identity changed")
		}
		if r.DestinationActivated {
			return transferFailure(409, "baseline disposal phase changed")
		}
		r.BaselineDisposed = true
		return nil
	})
}
func (s *transferStore) BeginDestination(owner transferOwner, operationID string, instance ...string) (transferRecord, error) {
	return s.change(owner, func(r *transferRecord) error {
		if r.Direction != "to-go" || !r.SourceRetired || r.FinalDigest == "" || !r.BaselineDisposed {
			return transferFailure(409, "final snapshot or baseline disposal is pending")
		}
		if r.Phase == "staging" || r.Phase == "final-prepared" {
			if r.Destination.OperationID != operationID {
				return transferFailure(409, "final copy operation changed")
			}
			return nil
		}
		if r.Phase != "final-ready" {
			return transferFailure(409, "final activation may have been dispatched; automatic restage is forbidden")
		}
		if operationID == r.ID || operationID == r.FinalOperationID {
			return transferFailure(409, "native final copy needs a distinct operation identity")
		}
		if _, err := s.freshIDLocked(operationID); err != nil {
			return err
		}
		r.Destination = transferNativeCopy{OperationID: operationID, Generation: r.FinalGeneration}
		if len(instance) == 1 {
			r.Destination.InstanceID = instance[0]
		}
		r.Phase = "staging"
		return nil
	})
}
func (s *transferStore) BindDestination(owner transferOwner, generation uint64, copy transferNativeCopy) (transferRecord, error) {
	return s.change(owner, func(r *transferRecord) error {
		if generation != r.FinalGeneration || copy.Generation != generation || copy.OperationID != r.Destination.OperationID || copy.SessionID == "" || copy.ActivationToken == "" || copy.InstanceID == "" {
			return transferFailure(409, "final copy identity changed")
		}
		if r.Phase == "final-prepared" && r.Destination == copy {
			return nil
		}
		if r.Phase != "staging" {
			return transferFailure(409, "final copy cannot bind in this phase")
		}
		r.Destination = copy
		r.Phase = "final-prepared"
		return nil
	})
}
func (s *transferStore) BeginActivation(owner transferOwner, generation uint64, digest string) (transferRecord, error) {
	return s.change(owner, func(r *transferRecord) error {
		if generation == 0 || generation != r.FinalGeneration || digest != r.FinalDigest || r.Direction != "to-go" || r.Destination.SessionID == "" {
			return transferFailure(409, "only the exact final copy may activate")
		}
		if r.Phase == "activation-pending" || r.Phase == "activated" {
			return nil
		}
		if r.Phase != "final-prepared" {
			return transferFailure(409, "final copy is not ready")
		}
		r.Phase = "activation-pending"
		return nil
	})
}
func (s *transferStore) ConfirmActivated(owner transferOwner, generation uint64, copy transferNativeCopy) (transferRecord, error) {
	return s.change(owner, func(r *transferRecord) error {
		if generation != r.FinalGeneration || copy != r.Destination || r.Phase != "activation-pending" && r.Phase != "activated" {
			return transferFailure(409, "final activation identity or phase changed")
		}
		r.DestinationActivated = true
		r.Phase = "activated"
		return nil
	})
}
func (s *transferStore) ConfirmSourceClosed(owner transferOwner, digest string) (transferRecord, error) {
	return s.change(owner, func(r *transferRecord) error {
		if r.Direction != "to-local" || digest == "" || digest != r.FinalDigest || !r.SourceRetired || r.DestinationScope == "" {
			return transferFailure(409, "final source disposal identity changed")
		}
		r.SourceClosed = true
		return nil
	})
}
func (s *transferStore) AbortPrepared(owner transferOwner) (transferRecord, error) {
	r, err := s.change(owner, func(r *transferRecord) error {
		if r.Phase == "aborted" {
			return nil
		}
		if r.Phase != "prepared" || r.CommitRevision != 0 {
			return transferFailure(409, "committed source cannot be rolled back")
		}
		if r.Baseline.SessionID != "" && !r.BaselineDisposed {
			return transferFailure(409, "baseline native disposal is pending")
		}
		r.Phase = "aborted"
		r.PayloadRetained = false
		return nil
	})
	if err != nil {
		return r, err
	}
	return r, s.collectAfterTerminal()
}
func (s *transferStore) Acknowledge(owner transferOwner, generation uint64, digest string, proof json.RawMessage) (transferRecord, error) {
	r, err := s.change(owner, func(r *transferRecord) error {
		if generation == 0 || generation != r.FinalGeneration || digest == "" || digest != r.FinalDigest {
			return transferFailure(409, "final destination acknowledgment identity changed")
		}
		var p struct {
			Alive            bool   `json:"alive"`
			Digest           string `json:"final_payload_digest"`
			Scope            string `json:"storage_scope"`
			Source           string `json:"source_instance"`
			Document         string `json:"document_id"`
			DestinationScope string `json:"destination_scope"`
		}
		if len(proof) > 64*1024 || json.Unmarshal(proof, &p) != nil || !p.Alive || p.Digest != digest || p.Scope != r.Binding.StorageScope || p.Source == "" || p.Document == "" {
			return transferFailure(409, "live final destination proof is required")
		}
		if r.Direction == "to-local" && (r.DestinationScope == "" || p.DestinationScope != r.DestinationScope) {
			return transferFailure(409, "bound Local destination scope changed")
		}
		if r.Phase == "acknowledged" {
			return nil
		}
		if r.Direction == "to-go" && !r.DestinationActivated || r.Direction == "to-local" && !r.SourceClosed {
			return transferFailure(409, "final destination or native source disposal is pending")
		}
		r.Phase = "acknowledged"
		r.TerminalExpiresAt = s.catalog.HighWater + transferAdmissionLifetime.Milliseconds()
		r.PayloadRetained = false
		r.DestinationProof = append(json.RawMessage(nil), proof...)
		return nil
	})
	if err != nil {
		return r, err
	}
	return r, s.collectAfterTerminal()
}
func (s *transferStore) collectAfterTerminal() error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := s.healthyLocked(); err != nil {
		return err
	}
	if err := s.collectOrphansLocked(); err != nil {
		s.failed = err
		return err
	}
	return nil
}

// Pure metadata lookup fences the ordinary DAV1 activation/abort paths even if
// the provisional in-memory open ledger has expired or the process restarted.
func (s *transferStore) OwnsSession(id string) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, r := range s.catalog.Records {
		if id != "" && (r.Baseline.SessionID == id || r.Destination.SessionID == id) {
			return true
		}
	}
	return false
}
func (s *transferStore) OwnsOperation(id string) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, r := range s.catalog.Records {
		if id != "" && (r.ID == id || r.Destination.OperationID == id) {
			return true
		}
	}
	return false
}
func (s *transferStore) String() string { return fmt.Sprintf("CST1 journal %s", s.JournalID()) }

// BeginBaseline persists the process identity before any native allocation.
func (s *transferStore) BeginBaseline(owner transferOwner, instance string) (transferRecord, error) {
	return s.change(owner, func(r *transferRecord) error {
		if r.Direction != "to-go" || r.Phase != "prepared" || r.BaselineDisposed || instance == "" {
			return transferFailure(409, "baseline staging is fenced")
		}
		if r.Baseline.InstanceID != "" {
			if r.Baseline.InstanceID != instance {
				return transferFailure(409, "baseline native process changed")
			}
			return nil
		}
		r.Baseline = transferNativeCopy{OperationID: r.ID, InstanceID: instance}
		return nil
	})
}
func (s *transferStore) RetainsSession(id string) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, r := range s.catalog.Records {
		if r.PayloadRetained && r.CommitRevision != 0 && id != "" && (r.Baseline.SessionID == id || r.Destination.SessionID == id || r.Source.SessionID == id) {
			return true
		}
	}
	return false
}

func (s *transferStore) PlanFinal(owner transferOwner, id string) (transferRecord, error) {
	return s.change(owner, func(r *transferRecord) error {
		if r.FinalOperationID != "" {
			if r.FinalOperationID != id {
				return transferFailure(409, "planned final operation changed")
			}
			return nil
		}
		if r.Phase != "prepared" && r.Phase != "committed" || id == r.ID {
			return transferFailure(409, "final operation cannot be planned in this phase")
		}
		if _, err := s.freshIDLocked(id); err != nil {
			return err
		}
		r.FinalOperationID = id
		return nil
	})
}
func (s *transferStore) ExpiredPrepared(id string) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.healthyLocked() != nil {
		return false
	}
	deadline, err := transferDeadline(id)
	return err == nil && deadline <= s.catalog.HighWater
}
func (s *transferStore) ReturnForSource(id string, binding transferBinding) (transferRecord, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := s.tickLocked(); err != nil {
		return transferRecord{}, err
	}
	var found *transferRecord
	for _, r := range s.catalog.Records {
		if r.Direction == "to-local" && r.Source.SessionID == id && transferBindingEqual(r.Binding, binding) && r.Phase != "aborted" && !r.ProfileResumed {
			if found != nil {
				return transferRecord{}, transferFailure(409, "source has ambiguous return operations")
			}
			copy := r
			found = &copy
		}
	}
	if found == nil {
		return transferRecord{}, transferFailure(404, "unknown source return operation")
	}
	return cloneTransferRecord(*found), nil
}

func (s *transferStore) BindLocalDestination(owner transferOwner, generation uint64, digest, scope string) (transferRecord, error) {
	return s.change(owner, func(r *transferRecord) error {
		if r.Direction != "to-local" || generation == 0 || generation != r.FinalGeneration || digest == "" || digest != r.FinalDigest || !r.SourceRetired || scope == "" || len(scope) > 256 || strings.ContainsAny(scope, "\x00\r\n") {
			return transferFailure(409, "exact final Local destination scope is required")
		}
		if r.DestinationScope != "" {
			if r.DestinationScope != scope {
				return transferFailure(409, "bound Local destination scope changed")
			}
			return nil
		}
		if r.SourceClosed || r.Phase == "acknowledged" {
			return transferFailure(409, "Local destination cannot change after native source disposal")
		}
		r.DestinationScope = scope
		return nil
	})
}
