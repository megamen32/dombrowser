import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {resolvePublic} from './public-proxy.mjs';

test('network file changes apply to the next DNS answer',async t=>{
 const dir=await mkdtemp(join(tmpdir(),'network-'));
 t.after(()=>rm(dir,{recursive:true}));
 const file=join(dir,'network.json');
 process.env.DOM_MIRROR_NETWORK_CONFIG=file;
 t.after(()=>{delete process.env.DOM_MIRROR_NETWORK_CONFIG});
 const answer={address:'203.0.113.1',family:4};
 const resolve=()=>resolvePublic('fonts.example.org',async()=>[answer],false,null);
 await writeFile(file,JSON.stringify({allow:[answer.address]}));
 assert.deepEqual(await resolve(),{...answer,connectTimeoutMs:10000});
 await writeFile(file,JSON.stringify({allow:[answer.address],deny:['203.0.113.0/24']}));
 await assert.rejects(resolve);
});
