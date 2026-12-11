// One startup policy for adapters, gateways and generated browser chrome.
// The Go runtime validates the same environment variables independently.
const MODES = Object.freeze(['scramjet','dom','pixels']);
const FLAGS = Object.freeze(['DOMBROWSER_ENABLE_SCRAMJET','DOMBROWSER_ENABLE_DOM','DOMBROWSER_ENABLE_SCREEN']);

export function configuredModes(env=process.env) {
  const enabled=FLAGS.map(name=>{
    if(env[name]===undefined)return true;
    const value=String(env[name]).trim().toLowerCase();
    if(value==='true'||value==='1')return true;
    if(value==='false'||value==='0')return false;
    throw Error(name+' must be true, false, 1 or 0');
  });
  const modes=MODES.filter((_,index)=>enabled[index]);
  if(!modes.length)throw Error('At least one DOMBrowser mode must be enabled');
  return Object.freeze(modes);
}

export function checkedModes(value,{allowEmpty=false}={}) {
  if(!Array.isArray(value)||(!allowEmpty&&!value.length)||value.some(mode=>!MODES.includes(mode))||new Set(value).size!==value.length)throw Error('Invalid allowed modes');
  return Object.freeze(MODES.filter(mode=>value.includes(mode)));
}

export function intersectModes(configured,advertised) {
  const allowed=checkedModes(configured,{allowEmpty:true});
  if(advertised===undefined)return allowed;
  const native=checkedModes(advertised,{allowEmpty:true});
  return Object.freeze(allowed.filter(mode=>native.includes(mode)));
}

export function requireMode(allowed,mode) {
  if(!MODES.includes(mode))throw Object.assign(Error('Invalid browser mode'),{status:400,code:'invalid_mode'});
  if(!allowed.includes(mode))throw Object.assign(Error('Browser mode is disabled: '+mode),{status:403,code:'mode_disabled'});
  return mode;
}

export function nativeMode(allowed,requested) {
  const mode=requested===undefined||requested===''?(allowed.includes('dom')?'dom':'pixels'):requested;
  if(mode!=='dom'&&mode!=='pixels')throw Object.assign(Error('A server display mode is required'),{status:400,code:'invalid_mode'});
  return requireMode(allowed,mode);
}
