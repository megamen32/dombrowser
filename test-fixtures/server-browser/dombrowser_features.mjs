import assert from 'node:assert/strict';

// Product checks for the owned offline fixture. Setup, credentials and native
// process disposal belong to dombrowser_probe.mjs. No source action is evaluated.
export async function runFeatures({page, mcp, sessionId, viewerURL, currentFrame, record, report, changeMode, readSource, readRootRect, beforeControlledNavigation}) {
  const timeout = 12000;
  const colors = [[211,47,47], [22,163,74], [37,99,235], [234,179,8]];
  const nativeExpression = `(() => {
    const s = globalThis.__DOMBROWSER_FIXTURE__?.snapshot(); if (!s) return null;
    const outer = s.frames?.outer, leaf = s.frames?.leaf;
    return {bootId:s.bootId, documentRole:s.documentRole, ready:s.ready, error:s.error,
      actionSequence:s.actionSequence, lastAction:s.lastAction, viewport:s.viewport,
      resizeEvents:s.resizeEvents, form:s.form, canvas:s.canvas, dynamic:s.dynamic,
      delayed:s.delayed, frames:{outer:outer && {bootId:outer.bootId, ready:outer.ready,
      input:outer.input, counter:outer.counter, viewport:outer.viewport},
      leaf:leaf && {bootId:leaf.bootId, ready:leaf.ready, video:leaf.video, viewport:leaf.viewport}}};
  })()`;
  async function evaluate(expression) {
    const response = await mcp('browser_eval', {session_id:sessionId, expression, max_chars:20000});
    let value = response?.structuredContent?.value;
    assert.notEqual(value, undefined, 'native browser_eval must return structuredContent.value');
    if (typeof value === 'string') {
      try { value = JSON.parse(value); } catch { /* A primitive string stays a string. */ }
    }
    return value;
  }
  const source = typeof readSource === 'function' ? readSource : () => evaluate(nativeExpression);
  async function until(label, check, budget = timeout) {
    report.activeFeature = label;
    const deadline = Date.now() + budget;
    let last;
    while (Date.now() < deadline) {
      last = await check();
      if (last) return last;
      await page.waitForTimeout(100);
    }
    try {
      report.lastNativeObservation = await source();
      const frame = await currentFrame();
      report.timeoutNativeFrame = {
        session_id:frame.session_id,active_tab:frame.active_tab,generation:frame.generation,
        fallback:frame.fallback,native_media:frame.native_media,resourceOrigin:frame.resourceOrigin,viewport:frame.viewport,
        regions:frame.pixels?.regions?.map(r=>({nodeId:r.nodeId,x:r.x,y:r.y,width:r.width,height:r.height,jpeg_bytes:r.jpeg_size||r.jpegBytes?.length||r.jpeg?.length||0}))
      };
    } catch(error) { report.timeoutNativeObservationError = error.message.slice(0,300); }
    report.timeoutViewerFrames = await Promise.all(page.frames().map(async frame => {
      try { return await frame.evaluate(() => ({
        viewerError:document.querySelector('#error')?.textContent,
        viewerState:document.querySelector('#state')?.textContent,
        documentMarker:document.querySelector('#document-marker')?.textContent,
        frameInput:document.querySelector('#frame-one-input')?.value,
        frameResult:document.querySelector('#frame-one-result')?.textContent,
        videos:[...document.querySelectorAll('video')].map(v=>({id:v.id,rect:v.getBoundingClientRect().toJSON(),paused:v.paused,time:v.currentTime,readyState:v.readyState,error:v.error?.code,width:v.videoWidth,height:v.videoHeight})),
        pixelRegions:[...document.querySelectorAll('[data-dom-mirror-pixel]')].map(img=>({nodeId:img.dataset.nodeId,rect:img.getBoundingClientRect().toJSON(),complete:img.complete,width:img.naturalWidth,height:img.naturalHeight})),
        scroll:{x:scrollX,y:scrollY,width:innerWidth,height:innerHeight},
        frameElements:[...document.querySelectorAll('iframe')].map(el => {
          const b=el.getBoundingClientRect(),x=Math.max(0,Math.floor(b.left)),y=Math.max(0,Math.floor(b.top));
          const w=Math.min(innerWidth,Math.ceil(b.right))-x,h=Math.min(innerHeight,Math.ceil(b.bottom))-y;
          const parent=el.parentElement,style=parent&&getComputedStyle(parent);
          return {id:el.id,rect:b.toJSON(),parent:parent&&{tag:parent.tagName,className:parent.className,rect:parent.getBoundingClientRect().toJSON(),overflowX:style.overflowX,overflowY:style.overflowY,borderRadius:style.borderRadius,borderWidth:style.borderWidth},
            anchors:[[x+w/2,y+h/2],[x+1,y+1],[x+w-1,y+h-1]].map(([x,y])=>{const top=document.elementFromPoint(x,y);return {x,y,topTag:top?.tagName,topId:top?.id,topClass:top?.className,topIsElement:top===el,elementContainsTop:el.contains(top),topContainsElement:top?.contains(el)}}),
            attributes:[...el.attributes].filter(a=>a.name.startsWith('data-')).map(a=>[a.name,a.value])};
        })
      })); } catch(error) { return {error:error.message.slice(0,200)}; }
    }));
    throw new Error(`Timed out: ${label}`);
  }
  async function nativeUntil(label, predicate) {
    return until(label, async () => { const s = await source(); report.lastNativeObservation = s; return s && predicate(s) && s; });
  }
  const mirror = () => page.frameLocator('#surface iframe').first();
  const outer = () => mirror().frameLocator('#outer-frame');
  const leaf = () => outer().frameLocator('#inner-frame');
  const pixelImage = () => page.locator('#surface > [data-dom-mirror-pixel]').first();
  const initial = await nativeUntil('native fixture ready', s => s.ready && !s.error && s.frames.outer?.ready && s.frames.leaf?.ready);
  const initialFrame = await currentFrame();
  assert.equal(initialFrame.session_id, sessionId);
  assert.ok(initialFrame.active_tab, 'native active tab identity');
  const identity = {session_id:sessionId, active_tab:initialFrame.active_tab,
    boot_ids:[initial.bootId, initial.frames.outer.bootId, initial.frames.leaf.bootId]};
  const evidence = [];
  report.mode_sequence = [];
  async function continuous(mode) {
    const s = await source(), frame = await currentFrame();
    assert.deepEqual([s.bootId, s.frames.outer?.bootId, s.frames.leaf?.bootId], identity.boot_ids, `${mode}: native documents changed`);
    assert.equal(frame.session_id, identity.session_id);
    assert.equal(frame.active_tab, identity.active_tab, `${mode}: native tab changed`);
    assert.equal(Boolean(frame.fallback), mode === 'pixels', `${mode}: wrong native display frame`);
    report.mode_sequence.push(mode);
    const item = {...identity, mode, display_revision:frame.display_revision, form_text:s.form.text};
    evidence.push(item);
    return s;
  }
  async function domReady() {
    await mirror().locator('#document-marker').waitFor({state:'visible', timeout});
    assert.equal(await mirror().locator('#document-marker').textContent(), initial.bootId);
    await until('native DOM frame', async () => !(await currentFrame()).fallback);
  }
  async function switchTo(mode) {
    if (typeof changeMode === 'function') await changeMode(mode);
    else if (mode === 'pixels') await page.locator('#display').click();
    else if (await page.locator('#mode-dom').isVisible()) await page.locator('#mode-dom').click();
    else await page.locator('#display').click();
    if (mode === 'dom') await domReady();
    else {
      await pixelImage().waitFor({state:'visible', timeout});
      await until('presented Screen image', () => pixelImage().evaluate(img => img.complete && img.naturalWidth > 0));
      await until('native Screen frame', async () => Boolean((await currentFrame()).fallback));
    }
  }
  // Sample the actual composited viewer, including overlays. Reading the
  // fixture's canvas/video directly would bypass the streaming implementation.
  async function samplePoint(point) {
    const viewport = page.viewportSize();
    assert.ok(point.x >= 1 && point.y >= 1 && point.x < viewport.width - 3 && point.y < viewport.height - 3, 'sample is visible in the viewer');
    const png = await page.screenshot({type:'png', clip:{x:Math.floor(point.x), y:Math.floor(point.y), width:3, height:3}});
    return page.evaluate(async encoded => {
      const bytes = Uint8Array.from(atob(encoded), c => c.charCodeAt(0));
      const image = await createImageBitmap(new Blob([bytes], {type:'image/png'}));
      const canvas = new OffscreenCanvas(3,3), ctx = canvas.getContext('2d');
      ctx.drawImage(image,0,0); const value = Array.from(ctx.getImageData(1,1,1,1).data); image.close(); return value.slice(0,3);
    }, png.toString('base64'));
  }
  async function colorAt(label, point, expected) {
    let observed;
    await until(label, async () => {
      observed = await samplePoint(point);
      report.lastColorCheck={label,point,expected_rgb:expected,observed_rgb:observed};
      return observed.every((value, i) => Math.abs(value - expected[i]) <= 32);
    }, 8000);
    return {expected_rgb:expected, observed_rgb:observed};
  }
  async function pointOn(locator, xFraction, yFraction) {
    const b = await locator.boundingBox(); assert.ok(b && b.width > 5 && b.height > 5, 'viewer feature has a rendered rectangle');
    return {x:b.x + b.width*xFraction, y:b.y + b.height*yFraction};
  }
  async function rootRect(selector) {
    const rect = typeof readRootRect === 'function' ? await readRootRect(selector) : await evaluate(`(() => {const el=document.querySelector(${JSON.stringify(selector)}); if(!el)return null; const r=el.getBoundingClientRect();return {x:r.x,y:r.y,width:r.width,height:r.height};})()`);
    assert.ok(rect && rect.width > 0 && rect.height > 0, `native geometry for ${selector}`);
    return rect;
  }
  async function screenPoint(rect, fx=.5, fy=.5) {
    const frame = await currentFrame(), box = await pixelImage().boundingBox();
    assert.ok(box && frame.viewport.width > 0 && frame.viewport.height > 0);
    const x = rect.x + rect.width*fx, y = rect.y + rect.height*fy;
    assert.ok(x >= 0 && y >= 0 && x < frame.viewport.width && y < frame.viewport.height, 'native target is visible before a Screen interaction');
    return {x:box.x+x*box.width/frame.viewport.width, y:box.y+y*box.height/frame.viewport.height};
  }
  const clickPoint = point => page.mouse.click(point.x, point.y);

  await domReady();
  await continuous('dom');
  const draft = 'DOM unsaved draft';
  await mirror().locator('#text-input').fill(draft);
  await mirror().locator('#text-area').fill('DOM keyboard note');
  await mirror().locator('#add-item').click();
  let state = await nativeUntil('DOM input and dynamic update reach native source', s => s.form.text === draft && s.form.note === 'DOM keyboard note' && s.dynamic.count === 3);
  await until('native dynamic update appears in the viewer', async () => (await mirror().locator('#dynamic-count').textContent()) === '3');
  assert.equal(await mirror().locator('#dynamic-count').textContent(), '3');
  record('dom_input_and_updates', {native:{text:state.form.text, note:state.form.note, dynamic_count:state.dynamic.count}, viewer:{dynamic_count:'3'}});
  await mirror().locator('#canvas-step').click();
  state = await nativeUntil('native canvas step', s => s.canvas.phase === (initial.canvas.phase+1)%4);
  await mirror().locator('#main-canvas').scrollIntoViewIfNeeded();
  const canvasColor = await colorAt('DOM canvas actual pixel', await pointOn(mirror().locator('#main-canvas'), .25, .35), colors[state.canvas.phase]);
  record('canvas_dom', {native:{phase:state.canvas.phase, frame_seq:state.canvas.frameSeq}, viewer:canvasColor});

  await outer().locator('#frame-one-input').fill('Nested native draft');
  await outer().locator('#frame-one-button').click();
  state = await nativeUntil('nested frame input', s => s.frames.outer?.input === 'Nested native draft' && s.frames.outer.counter === 1);
  record('nested_frame_input', {native:{boot_id:state.frames.outer.bootId, input:state.frames.outer.input, counter:state.frames.outer.counter}, viewer:{result:await outer().locator('#frame-one-result').textContent()}});
  await leaf().locator('#video-play').click();
  const played = await nativeUntil('native video is playing and advancing', s => !s.frames.leaf.video.paused && s.frames.leaf.video.currentTime > .15);
  await leaf().locator('#video-seek').click();
  state = await nativeUntil('native video paused at 2.5 seconds', s => s.frames.leaf.video.paused && !s.frames.leaf.video.seeking && Math.abs(s.frames.leaf.video.currentTime-2.5)<.1);
  await leaf().locator('#video-restart').scrollIntoViewIfNeeded();
  await leaf().locator('#nested-video').scrollIntoViewIfNeeded();
  const videoPoint = await pointOn(leaf().locator('#nested-video'), 24/320, 24/180);
  const videoGreen = await colorAt('DOM video actual green seeked frame', videoPoint, colors[1]);
  const restartPoint = await pointOn(leaf().locator('#video-restart'), .5, .5);
  const paused = state.frames.leaf.video;
  record('video_dom', {native:{boot_id:state.frames.leaf.bootId, played_time:played.frames.leaf.video.currentTime, paused:paused.paused, time:paused.currentTime, decoded_frames:paused.decodedFrames}, viewer:videoGreen});

  await switchTo('pixels');
  await continuous('pixels');
  // A paused frame survives the switch, then a Screen click changes the same
  // native media element to a different known frame. No viewer replay counts.
  const screenGreen = await colorAt('Screen video retained green frame', videoPoint, colors[1]);
  await clickPoint(restartPoint);
  state = await nativeUntil('Screen video restart reaches native leaf', s => s.frames.leaf.video.paused && !s.frames.leaf.video.seeking && s.frames.leaf.video.currentTime < .1);
  const screenRed = await colorAt('Screen video changed to red frame', videoPoint, colors[0]);
  record('video_pixels', {native:{boot_id:state.frames.leaf.bootId, paused:true, time:state.frames.leaf.video.currentTime}, viewer:{before:screenGreen, after:screenRed}});
  await pixelImage().hover(); await page.mouse.wheel(0,-10000);
  await nativeUntil('Screen native scroll to top', s => s.viewport.scrollY < 2);
  await clickPoint(await screenPoint(await rootRect('#text-input')));
  await page.keyboard.press('End'); await page.keyboard.type(' + Screen');
  state = await nativeUntil('Screen typing reaches original form', s => s.form.text === draft+' + Screen');
  record('screen_input_and_images', {native:{text:state.form.text, boot_id:state.bootId}, viewer:{full_image:true}});
  await clickPoint(await screenPoint(await rootRect('#canvas-step')));
  state = await nativeUntil('Screen canvas step', s => s.canvas.phase === (initial.canvas.phase+2)%4);
  const screenCanvas = await colorAt('Screen canvas actual pixel', await screenPoint(await rootRect('#main-canvas'), .25, .35), colors[state.canvas.phase]);
  record('canvas_pixels', {native:{phase:state.canvas.phase, frame_seq:state.canvas.frameSeq}, viewer:screenCanvas});

  await switchTo('dom');
  state = await continuous('dom');
  assert.equal(state.form.text, draft+' + Screen');
  await until('original native input is presented after mode switch', async () => (await mirror().locator('#text-input').inputValue()) === state.form.text);
  assert.equal(await mirror().locator('#text-input').inputValue(), state.form.text);
  record('mode_switch_continuity', {native:identity, steps:evidence, viewer:{final_input:state.form.text}});
  const originalViewport = page.viewportSize();
  await page.setViewportSize({width:originalViewport.width-120, height:originalViewport.height-80});
  const resized = await nativeUntil('viewer resize reaches native viewport', s => s.resizeEvents > state.resizeEvents && s.viewport.width !== state.viewport.width);
  await mirror().locator('#scroll-bottom').click();
  await mirror().locator('#scroll-target').waitFor({state:'visible', timeout});
  const scrolled = await nativeUntil('DOM scroll reaches native page', s => s.viewport.scrollY > 500);
  record('scroll_keyboard_resize', {native:{before:state.viewport, resized:resized.viewport, scrolled:scrolled.viewport}, viewer:{viewport:page.viewportSize(), keyboard_input:state.form.text}});
  const beforeScheduledUpdate = await source();
  await mirror().locator('#schedule-update').click();
  const reconnectIdentity = await nativeUntil('delayed native update was scheduled', s => s.delayed.scheduled === beforeScheduledUpdate.delayed.scheduled + 1);
  const oldViewerOrigin = await page.evaluate(() => performance.timeOrigin);
  // The fragment token alone can be a same-document navigation. Replace the
  // actual viewer document so this exercises a new transport subscription.
  await page.goto('about:blank', {waitUntil:'domcontentloaded'});
  await page.goto(viewerURL, {waitUntil:'domcontentloaded'});
  assert.notEqual(await page.evaluate(() => performance.timeOrigin), oldViewerOrigin, 'viewer document must be replaced for reconnect');
  await domReady();
  state = await nativeUntil('source update survives viewer reconnect', s => s.delayed.completed === reconnectIdentity.delayed.scheduled && s.bootId === initial.bootId);
  await until('reconnected viewer receives final DOM state', async () => (await mirror().locator('#delayed-result').textContent()) === `Completed update ${state.delayed.completed}`);
  assert.equal((await currentFrame()).active_tab, identity.active_tab);
  record('reconnect_continuity', {native:{boot_id:state.bootId, active_tab:identity.active_tab, completed:state.delayed.completed}, viewer:{document_replaced:true, result:await mirror().locator('#delayed-result').textContent()}});
  if(typeof beforeControlledNavigation==='function')await beforeControlledNavigation();
  await mirror().locator('#navigate-page-two').click();
  const navigated = await nativeUntil('controlled native navigation', s => s.documentRole === 'page-two' && s.ready && s.bootId !== initial.bootId);
  await until('controlled navigation appears in viewer', async () => (await mirror().locator('#document-marker').textContent()) === navigated.bootId);
  assert.equal((await currentFrame()).active_tab, identity.active_tab);
  record('controlled_navigation', {native:{old_boot_id:initial.bootId, new_boot_id:navigated.bootId, active_tab:identity.active_tab}, viewer:{document_marker:navigated.bootId}});
}
