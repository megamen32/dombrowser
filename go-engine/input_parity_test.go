package engine

import (
	"context"
	"encoding/json"
	"math"
	"os"
	"testing"
	"time"

	"github.com/chromedp/cdproto/cdp"
)

func TestNativeKeyboardParityLive(t *testing.T) {
	chrome := os.Getenv("CHROME_BIN")
	if chrome == "" {
		t.Skip("set CHROME_BIN")
	}
	const html = `<!doctype html><title>Keys</title>
 <input id="a" aria-label="First" value="abcde"><input id="b" aria-label="Second">
 <button id="button" onclick="window.clicks++">Click</button>
 <input id="checkbox" type="checkbox">
 <textarea id="area">first line
 second line</textarea>
 <select id="select"><option value="a">A</option><option value="b">B</option><option value="disabled" disabled>Disabled</option></select>
 <input id="number" type="number"><input id="readonly" readonly value="retain">
 <script>window.clicks=0;window.keys=[];addEventListener('keydown',e=>keys.push({key:e.key,code:e.code,ctrl:e.ctrlKey,meta:e.metaKey,shift:e.shiftKey,alt:e.altKey,trusted:e.isTrusted}));</script>`
	bundlePath := os.Getenv("RRWEB_BUNDLE")
	if bundlePath == "" {
		bundlePath = "../engine/node_modules/rrweb/dist/rrweb.umd.min.cjs"
	}
	bundle, err := os.ReadFile(bundlePath)
	if err != nil {
		t.Fatal(err)
	}
	e, err := New(context.Background(), chrome, []byte(html), 1, 2, WithRecorder(bundle))
	if err != nil {
		t.Fatal(err)
	}
	defer e.Close()
	s, err := e.Open()
	if err != nil {
		t.Fatal(err)
	}
	tab, err := s.NewTab()
	if err != nil {
		t.Fatal(err)
	}
	if err = tab.Navigate(FixtureURL); err != nil {
		t.Fatal(err)
	}
	eval := func(code string) string {
		t.Helper()
		value, err := tab.Evaluate(code)
		if err != nil {
			t.Fatal(err)
		}
		return value
	}
	key := func(value string) {
		t.Helper()
		if err := tab.Key(value); err != nil {
			t.Fatalf("key %s: %v", value, err)
		}
	}
	expect := func(code, want string) {
		t.Helper()
		if v := eval(code); v != want {
			t.Fatalf("%s got %s want %s", code, v, want)
		}
	}
	eval("document.getElementById('b').focus()")
	key("Shift+Tab")
	expect("document.activeElement.id", `"a"`)
	eval("document.getElementById('a').setSelectionRange(3,3)")
	key("ArrowLeft")
	expect("document.getElementById('a').selectionStart", "2")
	key("ArrowRight")
	expect("document.getElementById('a').selectionStart", "3")
	key("Home")
	expect("document.getElementById('a').selectionStart", "0")
	key("End")
	expect("document.getElementById('a').selectionStart", "5")
	key("Control+A")
	expect("[a.selectionStart,a.selectionEnd]", "[0,5]")
	if err = tab.InsertText("replacement"); err != nil {
		t.Fatal(err)
	}
	expect("a.value", `"replacement"`)
	key("Meta+A")
	expect("keys.at(-1)", `{"key":"a","code":"KeyA","ctrl":false,"meta":true,"shift":false,"alt":false,"trusted":true}`)
	key("ControlOrMeta+A")
	expect("[a.selectionStart,a.selectionEnd]", "[0,11]")
	key("Backspace")
	expect("a.value", `""`)
	eval("document.getElementById('button').focus()")
	key("Enter")
	key("Space")
	expect("clicks", "2")
	eval("document.getElementById('checkbox').focus()")
	key("Space")
	expect("checkbox.checked", "true")
	eval("document.getElementById('area').focus()")
	for _, name := range []string{"ArrowUp", "ArrowDown", "PageUp", "PageDown", "Escape", "Delete"} {
		key(name)
		expect("keys.at(-1).key", `"`+name+`"`)
	}
	key("Shift+ArrowLeft")
	expect("keys.at(-1).shift", "true")
	if err = tab.Key("ArrowUnknown"); err == nil {
		t.Fatal("unknown key accepted")
	}
	for until := time.Now().Add(3 * time.Second); time.Now().Before(until); {
		if eval("Boolean(rrweb.record.mirror.getId(document.getElementById('select'))>0)") == "true" {
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	domID := func(name string) int64 {
		t.Helper()
		v := eval("rrweb.record.mirror.getId(document.getElementById('" + name + "'))")
		var id int64
		if err = json.Unmarshal([]byte(v), &id); err != nil || id < 1 {
			t.Fatalf("DOM ID %s %s", name, v)
		}
		return id
	}
	if _, err = tab.DOMAction("press", domID("b"), "", "Shift+Tab", "", 0, 0); err != nil {
		t.Fatal(err)
	}
	expect("document.activeElement.id", `"a"`)
	if _, err = tab.DOMAction("fill", domID("a"), "native fill", "", "", 0, 0); err != nil {
		t.Fatal(err)
	}
	expect("a.value", `"native fill"`)
	if _, err = tab.DOMAction("fill", domID("number"), "42", "", "", 0, 0); err != nil {
		t.Fatal(err)
	}
	expect("number.value", `"42"`)
	if _, err = tab.DOMAction("fill", domID("readonly"), "changed", "", "", 0, 0); err == nil {
		t.Fatal("readonly fill accepted")
	}
	expect("document.getElementById('readonly').value", `"retain"`)
	if _, err = tab.DOMAction("select", domID("select"), "b", "", "", 0, 0); err != nil {
		t.Fatal(err)
	}
	expect("document.getElementById('select').value", `"b"`)
	if _, err = tab.DOMAction("select", domID("select"), "disabled", "", "", 0, 0); err == nil {
		t.Fatal("disabled option selected")
	}
}

func TestNativeViewportAndClickLive(t *testing.T) {
	chrome := os.Getenv("CHROME_BIN")
	if chrome == "" {
		t.Skip("set CHROME_BIN")
	}
	html := []byte(`<!doctype html><style>body{margin:0;height:5000px;width:5000px}button{width:200px;height:100px}</style><button aria-label="Target" onclick="window.clicked++">Target</button><script>window.clicked=0;window.covered=0</script>`)
	e, err := New(context.Background(), chrome, html, 1, 1)
	if err != nil {
		t.Fatal(err)
	}
	defer e.Close()
	s, err := e.Open()
	if err != nil {
		t.Fatal(err)
	}
	tab, err := s.NewTab()
	if err != nil {
		t.Fatal(err)
	}
	if err = tab.Navigate(FixtureURL); err != nil {
		t.Fatal(err)
	}
	ax, err := tab.AX()
	if err != nil {
		t.Fatal(err)
	}
	var targetID cdp.BackendNodeID
	for _, n := range ax {
		if n.Name != nil && string(n.Name.Value) == `"Target"` && n.Role != nil && string(n.Role.Value) == `"button"` {
			targetID = n.BackendDOMNodeID
			break
		}
	}
	if targetID == 0 {
		t.Fatal("target absent")
	}
	if err = tab.ClickBackend(targetID); err != nil {
		t.Fatal(err)
	}
	_, err = tab.Evaluate(`(()=>{const d=document.createElement('div');d.id='cover';d.style='position:fixed;inset:0;background:white;z-index:100';d.onclick=()=>window.covered++;document.body.appendChild(d);return true})()`)
	if err != nil {
		t.Fatal(err)
	}
	if err = tab.ClickBackend(targetID); err == nil {
		t.Fatal("covered element click reported success")
	}
	if v, _ := tab.Evaluate("({clicked,covered})"); v != `{"clicked":1,"covered":0}` {
		t.Fatal("clicked covering element", v)
	}
	if _, err = tab.Evaluate("document.getElementById('cover').remove()"); err != nil {
		t.Fatal(err)
	}
	if err = tab.Resize(300, 200); err != nil {
		t.Fatal(err)
	}
	waitScroll := func(x, y float64) {
		t.Helper()
		var position []float64
		for until := time.Now().Add(2 * time.Second); time.Now().Before(until); {
			value, err := tab.Evaluate("[scrollX,scrollY]")
			if err != nil {
				t.Fatal(err)
			}
			if json.Unmarshal([]byte(value), &position) == nil && len(position) == 2 && math.Abs(position[0]-x) < 2 && math.Abs(position[1]-y) < 2 {
				return
			}
			time.Sleep(20 * time.Millisecond)
		}
		t.Fatalf("scroll got %v want [%v %v]", position, x, y)
	}
	if err = tab.ScrollPage("down", 1); err != nil {
		t.Fatal("scroll after resize", err)
	}
	waitScroll(0, 200)
	if err = tab.ScrollPage("right", 1); err != nil {
		t.Fatal("horizontal page scroll", err)
	}
	waitScroll(300, 200)
	if err = tab.ScrollPage("down", 20); err != nil {
		t.Fatal("large page scroll", err)
	}
	waitScroll(300, 4200)
}
