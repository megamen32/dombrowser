package engine

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/chromedp/chromedp"
)

type liveMediaFixture struct {
	engine           *Engine
	session          *Session
	tab              *Tab
	assets           *httptest.Server
	videoID, audioID int64
	imageRequests    atomic.Int64
	delayedRequests  atomic.Int64
	delayedStarted   chan struct{}
	releaseImage     func()
}

func waitMedia(t *testing.T, what string, fn func() bool) {
	t.Helper()
	deadline := time.Now().Add(20 * time.Second)
	for time.Now().Before(deadline) {
		if fn() {
			return
		}
		time.Sleep(50 * time.Millisecond)
	}
	t.Fatal("timeout: " + what)
}
func nativeAsset(t *testing.T, name string) []byte {
	t.Helper()
	dir := os.Getenv("CANONICAL_ASSETS")
	if dir == "" {
		t.Skip("set CANONICAL_ASSETS to generated shared assets")
	}
	body, err := os.ReadFile(filepath.Join(dir, name))
	if err != nil {
		t.Fatal(err)
	}
	return body
}
func newLiveMediaFixture(t *testing.T, extra ...Option) *liveMediaFixture {
	t.Helper()
	chrome := os.Getenv("CHROME_BIN")
	if chrome == "" {
		t.Skip("set CHROME_BIN")
	}
	rrweb, err := os.ReadFile(os.Getenv("RRWEB_BUNDLE"))
	if err != nil {
		t.Fatal(err)
	}
	clip, err := os.ReadFile("../engine/resources/fixtures/native-media.mp4")
	if err != nil {
		t.Fatal(err)
	}
	pcm := make([]byte, 44+8000*2*5)
	copy(pcm, "RIFF")
	binary.LittleEndian.PutUint32(pcm[4:8], uint32(len(pcm)-8))
	copy(pcm[8:], "WAVEfmt ")
	binary.LittleEndian.PutUint32(pcm[16:20], 16)
	binary.LittleEndian.PutUint16(pcm[20:22], 1)
	binary.LittleEndian.PutUint16(pcm[22:24], 1)
	binary.LittleEndian.PutUint32(pcm[24:28], 8000)
	binary.LittleEndian.PutUint32(pcm[28:32], 16000)
	binary.LittleEndian.PutUint16(pcm[32:34], 2)
	binary.LittleEndian.PutUint16(pcm[34:36], 16)
	copy(pcm[36:], "data")
	binary.LittleEndian.PutUint32(pcm[40:44], uint32(len(pcm)-44))
	png, _ := base64.StdEncoding.DecodeString("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNQaHjwHwAExAKAc00zmAAAAABJRU5ErkJggg==")
	fixture := &liveMediaFixture{delayedStarted: make(chan struct{})}
	releaseImage := make(chan struct{})
	var releaseOnce sync.Once
	fixture.releaseImage = func() { releaseOnce.Do(func() { close(releaseImage) }) }
	t.Cleanup(fixture.releaseImage)
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/":
			w.Header().Set("Content-Type", "text/html")
			io.WriteString(w, `<!doctype html><title>Native media fixture</title><style>body{margin:12px;background:white}video{display:block;width:320px;height:180px}audio{display:block;margin-top:12px}</style><h1>Native media</h1><video id="video" controls preload="auto" src="/clip.mp4"></video><audio id="audio" controls preload="auto" src="/tone.wav"></audio><img id="one-shot" src="/once.png">`)
		case "/child":
			w.Header().Set("Content-Type", "text/html")
			io.WriteString(w, "<!doctype html><title>Media child</title><p>Static child text</p>")
		case "/clip.mp4":
			w.Header().Set("Content-Type", "video/mp4")
			http.ServeContent(w, r, "clip.mp4", time.Time{}, bytes.NewReader(clip))
		case "/tone.wav":
			w.Header().Set("Content-Type", "audio/wav")
			http.ServeContent(w, r, "tone.wav", time.Time{}, bytes.NewReader(pcm))
		case "/delayed.png":
			if fixture.delayedRequests.Add(1) > 1 {
				http.Error(w, "expired delayed one-shot URL", 403)
				return
			}
			w.Header().Set("Content-Type", "image/png")
			w.Header().Set("Cache-Control", "private,max-age=60")
			w.WriteHeader(http.StatusOK)
			w.(http.Flusher).Flush()
			close(fixture.delayedStarted)
			select {
			case <-releaseImage:
				w.Write(png)
			case <-r.Context().Done():
			}
		case "/once.png":
			if fixture.imageRequests.Add(1) > 1 {
				http.Error(w, "expired one-shot URL", 403)
				return
			}
			w.Header().Set("Content-Type", "image/png")
			w.Header().Set("Cache-Control", "private,max-age=60")
			w.Write(png)
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(upstream.Close)
	fixture.assets = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { fixture.engine.ServeResource(w, r) }))
	t.Cleanup(fixture.assets.Close)
	options := []Option{WithPublicWeb(), WithRecorder(rrweb), WithResourceRewrite(nativeAsset(t, "rewrite.js"), fixture.assets.URL), WithPixelGeometry(nativeAsset(t, "pixel-geometry.js")), WithMediaControl(nativeAsset(t, "media-control.js")), WithNativeMedia(true)}
	options = append(options, extra...)
	e, err := New(context.Background(), chrome, []byte("<title>demo</title>"), 1, 1, options...)
	if err != nil {
		t.Fatal(err)
	}
	fixture.engine = e
	t.Cleanup(func() { e.Close() })
	e.webProxy.lookup = func(_ context.Context, _, host string) ([]netip.Addr, error) {
		if host != "media.example.com." && host != "frames.example.net." {
			return nil, errProtected
		}
		return []netip.Addr{netip.MustParseAddr("93.184.216.34")}, nil
	}
	e.webProxy.dialTCP = func(ctx context.Context, _, addr string) (net.Conn, error) {
		if addr != "93.184.216.34:80" {
			return nil, errProtected
		}
		return (&net.Dialer{}).DialContext(ctx, "tcp", strings.TrimPrefix(upstream.URL, "http://"))
	}
	s, err := e.OpenPublic()
	if err != nil {
		t.Fatal(err)
	}
	fixture.session = s
	tab, err := s.NewTab()
	if err != nil {
		t.Fatal(err)
	}
	fixture.tab = tab
	if err = tab.Navigate("http://media.example.com/"); err != nil {
		t.Fatal(err)
	}
	waitMedia(t, "source media decode and rrweb", func() bool {
		v, err := tab.Evaluate("Boolean(document.querySelector('#video')?.readyState>=2&&document.querySelector('#audio')?.readyState>=2&&globalThis.rrweb?.record?.mirror?.getId(document.querySelector('#video'))>0)")
		b, _ := tab.MirrorStatus()
		return err == nil && v == "true" && b.Ready
	})
	v, err := tab.Evaluate("({video:rrweb.record.mirror.getId(document.querySelector('#video')),audio:rrweb.record.mirror.getId(document.querySelector('#audio'))})")
	if err != nil {
		t.Fatal(err)
	}
	var ids struct{ Video, Audio int64 }
	if err = json.Unmarshal([]byte(v), &ids); err != nil {
		t.Fatal(err)
	}
	fixture.videoID, fixture.audioID = ids.Video, ids.Audio
	return fixture
}
func TestNativeMediaSourceAndCapturedResourceLive(t *testing.T) {
	f := newLiveMediaFixture(t)
	tab := f.tab
	gen := tab.MirrorGeneration()
	regions, err := tab.PixelRegions()
	if err != nil {
		t.Fatal(err)
	}
	hasVideo := func(regions []PixelRegion) bool {
		for _, r := range regions {
			if r.NodeID == f.videoID {
				return true
			}
		}
		return false
	}
	if !hasVideo(regions) {
		t.Fatal("video has no graphical fallback before native readiness")
	}
	wrong, err := tab.MediaAction(f.videoID, gen, MediaAction{Operation: "ready", URL: "https://other.example.com/clip.mp4"})
	if err != nil || wrong.Native {
		t.Fatalf("wrong ready URL accepted: %+v %v", wrong, err)
	}
	for _, test := range []struct {
		id   int64
		path string
	}{{f.videoID, "clip.mp4"}, {f.audioID, "tone.wav"}} {
		ready, err := tab.MediaAction(test.id, gen, MediaAction{Operation: "ready", URL: resourceURL(tab.resourcePrefix(), "http://media.example.com/"+test.path)})
		if err != nil || !ready.Native {
			t.Fatalf("native readiness failed: %+v %v", ready, err)
		}
		for _, action := range []MediaAction{{Operation: "play"}, {Operation: "pause"}, {Operation: "seek", Time: number(2)}, {Operation: "rate", Rate: number(1.25)}, {Operation: "volume", Volume: number(.3), Muted: boolean(true)}} {
			state, err := tab.MediaAction(test.id, gen, action)
			if err != nil || !state.Native {
				t.Fatalf("%s failed: %+v %v", action.Operation, state, err)
			}
			raw, _ := json.Marshal(state)
			if bytes.Contains(raw, []byte("http")) {
				t.Fatal("upstream URL leaked in media acknowledgement")
			}
			switch action.Operation {
			case "play":
				if state.Paused {
					t.Fatal("play not applied")
				}
			case "pause":
				if !state.Paused {
					t.Fatal("pause not applied")
				}
			case "seek":
				if state.CurrentTime < 1.9 {
					t.Fatal("seek not applied")
				}
			case "rate":
				if state.PlaybackRate != 1.25 {
					t.Fatal("rate not applied")
				}
			case "volume":
				if state.Volume != .3 || !state.Muted {
					t.Fatal("volume not applied")
				}
			}
		}
	}
	regions, err = tab.PixelRegions()
	if err != nil || hasVideo(regions) {
		t.Fatalf("ready video retained JPEG: %v %v", regions, err)
	}
	if _, err = tab.MediaAction(f.videoID, gen+1, MediaAction{Operation: "play"}); err == nil {
		t.Fatal("stale generation accepted")
	}
	if _, err = tab.MediaAction(f.videoID, gen, MediaAction{Operation: "fallback"}); err != nil {
		t.Fatal(err)
	}
	regions, err = tab.PixelRegions()
	if err != nil || !hasVideo(regions) {
		t.Fatalf("fallback did not restore JPEG: %v %v", regions, err)
	}
	waitMedia(t, "rrweb authoritative media event", func() bool {
		b, _ := tab.Mirror(gen, 0)
		for _, raw := range b.Events {
			var e struct {
				Type int
				Data struct{ Source int }
			}
			json.Unmarshal(raw, &e)
			if e.Type == 3 && e.Data.Source == 7 {
				return true
			}
		}
		return false
	})
	waitMedia(t, "captured one-shot image", func() bool {
		_, ok := f.engine.assets.get(resourceKey{tab.resourceToken, "http://media.example.com/once.png"})
		return ok
	})
	response, err := http.Get(resourceURL(tab.resourcePrefix(), "http://media.example.com/once.png"))
	if err != nil {
		t.Fatal(err)
	}
	data, _ := io.ReadAll(response.Body)
	response.Body.Close()
	if response.StatusCode != 200 || len(data) == 0 || f.imageRequests.Load() != 1 || tab.ResourceRevision() == 0 {
		t.Fatalf("original response not reused: status=%d requests=%d revision=%d", response.StatusCode, f.imageRequests.Load(), tab.ResourceRevision())
	}
	t.Log("Real MP4/WAV source controls, rrweb media deltas, exact readiness, JPEG fallback, one-shot capture passed")
}

func TestOriginalWidgetNativeMediaLive(t *testing.T)        { runOriginalWidgetLive(t, true, false) }
func TestOriginalWidgetCapturedAssetRetryLive(t *testing.T) { runOriginalWidgetLive(t, false, true) }
func runOriginalWidgetLive(t *testing.T, controls, retryAsset bool) {
	f := newLiveMediaFixture(t)
	tab := f.tab
	widget := nativeAsset(t, "widget.html")
	bridge := `<script>window.__mediaActions=[];window.__mediaTrace=[];let receiver;window.DOMBrowserTransport={subscribe(fn){receiver=fn},async call(name,args){if(args.action==='media'){const id=Number(args.target?.split('.d')[1]),v=window.__testReplayer?.getMirror().getNode(id);__mediaTrace.push({kind:'rpc',op:args.value,at:performance.now(),tag:v?.tagName,time:v?.currentTime,ready:v?.readyState,src:v?.currentSrc})}if(args.action==='media')window.__mediaPending=(window.__mediaPending||0)+1;if(args.action==='media'&&args.value==='seek'&&window.__injectOldSeek){const old=window.__injectOldSeek;window.__injectOldSeek=null;const p=window.__testReplayer,id=Number(args.target.split('.d')[1]),v=p.getMirror().getNode(id),stale={type:3,timestamp:Date.now(),data:{source:7,id,type:1,currentTime:old.time,playbackRate:v.playbackRate,volume:v.volume,muted:v.muted}};await new Promise((resolve,reject)=>{let timer;const cast=e=>{if(e!==stale)return;p.off('event-cast',cast);clearTimeout(timer);__mediaTrace.push({kind:'forced-old-cast',tag:v.tagName,time:v.currentTime,old:old.time,intent:args.media_time});if(Math.abs(v.currentTime-args.media_time)>.01)reject(Error('Stale cast overwrote pending seek'));else{window.__forcedSeekCasts=(window.__forcedSeekCasts||0)+1;resolve()}};p.on('event-cast',cast);timer=setTimeout(()=>{p.off('event-cast',cast);reject(Error('Stale cast did not execute'))},2000);p.addEvent(stale)})};const result=await fetch('/rpc',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({name,args})}).then(r=>r.json());if(result._meta?.mirror)window.__lastResourceRevision=result._meta.mirror.resourceRevision;if(result._meta?.mirror?.events?.some(e=>e.type===3&&e.data?.source===7))window.__lastRemoteMedia=performance.now();if(args.action==='media')__mediaActions.push({operation:args.value,result:result.structuredContent});if(args.action==='media')window.__mediaPending--;return result},start(){receiver({jsonrpc:'2.0',method:'ui/notifications/tool-result',params:{structuredContent:{session_id:'native-test',url:'http://media.example.com/',active_tab:'one',tabs:[{id:'one',url:'http://media.example.com/'}]}}});receiver({jsonrpc:'2.0',method:'dom-browser/transport',params:{mode:'poll'}})}};</script>`
	widget = bytes.Replace(widget, []byte("<head>"), []byte("<head>"+bridge), 1)
	observer := []byte("<script>const TestBaseReplayer=rrweb.Replayer;rrweb.Replayer=class extends TestBaseReplayer{constructor(...args){super(...args);window.__testReplayer=this;this.on('event-cast',event=>{if(event.type===3&&event.data?.source===7)window.__lastMediaCast=performance.now()})}};</script>")
	marker := []byte("<script>(() => {\n  const root=document.querySelector('#surface')")
	if !bytes.Contains(widget, marker) {
		t.Fatal("generated widget observer marker changed")
	}
	widget = bytes.Replace(widget, marker, append(observer, marker...), 1)
	assetMarker := []byte("const assetErrors=new Set();")
	assetObserver := []byte("const assetErrors=new Set();window.__testMediaReport=mediaReport;window.__testAssetState=()=>({origin:assetOrigin,revision:assetRevision,errors:[...assetErrors].map(el=>({src:el.src,connected:el.isConnected,sameDocument:el.ownerDocument===root.querySelector('iframe')?.contentDocument}))});")
	if !bytes.Contains(widget, assetMarker) {
		t.Fatal("asset observer marker changed")
	}
	widget = bytes.Replace(widget, assetMarker, assetObserver, 1)
	var rpcMu sync.Mutex
	sourceGeneration := tab.MirrorGeneration()
	front := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/" {
			w.Header().Set("Content-Type", "text/html")
			w.Write(widget)
			return
		}
		if r.URL.Path != "/rpc" {
			http.NotFound(w, r)
			return
		}

		// Decode the canonical snake_case action fields exactly.
		var request struct {
			Name string          `json:"name"`
			Args json.RawMessage `json:"args"`
		}
		if json.NewDecoder(io.LimitReader(r.Body, 32768)).Decode(&request) != nil {
			w.WriteHeader(400)
			return
		}
		var args struct {
			Action string   `json:"action"`
			Value  string   `json:"value"`
			URL    string   `json:"url"`
			Target string   `json:"target"`
			After  int      `json:"after"`
			Width  int64    `json:"width"`
			Height int64    `json:"height"`
			Time   *float64 `json:"media_time"`
			Rate   *float64 `json:"media_rate"`
			Volume *float64 `json:"media_volume"`
			Muted  *bool    `json:"media_muted"`
		}
		if json.Unmarshal(request.Args, &args) != nil {
			w.WriteHeader(400)
			return
		}
		rpcMu.Lock()
		defer rpcMu.Unlock()
		result := map[string]any{}
		var err error
		if request.Name == "browser_snapshot" {
			var batch MirrorBatch
			batch, err = tab.Mirror(sourceGeneration, args.After)
			sourceGeneration = batch.Generation
			var regions []PixelRegion
			regions, _ = tab.PixelRegions()
			pixels := make([]map[string]any, 0, len(regions))
			for _, region := range regions {
				raw, _ := json.Marshal(region)
				var out map[string]any
				json.Unmarshal(raw, &out)
				out["jpeg"] = base64.StdEncoding.EncodeToString(region.JPEG)
				pixels = append(pixels, out)
			}
			raw, _ := json.Marshal(batch)
			var mirror map[string]any
			json.Unmarshal(raw, &mirror)
			mirror["session_id"] = "native-test"
			mirror["active_tab"] = "one"
			mirror["url"] = "http://media.example.com/"
			mirror["native_media"] = true
			mirror["resourceOrigin"] = f.assets.URL
			mirror["resourceRevision"] = tab.ResourceRevision()
			mirror["viewport"] = map[string]int64{"width": tab.width, "height": tab.height}
			mirror["pixels"] = map[string]any{"regions": pixels}
			result["_meta"] = map[string]any{"mirror": mirror}
		} else if request.Name == "browser_action" {
			switch args.Action {
			case "resize":
				err = tab.Resize(args.Width, args.Height)
				result["structuredContent"] = map[string]any{"session_id": "native-test"}
			case "media":
				parts := strings.Split(args.Target, ".d")
				var id int64
				var gen uint64
				if len(parts) != 2 {
					err = fmt.Errorf("invalid target")
				} else {
					gen, err = strconv.ParseUint(parts[0], 10, 64)
					if err == nil {
						id, err = strconv.ParseInt(parts[1], 10, 64)
					}
				}
				if err == nil {
					var state MediaState
					state, err = tab.MediaAction(id, gen, MediaAction{Operation: args.Value, URL: args.URL, Time: args.Time, Rate: args.Rate, Volume: args.Volume, Muted: args.Muted})
					result["structuredContent"] = state
					// Real adapters cross a network boundary. A ready acknowledgment
					// can arrive after a local seek finishes decoding.
					if args.Value == "ready" {
						time.Sleep(150 * time.Millisecond)
					}
				}
			default:
				err = fmt.Errorf("unexpected test action %s", args.Action)
			}
		} else {
			err = fmt.Errorf("unexpected test method")
		}
		if err != nil {
			result = map[string]any{"isError": true, "content": []map[string]string{{"type": "text", "text": err.Error()}}}
		}
		w.Header().Set("Content-Type", "application/json")
		json.NewEncoder(w).Encode(result)
	}))
	defer front.Close()
	opts := append([]chromedp.ExecAllocatorOption{}, chromedp.DefaultExecAllocatorOptions[:]...)
	opts = append(opts, chromedp.ExecPath(os.Getenv("CHROME_BIN")), chromedp.Flag("no-sandbox", false), chromedp.Flag("autoplay-policy", "no-user-gesture-required"))
	alloc, stopAlloc := chromedp.NewExecAllocator(context.Background(), opts...)
	defer stopAlloc()
	browser, stopBrowser := chromedp.NewContext(alloc)
	defer stopBrowser()
	ctx, cancel := context.WithTimeout(browser, 80*time.Second)
	defer cancel()
	if err := chromedp.Do(ctx, chromedp.Navigate(front.URL)); err != nil {
		t.Fatal(err)
	}
	eval := func(expression string) bool {
		v, err := chromedp.Run(ctx, chromedp.Evaluate[bool](expression))
		return err == nil && v
	}
	waitMedia(t, "original widget video and audio readiness ACK", func() bool {
		return eval("__mediaActions.filter(a=>a.operation==='ready'&&a.result?.native).length>=2")
	})
	_, err := chromedp.Run(ctx, chromedp.Evaluate[any]("(()=>{const d=document.querySelector('#surface iframe').contentDocument;d.addEventListener('error',e=>{if(e.target?.id==='delayed-capture')window.__delayedAssetErrors=(window.__delayedAssetErrors||0)+1},true);for(const name of ['seeking','seeked','waiting','loadeddata','canplay','emptied','error','play','pause'])d.addEventListener(name,e=>{if(['VIDEO','AUDIO'].includes(e.target?.tagName)){const v=e.target;__mediaTrace.push({kind:e.type,at:performance.now(),tag:v.tagName,time:v.currentTime,ready:v.readyState,src:v.currentSrc});if(__mediaTrace.length>256)__mediaTrace.shift()}},true)})()"))
	if err != nil {
		t.Fatal(err)
	}
	defer func() {
		if t.Failed() {
			debug, err := chromedp.Run(ctx, chromedp.Evaluate[string]("JSON.stringify({actions:__mediaActions,lastRemote:window.__lastRemoteMedia,lastCast:window.__lastMediaCast,now:performance.now(),error:document.querySelector('#error')?.textContent,video:(()=>{const v=document.querySelector('#surface iframe')?.contentDocument?.querySelector('video');return v&&{time:v.currentTime,paused:v.paused,duration:v.duration,rate:v.playbackRate,volume:v.volume}})()})"))
			t.Log("widget debug", debug, err)
			trace, err := chromedp.Run(ctx, chromedp.Evaluate[string]("JSON.stringify(window.__mediaTrace||[])"))
			t.Log("widget media transition trace", trace, err)
			image, imageErr := chromedp.Run(ctx, chromedp.Evaluate[string]("JSON.stringify((()=>{const v=document.querySelector('#surface iframe')?.contentDocument?.querySelector('#delayed-capture');return v&&{src:v.src,width:v.naturalWidth,complete:v.complete,errors:window.__delayedAssetErrors,lastRevision:window.__lastResourceRevision,internal:window.__testAssetState?.()}})())"))
			cached, ok := f.engine.assets.get(resourceKey{tab.resourceToken, "http://media.example.com/delayed.png"})
			t.Log("delayed asset debug", image, imageErr, "requests", f.delayedRequests.Load(), "revision", tab.ResourceRevision(), "cached", ok, "bytes", len(cached.body))
			source, err := tab.Evaluate("({video:{time:video.currentTime,paused:video.paused,rate:video.playbackRate,volume:video.volume},audio:{time:audio.currentTime,paused:audio.paused}})")
			t.Log("source debug", source, err)
		}
	}()
	if controls {
		for _, selector := range []string{"video", "audio"} {
			expression := "document.querySelector('#surface iframe').contentDocument.querySelector(" + strconv.Quote(selector) + ")"
			operations := []struct {
				name, script string
				check        string
			}{
				{"play", expression + ".play()", "!document.querySelector('#" + selector + "').paused"},
				{"pause", expression + ".pause()", "document.querySelector('#" + selector + "').paused"},
				{"seek", "(()=>{const v=" + expression + ",p=window.__testReplayer,old=v.currentTime;window.__injectOldSeek={time:old};v.currentTime=2.2;__mediaTrace.push({kind:'seek-scan',ready:v.readyState,src:v.currentSrc,time:v.currentTime});window.__testMediaReport(v);p.getCastFn({type:3,timestamp:Date.now(),data:{source:7,id:p.getMirror().getId(v),type:1,currentTime:old,playbackRate:v.playbackRate,volume:v.volume,muted:v.muted}})();window.__preNativeSeekCasts=(window.__preNativeSeekCasts||0)+1})()", "document.querySelector('#" + selector + "').currentTime>2"},
				{"rate", expression + ".playbackRate=1.5", "document.querySelector('#" + selector + "').playbackRate===1.5"},
				{"volume", expression + ".volume=.4;" + expression + ".muted=true", "document.querySelector('#" + selector + "').volume===.4&&document.querySelector('#" + selector + "').muted"},
			}
			// Force a readiness scan while seek decoding is HAVE_METADATA, then
			// cast an old pause before the queued native seeking event runs.
			// This is the real rrweb cast path with a deterministic event order.
			for _, op := range operations {
				previousRemote, _ := chromedp.Run(ctx, chromedp.Evaluate[float64]("window.__lastMediaCast||0"))
				_, err := chromedp.Run(ctx, chromedp.Evaluate[any](op.script))
				if err != nil {
					t.Fatal(err)
				}
				waitMedia(t, selector+" widget "+op.name, func() bool { v, err := tab.Evaluate("Boolean(" + op.check + ")"); return err == nil && v == "true" })
				waitMedia(t, selector+" authoritative replay "+op.name, func() bool {
					return eval(fmt.Sprintf("(window.__lastMediaCast||0)>%f&&performance.now()-window.__lastMediaCast>250&&(window.__mediaPending||0)===0", previousRemote))
				})
				if op.name == "seek" && !eval(expression+".currentTime>2") {
					t.Fatal(selector + " replay lost acknowledged seek")
				}
				t.Log(selector, "native", op.name, "passed")
			}
		}
		if !eval("window.__preNativeSeekCasts===2&&window.__forcedSeekCasts===2&&__mediaActions.filter(a=>a.operation==='seek').length===2") {
			t.Fatal("each local seek must survive both forced stale casts without feedback RPCs")
		}
		if !eval("__mediaActions.some(a=>a.operation==='play')&&__mediaActions.some(a=>a.operation==='pause')&&__mediaActions.some(a=>a.operation==='seek')&&__mediaActions.some(a=>a.operation==='rate')&&__mediaActions.some(a=>a.operation==='volume')") {
			t.Fatal("original widget did not send all native controls")
		}
	}
	if retryAsset {
		// The source receives a one-shot image after the viewer has already failed
		// its first /p/ fetch. A later captured-resource revision must retry that
		// capability and display the private cached body without another upstream hit.
		beforeRevision := tab.ResourceRevision()
		if _, err := tab.Evaluate("(()=>{const img=document.createElement('img');img.id='delayed-capture';img.src='/delayed.png';document.body.appendChild(img)})()"); err != nil {
			t.Fatal(err)
		}
		select {
		case <-f.delayedStarted:
		case <-time.After(5 * time.Second):
			t.Fatal("source delayed image did not start")
		}
		imageExpr := "document.querySelector('#surface iframe').contentDocument.querySelector('#delayed-capture')"
		waitMedia(t, "original widget initial one-shot asset error", func() bool {
			return f.delayedRequests.Load() >= 2 && eval("(()=>{const img="+imageExpr+";return window.__delayedAssetErrors>0&&!!img&&img.complete&&img.naturalWidth===0&&new URL(img.src).pathname.startsWith('/p/')})()")
		})
		f.releaseImage()
		waitMedia(t, "original widget /p/ captured-resource retry", func() bool {
			return tab.ResourceRevision() > beforeRevision && eval("(()=>{const img="+imageExpr+";return !!img&&img.complete&&img.naturalWidth>0&&new URL(img.src).searchParams.has('retry')})()")
		})
		if requests := f.delayedRequests.Load(); requests != 2 {
			t.Fatalf("captured retry refetched the expired upstream image: %d requests", requests)
		}
		t.Log("Original widget recovered a failed /p/ image after delayed CDP capture, with no upstream refetch")
	}
	if !controls {
		return
	}
	_, err = chromedp.Run(ctx, chromedp.Evaluate[any]("document.querySelector('#surface iframe').contentDocument.querySelector('video').src="+strconv.Quote(f.assets.URL+"/missing")))
	if err != nil {
		t.Fatal(err)
	}
	waitMedia(t, "original widget fallback and regional JPEG", func() bool {
		regions, _ := tab.PixelRegions()
		for _, r := range regions {
			if r.NodeID == f.videoID {
				return eval("__mediaActions.some(a=>a.operation==='fallback')")
			}
		}
		return false
	})
	t.Log("Shared original widget decoded real MP4/WAV and sent ready/play/pause/seek/rate/volume/fallback to Go; source state and JPEG fallback verified")
}
