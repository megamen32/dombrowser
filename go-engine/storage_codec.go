package engine

import (
	"context"
	"encoding/json"
	"errors"
	"sort"
	"strings"

	"github.com/chromedp/cdproto/cdp"
	"github.com/chromedp/cdproto/runtime"
	"github.com/chromedp/chromedp"
)

// WithStorageCodec accepts the expression generated from the pinned original
// Playwright package by build-assets.mjs. It runs only in intercepted blank
// documents, not in user pages, and requires no Node runtime.
func WithStorageCodec(bundle []byte) Option {
	return func(e *Engine) error {
		if len(bundle) == 0 || len(bundle) > 256*1024 {
			return errors.New("invalid storage codec bundle")
		}
		e.storageSource = string(bundle)
		return nil
	}
}
func storageEval(ctx context.Context, c *chromedp.Target, expression string, executions ...runtime.ExecutionContextID) ([]byte, error) {
	var execution runtime.ExecutionContextID
	if len(executions) > 0 {
		execution = executions[0]
	}
	yes := true
	r, err := cdp.Call(ctx, c, runtime.Evaluate, runtime.EvaluateParams{Expression: expression, ContextID: execution, AwaitPromise: &yes, ReturnByValue: &yes, Timeout: 15000})
	if err != nil {
		return nil, err
	}
	if r.ExceptionDetails != nil || r.Result == nil {
		return nil, errors.New("browser storage could not be preserved")
	}
	data := []byte(r.Result.Value)
	if len(data) > maxStorageBytes {
		return nil, errors.New("browser storage exceeds size limit")
	}
	return data, nil
}
func (s *Session) restoreStorageOrigin(ctx context.Context, c *chromedp.Target, origin StorageOrigin, version int, executions ...runtime.ExecutionContextID) error {
	if s.engine.storageSource == "" {
		if nonemptyJSON(origin.IndexedDB) {
			return errors.New("IndexedDB needs the generated storage codec")
		}
		encoded, _ := json.Marshal(origin.LocalStorage)
		_, err := storageEval(ctx, c, "(function(items){localStorage.clear();for(const x of items)localStorage.setItem(x.name,x.value);return true})("+string(encoded)+")", executions...)
		return err
	}
	data, err := json.Marshal(origin)
	if err != nil {
		return err
	}
	expression := "(async()=>{const codec=" + s.engine.storageSource + ";const state=" + string(data) + ";const restore=codec.restoreLegacy||codec.restore;await restore.call(codec,state);return true})()"
	if version == StorageTransferVersion {
		expression = "(async()=>{const codec=" + s.engine.storageSource + ";if(codec.version!==2)throw Error('Unsupported storage transfer version');const state=" + string(data) + ";state.storageVersion=2;state.indexedDB??=[];state.localStorage??=[];await codec.restore(state);return true})()"
	}
	_, err = storageEval(ctx, c, expression, executions...)
	return err
}
func (s *Session) collectStorageOrigin(ctx context.Context, c *chromedp.Target, origin string, executions ...runtime.ExecutionContextID) (StorageOrigin, error) {
	out := StorageOrigin{Origin: origin, LocalStorage: []StorageEntry{}, codecVersion: StorageTransferVersion}
	if s.engine.storageSource == "" {
		data, err := storageEval(ctx, c, "(async()=>{if(typeof indexedDB.databases!=='function'||(await indexedDB.databases()).length)throw Error('IndexedDB requires storage codec');const localStorageState=Object.keys(localStorage).map(name=>({name,value:localStorage.getItem(name)}));if(JSON.stringify(localStorageState).length>67108864)throw Error('Storage exceeds size limit');return {localStorage:localStorageState}})()", executions...)
		if err != nil {
			return out, err
		}
		if err = json.Unmarshal(data, &out); err != nil {
			return out, err
		}
	} else {
		data, err := storageEval(ctx, c, "(async()=>{const codec="+s.engine.storageSource+";const state=await codec.collect({indexedDB:true});state.localStorage.sort((a,b)=>a.name<b.name?-1:a.name>b.name?1:0);state.indexedDB?.sort((a,b)=>a.name<b.name?-1:a.name>b.name?1:0);if(JSON.stringify(state).length>67108864)throw Error('Storage exceeds size limit');return state})()", executions...)
		if err != nil {
			return out, err
		}
		var wire struct {
			StorageOrigin
			StorageVersion int `json:"storageVersion"`
		}
		if err = json.Unmarshal(data, &wire); err != nil {
			return out, err
		}
		out = wire.StorageOrigin
		out.codecVersion = wire.StorageVersion
	}
	out.Origin = origin
	sort.Slice(out.LocalStorage, func(i, j int) bool { return out.LocalStorage[i].nameKey() < out.LocalStorage[j].nameKey() })
	return out, nil
}

// ClientStorageTransferable protects adapters that have not negotiated v2.
// Rich state is transferred only after explicit version negotiation.
func ClientStorageTransferable(state StorageState) error {
	for _, o := range state.Origins {
		if o.Partition != nil {
			return errors.New("partitioned storage cannot be returned to the local browser")
		}
		if nonemptyJSON(o.IndexedDB) {
			return errors.New("IndexedDB cannot be returned to the local browser")
		}
	}
	for _, c := range state.Cookies {
		if nonemptyJSON(c.PartitionKey) {
			return errors.New("partitioned cookies cannot be returned to the local browser")
		}
	}
	return nil
}

func validateIndexedDB(raw json.RawMessage, versions ...int) error {
	v2 := len(versions) > 0 && versions[0] == StorageTransferVersion
	if !nonemptyJSON(raw) {
		return nil
	}
	if !json.Valid(raw) || !strings.HasPrefix(strings.TrimSpace(string(raw)), "[") {
		return errors.New("invalid IndexedDB state")
	}
	var databases []struct {
		Name    json.RawMessage   `json:"name"`
		Version int64             `json:"version"`
		Stores  []json.RawMessage `json:"stores"`
	}
	if json.Unmarshal(raw, &databases) != nil || len(databases) > 256 {
		return errors.New("invalid IndexedDB state")
	}
	names := map[string]bool{}
	for _, db := range databases {
		name, err := storageStringKey(db.Name)
		if err != nil || (!v2 && name == "") || len(name)/2 > 65536 || db.Version < 1 || db.Version > 1<<53-1 || names[name] || len(db.Stores) > 4096 {
			return errors.New("invalid IndexedDB database")
		}
		names[name] = true
		for _, storeRaw := range db.Stores {
			var store map[string]json.RawMessage
			if json.Unmarshal(storeRaw, &store) != nil {
				return errors.New("invalid IndexedDB store")
			}
			var records []map[string]json.RawMessage
			if json.Unmarshal(store["records"], &records) != nil {
				return errors.New("invalid IndexedDB records")
			}
			for _, row := range records {
				_, graph := row["valueGraph"]
				if graph != v2 {
					return errors.New("IndexedDB value codec version mismatch")
				}
			}
			if !v2 && (store["nextKey"] != nil || store["keyGeneratorExhausted"] != nil) {
				return errors.New("IndexedDB generator codec version mismatch")
			}
		}
	}
	return nil
}
