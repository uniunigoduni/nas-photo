const CACHE='nas-photo-shell-v59';
const THUMB_CACHE='nas-photo-thumbs-v1';
const THUMB_CACHE_MAX=2000;
const SHELL=['/','/index.html','/theme.css','/base.css','/scrollbars.css','/shell.css','/gallery.css','/dialogs.css','/viewer.css','/upload.css','/m3e.bundle.js','/layout.js','/core.js','/shell.js','/gallery.js','/dialogs.js','/toolbar-popover.js','/viewer.js','/viewer-state.js','/viewer-zoom.js','/viewer-gestures.js','/settings.js','/upload.js','/runtime.js','/manifest.webmanifest','/icon.svg'];
let thumbWritesSinceTrim=0;

function isCacheableResponse(response){
  return Boolean(response && response.ok && response.type==='basic');
}

async function trimThumbCache(cache){
  const keys=await cache.keys();
  const excess=keys.length-THUMB_CACHE_MAX;
  if(excess<=0)return;
  await Promise.all(keys.slice(0,excess).map(key=>cache.delete(key)));
}

self.addEventListener('install',event=>event.waitUntil(caches.open(CACHE).then(cache=>cache.addAll(SHELL))));
self.addEventListener('activate',event=>event.waitUntil(
  caches.keys().then(keys=>Promise.all(keys.filter(key=>key!==CACHE&&key!==THUMB_CACHE).map(key=>caches.delete(key))))
    .then(()=>self.clients.claim())
));
self.addEventListener('message',event=>{
  if(event.data?.type==='CLEAR_THUMBS'){
    event.waitUntil(caches.delete(THUMB_CACHE));
  }
});
self.addEventListener('fetch',event=>{
  if(event.request.method!=='GET')return;
  const url=new URL(event.request.url);
  if(url.origin!==location.origin)return;
  if(url.pathname.startsWith('/api/media/')&&url.pathname.endsWith('/thumbnail')){
    event.respondWith(caches.open(THUMB_CACHE).then(async cache=>{
      const cached=await cache.match(event.request);
      if(cached)return cached;
      const response=await fetch(event.request);
      if(isCacheableResponse(response)){
        const copy=response.clone();
        event.waitUntil(cache.put(event.request,copy).then(()=>{thumbWritesSinceTrim+=1;if(thumbWritesSinceTrim>=50){thumbWritesSinceTrim=0;return trimThumbCache(cache);}}));
      }
      return response;
    }));
    return;
  }
  if(url.pathname.startsWith('/api/'))return;
  if(event.request.mode==='navigate'){
    event.respondWith(caches.open(CACHE).then(async cache=>{
      const cached=await cache.match('/index.html');
      const network=fetch(event.request).then(response=>{
        if(isCacheableResponse(response)){
          cache.put('/index.html',response.clone());
        }
        return response;
      });
      if(cached){
        event.waitUntil(network.catch(()=>{}));
        return cached;
      }
      return network.catch(()=>cache.match('/index.html'));
    }));
    return;
  }
  event.respondWith(caches.open(CACHE).then(async cache=>{
    const cached=await cache.match(event.request);
    const network=fetch(event.request).then(response=>{
      if(isCacheableResponse(response)){
        cache.put(event.request,response.clone());
      }
      return response;
    });
    if(cached){
      event.waitUntil(network.catch(()=>{}));
      return cached;
    }
    return network.catch(()=>cache.match(event.request));
  }));
});
