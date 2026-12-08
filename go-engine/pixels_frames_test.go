package engine

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
	"testing"

	"github.com/chromedp/chromedp"
)

func TestFrameGraphicsStayVisibleUntilNativeReady(t *testing.T) {
	f := newLiveMediaFixture(t, WithFrameDOM(nativeAsset(t, "frame-dom.js")))
	tab := f.tab
	_, err := tab.Evaluate(`document.body.innerHTML='<iframe id="same" style="width:300px;height:220px" src="/child?type=same"></iframe><iframe id="cross" style="width:300px;height:220px" src="http://frames.example.net/child?type=cross"></iframe>'`)
	if err != nil {
		t.Fatal(err)
	}
	var same, cross frameDocument
	waitMedia(t, "both child documents mirrored", func() bool {
		tab.frames.mu.Lock()
		for _, doc := range tab.frames.docs {
			if strings.Contains(doc.url, "/child?type=same") {
				same = *doc
			}
			if strings.Contains(doc.url, "/child?type=cross") {
				cross = *doc
			}
		}
		tab.frames.mu.Unlock()
		batch, _ := tab.Mirror(0, 0)
		raw, _ := json.Marshal(batch.Events)
		return same.execution != 0 && cross.execution != 0 && strings.Contains(string(raw), "Static child text") && len(tab.frameReadyIDs()) > 0
	})
	ownerRaw, err := tab.Evaluate("({same:rrweb.record.mirror.getId(document.querySelector('#same')),cross:rrweb.record.mirror.getId(document.querySelector('#cross'))})")
	if err != nil {
		t.Fatal(err)
	}
	var owner struct{ Same, Cross int64 }
	if err = json.Unmarshal([]byte(ownerRaw), &owner); err != nil {
		t.Fatal(err)
	}
	childEval := func(doc frameDocument, expression string) (string, error) {
		var out []byte
		err := tab.withNativeTarget(doc.handle(), func(ctx context.Context, c *chromedp.Target) error {
			var err error
			out, err = evalPageJSON(ctx, c, expression)
			return err
		})
		return string(out), err
	}
	hasOwner := func(id int64) bool {
		regions, err := tab.PixelRegions()
		if err != nil {
			t.Log("pixels error", err)
			return false
		}
		for _, r := range regions {
			if r.NodeID == id {
				return true
			}
		}
		return false
	}
	waitMedia(t, "static semantic child frames", func() bool { return !hasOwner(owner.Same) && !hasOwner(owner.Cross) })
	for _, item := range []struct {
		doc   frameDocument
		owner int64
	}{{same, owner.Same}, {cross, owner.Cross}} {
		if _, err = childEval(item.doc, `(()=>{const canvas=document.createElement('canvas');canvas.id='graphical-child';canvas.width=160;canvas.height=90;document.body.append(canvas);const c=canvas.getContext('2d');c.fillStyle='red';c.fillRect(0,0,160,90);return true})()`); err != nil {
			t.Fatal(err)
		}
		waitMedia(t, "child canvas iframe JPEG", func() bool { return hasOwner(item.owner) })
		batch, _ := tab.Mirror(0, 0)
		raw, _ := json.Marshal(batch.Events)
		if !strings.Contains(string(raw), "Static child text") {
			t.Fatal("graphical fallback discarded valid child DOM")
		}
		if _, err = childEval(item.doc, "document.querySelector('#graphical-child').remove()"); err != nil {
			t.Fatal(err)
		}
		waitMedia(t, "semantic child after canvas removal", func() bool { return !hasOwner(item.owner) })
	}
	if _, err = childEval(cross, `(()=>{const v=document.createElement('video');v.id='child-video';v.width=160;v.height=90;v.controls=true;v.src='http://media.example.com/clip.mp4';document.body.append(v);return true})()`); err != nil {
		t.Fatal(err)
	}
	var local int64
	waitMedia(t, "child video decoded and mirrored", func() bool {
		raw, err := childEval(cross, "({id:rrweb.record.mirror.getId(document.querySelector('#child-video')),ready:document.querySelector('#child-video').readyState})")
		var value struct {
			ID    int64
			Ready int
		}
		json.Unmarshal([]byte(raw), &value)
		local = value.ID
		return err == nil && local > 0 && value.Ready >= 2 && hasOwner(owner.Cross)
	})
	var global int64
	waitMedia(t, "global child media ID", func() bool {
		tab.frames.mu.Lock()
		defer tab.frames.mu.Unlock()
		if state := tab.frames.mirror.states[cross.id]; state != nil {
			global = state.nodes[local]
		}
		return global > 0
	})
	ready, err := tab.MediaAction(global, tab.MirrorGeneration(), MediaAction{Operation: "ready", URL: resourceURL(tab.resourcePrefix(), "http://media.example.com/clip.mp4")})
	if err != nil || !ready.Native {
		t.Fatalf("child native readiness failed: %+v %v (local=%d global=%d)", ready, err, local, global)
	}
	waitMedia(t, "native-ready child removes iframe JPEG", func() bool { return !hasOwner(owner.Cross) })
	if _, err = tab.MediaAction(global, tab.MirrorGeneration(), MediaAction{Operation: "fallback"}); err != nil {
		t.Fatal(err)
	}
	waitMedia(t, "child native fallback restores iframe JPEG", func() bool { return hasOwner(owner.Cross) })
	t.Log(fmt.Sprintf("Same-origin and cross-site canvas fallback, child video ready/fallback, DOM retained (owners %d/%d)", owner.Same, owner.Cross))
}
