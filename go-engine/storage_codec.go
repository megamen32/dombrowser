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
func storageEval(ctx context.Context, c *chromedp.Target, expression string) ([]byte, error) {
	yes := true
	r, err := cdp.Call(ctx, c, runtime.Evaluate, runtime.EvaluateParams{Expression: expression, AwaitPromise: &yes, ReturnByValue: &yes, Timeout: 15000})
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
func (s *Session) restoreStorageOrigin(ctx context.Context, c *chromedp.Target, origin StorageOrigin) error {
	if s.engine.storageSource == "" {
		if nonemptyJSON(origin.IndexedDB) {
			return errors.New("IndexedDB needs the generated storage codec")
		}
		encoded, _ := json.Marshal(origin.LocalStorage)
		_, err := chromedp.Evaluate[bool]("(function(items){localStorage.clear();for(const x of items)localStorage.setItem(x.name,x.value);return true})("+string(encoded)+")")(ctx, c)
		return err
	}
	data, err := json.Marshal(origin)
	if err != nil {
		return err
	}
	_, err = storageEval(ctx, c, "(async()=>{const codec="+s.engine.storageSource+";await codec.restore("+string(data)+");return true})()")
	return err
}
func (s *Session) collectStorageOrigin(ctx context.Context, c *chromedp.Target, origin string) (StorageOrigin, error) {
	out := StorageOrigin{Origin: origin, LocalStorage: []StorageEntry{}}
	if s.engine.storageSource == "" {
		data, err := storageEval(ctx, c, "(async()=>{if(typeof indexedDB.databases!=='function'||(await indexedDB.databases()).length)throw Error('IndexedDB requires storage codec');const localStorageState=Object.keys(localStorage).map(name=>({name,value:localStorage.getItem(name)}));if(JSON.stringify(localStorageState).length>67108864)throw Error('Storage exceeds size limit');return {localStorage:localStorageState}})()")
		if err != nil {
			return out, err
		}
		if err = json.Unmarshal(data, &out); err != nil {
			return out, err
		}
	} else {
		data, err := storageEval(ctx, c, "(async()=>{const codec="+s.engine.storageSource+";const state=await codec.collect({indexedDB:true});state.localStorage.sort((a,b)=>a.name<b.name?-1:a.name>b.name?1:0);state.indexedDB?.sort((a,b)=>a.name<b.name?-1:a.name>b.name?1:0);if(JSON.stringify(state).length>67108864)throw Error('Storage exceeds size limit');return state})()")
		if err != nil {
			return out, err
		}
		if err = json.Unmarshal(data, &out); err != nil {
			return out, err
		}
	}
	out.Origin = origin
	sort.Slice(out.LocalStorage, func(i, j int) bool { return out.LocalStorage[i].Name < out.LocalStorage[j].Name })
	return out, nil
}

// ClientStorageTransferable is stricter than profile persistence: Scramjet's
// handoff payload cannot preserve IndexedDB or partitioned cookies.
func ClientStorageTransferable(state StorageState) error {
	for _, o := range state.Origins {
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

// DiscardUnsupportedClientStorage makes the reduced transfer copy authorized by
// an explicit manual confirmation. The original state remains intact so commit
// can still detect changes to the data the user agreed to discard.
func DiscardUnsupportedClientStorage(state StorageState) StorageState {
	out := StorageState{
		Cookies: make([]StorageCookie, 0, len(state.Cookies)),
		Origins: append([]StorageOrigin(nil), state.Origins...),
	}
	for _, cookie := range state.Cookies {
		if !nonemptyJSON(cookie.PartitionKey) {
			out.Cookies = append(out.Cookies, cookie)
		}
	}
	for i := range out.Origins {
		out.Origins[i].IndexedDB = nil
	}
	return out
}

func validateIndexedDB(raw json.RawMessage) error {
	if !nonemptyJSON(raw) {
		return nil
	}
	if !json.Valid(raw) || !strings.HasPrefix(strings.TrimSpace(string(raw)), "[") {
		return errors.New("invalid IndexedDB state")
	}
	var databases []struct {
		Name    string            `json:"name"`
		Version int64             `json:"version"`
		Stores  []json.RawMessage `json:"stores"`
	}
	if json.Unmarshal(raw, &databases) != nil || len(databases) > 256 {
		return errors.New("invalid IndexedDB state")
	}
	names := map[string]bool{}
	for _, db := range databases {
		if db.Name == "" || len(db.Name) > 65536 || db.Version < 1 || db.Version > 1<<53-1 || names[db.Name] || len(db.Stores) > 4096 {
			return errors.New("invalid IndexedDB database")
		}
		names[db.Name] = true
	}
	return nil
}
