import {readConfig, makeFixture, childURL, observeChild, showBootFailure} from './fixture-common.js';

function start() {
  const config = readConfig();
  const fixture = makeFixture('main', config, {
    canvas: {phase: 0, frameSeq: 0, animating: false, width: 480, height: 240},
    form: {text: '', note: '', choice: 'alpha', checked: false, range: 25, submissions: 0, submitted: null},
    dynamic: {count: 2, ids: [1, 2], selected: null, detailsVisible: false},
    delayed: {scheduled: 0, completed: 0, pending: false}, frames: {outer: null, leaf: null}
  });
  const $ = id => document.getElementById(id);
  const canvas = $('main-canvas'), context = canvas.getContext('2d', {alpha: false});
  if (!context) throw new Error('A native Canvas 2D context is required.');
  const colors = ['#d32f2f', '#16a34a', '#2563eb', '#eab308'];
  let phase = 0, frameSeq = 0, animating = false, animationFrame = 0, lastDraw = 0;
  function draw() {
    frameSeq++;
    context.fillStyle = '#14213d'; context.fillRect(0, 0, 480, 240);
    context.fillStyle = '#ffffff'; context.fillRect(8, 8, 464, 224);
    context.fillStyle = colors[phase]; context.fillRect(40, 35, 400, 150);
    context.fillStyle = '#14213d'; context.font = '20px monospace'; context.fillText(`PHASE ${phase} / FRAME ${frameSeq}`, 40, 215);
    context.fillStyle = '#000000'; context.fillRect(12, 12, 16, 16);
    context.fillStyle = '#ffffff'; context.fillRect(452, 12, 16, 16);
    $('canvas-state').textContent = `phase=${phase}; frameSeq=${frameSeq}; animation=${animating ? 'running' : 'stopped'}`;
    fixture.update({canvas: {phase, frameSeq, animating, width: 480, height: 240}});
  }
  function animate(now) {
    if (!animating) return;
    if (now - lastDraw >= 150) {lastDraw = now; phase = (phase + 1) % colors.length; draw();}
    animationFrame = requestAnimationFrame(animate);
  }
  $('canvas-step').addEventListener('click', event => {phase = (phase + 1) % colors.length; draw(); fixture.action('canvas-step', event, {phase, frameSeq});});
  $('canvas-animate').addEventListener('click', event => {
    animating = !animating;
    $('canvas-animate').setAttribute('aria-pressed', String(animating));
    $('canvas-animate').textContent = animating ? 'Stop canvas animation' : 'Start canvas animation';
    if (animating) {lastDraw = performance.now(); animationFrame = requestAnimationFrame(animate);} else cancelAnimationFrame(animationFrame);
    draw(); fixture.action('canvas-animation', event, {animating});
  });
  draw();

  function readForm() {
    const old = fixture.snapshot().form;
    return {...old, text: $('text-input').value, note: $('text-area').value, choice: $('choice-select').value,
      checked: $('check-input').checked, range: Number($('range-input').value)};
  }
  for (const id of ['text-input', 'text-area', 'choice-select', 'check-input', 'range-input']) {
    $(id).addEventListener('input', event => {
      const form = readForm(); fixture.update({form}); $('range-value').textContent = String(form.range);
      fixture.action(`input:${id}`, event, {value: id === 'check-input' ? form.checked : $(id).value});
    });
  }
  $('fixture-form').addEventListener('submit', event => {
    event.preventDefault(); const form = readForm();
    const submitted = {text: form.text, note: form.note, choice: form.choice, checked: form.checked, range: form.range};
    form.submissions++; form.submitted = submitted; fixture.update({form});
    $('form-result').textContent = `Submission ${form.submissions}: ${JSON.stringify(submitted)}`;
    fixture.action('form-submit', event, {submission: form.submissions, ...submitted});
  });

  let items = [1, 2], nextItem = 3, selected = null, detailsVisible = false;
  function renderItems() {
    $('dynamic-list').replaceChildren(...items.map(id => {
      const item = document.createElement('li'), button = document.createElement('button');
      button.type = 'button'; button.dataset.itemId = String(id); button.textContent = `Item ${id}`;
      button.addEventListener('click', event => {selected = id; $('selected-item').textContent = String(id); fixture.update({dynamic: {count: items.length, ids: [...items], selected, detailsVisible}}); fixture.action('select-dynamic-item', event, {id});});
      item.append(button); return item;
    }));
    $('dynamic-count').textContent = String(items.length); $('remove-item').disabled = items.length === 0;
    fixture.update({dynamic: {count: items.length, ids: [...items], selected, detailsVisible}});
  }
  $('add-item').addEventListener('click', event => {items.push(nextItem++); renderItems(); fixture.action('add-item', event, {count: items.length});});
  $('remove-item').addEventListener('click', event => {const removed = items.pop(); renderItems(); fixture.action('remove-item', event, {removed, count: items.length});});
  $('toggle-details').addEventListener('click', event => {
    detailsVisible = !detailsVisible; $('dynamic-details').hidden = !detailsVisible;
    $('toggle-details').setAttribute('aria-expanded', String(detailsVisible)); $('toggle-details').textContent = detailsVisible ? 'Hide details' : 'Show details';
    fixture.update({dynamic: {count: items.length, ids: [...items], selected, detailsVisible}}); fixture.action('toggle-details', event, {visible: detailsVisible});
  });
  renderItems();
  $('schedule-update').addEventListener('click', event => {
    const delayed = fixture.snapshot().delayed; if (delayed.pending) return;
    delayed.pending = true; delayed.scheduled++; fixture.update({delayed}); $('schedule-update').disabled = true;
    $('delayed-result').textContent = `Update ${delayed.scheduled} pending`; fixture.action('schedule-update', event, {scheduled: delayed.scheduled});
    setTimeout(() => {const latest = fixture.snapshot().delayed; latest.pending = false; latest.completed++; fixture.update({delayed: latest}); $('delayed-result').textContent = `Completed update ${latest.completed}`; $('schedule-update').disabled = false;}, 500);
  });

  $('navigate-page-two').addEventListener('click', event => fixture.action('navigate-page-two', event, {path: '/page-two.html'}));
  $('scroll-bottom').addEventListener('click', event => fixture.action('scroll-bottom', event, {target: 'scroll-target'}));
  $('scroll-top').addEventListener('click', event => {fixture.action('scroll-top', event, {}); scrollTo({top: 0, left: 0, behavior: 'instant'});});
  $('reload-document').addEventListener('click', event => {fixture.action('reload-document', event, {}); location.reload();});
  const frame = $('outer-frame'), url = childURL(config.secondaryOrigin, '/frame-one.html', fixture);
  let childReady = false;
  const deadline = setTimeout(() => {if (!childReady) fixture.fail('Nested local frames or video metadata did not become ready.');}, 12000);
  observeChild(frame, url, 'frame-one', config, fixture, state => {
    const leaf = state.child || null;
    fixture.update({frames: {outer: state, leaf}});
    $('frame-summary').textContent = `level 1: ${state.ready ? 'ready' : 'loading'}; level 2: ${leaf?.ready ? 'ready' : 'loading'}; video: ${leaf?.video?.paused === false ? 'playing' : 'paused'}`;
    if (state.error || leaf?.error) {fixture.fail(state.error || leaf.error); return;}
    if (state.ready && leaf?.ready) {childReady = true; clearTimeout(deadline); if (!fixture.snapshot().ready) fixture.ready();}
  });
}

try {start();} catch (error) {showBootFailure(error);}
