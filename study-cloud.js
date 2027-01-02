// Both the page and its service worker must use the same account lock and revision.
function studyTransport(base){
 'use strict';
 let connection;
 async function storage(value){
   if(!connection)connection=new Promise((resolve,reject)=>{
     const open=indexedDB.open('english-account:'+base.pathname,1);
     open.onupgradeneeded=()=>open.result.createObjectStore('profile');
     open.onsuccess=()=>resolve(open.result);open.onerror=()=>reject(open.error);
   });
   const db=await connection;
   return new Promise((resolve,reject)=>{
     const tx=db.transaction('profile',value?'readwrite':'readonly'),store=tx.objectStore('profile');
     const request=value?store.put(value,'active'):store.get('active');
     tx.oncomplete=()=>resolve(value||request.result||{});
     tx.onabort=()=>reject(tx.error);
   });
 }
 function parse(code){
   const pattern=/^ES1\.([a-z0-9]{20})\.(sb_publishable_[a-zA-Z0-9_-]{16,150})\.([a-f0-9]{64})$/;
   const m=pattern.exec(code.trim());
   if(!m)throw Error('请粘贴完整的私密账号，或选择账号文件。');
   return {project:m[1],key:m[2],token:m[3]};
 }
 async function rpc(code,expected=null,changes=null){
   const account=parse(code);
   const abort=new AbortController(),timer=setTimeout(()=>abort.abort(),22000);
   try{
     const res=await fetch('https://'+account.project+'.supabase.co/rest/v1/rpc/study_sync_v1',{
       method:'POST',headers:{'Content-Type':'application/json',apikey:account.key},
       credentials:'omit',cache:'no-store',redirect:'error',referrerPolicy:'no-referrer',
       body:JSON.stringify({account_key:account.token,expected,changes}),signal:abort.signal
     });
     if(!res.ok){
       if([401,403].includes(res.status))throw Error('账号无效或已停用，请检查私密账号。');
       if(res.status===404)throw Error('这个项目还没有启用学习同步。');
       throw Error('同步未完成，进度仍在本机。');
     }
     const value=await res.json();
     if(!Number.isSafeInteger(value.revision)||!value.data||typeof value.data!=='object'||Array.isArray(value.data))throw Error('云端数据格式不匹配。');
     return value;
   }finally{clearTimeout(timer)}
 }
 const lock=fn=>navigator.locks?navigator.locks.request('english-sync:'+base.pathname,fn):fn();
 return {storage,parse,rpc,lock};
}
// A private account is a bearer credential. Never include it in a URL, shared progress or cache.
window.StudyCloud=(()=>{
 'use strict';
 const base=new URL('./',document.currentScript.src),P='english:practice:v1:',smart=P+'smart-v1';
 const old='word-chains:review:v2',root='english-root-project:last-course:v1';
 const timeKey='english:study-minutes:v1';
 const eligible=k=>k===old||k===root||k===timeKey||/^english-scenes-local:[a-z0-9-]+:v1$/.test(k)||
   /^english:practice:v1:(?:marks|smart-v1|lastQueue|recent|prefs|picture-zh|supplement-zh|last:.+)$/.test(k);
 const read=(k,d={})=>{try{return JSON.parse(localStorage.getItem(k))??d}catch{return d}};
 function eq(a,b){
   if(a===b)return true;
   if(!a||!b||typeof a!=='object'||typeof b!=='object'||Array.isArray(a)!==Array.isArray(b))return false;
   return Object.keys(a).length===Object.keys(b).length&&Object.keys(a).every(k=>Object.hasOwn(b,k)&&eq(a[k],b[k]));
 }
 const date=()=>{const d=new Date();return [d.getFullYear(),String(d.getMonth()+1).padStart(2,'0'),String(d.getDate()).padStart(2,'0')].join('-')};
 const own=(o,k)=>Object.hasOwn(o,k);
 const safe=k=>!['__proto__','prototype','constructor'].includes(k);
 const {storage,parse,rpc,lock}=studyTransport(base);
 let pending,wait,acknowledged,dispatchTime=0,touch=Date.now(),lastTick=touch,lastSync=0;
 const delayKey='english:pending-since:'+base.pathname,noticeDelay=5*60*1000;
 let noticeTimer,checking=false,recheck=false;
 let status={signed:false,message:'本机记录',overdue:false};
 const update=fields=>{
   status={...status,...fields};
   dispatchEvent(new CustomEvent('study:status',{detail:status}));
 };
 // Track the first actual unsent edit across page changes. A failed read or
 // a minute counter alone does not mean the learner has progress to upload.
 async function checkNotice(){
   if(checking){recheck=true;return}
   checking=true;
   try{
     const account=await storage();
     const prior=account.base||{},now=Date.now();
     const local=account.code?snapshot():{};
     const dirty=account.code&&Object.keys({...prior,...local}).some(k=>
       !k.startsWith('time:')&&!(k==='settings:auto'&&prior[k]===undefined&&local[k]===true)&&!eq(prior[k],local[k]));
     const saved=Number(localStorage.getItem(delayKey));
     const since=dirty?(saved>0&&saved<=now?saved:now):0;
     if(since!==saved){
       if(since)localStorage.setItem(delayKey,String(since));
       else localStorage.removeItem(delayKey);
     }
     clearTimeout(noticeTimer);
     const overdue=!!since&&now-since>=noticeDelay;
     if(since&&!overdue)noticeTimer=setTimeout(checkNotice,noticeDelay-(now-since));
     if(status.overdue!==overdue)update({overdue});
   }catch{/* Storage errors remain visible on the account page. */}
   finally{
     checking=false;
     if(recheck){recheck=false;checkNotice()}
   }
 }
 function snapshot(){
   const out=Object.create(null);
   for(let i=0;i<localStorage.length;i++){
     const k=localStorage.key(i);
     if(!eligible(k))continue;
     if(k===root){out['pos:'+k]=localStorage.getItem(k);continue}
     const val=read(k,null);
     if(!val||typeof val!=='object'){
       if(val!==null)out['pos:'+k]=val;
       continue;
     }
     if(k===smart){
       for(const name of ['items','daily','settings']){
         for(const [id,v] of Object.entries(val[name]||{}))out[name+':'+id]=v;
       }
       // A finished round and a draft are both resumable. Undo is device-local.
       if(val.session){const {undo,...session}=val.session;out.session=session}
       const used={};
       for(const e of val.events||[]){
         const part=[e.date,e.id,e.retry?1:0,e.score].join('/');
         const n=used[part]=(used[part]||0)+1;
         out['event:'+(e.uid||part+'/'+n)]=e;
       }
     }else if(k===P+'marks'){
       for(const [id,mark] of Object.entries(val)){
         const {star,done,level,...meta}=mark;
         out['meta:'+id]=meta;
         if(star)out['star:'+id]=true;
         if(done)out['done:'+id]=true;
         if(level)out['level:'+id]=level;
       }
     }else if(k===old){
       const {done,stars,...pos}=val;out['pos:'+k]=pos;
     }else if(k===timeKey){
       for(const [id,seconds] of Object.entries(val))out['time:'+id]=seconds;
     }else out['pos:'+k]=val;
   }
   return out;
 }
 // Three-way merge. Absence is a deletion only when this device previously saw the record.
 function merge(prior,local,remote){
   const out=Object.create(null);
   for(const key of new Set([...Object.keys(prior),...Object.keys(local),...Object.keys(remote)])){
     if(!safe(key))continue;
     const a=local[key],b=remote[key],before=prior[key];
     let value=eq(a,before)?b:eq(b,before)||eq(a,b)?a:b;
     if(key.startsWith('items:')&&a&&b&&!eq(a,before)&&!eq(b,before)){
       // Keep the later study day, and the more conservative schedule for two first attempts.
       const compare=(a.date||'').localeCompare(b.date||'');
       value=compare>0?a:compare<0?b:(a.due<b.due||a.due===b.due&&a.level<b.level?a:b);
     }
     if(key.startsWith('time:')&&a&&b)value=Math.max(a,b);
     if(value!==undefined)out[key]=value;
   }
   for(const k of Object.keys(out)){
     if(/^(star|level|done):/.test(k)){
       const meta='meta:'+k.slice(k.indexOf(':')+1);
       if(!out[meta]&&(local[meta]||remote[meta]))out[meta]=local[meta]||remote[meta];
     }
   }
   return out;
 }
 function apply(data){
   const marks=Object.create(null),time=Object.create(null),pos=Object.create(null);
   const db={items:Object.create(null),daily:Object.create(null),events:[],settings:{auto:true}};
   const prev=read(smart);
   for(const [key,v] of Object.entries(data)){
     const idx=key.indexOf(':'),kind=idx<0?key:key.slice(0,idx),id=key.slice(idx+1);
     if(!safe(id))continue;
     if(kind==='pos'&&eligible(id)&&id!==smart&&id!==P+'marks'&&id!==timeKey)pos[id]=v;
     else if(kind==='time')time[id]=v;
     else if(kind==='session')db.session=eq(v,snapshotSession(prev))?prev.session:v;
     else if(kind==='event')db.events.push(v);
     else if(['items','daily','settings'].includes(kind))db[kind][id]=v;
     else if(kind==='meta'&&v?.id===id){
       marks[id]={...v,star:!!data['star:'+id],done:!!data['done:'+id],level:data['level:'+id]||''};
     }
   }
   const legacy=pos[old]||{};
   const ids=field=>Object.keys(marks).filter(k=>k.startsWith('chain:')&&marks[k][field]).map(k=>k.slice(6));
   if(pos[old]||read(old).current||ids('star').length||ids('done').length){
     pos[old]={...legacy,stars:ids('star'),done:ids('done')};
   }
   db.events.sort((a,b)=>a.date.localeCompare(b.date));
   const changes=new Map();
   const put=(k,v)=>{if(!eq(read(k,null),v))changes.set(k,JSON.stringify(v))};
   for(const [k,v] of Object.entries(pos)){
     if(k===root){if(localStorage.getItem(k)!==v)changes.set(k,String(v))}
     else put(k,v);
   }
   put(P+'marks',marks);put(timeKey,time);
   const changedPlan=['items','events','session','settings','daily'].some(k=>!eq(db[k],prev[k]));
   if(changedPlan)put(smart,{...db,version:(prev.version||0)+1});
   const before=new Map();
   try{
     for(const [k,v] of changes){
       before.set(k,localStorage.getItem(k));localStorage.setItem(k,v);
     }
   }catch(err){
     for(const [k,v] of before)if(v===null)localStorage.removeItem(k);else localStorage.setItem(k,v);
     throw err;
   }
   if(changes.size){
     dispatchEvent(new Event('storage'));
     dispatchEvent(new CustomEvent('study:updated',{detail:{changedPlan}}));
   }
 }
 function snapshotSession(db){if(!db.session)return;const {undo,...value}=db.session;return value}
 async function reconcile(account){
   const code=account.code,baseData=account.base||{};
   let remote=await rpc(code);
   for(let attempt=0;attempt<4;attempt++){
     const local=snapshot(),merged=merge(baseData,local,remote.data);
     if(!eq(merged,remote.data)){
       remote=await rpc(code,remote.revision,merged);
       if(!remote.saved)continue;
     }
     // Carry forward edits made during either network round trip.
     const now=snapshot();
     const final=merge(local,remote.data,now);
     if(!eq(final,now))apply(final);
     account.identity=remote.identity;
     account.base=remote.data;
     account.synced=Date.now();
     account.revision=remote.revision;
     await storage(account);
     acknowledged={revision:account.revision,base:account.base};
     lastSync=account.synced;
     const more=!eq(local,now);
     update({message:more?'等待同步':'已同步',signed:true,synced:lastSync});
     checkNotice();
     if(more)later();
     return;
   }
   throw Error('另一台设备正在写入，稍后会自动重试。');
 }
 function sync(){
   if(pending)return pending;
   pending=lock(async()=>{
     const a=await storage();
     if(!a.code){acknowledged=null;update({signed:false,message:'本机记录'});return}
     if(!navigator.onLine){update({signed:true,message:'离线 · 待同步'});return}
     update({signed:true,message:'同步中…'});
     await reconcile(a);
   }).catch(e=>update({message:'待同步',reason:e.message})).finally(()=>pending=null);
   return pending;
 }
 const toHex=bytes=>Array.from(bytes,b=>b.toString(16).padStart(2,'0')).join('');
 const sha=async bytes=>new Uint8Array(await crypto.subtle.digest('SHA-256',bytes));
 const digest=text=>sha(new TextEncoder().encode(text));
 async function connect(code){
   if(!code.startsWith('ES1.')){
     const name=code.trim().toLowerCase();
     if(!/^[a-z0-9_-]{3,48}$/.test(name))throw Error('请输入正确的同步账号。');
     const token=toHex(await digest('english-study:login:v1:'+name));
     code='ES1.xsnxknfmcydtqfbfjnyx.sb_publishable_urxzTWDFpFNK-oeDdXU0sw_6xsUwBMG.'+token;
   }
   return lock(async()=>{
     const a=await storage();
     parse(code);
     if(a.code&&a.code!==code)throw Error('请先退出当前账号。');
     const id=await digest(parse(code).token);
     const owner=Array.from(id).join('.');
     // A previously signed-out browser may have used the other login method.
     if(a.owner&&a.owner!==owner){
       const identity=a.identity||toHex(await sha(Uint8Array.from(a.owner.split('.'),Number)));
       const remote=await rpc(code);
       if(!identity||remote.identity!==identity)throw Error('本机进度属于另一账号，请用独立浏览器资料登录。');
     }
     await reconcile({...a,owner,code,backup:a.backup||snapshot()});
   });
 }
 async function disconnect(){
   return lock(async()=>{
     const a=await storage();acknowledged=null;delete a.code;
     await storage(a);update({signed:false,message:'本机记录',synced:0});
     checkNotice();
   });
 }
 function later(){
   if(!status.signed)return;
   if(!dispatchTime)checkNotice();
   // Continuous typing must not indefinitely postpone an upload.
   if(!dispatchTime)dispatchTime=Date.now();
   clearTimeout(wait);update({message:navigator.onLine?'等待同步':'离线 · 待同步'});
   wait=setTimeout(()=>{dispatchTime=0;sync()},Math.min(1100,Math.max(0,5000-(Date.now()-dispatchTime))));
 }
 function handoff(){
   const controller=navigator.serviceWorker?.controller;
   if(!controller||!status.signed||!acknowledged||!navigator.onLine)return;
   const data=snapshot();
   if(eq(data,acknowledged.base))return;
   // Only send learning data. The worker checks the signed-in account under the same
   // lock. An outdated snapshot can never replace a fresher database revision.
   controller.postMessage({type:'study:leaving',revision:acknowledged.revision,data});
 }
 function tick(){
   const now=Date.now(),delta=now-lastTick;lastTick=now;
   if(document.hidden||location.pathname.includes('/account/')||now-touch>90000||delta>30000||delta<950)return;
   try{
     let device=localStorage.getItem('english:timer-id');
     if(!device){device=crypto.randomUUID();localStorage.setItem('english:timer-id',device)}
     const time=read(timeKey),key=date()+':'+device;
     time[key]=(time[key]||0)+Math.floor(delta/1000);
     localStorage.setItem(timeKey,JSON.stringify(time));
     if(status.signed&&now-lastSync>=60000)sync();
   }catch{}
 }
 function activity(){touch=Date.now()}
 const minutes=()=>Math.floor(Object.entries(read(timeKey)).filter(([k])=>k.startsWith(date()+':')).reduce((s,[,n])=>s+Number(n),0)/60);
 for(const e of ['pointerdown','keydown','scroll'])addEventListener(e,activity,{passive:true});
 addEventListener('study:change',later);
 addEventListener('storage',e=>{if(e.key===delayKey)checkNotice()});
 addEventListener('online',sync);
 addEventListener('pagehide',handoff);
 addEventListener('offline',()=>{if(status.signed)update({message:'离线 · 待同步'})});
 addEventListener('focus',()=>{activity();if(status.signed&&Date.now()-lastSync>4000)sync()});
 document.addEventListener('visibilitychange',()=>{
   if(document.hidden){if(status.signed){handoff();sync()}}
   else{activity();lastTick=touch;checkNotice();sync()}
 });
 setInterval(tick,10000);
 setInterval(()=>{if(status.signed&&navigator.onLine&&!document.hidden&&Date.now()-lastSync>45000)sync()},15000);
 function exportFile(initial=false){
   return storage().catch(()=>({})).then(a=>{
     const data=initial?a.backup:snapshot();
     if(!data)throw Error('没有首次合并前的备份。');
     const link=document.createElement('a');
     link.download='english-progress-'+date()+'.json';
     link.href=URL.createObjectURL(new Blob([JSON.stringify({format:'english-progress-1',data})],{type:'application/json'}));
     link.click();setTimeout(()=>URL.revokeObjectURL(link.href),3000);
   });
 }
 async function restore(file){
   const imported=JSON.parse(await file.text());
   if(imported.format!=='english-progress-1'||!imported.data||typeof imported.data!=='object')throw Error('请选择本站导出的进度文件。');
   const data=imported.data;
   if(JSON.stringify(data).length>8000000)throw Error('备份文件过大');
   apply(merge({},data,snapshot()));later();
 }
 async function init(){
   try{
     const a=await storage();
     if(a.code)acknowledged={revision:a.revision,base:a.base};
     update({signed:!!a.code,synced:a.synced,message:a.code?'等待同步':'本机记录'});
     if(a.code){checkNotice();sync()}
   }catch{update({message:'仅本机 · 存储受限'})}
 }
 return {base,sync,connect,disconnect,minutes,exportFile,restore,init,get status(){return status}};
})();

(()=>{
 'use strict';
 const api=StudyCloud,base=api.base,$=id=>document.getElementById(id);
 const panel=!!$('syncState');
 const register='serviceWorker' in navigator?
   navigator.serviceWorker.register(new URL('sw.js',base),{scope:base.pathname,updateViaCache:'none'}).then(()=>navigator.serviceWorker.ready).catch(()=>null):Promise.resolve(null);
 function createStatus(){
   const host=$('today')?.firstElementChild||document.querySelector('header nav');
   if(!host)return;
   const a=document.createElement('a');a.href=new URL('account/',base);a.id='accountLink';
   a.style.display='none';
   a.setAttribute('aria-live','polite');
   host.append(a);
 }
 function showProgress(){
   if(!panel)return;
   const read=key=>{
     try{return JSON.parse(localStorage.getItem('english:practice:v1:'+key))||{}}catch{return {}}
   };
   const recent=read('recent'),marks=Object.values(read('marks'));
   const count=field=>marks.filter(m=>m?.[field]).length;
   const link=$('continueLesson');
   link.hidden=true;
   if(recent.url&&recent.word){
     try{
       const target=new URL(recent.url,base);
       if(target.origin===base.origin&&target.pathname.startsWith(base.pathname)){
         link.href=target.href;
         $('lessonPosition').textContent=[recent.source,recent.position].filter(Boolean).join(' · ');
         $('lessonWord').textContent=recent.word;
         link.hidden=false;
       }
     }catch{}
   }
   $('progressTotals').textContent='已复习 '+count('done')+' 项 · 收藏 '+count('star')+' 项';
   $('progressPanel').hidden=link.hidden&&!marks.length;
 }
 function reflect({detail:s}){
   const link=$('accountLink');
   if(link){
     const label=!s.signed?'账号与离线':s.overdue?'进度未同步':'';
     if(link.textContent!==label){
       link.textContent=label;
       link.style.display=label?'':'none';
       link.style.color=s.overdue?'#994311':'';
       link.title=s.overdue?'新进度已超过 5 分钟未同步，点击查看':'账号与离线学习';
     }
   }
   if(!panel)return;
   showProgress();
   $('guest').hidden=s.signed;$('member').hidden=!s.signed;
   $('initial').hidden=!s.signed;
   $('syncState').textContent=s.message;
   $('last').textContent=s.synced?'上次同步 · '+new Date(s.synced).toLocaleString('zh-CN'):'首次合并中…';
   $('sync').disabled=s.message==='同步中…'||!navigator.onLine;
   $('syncMessage').textContent=s.message==='待同步'?s.reason||'稍后自动重试':'';
   const mins=api.minutes();
   $('summary').textContent='今日活跃 '+mins+' 分钟 · '+(s.signed?'已记住本机登录':'学习进度保存在本机')+'，离线课件无需登录。';
 }
 addEventListener('study:status',reflect);
 if(panel)addEventListener('storage',showProgress);
 if(!panel)createStatus();
 api.init();
 if(!panel)return;
 $('login').onsubmit=async e=>{
   e.preventDefault();
   const account=$('account').value.trim();
   $('connect').disabled=true;$('syncMessage').textContent='正在连接…';
   try{
     await api.connect(account);$('account').value='';$('account').type='text';$('accountFile').value='';
     $('syncMessage').textContent='本机进度已合并。';
   }catch(e){
     $('syncMessage').textContent=e.name==='TypeError'?'连接失败，请检查网络和项目状态。':e.message;
   }finally{$('connect').disabled=false}
 };
 $('account').oninput=()=>{$('account').type=$('account').value.startsWith('ES1.')?'password':'text'};
 $('accountFile').onchange=async e=>{
   const f=e.target.files[0];if(!f)return;
   if(f.size>1024){$('syncMessage').textContent='请选用专属账号文件。';return}
   $('account').type='password';$('account').value=(await f.text()).trim();$('syncMessage').textContent='已读取，请点「登录并同步」。';
 };
 $('logout').onclick=async()=>{await api.disconnect();$('syncMessage').textContent='本机已退出，保留学习记录。'};
 $('sync').onclick=()=>api.sync();
 const backup=async fn=>{
   try{await fn();$('backupMessage').textContent='操作完成。'}
   catch(e){$('backupMessage').textContent='操作未完成，请检查文件或存储空间。'}
 };
 $('export').onclick=()=>backup(()=>api.exportFile());
 $('initial').onclick=()=>backup(()=>api.exportFile(true));
 $('restore').onchange=e=>{
   const f=e.target.files[0];if(f)backup(()=>api.restore(f));e.target.value='';
 };
 const mb=n=>n<1048576?Math.ceil(n/1024)+' KB':(n/1048576).toFixed(1)+' MB';
 const mode=()=>$('mode').textContent=navigator.onLine?'已联网':'离线';
 const cacheName='english-study:'+base.pathname;
 let assets,cache,files,have,sets=[],running=false,pause=false;
 const cacheURL=p=>base.href+p+'?edition='+assets[p][0];
 async function refresh(){
   const reqs=await cache.keys(),urls=new Set(reqs.map(req=>req.url));
   have=new Set(files.filter(f=>urls.has(cacheURL(f))));
   paint();
 }
 const bytes=list=>list.reduce((n,p)=>n+assets[p][1],0);
 function paint(){
   const total=bytes(files),stored=bytes(Array.from(have));
   $('total').textContent=mb(stored)+' / '+mb(total);
   $('count').textContent=have.size+' / '+files.length;
   $('progress').value=stored/total;
   for(const [name,list,el] of sets){
     const missing=list.filter(p=>!have.has(p));
     el.querySelector('small').textContent=missing.length?'还需 '+mb(bytes(missing))+' · 共 '+list.length+' 个文件':'已保存 · '+mb(bytes(list));
     const btn=el.querySelector('button');btn.disabled=running||!missing.length;
     btn.textContent=missing.length?'下载':'已就绪';
   }
   $('pause').hidden=!running;$('all').disabled=running||have.size===files.length;
   $('all').textContent=have.size===files.length?'已全部保存':'全部下载';
 }
 async function download(list){
   if(running)return;
   if(!navigator.onLine){$('message').textContent='请联网后继续下载。';return}
   running=true;pause=false;paint();
   const queue=list.filter(p=>!have.has(p));
   let failures=0;
   $('message').textContent='下载中，可随时暂停。';
   try{
     if(navigator.storage?.persist)navigator.storage.persist().catch(()=>{});
     const next=async()=>{
       while(queue.length&&!pause&&failures<4){
         const path=queue.shift();
         try{
           if(!navigator.serviceWorker.controller)throw Error();
           const response=await fetch(new URL(path,base));
           if(!response.ok)throw Error();
           await response.arrayBuffer();
           if(!await cache.match(cacheURL(path)))throw Error();
           have.add(path);paint();
         }catch{failures++}
       }
     };
     await Promise.all([next(),next(),next()]);
     $('message').textContent=pause?'已暂停，下次下载会跳过已保存的文件。':failures?'部分文件未能保存，请检查网络或存储空间后继续。':'已在本机保存。可以断网后从原网址学习。';
   }finally{running=false;await refresh()}
 }
 function add(name,rows){
   const el=document.createElement('div');el.className='line';
   el.innerHTML='<div><b></b><small></small></div><button>下载</button>';
   el.querySelector('b').textContent=name;
   el.querySelector('button').onclick=()=>download(rows);
   $('packs').append(el);sets.push([name,rows,el]);
 }
 async function catalogue(){
   mode();
   const reg=await register;
   if(!reg||!window.caches)throw Error();
   if(!navigator.serviceWorker.controller){
     await new Promise(resolve=>{
       navigator.serviceWorker.addEventListener('controllerchange',resolve,{once:true});setTimeout(resolve,2000);
     });
   }
   if(!navigator.serviceWorker.controller)throw Error();
   assets=await (await fetch(new URL('packs.json',base))).json();
   files=Object.keys(assets);cache=await caches.open(cacheName);
   const group=p=>p.startsWith('word-chains/')?'words':p.startsWith('picture-dictionary/')?'pictures':
     /^(courses|press-form|supplement)\//.test(p)||p==='roots.html'?'roots':'core';
   const pick=id=>files.filter(p=>group(p)===id);
   const core=pick('core'),records=await (await fetch(new URL('review/catalog.json',base))).json();
   const state=JSON.parse(localStorage.getItem('english:practice:v1:smart-v1')||'{}');
   const keys=Object.keys(state.items||{}).concat((state.session?.queue||[]).map(q=>q.id));
   const list=keys.map(k=>records[k.split('|')[0]]?.[1]?.[0]).filter(p=>p&&assets[p]);
   if(list.length)add('我的复习计划',Array.from(new Set([...core,...list])));
   add('每日听说与查词',core);add('串词速记 · 289 组',pick('words'));
   add('图解日常 · 171 个专题',pick('pictures'));add('词根课程与增补词',pick('roots'));
   $('all').onclick=()=>download(files);$('pause').onclick=()=>{pause=true};
   await refresh();
   addEventListener('focus',()=>{if(!running)refresh()});
 }
 addEventListener('offline',mode);addEventListener('online',mode);
 catalogue().catch(()=>{
   $('mode').textContent='尚未就绪';$('total').textContent='没有可用的离线缓存';
   $('message').textContent='请联网后刷新，并允许此浏览器保存网站数据。';
 });
})();
