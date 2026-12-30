import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {parseAllowList,permitsAnswer,resolvePublic} from './public-proxy.mjs';

// The same table as TestNetworkPolicyNamedAddress in go-engine.
test('an address named in allow is a resolver answer, never a literal',()=>{
  const cfg={allow:parseAllowList('10.0.0.1 10.0.0.2 fd00::1'),deny:parseAllowList('10.0.0.2/32 8.8.8.0/24')};
  for(const [name,address,literal,want] of [
    ['home address named in allow is a resolver answer','10.0.0.1',false,true],
    ['home IPv6 named in allow','fd00::1',false,true],
    ['mapped home address named in allow','::ffff:10.0.0.1',false,true],
    ['the same address in the link itself','10.0.0.1',true,false],
    ['home address not named','10.0.0.9',false,false],
    ['named, but deny wins','10.0.0.2',false,false],
    ['public, but deny wins','8.8.8.8',false,false],
    ['public','1.1.1.1',false,true],
    ['public literal','1.1.1.1',true,true],
  ])assert.equal(permitsAnswer(cfg,address,literal),want,name);
});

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
