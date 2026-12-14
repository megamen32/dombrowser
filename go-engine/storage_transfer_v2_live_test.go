package engine

import (
	"context"
	"encoding/json"
	"os"
	"strings"
	"testing"
)

func TestStorageTransferV2RichAndGeneratorLive(t *testing.T) {
	chrome, path := os.Getenv("CHROME_BIN"), os.Getenv("STORAGE_CODEC_BUNDLE")
	if chrome == "" || path == "" {
		t.Skip("set CHROME_BIN and STORAGE_CODEC_BUNDLE")
	}
	codec, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	for _, mode := range []string{"deleted-high-key", "exhausted", "rich-graph"} {
		t.Run(mode, func(t *testing.T) {
			e, err := New(context.Background(), chrome, []byte(fixture), 2, 2, WithStorageCodec(codec))
			if err != nil {
				t.Fatal(err)
			}
			defer e.Close()
			s, err := e.Open()
			if err != nil {
				t.Fatal(err)
			}
			tab, err := s.NewTab()
			if err != nil {
				t.Fatal(err)
			}
			if err = tab.Navigate(FixtureURL); err != nil {
				t.Fatal(err)
			}
			setup := `(async()=>{
    const mode=MODE;
    const db=await new Promise((resolve,reject)=>{
      const r=indexedDB.open('transfer-v2',7);
      r.onupgradeneeded=()=>{const d=r.result;d.createObjectStore('counter',{autoIncrement:true});const s=d.createObjectStore('rich');s.createIndex('byTag','tag',{unique:true})};
      r.onsuccess=()=>resolve(r.result);r.onerror=()=>reject(r.error);
    });
    const tx=db.transaction(['counter','rich'],'readwrite');
    const counter=tx.objectStore('counter'), high=mode==='exhausted'?2**53:2048;
    counter.add({tag:'removed'},high);counter.delete(high);
    if(mode==='rich-graph'){
      const buffer=new ArrayBuffer(16);new Uint8Array(buffer).set([1,2,3,4,5,6,7,8]);
      const value={tag:'rich',buffer,view:new Uint8Array(buffer,2,4),dataView:new DataView(buffer,1,6),
       blob:new Blob([new Uint8Array([0,2,255])],{type:'application/x-fixture'}),
       file:new File(['file-body'],'fixture.bin',{type:'application/x-fixture',lastModified:123456}),
       map:new Map(),set:new Set(),date:new Date(NaN),big:12345678901234567890n};
      value.self=value;value.map.set(value,value.view);value.set.add(value);
      Object.defineProperty(value,'__proto__',{value:{literal:true},enumerable:true,writable:true,configurable:true});
      tx.objectStore('rich').put(value,'value');
    }
    await new Promise((resolve,reject)=>{tx.oncomplete=resolve;tx.onabort=()=>reject(tx.error)});
    db.close();localStorage.setItem('v2-marker','preserved');localStorage.setItem('\ud800','\udc00');return true;
   })()`
			modeJSON, _ := json.Marshal(mode)
			if _, err = tab.Evaluate(strings.Replace(setup, "MODE", string(modeJSON), 1)); err != nil {
				t.Fatal("fixture setup", err)
			}
			state, err := s.StorageState()
			if err != nil {
				t.Fatal("lossless export", err)
			}
			restored, err := e.OpenWithState(false, &state, nil)
			if err != nil {
				t.Fatal("restore", err)
			}
			target, err := restored.NewTab()
			if err != nil {
				t.Fatal(err)
			}
			if err = target.Navigate(FixtureURL); err != nil {
				t.Fatal(err)
			}
			verify := `(async()=>{
    const mode=MODE;
    const db=await new Promise((resolve,reject)=>{const r=indexedDB.open('transfer-v2');r.onsuccess=()=>resolve(r.result);r.onerror=()=>reject(r.error)});
    let rich=true;
    if(mode==='rich-graph'){
      const tx=db.transaction('rich','readonly'),store=tx.objectStore('rich'),unique=store.index('byTag').unique;
      const value=await new Promise((resolve,reject)=>{const r=store.get('value');r.onsuccess=()=>resolve(r.result);r.onerror=()=>reject(r.error)});
      rich=value.self===value&&value.view.buffer===value.buffer&&value.dataView.buffer===value.buffer&&value.view.byteOffset===2&&value.view.length===4&&value.dataView.byteOffset===1&&value.dataView.byteLength===6&&value.map.get(value)===value.view&&value.set.has(value)&&value.blob instanceof Blob&&value.blob.type==='application/x-fixture'&&Array.from(new Uint8Array(await value.blob.arrayBuffer())).join(',')==='0,2,255'&&value.file instanceof File&&value.file.name==='fixture.bin'&&value.file.lastModified===123456&&await value.file.text()==='file-body'&&Object.hasOwn(value,'__proto__')&&value.__proto__.literal===true&&Object.getPrototypeOf(value)===Object.prototype&&value.date instanceof Date&&Number.isNaN(value.date.getTime())&&value.big===12345678901234567890n&&unique;
    }
    const tx=db.transaction('counter','readwrite'),request=tx.objectStore('counter').add({tag:'next'});
    const next=await new Promise(resolve=>{request.onsuccess=()=>resolve({key:request.result});request.onerror=event=>{event.preventDefault();resolve({error:request.error.name})}});
    await new Promise((resolve,reject)=>{tx.oncomplete=resolve;tx.onabort=()=>reject(tx.error)});
    db.close();return {ok:rich&&localStorage.getItem('v2-marker')==='preserved'&&localStorage.getItem('\ud800')?.charCodeAt(0)===0xdc00&&(mode==='exhausted'?next.error==='ConstraintError':next.key===2049)};
   })()`
			expression := strings.Replace(verify, "MODE", string(modeJSON), 1)
			got, err := target.Evaluate(expression)
			if err != nil || got != `{"ok":true}` {
				t.Fatalf("restored semantics: %s %v", got, err)
			}
			// The exporter must abort its key-generator probe instead of committing it.
			got, err = tab.Evaluate(expression)
			if err != nil || got != `{"ok":true}` {
				t.Fatalf("source changed during export: %s %v", got, err)
			}
		})
	}
}
