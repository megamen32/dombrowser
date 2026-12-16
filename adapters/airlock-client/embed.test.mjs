import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {test} from 'node:test';
import {runInNewContext} from 'node:vm';

const source = readFileSync(new URL('embed.js', import.meta.url), 'utf8');

test('only the direct engine can switch the pinned form or show the local connections dialog', () => {
  const origin = 'https://browser.test';
  const location={href:'https://app.test/issue?key=QA',origin:'https://app.test',reload(){this.reloaded=true;}};
  const app = {dataset:{workspaceApp:'Задачи'}, style:{},contentWindow:{location},addEventListener(){}};
  const dialog = {showModal(){ this.open = true; }};
  const sent = [], events = {};
  const frame = {src:origin + '/view#test',contentWindow:{postMessage:(data,target)=>sent.push([data.label,target,data.url])}};
  const host = {parentElement:{querySelector:s=>s.endsWith('app]') ? app : null}};
  runInNewContext(source, {URL,location,window:{frameElement:host},addEventListener:(k,fn)=>events[k]=fn,
    document:{getElementById:id=>({engine:frame,connections:dialog})[id]}});
  events.load();
  assert.deepEqual(sent,[['Задачи',origin,location.href]]);
  const message = (type,extra={}) => events.message({source:frame.contentWindow,origin,data:{type,height:44,bottom:62},...extra});
  message('dombrowser.site',{source:{}});
  message('dombrowser.connections',{origin:'https://other.test'});
  const reload={data:{type:'dombrowser.navigate',action:'reload'}};
  message('',{...reload,source:{}});
  assert.equal(location.reloaded,undefined);
  message('',reload);
  assert.equal(location.reloaded,true);
  message('',{data:{type:'dombrowser.navigate',action:'navigate',url:'https://other.test/'}});
  assert.equal(location.href,'https://app.test/issue?key=QA');
  assert.ok(!app.hidden && !dialog.open);
  message('dombrowser.app');
  assert.equal(app.style.bottom,'62px');
  message('dombrowser.connections');
  assert.equal(dialog.open,true);
  assert.equal(app.style.visibility,'hidden');
  dialog.onclose();
  assert.equal(app.style.visibility,'');
  message('dombrowser.site');
  assert.equal(app.hidden,true);
});
