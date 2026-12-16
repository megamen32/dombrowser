import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {test} from 'node:test';
import {runInNewContext} from 'node:vm';

const source = readFileSync(new URL('embed.js', import.meta.url), 'utf8');

test('return from sign-in with or without a window focus event reloads only the panel once', () => {
  for (const focused of [false, true]) {
    const app = new EventTarget(), link = new EventTarget();
    const provider = {src:'https://browser.test/view', contentWindow:{postMessage() {}}};
    const host = {ownerDocument:{defaultView:app}, parentElement:{querySelector: s => s.endsWith('fallback]') ? link : {}}};
    let reloads = 0;
    const events = new EventTarget();
    runInNewContext(source, {URL, window:{frameElement:host}, addEventListener:events.addEventListener.bind(events),
      document:{getElementById: id => id === 'provider' ? provider : {}}, location:{reload:() => reloads++}});
    events.dispatchEvent(new Event('load'));
    assert.equal(link.href, provider.src);
    const click = () => link.dispatchEvent(new Event('click', {cancelable:true}));
    assert.equal(click(), true);
    assert.equal(reloads, 0);
    assert.equal(link.textContent, 'Я вошёл, продолжить');
    if (focused) app.dispatchEvent(new Event('focus'));
    else assert.equal(click(), false);
    app.dispatchEvent(new Event('focus'));
    assert.equal(reloads, 1);
  }
});
