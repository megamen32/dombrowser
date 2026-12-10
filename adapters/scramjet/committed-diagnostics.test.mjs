import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFile} from 'node:fs/promises';

const source=await readFile(new URL('go-backend.mjs',import.meta.url),'utf8');
const start=source.indexOf("if(process.env.DOM_CST_DEBUG==='1'"),end=source.indexOf('if(res.statusCode<200',start);
assert.ok(start>=0&&end>start,'exercise the actual private response diagnostic branch');
function diagnose(error){
 const lines=[];vm.runInNewContext(source.slice(start,end),{
  process:{env:{DOM_CST_DEBUG:'1'}},committedActions:new Set(['prepare-return']),action:'prepare-return',payload:{committedStorageTransferVersion:1},
  responseBody:JSON.stringify({error}),res:{statusCode:409},console:{warn:line=>lines.push(line)}
 });assert.equal(lines.length,1);return JSON.parse(lines[0]);
}
test('native terminal diagnostics classify joined failures without exposing a frame or URL suffix',()=>{
 const result=diagnose('native request prefix has unmatched producer admissions for frame PRIVATE-FRAME\nhistorical native application realm has no covered terminal admission receipt\nhttps://private.invalid/?cap=SECRET');
 assert.deepEqual(result.reasonCodes,['historical_realm','prefix_unmatched']);assert.doesNotMatch(JSON.stringify(result),/PRIVATE|SECRET|private\.invalid/);
});
test('native terminal diagnostics preserve exact static active-request and response identity classifications',()=>{
 assert.deepEqual(diagnose('page requests are still active; retry storage transfer after they complete\ncommitted response lost its native request identity').reasonCodes,['response_identity','page_requests']);
});
test('unknown native errors are not printed as public diagnostic text',()=>{
 const result=diagnose('private payload cookie=SECRET url=https://private.invalid/');assert.equal(result.reason,undefined);assert.deepEqual(result.reasonCodes||[],[]);assert.doesNotMatch(JSON.stringify(result),/SECRET|private\.invalid/);
});
