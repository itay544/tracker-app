// שולח התראות Push לטלפונים. רץ ב-GitHub Actions כל כמה דקות.
// אותם כללים כמו במסך "התראות" באפליקציה: לפי המייל, נושאים/כיתות/חיילים, ושלבי "לפני".
const TZ = process.env.TZ_NAME || 'Asia/Jerusalem';
const OFFS = [['w7',7*864e5],['d5',5*864e5],['d2',2*864e5],['d1',864e5],['h2',2*36e5],['h1',36e5]];
const LABEL = {w7:'שבוע לפני',d5:'5 ימים לפני',d2:'יומיים לפני',d1:'יום לפני',h2:'שעתיים לפני',h1:'שעה לפני'};
const DEFAULT_ALL = ['itayas2006@gmail.com'];

function tzOffset(ms){ // מילישניות: (שעון מקומי) - UTC
  const p = new Intl.DateTimeFormat('en-US',{timeZone:TZ,hourCycle:'h23',year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit'}).formatToParts(new Date(ms)).reduce((o,x)=>(o[x.type]=x.value,o),{});
  return Date.UTC(+p.year,+p.month-1,+p.day,+p.hour,+p.minute,+p.second) - Math.floor(ms/1000)*1000;
}
function localMs(date,time){ // 'YYYY-MM-DD','HH:MM' בשעון ישראל -> UTC ms
  const [y,m,d]=date.split('-').map(Number),[h,mi]=(time||'09:00').split(':').map(Number);
  const guess=Date.UTC(y,m-1,d,h,mi); let t=guess-tzOffset(guess); t=guess-tzOffset(t); return t;
}
function localHM(ms){const o=tzOffset(ms),d=new Date(ms+o);return d.getUTCHours()*60+d.getUTCMinutes()}
const hm=s=>{const [h,m]=String(s||'0:0').split(':').map(Number);return h*60+(m||0)};
function inQuiet(q,ms){if(!q||!q.on)return false;const n=localHM(ms),a=hm(q.from||'22:00'),b=hm(q.to||'06:00');return a<=b?(n>=a&&n<b):(n>=a||n<b)}

function items(D){
  const o=[];
  Object.values(D.todos||{}).filter(x=>!x.done&&x.due).forEach(x=>o.push({key:'todo|'+x.id,kind:'מטלה',title:x.title,start:localMs(x.due,x.dueTime||'09:00'),cat:x.categoryId||'',sq:x.squadId||'',sids:x.sids||[]}));
  Object.values(D.tasks||{}).filter(t=>!(t.repeat&&t.repeat!=='none')&&(t.progress==='todo'||t.progress==='doing')&&t.startDate).forEach(t=>o.push({key:'task|'+t.id,kind:'משימה',title:t.name,start:localMs(t.startDate,t.startTime||'08:00'),cat:t.categoryId||'',sq:'',sids:(t.soldierIds||[])}));
  return o;
}
function ruleOf(settings,em){
  em=String(em).toLowerCase();
  const a=((settings.notify||{}).acc||[]).find(x=>String(x.email).toLowerCase()===em);
  return a||{email:em,all:DEFAULT_ALL.includes(em),topics:[],sqs:[],sids:[]};
}
function relevant(it,a,soldiers){
  if(a.all)return true;
  if(it.cat&&(a.topics||[]).includes(it.cat))return true;
  if(it.sq&&(a.sqs||[]).includes(it.sq))return true;
  return it.sids.some(i=>(a.sids||[]).includes(i)||(a.sqs||[]).includes(((soldiers||{})[i]||{}).squadId));
}
// מחזיר: [{email,key,slot,title,body,id}] — התראות שהגיע זמנן ועוד לא נשלחו
function due(D,emails,now,sent){
  const cfg=D.settings.notify||{},offOn=OFFS.filter(o=>!cfg.offs||cfg.offs.includes(o[0]));
  const quiet=cfg.quiet,win=(quiet&&quiet.on)?12*36e5:3*36e5,out=[];
  const its=items(D);
  for(const em of emails){
    if(inQuiet(quiet,now))continue;
    const a=ruleOf(D.settings,em);
    for(const it of its){
      if(it.start<=now||!relevant(it,a,D.soldiers))continue;
      for(const [id,off] of offOn){
        const at=it.start-off;
        if(at>now||at<now-win)continue;
        const sid=em+'|'+it.key+'|'+id;
        if(sent.has(sid))continue;
        out.push({email:em,key:it.key,slot:id,sid,title:it.kind+': '+it.title,body:LABEL[id]+' · '+new Date(it.start).toLocaleString('he-IL',{timeZone:TZ,weekday:'short',day:'numeric',month:'short',hour:'2-digit',minute:'2-digit'}),start:it.start});
      }
    }
  }
  // לכל פריט שולחים רק את השלב האחרון שהגיע (לא להציף אם כמה שלבים הגיעו יחד)
  const idx=x=>OFFS.findIndex(o=>o[0]===x.slot),best={};
  out.forEach(x=>{const k=x.email+'|'+x.key;if(!best[k]||idx(x)>idx(best[k]))best[k]=x});
  const keep=new Set(Object.values(best).map(x=>x.sid));
  return {send:out.filter(x=>keep.has(x.sid)),all:out};
}

async function main(){
  const admin=require('firebase-admin');
  const sa=JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT);
  admin.initializeApp({credential:admin.credential.cert(sa)});
  const db=admin.firestore(),now=Date.now();
  const load=async c=>{const s=await db.collection(c).get(),o={};s.forEach(d=>o[d.id]=d.data());return o};
  const [todos,tasks,soldiers,tokDocs,sentDocs]=await Promise.all([load('todos'),load('tasks'),load('soldiers'),db.collection('push_tokens').get(),db.collection('push_sent').get()]);
  const set=await db.doc('settings/main').get();
  const D={todos,tasks,soldiers,settings:set.exists?set.data():{}};
  const tokens={};tokDocs.forEach(d=>{const t=(d.data().tokens||[]);if(t.length)tokens[d.id.toLowerCase()]=t});
  const sent=new Set();sentDocs.forEach(d=>sent.add(d.data().sid));
  const {send,all}=due(D,Object.keys(tokens),now,sent);
  console.log('מכשירים:',Object.values(tokens).flat().length,'· התראות לשליחה:',send.length);
  const byEm={};send.forEach(x=>(byEm[x.email]=byEm[x.email]||[]).push(x));
  for(const [em,list] of Object.entries(byEm)){
    const msgs=list.length>3?[{title:'🔔 '+list.length+' התראות חדשות',body:list.slice(0,3).map(x=>x.title).join(' · ')+' …',tag:'multi'}]:list.map(x=>({title:'🔔 '+x.title,body:x.body,tag:x.sid}));
    for(const m of msgs){
      const res=await admin.messaging().sendEachForMulticast({tokens:tokens[em],data:{title:m.title,body:m.body,tag:m.tag,url:'./'},webpush:{headers:{Urgency:'high',TTL:'3600'}}});
      const dead=[];res.responses.forEach((r,i)=>{if(!r.success&&/registration-token-not-registered|invalid-registration-token|invalid-argument/.test((r.error&&r.error.code)||''))dead.push(tokens[em][i])});
      if(dead.length)await db.collection('push_tokens').doc(em).update({tokens:admin.firestore.FieldValue.arrayRemove(...dead)});
      console.log(em,'נשלח',res.successCount,'נכשל',res.failureCount);
    }
    const ks=new Set(list.map(x=>x.key));for(const x of all.filter(y=>y.email===em&&ks.has(y.key)))await db.collection('push_sent').doc(Buffer.from(x.sid).toString('hex').slice(0,200)).set({sid:x.sid,ts:now});
  }
  // ניקוי רשומות ישנות (מעל 3 ימים)
  const old=await db.collection('push_sent').where('ts','<',now-3*864e5).get();
  for(const d of old.docs)await d.ref.delete();
}
module.exports={due,localMs,inQuiet,items};
if(require.main===module)main().catch(e=>{console.error(e);process.exit(1)});
