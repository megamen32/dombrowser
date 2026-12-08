import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import * as bundle from '../../engine/viewer-bundle.mjs';

test('client-first uses the canonical DOMBrowser floating shell, not a second UI',()=>{
 const template=readFileSync(new URL('../../engine/widget.html',import.meta.url),'utf8');
 const style=readFileSync(new URL('../../engine/viewer-style.css',import.meta.url),'utf8');
 assert.equal(typeof bundle.buildClientViewer,'function','the client adapter must consume the shared shell');
 const html=bundle.buildClientViewer();
 for(const id of ['mode-scramjet','mode-dom','surface','tabbar','tabs','tab-new','tab-close','nav','address','back','forward','reload','display','state','error']){
  const element=new RegExp('id="'+id+'"');
  assert.match(template,element);
  assert.match(html,element);
 }
 assert.ok(html.includes(style),'use exact canonical stylesheet');
 assert.match(html,/data-client-first data-three-modes/);
 for(const id of ['mode-scramjet','mode-dom','display']){
  assert.match(html,new RegExp('<button[^>]+id="'+id+'"[^>]*>'));
  const button=html.match(new RegExp('<button[^>]+id="'+id+'"[^>]*>'))[0];
  assert.ok(!button.includes(' hidden'),'visible mode icon '+id);
 }
 assert.match(bundle.buildLiveViewer(true),/data-server-viewer data-three-modes/);
 assert.ok(html.includes(readFileSync(new URL('../../engine/mode-picker.js',import.meta.url),'utf8').trim()));
 assert.doesNotMatch(bundle.buildViewer(),/toggle.id='mode-toggle'/);
 assert.match(html,/src="\/viewer\.js"/);
 assert.doesNotMatch(html,/\/\* (?:RRWEB_BUNDLE|DOM_INPUT_SYNC|DOM_MIRROR_VIEW|DOM_LIVE_HOST) \*\//);
 assert.doesNotMatch(html,/<header>/);
 assert.doesNotMatch(html,/src="\/viewer\.css"/);
 // No change in the DOM/Screen or Airlock bundle path.
 assert.doesNotMatch(bundle.buildViewer(),/src="\/viewer\.js"/);
});
