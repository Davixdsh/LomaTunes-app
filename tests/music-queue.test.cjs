const assert = require('node:assert/strict');
const { harness } = require('./regression.cjs');
const song=(id,title='Song')=>({id,uri:`https://youtube.com/watch?v=${id}`,title,artist:'BTS',channel:'BTS - Topic',duration:'03:19'});
const tick=()=>new Promise(r=>setTimeout(r,0));
let count=0;
async function test(name, fn){await fn();count++;console.log(`PASS ${name}`);}
(async()=>{
await test('search prioritizes music without discarding unknown or ordinary videos',async()=>{
 const h=harness();h.remote(async()=>({tracks:[song('abcdefghijk'),{...song('bcdefghijkl'),channel:'Creator',categories:['Music']},
 {...song('cdefghijklm'),title:'BTS interview'}, {...song('defghijklmn'),channel:'BTS fans - Topic'},
 {...song('efghijklmno'),channel:'Cooking',title:'Recipe'}, {...song('fghijklmnop'),channel:'BTS',title:'Vlog'}]}));
 const s=h.load('src/services/searchService.js');const a=await s.searchTracks('bts');assert.equal(a.tracks.length,6);assert.equal(a.count,6);assert.equal(a.tracks[0].id,'abcdefghijk');assert.equal(a.tracks[1].id,'bcdefghijkl');assert.equal(a.tracks[5].title,'BTS interview');
 assert.equal((await s.searchTracks('bts')).tracks.length,6);
 assert.equal((await s.searchTracks('bts',{musicOnly:false})).tracks.length,6);
});
await test('simultaneous identical remote queries share one network request',async()=>{
 const h=harness();let calls=0,resolve;h.remote(()=>{calls++;return new Promise(r=>resolve=r);});
 const s=h.load('src/services/searchService.js');const a=s.searchTracks('same'),b=s.searchTracks('same');
 await tick();assert.equal(calls,1);resolve({tracks:[song('abcdefghijk')]});assert.equal((await a).tracks.length,1);assert.equal((await b).tracks.length,1);
 assert.equal((await s.searchTracks('same')).fromCache,true);
});
await test('official music video cannot replace studio audio; Topic is selected instead',async()=>{
 const h=harness();let calls=0;h.remote(async()=>({tracks:++calls===1 ? [{...song('bcdefghijkl'),channel:'BTS Official',title:'Song (Official Music Video)'}] : [song('abcdefghijk')]}));
 const r=await h.load('src/services/audioSourceService.js').resolveAudioSource({...song('original123'),channel:'BTS Official'});
 assert.equal(r.kind,'topic');assert.equal(r.videoId,'abcdefghijk');assert.equal(calls,2);
});
await test('an audio fallback without playback permission fails before extraction',async()=>{
 const h=harness({'./audioSourceService':{resolveAudioSource:async()=>({fallback:true,uri:'https://youtube.com/watch?v=original123'})},'./prefetchService':{getPrefetchedStream:()=>null}});
 let calls=0;h.bridge.getAudioStream=async()=>{calls++;throw Error('must not extract original');};
 const r=await h.load('src/services/mediaService.js').playAudio(song('original123'));
 assert.equal(r.code,'STUDIO_REJECTED');assert.equal(calls,0);
});
await test('verified official audio reuses the original without another search',async()=>{
 const h=harness();h.remote(async()=>{throw Error('unnecessary search');});
 const r=await h.load('src/services/audioSourceService.js').resolveAudioSource({...song('abcdefghijk'),channel:'BTS Official',title:'Song (Official Audio)'});
 assert.equal(r.verifiedOrigin,true);assert.equal(r.fallback,false);
});
await test('three related Topic songs arrive after one search without seed/duplicate/nonmusic',async()=>{
 const h=harness({'./musicService':{getMostPlayed:async()=>({tracks:[]}),getHistory:async()=>({history:[]})}});let calls=0;
 h.remote(async()=>{calls++;return {tracks:[song('original123','Seed'),song('abcdefghijk','First'),song('bcdefghijkl','Second'),song('cdefghijklm','Third'),song('abcdefghijk','First'),{...song('efghijklmno'),title:'Podcast'}]};});
 const q=h.load('src/services/recommendationService.js');assert.equal(q.pickArtistQueryName({...song('original123'),artist:'BTS – Topic'}),'bts');
 const r=await q.buildAutomaticQueue(song('original123','Seed'));assert.equal(r.tracks.length,3);assert.equal(calls,1);
 assert.equal(q.appendUniqueToQueue(r.tracks,r.tracks).length,3);
});
function prefetchHarness(overrides={}){
 return harness({'./lyricsService':{prefetchLyricsForTrack:async()=>{}},'./trackIdentificationService':{identify:async()=>({})},
 './audioSourceService':{resolveAudioSource:async t=>({uri:t.uri,kind:'topic',fallback:false}),resolveVideoSource:async t=>({uri:t.uri,kind:'official',fallback:false})},...overrides});
}
await test('prefetch resolves serial native URLs in current pair then next three pairs',async()=>{
 let active=0,max=0;const order=[];
 const h=prefetchHarness({'./mediaService':{getStreamUrl:async(uri,type)=>{active++;max=Math.max(max,active);order.push([uri,type]);await tick();active--;return {success:true,url:`https://media.test/${order.length}`,obtainedAt:Date.now()};}}});
 const p=h.load('src/services/prefetchService.js'),queue=[song('original123'),song('abcdefghijk'),song('bcdefghijkl'),song('cdefghijklm')];
 p.schedulePrefetch({queue});p.schedulePrefetch({queue});
 for(let i=0;i<35;i++)await tick();
 assert.equal(max,1);assert.equal(order.length,8);assert.equal(order.map(x=>x[1]).join(','),'audio,video,audio,video,audio,video,audio,video');
 for(const t of queue.slice(1))assert.ok(p.getPrefetchedStream(t,'audio')?.url);
 p.cancelPrefetch();
});
await test('cancelled prefetch cannot start native extraction after late remote identification',async()=>{
 let resolve,calls=0;
 const h=prefetchHarness({'./audioSourceService':{resolveAudioSource:()=>new Promise(r=>resolve=r)},'./mediaService':{getStreamUrl:async()=>{calls++;return {success:true,url:'https://media.test/a'};}}});
 const p=h.load('src/services/prefetchService.js');p.schedulePrefetch({queue:[song('original123')]});await tick();p.cancelPrefetch();
 resolve({uri:'https://youtube.com/watch?v=original123',fallback:false});await tick();await tick();assert.equal(calls,0);
});
await test('studio failure is not negatively cached after a transient search error',async()=>{
 const h=harness();let available=false;
 h.remote(async()=>available?{tracks:[song('abcdefghijk')]}:{success:false,error:'temporary'});
 const a=h.load('src/services/audioSourceService.js');const seed={...song('original123'),channel:'BTS Official'};
 assert.equal((await a.resolveAudioSource(seed)).fallback,true);available=true;
 assert.equal((await a.resolveAudioSource(seed)).kind,'topic');
});
await test('an older pending search cannot overwrite an explicit refresh cache',async()=>{
 const h=harness();const requests=[];h.remote(()=>new Promise(r=>requests.push(r)));
 const s=h.load('src/services/searchService.js');const a=s.searchTracks('race');await tick();
 const b=s.searchTracks('race',{useCache:false});await tick();const joined=s.searchTracks('race');await tick();
 requests[1]({tracks:[song('bcdefghijkl','Fresh')]});await b;
 requests[0]({tracks:[song('abcdefghijk','Old')]});await a;await joined;
 assert.equal((await s.searchTracks('race')).tracks[0].title,'Fresh');
});
await test('one failed prefetch does not prevent the following two audio songs',async()=>{
 const order=[];
 const h=prefetchHarness({'./mediaService':{getStreamUrl:async(uri,type)=>{order.push([uri,type]);return uri.includes('abcdefghijk')?{success:false,code:'NETWORK_ERROR'}:{success:true,url:'https://media.test/ready',obtainedAt:Date.now()};}}});
 const p=h.load('src/services/prefetchService.js');const q=[song('original123'),song('abcdefghijk'),song('bcdefghijkl'),song('cdefghijklm')];
 p.schedulePrefetch({queue:q});for(let i=0;i<20;i++)await tick();
 assert.ok(p.getPrefetchedStream(q[2],'audio'));assert.ok(p.getPrefetchedStream(q[3],'audio'));p.cancelPrefetch();
});
await test('a cold search with no music metadata still appears and stays unverified in cache',async()=>{
 const h=harness();h.remote(async()=>({tracks:[{id:'abcdefghijk',title:'Song',artist:'Singer',url:'https://youtube.com/watch?v=abcdefghijk'}]}));
 const s=h.load('src/services/searchService.js');const a=await s.searchTracks('song');
 assert.equal(a.count,1);assert.equal(a.tracks[0].isMusicTrack,false);assert.equal((await s.searchTracks('song')).count,1);
});
await test('music appearing beyond the old slice is promoted before limiting results',async()=>{
 const h=harness();h.remote(async()=>({tracks:[...Array.from({length:20},(_,i)=>({...song('id'+i),channel:'Creator',title:'Interview '+i})),song('abcdefghijk','Real Song')]}));
 const a=await h.load('src/services/searchService.js').searchTracks('singer',{maxResults:5});
 assert.equal(a.tracks[0].title,'Real Song');assert.equal(a.count,5);
});
await test('recommendations allow incomplete metadata while avoiding obvious talk videos',async()=>{
 const h=harness({'./musicService':{getMostPlayed:async()=>({tracks:[]}),getHistory:async()=>({history:[]})}});
 h.remote(async()=>({tracks:[{...song('abcdefghijk','First'),channel:'BTS'},{...song('bcdefghijkl','Second'),channel:'BTS'},{...song('cdefghijklm','Third'),channel:'BTS'},song('defghijklmn','BTS interview')]}));
 const q=await h.load('src/services/recommendationService.js').buildAutomaticQueue(song('original123','Seed'));
 assert.equal(q.tracks.length,3);assert.ok(q.tracks.every(t=>!t.title.includes('interview')));
});
await test('shared expiry and playback header utilities preserve cache/player contracts',async()=>{
 const h=harness();const u=h.load('src/utils/streamMetadata.js');
 for(const name of ['expire','exp','expires','deadline']) assert.equal(u.getUrlExpiryMs('https://media.test/a?'+name+'=1800000000'),1800000000000);
 assert.equal(u.getUrlExpiryMs('https://media.test/a'),null);
 assert.equal(u.getUrlExpiryMs('https://media.test/a?expire=1800000000000'),1800000000000);
 const headers=u.normalizePlayerHeaders({'User-Agent':'managed','accept-encoding':'gzip',Referer:'https://youtube.com',Range:'bytes=0-'});
 assert.equal(headers['User-Agent'],undefined);assert.equal(headers.Range,'bytes=0-');assert.equal(headers.Referer,'https://youtube.com');
});
await test('both current sources start resolving together; native URL extraction stays serial',async()=>{
 let audioResolve,videoResolve;const started=[],native=[];
 const h=prefetchHarness({'./audioSourceService':{
  resolveAudioSource:()=>{started.push('audio');return new Promise(r=>audioResolve=r);},
  resolveVideoSource:()=>{started.push('video');return new Promise(r=>videoResolve=r);}},
  './mediaService':{getStreamUrl:async(uri,type)=>{native.push(type);return {success:true,url:'https://media.test/'+type,obtainedAt:Date.now()};}}});
 const p=h.load('src/services/prefetchService.js');p.schedulePrefetch({queue:[song('original123')]});await tick();
 assert.equal(started.join(','),'audio,video');assert.equal(native.length,0);
 audioResolve({uri:song('original123').uri,kind:'topic',fallback:false});await tick();assert.equal(native.join(','),'audio');
 videoResolve({uri:'https://youtube.com/watch?v=clipclip123',kind:'official',fallback:false});await tick();await tick();
 assert.equal(native.join(','),'audio,video');assert.ok(p.getPrefetchedStream(song('original123'),'video'));
 p.schedulePrefetch({queue:[song('original123')]});await tick();assert.equal(native.length,2);p.cancelPrefetch();
});
await test('exact Topic is preferred over a higher-scoring official audio in the same response',async()=>{
 const h=harness();h.remote(async()=>({tracks:[{...song('bcdefghijkl','Song (Official Audio)'),channel:'BTS Official'},song('abcdefghijk')]}));
 const r=await h.load('src/services/audioSourceService.js').resolveAudioSource({...song('original123'),channel:'Unknown'});
 assert.equal(r.kind,'topic');assert.equal(r.videoId,'abcdefghijk');
});
await test('real song name containing Live is accepted, but its live performance is rejected',async()=>{
 const h=harness();h.remote(async()=>({tracks:[song('abcdefghijk','Live and Let Die')]}));
 const a=h.load('src/services/audioSourceService.js');const r=await a.resolveAudioSource({...song('original123','Live and Let Die'),channel:'Unknown'});assert.equal(r.kind,'topic');
 const second=harness();second.remote(async()=>({tracks:[song('abcdefghijk','Live and Let Die (Live)')]}));
 assert.equal((await second.load('src/services/audioSourceService.js').resolveAudioSource({...song('original123','Live and Let Die'),channel:'Unknown'})).fallback,true);
});
await test('loose title containment is rejected despite a correct Topic channel',async()=>{
 const h=harness();h.remote(async()=>({tracks:[song('abcdefghijk','Song unrelated extra words')]}));
 assert.equal((await h.load('src/services/audioSourceService.js').resolveAudioSource({...song('original123'),channel:'Unknown'})).fallback,true);
});
await test('a long clip introduction does not reject an otherwise exact Topic recording',async()=>{
 const h=harness();h.remote(async()=>({tracks:[song('abcdefghijk','Song')]}));
 assert.equal((await h.load('src/services/audioSourceService.js').resolveAudioSource({...song('original123'),channel:'Unknown',duration:'04:09'})).kind,'topic');
});
await test('changed song identity does not reuse the old source cache',async()=>{
 const h=harness();let calls=0;h.remote(async()=>({tracks:[song(++calls===1?'abcdefghijk':'bcdefghijkl',calls===1?'First':'Second')]}));
 const a=h.load('src/services/audioSourceService.js');
 const first=await a.resolveAudioSource({...song('original123','First'),channel:'Unknown'});
 const second=await a.resolveAudioSource({...song('original123','Second'),channel:'Unknown'});
 assert.equal(first.videoId,'abcdefghijk');assert.equal(second.videoId,'bcdefghijkl');assert.equal(calls,2);
});
console.log(`${count} music/queue regression groups passed`);
})().catch(e=>{console.error(e);process.exitCode=1;});
