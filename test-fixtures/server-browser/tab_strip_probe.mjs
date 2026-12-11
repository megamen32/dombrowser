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
 let phase='fixture_ready',lastRead={};
 async function uiObservation(){
  let timer;
  try{return await Promise.race([page.evaluate(()=>{
   const image=document.querySelector('#surface > [data-dom-mirror-pixel]'),bar=document.querySelector('#tabbar'),rect=bar?.getBoundingClientRect();
   return {address:document.querySelector('#address')?.value,mode:document.querySelector('[data-mode][aria-pressed="true"]')?.dataset.mode,
    error:(document.querySelector('#error')?.textContent||'').slice(0,160),state:(document.querySelector('#state')?.textContent||'').slice(0,100),
    selected:[...document.querySelectorAll('#tab-list [role="tab"][aria-selected="true"]')].map(node=>node.dataset.tabId),
    tabCount:document.querySelectorAll('#tab-list [role="tab"]').length,peek:document.body.hasAttribute('data-tabs-peek'),barTop:rect?Math.round(rect.top):null,
    image:image?{complete:image.complete,width:image.naturalWidth,height:image.naturalHeight,rendered:!!image.getClientRects().length}:null};
  }),new Promise(resolve=>{timer=setTimeout(()=>resolve({error:'Viewer observation exceeded 1500ms'}),1500);})]);}
  catch(error){return {error:String(error.message).slice(0,160)};}finally{clearTimeout(timer);}
 }
 async function selected(id,url,mode){
  const deadline=Date.now()+20000;
  do{
   // Observe the viewer before touching native status: Screen capture can hold
   // the native session lock, so the first read itself may be the failing one.
   lastRead={expected:{id,url,mode},uiBefore:await uiObservation(),status:null,frame:null};
   let state,frame,began=at();lastRead.pending='status';
   try{state=await readStatus(sessionId);lastRead.statusMs=Number((at()-began).toFixed(3));}
   catch(error){lastRead.failedRead='status';lastRead.readMs=Number((at()-began).toFixed(3));throw error;}
   lastRead.status={active_tab:state.active_tab,url:state.url,display_mode:state.display_mode,alive:state.alive};
   began=at();lastRead.pending='frame';
   try{frame=await readFrame(sessionId);lastRead.frameMs=Number((at()-began).toFixed(3));}
   catch(error){lastRead.failedRead='frame';lastRead.readMs=Number((at()-began).toFixed(3));throw error;}
   lastRead.pending=null;lastRead.frame={active_tab:frame.active_tab,url:frame.url,generation:frame.generation,fallback:Boolean(frame.fallback),full_image:Boolean(frame.pixels?.full),tabs:frame.tabs?.length};
   const ui=await uiObservation();lastRead.uiAfter=ui;
   if(state.active_tab===id&&state.url===url&&state.display_mode===mode&&frame.active_tab===id&&frame.url===url&&ui.address===url&&ui.selected?.includes(id)){
    assert.equal(ui.selected.length,1);return {state,frame};
   }
   await new Promise(resolve=>setTimeout(resolve,100));
  }while(Date.now()<deadline);
  throw Error('Viewer selection differs from the original native session');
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
  const edge=await page.locator('#tabs-reveal').boundingBox();
  assert.ok(edge&&edge.width>0&&edge.height>0,'Top-edge reveal control has no visible hit area');
  // Hover opens the strip above this edge before a click can land on it.
  await page.mouse.move(edge.x+edge.width/2,edge.y+edge.height/2);
  await until(barVisible,'Top-edge hover did not reveal the tab strip');
 }

 try{
 await domText('Тестовая форма');
 const baseline=await readFrame(sessionId),state=await readStatus(sessionId);
 assert.equal(baseline.tabs.length,1);assert.equal(state.url,tabFixtureURL);assert.equal(state.display_mode,'dom');
 const opener=state.active_tab;assert.equal(baseline.active_tab,opener);
 phase='single_tab_default';
 assert.equal(baseline.tab_policy,'single');
 await mirror.locator('#popup').click();let same=await selected(opener,nextURL,'dom');
 assert.equal(same.frame.tabs.length,1);await domText('Следующая страница');
 await page.locator('#back').click();await selected(opener,tabFixtureURL,'dom');await domText('Тестовая форма');
 record('single_tab_default_preserves_navigation_history',{same_native_tab:true,tab_count:1,policy:'single'});
 async function changeTabs(value){
  await page.locator('#mode-toggle').click();await page.locator('#settings-multiple-tabs').click();
  await until(async()=>{const f=await readFrame(sessionId);return f.tab_policy===value},'Runtime tab policy was not confirmed');
  await page.keyboard.press('Escape');
 }
 phase='multi_tab_opt_out';await changeTabs('multi');
 await until(barVisible,'Enabling multiple tabs did not reveal the strip');
 record('runtime_multi_tab_opt_out',{policy:'multi',same_native_session:true});
 phase='hide_chrome_from_settings';
 await page.locator('#mode-toggle').click();await page.locator('#chrome-hide').click();
 assert.equal(await page.locator('body').getAttribute('data-chrome-collapsed'),'');
 assert.equal(await page.locator('#chrome-restore').isVisible(),true);
 await page.locator('#tabs-reveal').click();
 assert.equal(await page.locator('body').getAttribute('data-chrome-collapsed'),null);
 record('settings_hide_interface_and_restore',{same_native_session:true,top_edge:true});
 // The old viewer lacks #tab-list. Still make the real popup first so RED
 // proves native success followed by the missing visual affordance.
 let hiddenBeforePopup=false,firstIdle;
 if(await page.locator('#tab-list').count()){firstIdle=await idleHide();hiddenBeforePopup=true;}
 let began=at();await mirror.locator('#popup').click();
 const created=await until(async()=>{const f=await readFrame(sessionId);return f.tabs.length===2&&f.tabs.some(t=>t.id!==opener&&t.url===nextURL)&&f;},'The native target=_blank popup was not published');
 const popup=created.tabs.find(t=>t.id!==opener).id;
 await until(async()=>{const f=await readFrame(sessionId);return f.active_tab===popup},'Viewer did not follow the real Chrome foreground popup');
 assert.equal(await page.locator('#tab-list[role="tablist"]').count(),1,'Native popup exists but the viewer has no top tab strip');
 await until(async()=>await barVisible()&&await tab(popup).count()===1,'The new background tab did not reveal the strip');
 assert.equal(hiddenBeforePopup,true);await until(async()=>await tab(popup).getAttribute('aria-selected')==='true','Native foreground popup was not highlighted');
 timed('tabs_background_popup_reveal',began);
 record('target_blank_native_popup_reveals_top_strip',{boundary:'owned-offline-fixture',session_id:sessionId,opener,popup,native_tabs:2,active_tab:popup,hidden_before_popup:true,idle_hide_ms:firstIdle});

 phase='dom_popup_selection';await tab(opener).click();await selected(opener,tabFixtureURL,'dom');began=at();await tab(popup).click();await selected(popup,nextURL,'dom');await domText('Следующая страница');
 timed('tabs_dom_selection_presented',began);
 record('top_strip_dom_selection_matches_native',{session_id:sessionId,active_tab:popup,url:nextURL,rendered_text:'Следующая страница'});

 phase='single_tab_opt_in_keeps_existing';await changeTabs('single');assert.equal((await readFrame(sessionId)).tabs.length,2);await changeTabs('multi');
 phase='switch_to_pixels';await mode('pixels');phase='pixels_popup_selection';let visible=await selected(popup,nextURL,'pixels');assert.equal(visible.frame.fallback,true);assert.equal(visible.frame.pixels?.full,true);
 phase='pixels_popup_image';const popupImage=await screen();if(!await barVisible())await reveal();
 phase='pixels_opener_selection';began=at();await tab(opener).focus();await tab(opener).press('Enter');
 visible=await selected(opener,tabFixtureURL,'pixels');assert.equal(visible.frame.fallback,true);assert.equal(visible.frame.pixels?.full,true);
 const openerImage=await until(async()=>{const image=await screen();return image.source!==popupImage.source&&image.sha256!==popupImage.sha256&&image;},'Screen did not replace popup pixels with the selected fixture');
 assert.equal(await tab(opener).evaluate(node=>document.activeElement===node),true,'Native tab updates discarded keyboard focus');
 timed('tabs_screen_selection_presented',began);
 record('top_strip_screen_selection_preserves_keyboard_focus',{session_id:sessionId,active_tab:opener,url:tabFixtureURL,native_generation:visible.frame.generation,
  full_image:true,decoded_width:openerImage.width,decoded_height:openerImage.height,popup_image_sha256:popupImage.sha256,selected_image_sha256:openerImage.sha256,keyboard_focus_retained:true});

 phase='pixels_popup_reselection';await tab(popup).press('Enter');await selected(popup,nextURL,'pixels');
 await until(async()=>{const image=await screen();return image.source!==openerImage.source&&image.sha256!==openerImage.sha256;},'Screen did not return to selected popup');
 phase='close_active_popup';await close(popup).click();const closed=await selected(opener,tabFixtureURL,'pixels');
 assert.equal(closed.frame.tabs.length,1);assert.equal(closed.frame.tabs[0].id,opener);assert.equal(await tab(popup).count(),0);
 phase='return_to_dom';await mode('dom');await selected(opener,tabFixtureURL,'dom');await domText('Тестовая форма');
 record('top_strip_close_returns_to_native_opener',{session_id:sessionId,closed_tab:popup,active_tab:opener,native_tabs:1,url:tabFixtureURL,mode_sequence:['dom','pixels','dom']});

 phase='idle_edge_reveal';const idle=await idleHide();await reveal();
 await selected(opener,tabFixtureURL,'dom');
 record('top_strip_idle_hide_and_edge_reveal',{session_id:sessionId,active_tab:opener,idle_hide_ms:idle,edge_reveal:true,same_native_session:true});
 return {session_id:sessionId,opener,popup,remaining_tabs:1,fixture_url:tabFixtureURL,offline:true};
 }catch(error){
  const diagnostic={phase,failedRead:lastRead.failedRead||null,readMs:lastRead.readMs,pending:lastRead.pending||null,
   uiBefore:lastRead.uiBefore,status:lastRead.status,frame:lastRead.frame,uiAfter:await uiObservation()};
  throw new Error('Tab strip '+phase+': '+String(error.message).slice(0,180)+'; diagnostic='+JSON.stringify(diagnostic).slice(0,1500),{cause:error});
 }
}
