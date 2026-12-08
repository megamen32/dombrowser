// Use the actual client environment at an explicit handoff. These are
// per-context preferences, not a process-wide browser configuration.
export function clientEnvironment(raw){
 if(!raw||typeof raw!=='object'||Array.isArray(raw))return {};
 const languages=[];
 function addLanguage(value){
  if(typeof value!=='string'||value.length>64||!/^[-A-Za-z0-9]+$/.test(value))return;
  try{
   const [tag]=Intl.getCanonicalLocales(value);
   if(tag&&!languages.includes(tag)&&languages.length<10)languages.push(tag);
  }catch{}
 }
 addLanguage(raw.language);
 if(Array.isArray(raw.languages))for(const lang of raw.languages.slice(0,10))addLanguage(lang);
 let timezoneId;
 if(typeof raw.timeZone==='string'&&/^[A-Za-z][A-Za-z0-9_+/-]{0,79}$/.test(raw.timeZone)){
  try{new Intl.DateTimeFormat('en',{timeZone:raw.timeZone});timezoneId=raw.timeZone}catch{}
 }
 const userAgent=typeof raw.userAgent==='string'&&raw.userAgent.trim()&&/^[\x20-\x7e]{1,1024}$/.test(raw.userAgent)?raw.userAgent:undefined;
 return {
  ...(userAgent?{userAgent}:{}),
  ...(languages.length?{locale:languages[0],acceptLanguage:languages.join(','),acceptLanguageHeader:languages.map((lang,i)=>i?lang+';q='+((10-i)/10).toFixed(1):lang).join(',')}:{}),
  ...(timezoneId?{timezoneId}:{})
 };
}
