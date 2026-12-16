package engine

import (
	"context"
	"crypto/sha256"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/chromedp/cdproto/cdp"
	"github.com/chromedp/chromedp"
)

func controlledFrameTab(t *testing.T) (*Session, *Tab) {
	return controlledFrameSource(t, nil)
}

func controlledFrameSource(t *testing.T, held http.HandlerFunc) (*Session, *Tab) {
	t.Helper()
	chrome := os.Getenv("CHROME_BIN")
	if chrome == "" {
		t.Skip("set CHROME_BIN")
	}
	rr, err := os.ReadFile("../engine/node_modules/rrweb/dist/rrweb.umd.min.cjs")
	if err != nil {
		t.Fatal(err)
	}
	rw := generatedRewriter(t)
	framePath := os.Getenv("FRAME_DOM_BUNDLE")
	if framePath == "" {
		t.Skip("set FRAME_DOM_BUNDLE")
	}
	frame, err := os.ReadFile(framePath)
	if err != nil {
		t.Fatal(err)
	}
	upstream := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/held" && held != nil {
			held(w, r)
			return
		}
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		switch r.URL.Path {
		case "/":
			w.Write([]byte(`<!doctype html><title>Frame root</title><style>body{margin:0}iframe{display:block;width:700px;height:340px;border:4px solid navy;margin:20px}</style><h1>Root public page</h1><a id="noopener" href="https://root.example.com/popup" target="_blank" rel="noopener">Open popup</a><iframe id="outer" src="https://frames.example.net/child"></iframe><iframe id="same" src="/same" style="height:120px"></iframe><script>window.messages=[];addEventListener('message',e=>messages.push(e.data))</script>`))
		case "/popup":
			w.Write([]byte(`<!doctype html><title>Noopener frames</title><style>body{margin:0}iframe{display:block;width:700px;height:340px;border:4px solid navy;margin:20px}</style><body><h1>Noopener frame page</h1><iframe src="https://frames.example.net/child"></iframe><script>document.body.dataset.recorder=String(Boolean(globalThis.__dombrowserRecorderInstalled))</script>`))
		case "/same":
			w.Write([]byte(`<!doctype html><h2>Same origin content</h2><input aria-label="Same field" id="sameField">`))
		case "/child":
			w.Write([]byte(`<!doctype html><style>body{margin:8px}iframe{display:block;width:500px;height:120px;margin:12px;border:3px solid green}</style><h2>Child confidential content</h2><input aria-label="Frame field" id="field"><button id="commit" onclick="document.querySelector('#receipt').textContent='Saved '+document.querySelector('#field').value">Save frame</button><span id="receipt">Pending</span><select id="choice" aria-label="Frame choice"><option value="one">First</option><option value="two">Second label</option></select><iframe id="nested" src="https://root.example.com/nested"></iframe>`))
		case "/nested":
			w.Write([]byte(`<!doctype html><h3>Nested confidential content</h3><button id="nestedAction" onclick="document.querySelector('#state').textContent='Nested clicked'">Nested action</button><span id="state">Nested pending</span>`))
		case "/replacement":
			w.Write([]byte(`<!doctype html><h2>Replacement document</h2><input aria-label="Replacement field" id="replacement">`))
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(upstream.Close)
	// Trust only this disposable fixture's public key in this test Chrome.
	// A session-scoped Security override can reset when bootstrap sessions detach.
	spki, err := x509.MarshalPKIXPublicKey(upstream.Certificate().PublicKey)
	if err != nil {
		t.Fatal(err)
	}
	digest := sha256.Sum256(spki)
	pin := base64.StdEncoding.EncodeToString(digest[:])
	wrapper := filepath.Join(t.TempDir(), "fixture-chrome")
	quotedChrome := "'" + strings.ReplaceAll(chrome, "'", "'\\''") + "'"
	if err = os.WriteFile(wrapper, []byte("#!/bin/sh\nexec "+quotedChrome+" --ignore-certificate-errors-spki-list="+pin+" \"$@\"\n"), 0700); err != nil {
		t.Fatal(err)
	}
	e, err := New(context.Background(), wrapper, []byte(fixture), 1, 2, WithPublicWeb(), WithRecorder(rr), WithResourceRewrite(rw, ""), WithFrameDOM(frame))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(e.Close)
	e.webProxy.lookup = func(_ context.Context, _, host string) ([]netip.Addr, error) {
		if host != "root.example.com." && host != "frames.example.net." {
			return nil, errProtected
		}
		return []netip.Addr{netip.MustParseAddr("93.184.216.34")}, nil
	}
	e.webProxy.dialTCP = func(ctx context.Context, _, addr string) (net.Conn, error) {
		if addr != "93.184.216.34:443" {
			return nil, errProtected
		}
		return (&net.Dialer{}).DialContext(ctx, "tcp", strings.TrimPrefix(upstream.URL, "https://"))
	}
	if held != nil {
		codec, err := os.ReadFile(os.Getenv("STORAGE_CODEC_BUNDLE"))
		if err != nil {
			t.Fatal(err)
		}
		e.storageSource = string(codec)
	}
	s, err := e.OpenPublic()
	if err != nil {
		t.Fatal(err)
	}
	if held != nil {
		if err = s.EnableCommittedStorageTransfer(CommittedStorageTransferVersion); err != nil {
			t.Fatal(err)
		}
		if err = s.EnableSessionStorageTransfer(SessionStorageTransferVersion); err != nil {
			t.Fatal(err)
		}
	}
	tab, err := s.NewTab()
	if err != nil {
		t.Fatal(err)
	}

	if err = tab.Navigate("https://root.example.com/"); err != nil {
		t.Log("navigation", err)
		tab.frames.mu.Lock()
		docs := []frameDocument{}
		for _, d := range tab.frames.docs {
			docs = append(docs, *d)
		}
		t.Logf("targets=%d attaching=%v", len(tab.frames.targets), tab.frames.attaching)
		tab.frames.mu.Unlock()
		for _, d := range docs {
			t.Logf("document id=%s parent=%s key=%s url=%s execution=%d", d.id, d.parent, d.key, d.url, d.execution)
			if d.target != nil && d.target.client != nil {
				ctx, cancel := context.WithTimeout(d.target.ctx, time.Second)
				value, e := evalPageJSON(tab.documentContext(ctx, d), d.target.client, "({url:location.href,state:document.readyState})")
				cancel()
				t.Logf("document value %s error %v", value, e)
			}
		}
		t.Fatal(err)
	}
	return s, tab
}

func TestCrossOriginDOMRealChrome(t *testing.T) {
	s, tab := controlledFrameTab(t)
	_ = s
	var err error
	var events string
	var batch MirrorBatch
	ready := false
	deadline := time.Now().Add(10 * time.Second)
	for time.Now().Before(deadline) {
		b, err := tab.Mirror(0, 0)
		if err != nil {
			t.Fatal(err)
		}
		batch = b
		raw, _ := json.Marshal(b.Events)
		events = string(raw)
		if strings.Contains(events, "Child confidential content") && strings.Contains(events, "Nested confidential content") {
			ready = true
			break
		}
		time.Sleep(50 * time.Millisecond)
	}
	if !ready {
		t.Fatalf("cross-origin documents absent from DOM mirror: %s", events[:min(1200, len(events))])
	}
	tab.frames.mu.Lock()
	targetCount := len(tab.frames.targets)
	tab.frames.mu.Unlock()
	if targetCount < 3 {
		t.Fatalf("fixture did not create nested OOPIFs: %d targets", targetCount)
	}
	field := frameMirrorID(t, batch.Events, "field")
	button := frameMirrorID(t, batch.Events, "commit")
	same := frameMirrorID(t, batch.Events, "sameField")
	if field < frameIDBase || button < frameIDBase || same >= frameIDBase {
		t.Fatalf("wrong recorder namespaces child=%d button=%d same=%d", field, button, same)
	}
	if _, err = tab.DOMAction("fill", field, "DOM frame text", "", "frame-edit", 0, 0); err != nil {
		t.Fatal("cross-origin DOM fill", err)
	}
	if _, err = tab.DOMAction("click", button, "", "", "", 0, 0); err != nil {
		t.Fatal("cross-origin DOM click", err)
	}
	if _, err = tab.DOMAction("fill", same, "Same origin text", "", "same-edit", 0, 0); err != nil {
		t.Fatal("same-origin DOM fill", err)
	}
	docs, err := tab.AXDocuments()
	if err != nil {
		t.Fatal(err)
	}
	find := func(label string) (cdp.BackendNodeID, string, string) {
		t.Helper()
		for _, doc := range docs {
			for _, node := range doc.Nodes {
				if node.Name == nil {
					continue
				}
				var name string
				if json.Unmarshal(node.Name.Value, &name) == nil && name == label {
					return node.BackendDOMNodeID, doc.FrameID, doc.Key
				}
			}
		}
		t.Fatalf("AX frame node %q absent", label)
		return 0, "", ""
	}
	input, childHandle, childKey := find("Frame field")
	save, saveHandle, _ := find("Save frame")
	choice, choiceHandle, _ := find("Frame choice")
	nested, nestedHandle, nestedKey := find("Nested action")
	if childKey == "" || nestedKey == "" || childKey == nestedKey || childHandle == "" || nestedHandle == "" {
		t.Fatal("frame AX aliases not isolated")
	}
	value := func(handle, expr string) string {
		t.Helper()
		var out []byte
		err := tab.withNativeTarget(handle, func(ctx context.Context, c *chromedp.Target) error {
			var err error
			out, err = evalPageJSON(ctx, c, expr)
			return err
		})
		if err != nil {
			t.Fatal("frame evaluate", err)
		}
		var str string
		if err = json.Unmarshal(out, &str); err != nil {
			t.Fatal("frame value", err, string(out))
		}
		return str
	}
	if got := value(childHandle, "document.querySelector('#receipt').textContent"); got != "Saved DOM frame text" {
		t.Fatalf("DOM action receipt %q", got)
	}
	if err = tab.TypeBackend(input, "AX frame text", true, false, childHandle); err != nil {
		t.Fatal("frame AX fill", err)
	}
	value(childHandle, "document.querySelector('#field').setSelectionRange(0,0),'caret reset'")
	if err = tab.TypeBackend(input, " appended", false, false, childHandle); err != nil {
		t.Fatal("frame AX append", err)
	}
	if got := value(childHandle, "document.querySelector('#field').value"); got != "AX frame text appended" {
		t.Fatalf("referenced type did not append: %q", got)
	}
	if err = tab.ClickBackend(save, saveHandle); err != nil {
		t.Fatal("frame AX click", err)
	}
	if got := value(childHandle, "document.querySelector('#receipt').textContent"); got != "Saved AX frame text appended" {
		t.Fatalf("AX action receipt %q", got)
	}
	if err = tab.TypeBackend(choice, "Second label", true, false, choiceHandle); err != nil {
		t.Fatal("frame select label", err)
	}
	if got := value(childHandle, "document.querySelector('#choice').value"); got != "two" {
		t.Fatalf("selection %q", got)
	}
	if err = tab.TypeBackend(choice, "one", true, false, choiceHandle); err != nil {
		t.Fatal("frame select value", err)
	}
	if err = tab.TypeBackend(choice, "EcOnD", true, false, choiceHandle); err != nil {
		t.Fatal("frame select partial label", err)
	}
	if got := value(childHandle, "document.querySelector('#choice').value"); got != "two" {
		t.Fatalf("partial label selection %q", got)
	}
	if err = tab.ClickBackend(nested, nestedHandle); err != nil {
		t.Fatal("nested AX click", err)
	}
	if got := value(nestedHandle, "document.querySelector('#state').textContent"); got != "Nested clicked" {
		t.Fatalf("nested trusted click did not arrive: %q", got)
	}
	if _, err = tab.Evaluate(`(()=>{const e=document.createElement('div');e.id='cover';e.style='position:fixed;inset:0;background:red;z-index:999999';document.body.append(e);return true})()`); err != nil {
		t.Fatal(err)
	}
	if err = tab.ClickBackend(save, saveHandle); err == nil {
		t.Fatal("covered iframe accepted native click")
	}
	if _, err = tab.Evaluate("document.querySelector('#cover').remove(),true"); err != nil {
		t.Fatal(err)
	}
	messages, err := tab.Evaluate("JSON.stringify(messages)")
	if err != nil || messages != `"[]"` {
		t.Fatalf("cross-origin recorder leaked through postMessage: %s %v", messages, err)
	}
	if _, err = tab.Evaluate("document.querySelector('#outer').src='https://frames.example.net/replacement'"); err != nil {
		t.Fatal(err)
	}
	deadline = time.Now().Add(8 * time.Second)
	replaced := false
	for time.Now().Before(deadline) {
		b, e := tab.Mirror(0, 0)
		if e != nil {
			t.Fatal(e)
		}
		raw, _ := json.Marshal(b.Events)
		if strings.Contains(string(raw), "Replacement document") {
			replaced = true
			break
		}
		time.Sleep(40 * time.Millisecond)
	}
	if !replaced {
		t.Fatal("replacement frame DOM never arrived")
	}
	if _, err = tab.DOMAction("fill", field, "stale", "", "", 0, 0); err == nil {
		t.Fatal("stale frame DOM ID routed to replacement")
	}
	if err = tab.TypeBackend(input, "stale", true, false, childHandle); err == nil {
		t.Fatal("stale frame AX handle routed to replacement")
	}
	if err = tab.ClickBackend(nested, nestedHandle); err == nil {
		t.Fatal("detached nested AX handle remained active")
	}
	docs, err = tab.AXDocuments()
	if err != nil {
		t.Fatal(err)
	}
	_, replacementHandle, replacementKey := find("Replacement field")
	if replacementKey != childKey || replacementHandle == childHandle {
		t.Fatalf("navigation alias/document identity %s=>%s %q=>%q", childKey, replacementKey, childHandle, replacementHandle)
	}
	tab.Close()
	tab.frames.mu.Lock()
	defer tab.frames.mu.Unlock()
	if len(tab.frames.docs) != 0 || len(tab.frames.mirror.states) != 0 || len(tab.frames.mirror.reverse) != 0 || len(tab.frames.mirror.queues) != 0 {
		t.Fatal("closed tab retained frame state")
	}
}

func TestCrossOriginDOMRealChromeNoopener(t *testing.T) {
	s, tab := controlledFrameTab(t)
	var err error
	// The noopener control session must instrument an iframe created by its
	// initial document before it hands native/DOM work to the managed session.
	if err = tab.Click("#noopener"); err != nil {
		t.Fatal("open iframe popup", err)
	}
	var popup *Tab
	for until := time.Now().Add(8 * time.Second); time.Now().Before(until) && popup == nil; {
		for _, candidate := range s.Tabs() {
			if candidate != tab {
				popup = candidate
				break
			}
		}
		if popup == nil {
			time.Sleep(25 * time.Millisecond)
		}
	}
	if popup == nil {
		t.Fatal("noopener iframe popup was not published")
	}
	popupReady := false
	for until := time.Now().Add(10 * time.Second); time.Now().Before(until); {
		batch, err := popup.Mirror(0, 0)
		if err != nil {
			t.Fatal(err)
		}
		raw, _ := json.Marshal(batch.Events)
		if strings.Contains(string(raw), "Child confidential content") && strings.Contains(string(raw), "Nested confidential content") {
			popupReady = true
			break
		}
		time.Sleep(25 * time.Millisecond)
	}
	if !popupReady {
		popup.frames.mu.Lock()
		observed := []frameDocument{}
		for _, d := range popup.frames.docs {
			observed = append(observed, *d)
		}
		t.Logf("popup targets=%d attaching=%d rootToken=%q epoch=%d mirrorstates=%d", len(popup.frames.targets), len(popup.frames.attaching), popup.frames.mirror.rootToken, popup.frames.mirror.epoch, len(popup.frames.mirror.states))
		for id, state := range popup.frames.mirror.states {
			t.Logf("popup mirror frame=%s parentNode=%d root=%d token=%q", id, state.parentNodeID, state.rootID, state.token)
		}
		popup.frames.mu.Unlock()
		for _, d := range observed {
			t.Logf("popup frame id=%s parent=%s key=%s url=%s execution=%d token=%q", d.id, d.parent, d.key, d.url, d.execution, d.token)
			if d.target != nil && d.target.client != nil {
				ctx, stop := context.WithTimeout(d.target.ctx, time.Second)
				raw, err := evalPageJSON(popup.documentContext(ctx, d), d.target.client, "({url:location.href,ready:document.readyState,docToken:globalThis.__mirrorDocumentId,contextToken:globalThis.__dombrowserContextToken,recorder:!!globalThis.__dombrowserRecorderInstalled,recorded:globalThis.rrweb?.record?.mirror?.getId(document),sameDoc:globalThis.__dombrowserRecorderDocument===document})")
				stop()
				t.Logf("popup actual %s %v", raw, err)
			}
		}
		batch, _ := popup.Mirror(0, 0)
		raw, _ := json.Marshal(batch)
		t.Logf("popup history %s", string(raw[:min(len(raw), 2000)]))
		t.Fatal("initial noopener OOPIFs were not mirrored")
	}
	if got, err := popup.Evaluate("document.body.dataset.recorder"); err != nil || got != `"true"` {
		t.Fatalf("noopener app ran before recorder: %s %v", got, err)
	}
	popupDocs, err := popup.AXDocuments()
	if err != nil {
		t.Fatal(err)
	}
	var popupInput, popupSave cdp.BackendNodeID
	var popupFrame string
	for _, document := range popupDocs {
		for _, node := range document.Nodes {
			if node.Name == nil {
				continue
			}
			var label, role string
			_ = json.Unmarshal(node.Name.Value, &label)
			if node.Role != nil {
				_ = json.Unmarshal(node.Role.Value, &role)
			}
			if label == "Frame field" && role == "textbox" && node.BackendDOMNodeID != 0 {
				popupInput = node.BackendDOMNodeID
				popupFrame = document.FrameID
			}
			if label == "Save frame" && role == "button" && node.BackendDOMNodeID != 0 {
				popupSave = node.BackendDOMNodeID
			}
		}
	}
	if popupInput == 0 || popupSave == 0 || popupFrame == "" {
		for _, doc := range popupDocs {
			names := []string{}
			for _, node := range doc.Nodes {
				if node.Name != nil {
					names = append(names, string(node.Name.Value))
				}
			}
			t.Logf("popup AX key=%s frame=%s names=%v", doc.Key, doc.FrameID, names)
		}
		t.Fatal("noopener frame native references absent")
	}
	if err = popup.TypeBackend(popupInput, "Noopener child input", true, false, popupFrame); err != nil {
		t.Fatal("noopener frame fill", err)
	}
	if err = popup.ClickBackend(popupSave, popupFrame); err != nil {
		t.Fatal("noopener frame click", err)
	}
	err = popup.withNativeTarget(popupFrame, func(ctx context.Context, c *chromedp.Target) error {
		raw, err := evalPageJSON(ctx, c, "document.querySelector('#receipt').textContent")
		if err == nil && string(raw) != `"Saved Noopener child input"` {
			return fmt.Errorf("noopener child receipt: %s", raw)
		}
		return err
	})
	if err != nil {
		t.Fatal(err)
	}
	wire := s.pages.bootstrap
	popup.Close()
	controlGone := false
	for until := time.Now().Add(3 * time.Second); time.Now().Before(until); {
		wire.mu.Lock()
		remaining := len(wire.controls)
		wire.mu.Unlock()
		if remaining == 0 {
			controlGone = true
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	if !controlGone {
		t.Fatal("closed noopener retained its control session")
	}

}

func frameMirrorID(t *testing.T, events []json.RawMessage, attribute string) int64 {
	t.Helper()
	var found int64
	var walk func(any)
	walk = func(value any) {
		switch v := value.(type) {
		case map[string]any:
			if attrs, ok := v["attributes"].(map[string]any); ok && attrs["id"] == attribute {
				if id, ok := v["id"].(float64); ok {
					found = int64(id)
				}
			}
			for _, child := range v {
				walk(child)
			}
		case []any:
			for _, child := range v {
				walk(child)
			}
		}
	}
	for _, raw := range events {
		var e any
		if json.Unmarshal(raw, &e) == nil {
			walk(e)
		}
	}
	if found == 0 {
		t.Fatal(fmt.Sprintf("mirror node #%s absent", attribute))
	}
	return found
}
