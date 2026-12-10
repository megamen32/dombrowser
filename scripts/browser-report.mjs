#!/usr/bin/env node
// An observational CI summary. It never rewrites the raw browser receipt.
import {readFileSync,existsSync} from 'node:fs';
const path=process.argv[2];
const clean=value=>String(value??'').replace(/[\r\n|]/g,' ').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');
console.log('## Actual browser smoke\n');
if(!path||!existsSync(path)){
 console.log('No browser receipt was produced. Check the dependency, build and browser step logs; this is not a passed browser run.');
}else{
 try{
  const report=JSON.parse(readFileSync(path,'utf8'));
  console.log('Status: **'+clean(report.status||'unknown')+'**. Profile: `'+clean(report.profile)+'`.\n');
  console.log('Network dependency: '+clean(report.networkDependency?.target||'not recorded')+'. Sandbox: '+clean(report.chromiumSandbox)+'.\n');
  if(existsSync(path+'.build.json')){
   const build=JSON.parse(readFileSync(path+'.build.json','utf8'));
   console.log(build.provided_artifacts?'Prebuilt binary and assets supplied; no local build timing.\n':`Native build: ${Number(build.native_build_seconds)} s. Viewer assets: ${Number(build.asset_build_seconds)} s.\n`);
  }
  console.log('| Observation | Milliseconds |\n| --- | ---: |');
  for(const timing of report.timings||[]){
   if(Number.isFinite(timing.duration_ms))console.log('| '+clean(timing.name)+' | '+timing.duration_ms+' |');
  }
  console.log('\nThe cold allocation HTTP timing includes adapter/native work and Chrome startup; it is not an isolated Chrome-process measurement.\n');
  console.log('| Case | Result |\n| --- | --- |');
  for(const item of report.cases||[])console.log('| '+clean(item.name)+' | '+clean(item.status)+' |');
  const cleanup=['ownedViewerClosed','ownedSessionsClosed','ownedAdapterStopped','ownedNativeStopped','privateTmpRemoved'];
  console.log('\nCleanup: '+cleanup.map(key=>clean(key)+'='+clean(report[key])).join(', ')+'.');
  if(report.cleanupErrors?.length)console.log('\nCleanup reported '+report.cleanupErrors.length+' error(s); see the retained JSON.');
 }catch(error){
  console.log('The browser receipt could not be parsed: '+clean(error.message)+'. This is not a passed browser run.');
  process.exitCode=1;
 }
}
