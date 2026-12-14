import test from 'node:test';
import assert from 'node:assert/strict';
import {createServerLaunchTokens} from './server-launch-token.mjs';

const options={key:Buffer.alloc(32,7),backendOrigin:'http://127.0.0.1:8123',frontRoute:'front-one',now:()=>1796900000};
const input={url:'https://demo.invalid/fixture',mode:'dom',nativeInstanceId:'native-original'};

test('preparation binds one immutable launch and survives frontend restart without a new instance lookup',()=>{
 const first=createServerLaunchTokens(options),prepared=first.prepare(input);
 assert.equal(prepared.prepared,true);assert.match(prepared.openOperationId,/^op-1796900000000-/);
 const restarted=createServerLaunchTokens(options),record=restarted.verify(prepared.launchToken);
 assert.deepEqual(record,{id:prepared.openOperationId,url:input.url,mode:'dom',instance:'native-original',expires:1796943200000});
 assert.deepEqual(first.verify(prepared.launchToken),record);
 assert.notEqual(first.prepare(input).openOperationId,prepared.openOperationId,'only explicit preparation issues a fresh ID');
});

test('unsigned old IDs, modified original instance and another adapter route cannot authorize a launch',()=>{
 const codec=createServerLaunchTokens(options),prepared=codec.prepare(input);
 assert.throws(()=>codec.verify(undefined),error=>error.code==='server_launch_preparation_required');
 assert.throws(()=>codec.verify(prepared.openOperationId),error=>error.code==='invalid_server_launch');
 const [encoded,signature]=prepared.launchToken.split('.'),body=JSON.parse(Buffer.from(encoded,'base64url'));
 body.i='native-restarted';const changed=Buffer.from(JSON.stringify(body)).toString('base64url')+'.'+signature;
 assert.throws(()=>codec.verify(changed),error=>error.code==='invalid_server_launch');
 for(const overrides of [{backendOrigin:'http://127.0.0.1:8124'},{frontRoute:'front-two'},{key:Buffer.alloc(32,8)}]){
  assert.throws(()=>createServerLaunchTokens({...options,...overrides}).verify(prepared.launchToken),error=>error.code==='invalid_server_launch');
 }
});

test('the original issuance bounds expiry; a pooled launch keeps worker selection with the durable pool',()=>{
 const codec=createServerLaunchTokens(options),prepared=codec.prepare({...input,nativeInstanceId:''});
 assert.equal(prepared.nativeInstanceId,undefined);assert.equal(codec.verify(prepared.launchToken).instance,'');
 assert.throws(()=>createServerLaunchTokens({...options,now:()=>1796943200}).verify(prepared.launchToken),error=>error.status===410);
 assert.throws(()=>createServerLaunchTokens({...options,now:()=>1796899999}).verify(prepared.launchToken),error=>error.code==='invalid_server_launch');
 assert.throws(()=>codec.prepare({...input,nativeInstanceId:'bad\r\nheader'}),error=>error.code==='invalid_server_launch');
 assert.throws(()=>codec.prepare({...input,mode:'scramjet'}),error=>error.code==='invalid_server_launch');
});
