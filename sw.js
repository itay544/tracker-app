const CACHE='tracker-online-v44';
const CORE=['./','index.html','manifest.webmanifest','firebase-config.js','icon-192.png','icon-512.png'];
self.addEventListener('install',e=>{e.waitUntil(caches.open(CACHE).then(c=>c.addAll(CORE)).then(()=>self.skipWaiting()))});
self.addEventListener('activate',e=>{e.waitUntil(caches.keys().then(ks=>Promise.all(ks.filter(k=>k!==CACHE).map(k=>caches.delete(k)))).then(()=>self.clients.claim()))});
self.addEventListener('fetch',e=>{
  if(e.request.method!=='GET')return;
  const u=new URL(e.request.url);
  const mine=u.origin===location.origin,sdk=u.hostname==='www.gstatic.com';
  if(!mine&&!sdk)return;
  e.respondWith(fetch(e.request).then(r=>{const cp=r.clone();caches.open(CACHE).then(c=>c.put(e.request,cp));return r}).catch(()=>caches.match(e.request).then(m=>m||caches.match('index.html'))));
});

// ---- התראות Push (v44) ----
self.addEventListener('push',e=>{
  let j={};try{j=e.data?e.data.json():{}}catch(x){}
  const n=j.notification||{},d=j.data||{};
  const title=n.title||d.title||'מעקב חיילים',body=n.body||d.body||'',tag=n.tag||d.tag||'push';
  e.waitUntil(self.registration.showNotification(title,{body,tag,icon:'icon-192.png',badge:'icon-192.png',dir:'rtl',lang:'he',data:{url:d.url||'./'}}));
});
self.addEventListener('notificationclick',e=>{
  e.notification.close();
  e.waitUntil(self.clients.matchAll({type:'window',includeUncontrolled:true}).then(cs=>{
    for(const c of cs){if('focus' in c)return c.focus()}
    return self.clients.openWindow((e.notification.data&&e.notification.data.url)||'./');
  }));
});
