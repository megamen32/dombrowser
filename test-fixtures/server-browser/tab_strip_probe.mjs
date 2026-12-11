// Real viewer/native tab regression, shared by owned CI and opt-in production smoke.
// Fixture setup uses the existing private prepared launcher. Product public-root
// acceptance is separate; this module never changes native policy or other sessions.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import http from 'node:http';
import {lstat} from 'node:fs/promises';
import {isAbsolute} from 'node:path';

export const tabFixtureURL='https://demo.invalid/fixture';
const nextURL=tabFixtureURL+'/next',hash=value=>createHash('sha256').update(value).digest('hex');

async function control(socketPath,input){
 const body=JSON.stringify(input);
 return new Promise((resolve,reject)=>{
  const req=http.request({socketPath,path:'/new',method:'POST',headers:{'Content-Type':'application/json','Content-Length':Buffer.byteLength(body)}},res=>{
   let raw='';res.setEncoding('utf8');res.on('data',chunk=>{raw+=chunk;if(Buffer.byteLength(raw)>65536)req.destroy(Error('Owned fixture reply exceeded its bound'));});
   res.on('end',()=>{try{if(res.statusCode!==200)throw Error('Owned fixture launch returned HTTP '+res.statusCode);resolve(JSON.parse(raw));}catch(error){reject(error);}});
  });
  req.setTimeout(35000,()=>req.destroy(Error('Owned fixture launch response timed out')));req.on('error',reject);req.end(body);
 });
}

export async function openOwnedTabFixture({controlPath,prepared,onPrepared=()=>{},onOpened=()=>{}}){
 assert.ok(isAbsolute(controlPath),'An exact private control socket is required');
 const info=await lstat(controlPath);assert.ok(info.isSocket()&&info.uid===process.getuid()&&(info.mode&0o077)===0,'Fixture control socket ownership changed');
 if(!prepared){prepared=await control(controlPath,{prepare:true,url:tabFixtureURL,mode:'dom'});onPrepared(prepared);}
 assert.equal(prepared.prepared,true);assert.ok(prepared.launchToken);assert.ok(prepared.openOperationId);assert.equal(prepared.targetURL,tabFixtureURL);
 let opened,error;
 // A lost reply retries only the same signed native operation, never preparation.
 for(let attempt=0;attempt<2;attempt++){try{opened=await control(controlPath,{launchToken:prepared.launchToken});break;}catch(cause){error=cause;}}
 if(!opened)throw error;
 onOpened(opened);assert.equal(opened.server_only,true);assert.ok(opened.session_id);assert.ok(opened.url);assert.equal(opened.openOperationId,prepared.openOperationId);
 return opened;
}

export async function probeTabStrip({page,sessionId,readFrame,readStatus,until,record,timed,at}){
 const bar=page.locator('#tabbar'),mirror=page.frameLocator('#surface iframe').first();
 const tab=id=>page.locator('[role="tab"][data-tab-id='+JSON.stringify(id)+']');
 const close=id=>page.locator('[data-tab-close='+JSON.stringify(id)+']');
 async function barVisible(){return bar.evaluate(node=>{const r=node.getBoundingClientRect(),s=getComputedStyle(node);return s.display!=='none'&&s.visibility!=='hidden'&&Number(s.opacity)>0&&r.width>0&&r.height>0&&r.bottom>0&&r.top<innerHeight;});}
 async function selected(id,url,mode){
  return until(async()=>{
   const state=await readStatus(sessionId),frame=await readFrame(sessionId);
   if(state.active_tab!==id||state.url!==url||state.display_mode!==mode||frame.active_tab!==id||frame.url!==url)return false;
   if(await page.locator('#address').inputValue()!==url||await tab(id).getAttribute('aria-selected')!=='true')return false;
   assert.equal(await page.locator('#tab-list [role="tab"][aria-selected="true"]').count(),1);
   return {state,frame};
  },'Viewer selection differs from the original native session');
 }
 async function domText(text){await until(async()=> (await mirror.locator('body').innerText({timeout:1500})).includes(text),'Selected native fixture DOM was not rendered');}
 async function screen(){
  const image=page.locator('#surface > [data-dom-mirror-pixel]').first();await image.waitFor({state:'visible'});
  const value=await until(()=>image.evaluate(img=>img.complete&&img.naturalWidth>100&&img.naturalHeight>100?{source:img.currentSrc,width:img.naturalWidth,height:img.naturalHeight}:null),'Selected native Screen image did not decode');
  // Read only the decoded image bitmap. A screenshot could differ merely
  // because the tab highlight changed while stale page pixels stayed visible.
  const decoded=await image.evaluate(img=>{const canvas=document.createElement('canvas');canvas.width=img.naturalWidth;canvas.height=img.naturalHeight;canvas.getContext('2d').drawImage(img,0,0);return canvas.toDataURL('image/png');});
  return {...value,sha256:hash(decoded)};
 }
 async function mode(value){
  await page.locator('#mode-toggle').click();await page.locator('#settings-view-mode').click();await page.locator(value==='dom'?'#mode-dom':'#display').click();
 }
 async function idleHide(){
  await mirror.locator('#search').click();await page.mouse.move(1100,850);
  const began=at();await until(async()=>!await barVisible(),'Tab strip did not hide after idle with website focus',15000);
  return Number((at()-began).toFixed(3));
 }
 async function reveal(){
  await page.locator('#tabs-reveal').click();await until(barVisible,'Top-edge control did not reveal the tab strip');
 }

 await domText('Тестовая форма');
 const baseline=await readFrame(sessionId),state=await readStatus(sessionId);
 assert.equal(baseline.tabs.length,1);assert.equal(state.url,tabFixtureURL);assert.equal(state.display_mode,'dom');
 const opener=state.active_tab;assert.equal(baseline.active_tab,opener);
 // The old viewer lacks #tab-list. Still make the real popup first so RED
 // proves native success followed by the missing visual affordance.
 let hiddenBeforePopup=false,firstIdle;
 if(await page.locator('#tab-list').count()){firstIdle=await idleHide();hiddenBeforePopup=true;}
 let began=at();await mirror.locator('#popup').click();
 const created=await until(async()=>{const f=await readFrame(sessionId);return f.tabs.length===2&&f.tabs.some(t=>t.id!==opener&&t.url===nextURL)&&f;},'The native target=_blank popup was not published');
 const popup=created.tabs.find(t=>t.id!==opener).id;
 assert.equal(created.active_tab,opener,'Background popup must not steal native selection');
 assert.equal(await page.locator('#tab-list[role="tablist"]').count(),1,'Native popup exists but the viewer has no top tab strip');
 await until(async()=>await barVisible()&&await tab(popup).count()===1,'The new background tab did not reveal the strip');
 assert.equal(hiddenBeforePopup,true);assert.equal(await tab(opener).getAttribute('aria-selected'),'true');
 timed('tabs_background_popup_reveal',began);
 record('target_blank_native_popup_reveals_top_strip',{boundary:'owned-offline-fixture',session_id:sessionId,opener,popup,native_tabs:2,active_tab:created.active_tab,hidden_before_popup:true,idle_hide_ms:firstIdle});

 began=at();await tab(popup).click();await selected(popup,nextURL,'dom');await domText('Следующая страница');
 timed('tabs_dom_selection_presented',began);
 record('top_strip_dom_selection_matches_native',{session_id:sessionId,active_tab:popup,url:nextURL,rendered_text:'Следующая страница'});

 await mode('pixels');let visible=await selected(popup,nextURL,'pixels');assert.equal(visible.frame.fallback,true);assert.equal(visible.frame.pixels?.full,true);
 const popupImage=await screen();if(!await barVisible())await reveal();
 began=at();await tab(opener).focus();await tab(opener).press('Enter');
 visible=await selected(opener,tabFixtureURL,'pixels');assert.equal(visible.frame.fallback,true);assert.equal(visible.frame.pixels?.full,true);
 const openerImage=await until(async()=>{const image=await screen();return image.source!==popupImage.source&&image.sha256!==popupImage.sha256&&image;},'Screen did not replace popup pixels with the selected fixture');
 assert.equal(await tab(opener).evaluate(node=>document.activeElement===node),true,'Native tab updates discarded keyboard focus');
 timed('tabs_screen_selection_presented',began);
 record('top_strip_screen_selection_preserves_keyboard_focus',{session_id:sessionId,active_tab:opener,url:tabFixtureURL,native_generation:visible.frame.generation,
  full_image:true,decoded_width:openerImage.width,decoded_height:openerImage.height,popup_image_sha256:popupImage.sha256,selected_image_sha256:openerImage.sha256,keyboard_focus_retained:true});

 await tab(popup).press('Enter');await selected(popup,nextURL,'pixels');
 await until(async()=>{const image=await screen();return image.source!==openerImage.source&&image.sha256!==openerImage.sha256;},'Screen did not return to selected popup');
 await close(popup).click();const closed=await selected(opener,tabFixtureURL,'pixels');
 assert.equal(closed.frame.tabs.length,1);assert.equal(closed.frame.tabs[0].id,opener);assert.equal(await tab(popup).count(),0);
 await mode('dom');await selected(opener,tabFixtureURL,'dom');await domText('Тестовая форма');
 record('top_strip_close_returns_to_native_opener',{session_id:sessionId,closed_tab:popup,active_tab:opener,native_tabs:1,url:tabFixtureURL,mode_sequence:['dom','pixels','dom']});

 const idle=await idleHide();await reveal();
 await selected(opener,tabFixtureURL,'dom');
 record('top_strip_idle_hide_and_edge_reveal',{session_id:sessionId,active_tab:opener,idle_hide_ms:idle,edge_reveal:true,same_native_session:true});
 return {session_id:sessionId,opener,popup,remaining_tabs:1,fixture_url:tabFixtureURL,offline:true};
}
