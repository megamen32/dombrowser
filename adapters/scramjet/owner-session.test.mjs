import test from 'node:test';
import assert from 'node:assert/strict';
import {cookieValue,loginSubject,ownerSession,pageURL,parseOwnerLogin} from './owner-session.mjs';

const valid={check:'http://127.0.0.1:18991/check',login:'https://auth.example/login',cookie:'gptadmin_auth',subjects:{alice:'owner'}};

test('owner login accepts the existing login file and refuses anything else',()=>{
  assert.deepEqual(parseOwnerLogin(JSON.stringify(valid)),{check:'http://127.0.0.1:18991/check',cookie:'gptadmin_auth',subjects:{alice:'owner'}});
  assert.deepEqual(parseOwnerLogin(JSON.stringify({...valid,login:undefined})).subjects,{alice:'owner'});
  assert.deepEqual(parseOwnerLogin(JSON.stringify({...valid,check:'http://[::1]:18991/check'})).check,'http://[::1]:18991/check');
  assert.deepEqual(parseOwnerLogin(JSON.stringify({...valid,subjects:{alice:'host:alice:work'}})).subjects,{alice:'host:alice:work'});
  for(const raw of [
   '', '[]', 'null',
   JSON.stringify({...valid,check:'https://127.0.0.1:18991/check'}),
   JSON.stringify({...valid,check:'http://10.0.0.5:18991/check'}),
   JSON.stringify({...valid,check:'http://auth.example/check'}),
   JSON.stringify({...valid,check:'http://user@127.0.0.1:18991/check'}),
   JSON.stringify({...valid,cookie:'bad cookie'}),
   JSON.stringify({...valid,login:'http://auth.example/login'}),
   JSON.stringify({...valid,subjects:[]}),
   JSON.stringify({...valid,subjects:{alice:'Owner'}}),
   JSON.stringify({...valid,subjects:{alice:''}}),
  ]) assert.throws(()=>parseOwnerLogin(raw),/Invalid owner login configuration/);
});

test('only an HTTP(S) address is a page',()=>{
 for(const [raw,expected] of [
  ['https://example.com/page','https://example.com/page'],
  ['http://example.com','http://example.com/'],
  ['ftp://example.com/file',''],
  ['javascript:alert(1)',''],
  ['https://user:pass@example.com/',''],
  ['example.com',''],
  ['',''],
  [null,''],
  [42,''],
  ['https://example.com/'+'a'.repeat(4096),''],
 ]) assert.equal(pageURL(raw),expected);
});

test('the login cookie is read by its exact name',()=>{
 for(const [header,name,expected] of [
   ['gptadmin_auth=alice','gptadmin_auth','alice'],
   ['a=1; gptadmin_auth=alice; b=2','gptadmin_auth','alice'],
   ['gptadmin_auth=a=b','gptadmin_auth','a=b'],
   ['gptadmin_auth_other=alice','gptadmin_auth',null],
   ['gptadmin_auth=','gptadmin_auth',''],
   ['','gptadmin_auth',null],
   [undefined,'gptadmin_auth',null],
  ]) assert.equal(cookieValue(header,name),expected);
});

test('only one named and mapped user is the owner',()=>{
  const config=parseOwnerLogin(JSON.stringify(valid));
  for(const [status,user,expected] of [
   [204,'alice','owner'],
   [204,'bob',null],
   [204,'',null],
   [204,null,null],
   [401,'alice',null],
   [403,'alice',null],
   [500,'alice',null],
   [200,'alice',null],
  ]) assert.equal(loginSubject(config,status,user),expected);
  assert.equal(loginSubject({subjects:Object.create({alice:'owner'})},204,'alice'),null);
});

test('the owner session comes from the MCP reply of browser_open',()=>{
  const opened={result:{structuredContent:{session_id:'s-1',viewer_url:'https://browser.example/view#token.sig'}}};
  assert.deepEqual(ownerSession(opened),{session_id:'s-1',control:'token.sig'});
  assert.deepEqual(ownerSession({result:{structuredContent:{session_id:'s-1',viewer_url:'/view#token.sig'}}}),{session_id:'s-1',control:'token.sig'});
  for(const body of [
   {error:{code:-32000,message:'no'}},
   {result:{isError:true,structuredContent:{session_id:'s-1',viewer_url:'https://browser.example/view#token.sig'}}},
   {result:{structuredContent:{viewer_url:'https://browser.example/view#token.sig'}}},
   {result:{structuredContent:{session_id:'s 1',viewer_url:'https://browser.example/view#token.sig'}}},
   {result:{structuredContent:{session_id:'s-1'}}},
   {result:{structuredContent:{session_id:'s-1',viewer_url:'https://browser.example/view'}}},
   {result:{}},
   null,
  ]) assert.throws(()=>ownerSession(body),/owner browser session is unavailable/);
});
