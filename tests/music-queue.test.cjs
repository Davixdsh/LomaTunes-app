const assert = require('node:assert/strict');
const { harness } = require('./regression.cjs');
const song=(id,title='Song')=>({id,uri:`https://youtube.com/watch?v=${id}`,title,artist:'BTS',channel:'BTS - Topic',duration:'03:19'});
const tick=()=>new Promise(r=>setTimeout(r,0));
let count=0;
async function test(name, fn){await fn();count++;console.log(`PASS ${name}`);}
(async()=>{
await test('only evidenced music survives search and cache; videos remain available internally',async()=>{
 const h=harness();h.remote(async()=>({tracks:[song('abcdefghijk'),{...song('bcdefghijkl'),channel:'Creator',categories:['Music']},
 {...song('cdefghijklm'),title:'BTS interview'}, {...song('defghijklmn'),channel:'BTS fans - Topic'},
 {...song('efghijklmno'),channel:'Cooking',title:'Recipe'}, {...song('fghijklmnop'),channel:'BTS',title:'Vlog'}]}));
 const s=h.load('src/services/searchService.js');const a=await s.searchTracks('bts');assert.equal(a.tracks.length,2);assert.equal(a.count,2);
 assert.equal((await s.searchTracks('bts')).tracks.length,2);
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
await test('unconfirmed studio source fails explicitly before audio extraction',async()=>{
 const h=harness({'./audioSourceService':{resolveAudioSource:async()=>({fallback:true,uri:'https://youtube.com/watch?v=original123'})},'./prefetchService':{getPrefetchedStream:()=>null}});
 let calls=0;h.bridge.getAudioStream=async()=>{calls++;throw Error('must not extract original');};
 const r=await h.load('src/services/mediaService.js').playAudio(song('original123'));
 assert.equal(r.code,'STUDIO_NOT_FOUND');assert.equal(calls,0);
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
await test('prefetch never overlaps windows and prepares the next three audio URLs before clips',async()=>{
 let active=0,max=0;const order=[];
 const h=prefetchHarness({'./mediaService':{getStreamUrl:async(uri,type)=>{active++;max=Math.max(max,active);order.push([uri,type]);await tick();active--;return {success:true,url:`https://media.test/${order.length}`,obtainedAt:Date.now()};}}});
 const p=h.load('src/services/prefetchService.js'),queue=[song('original123'),song('abcdefghijk'),song('bcdefghijkl'),song('cdefghijklm')];
 p.schedulePrefetch({queue});p.schedulePrefetch({queue});
 for(let i=0;i<35;i++)await tick();
 assert.equal(max,1);assert.equal(order.length,8);assert.ok(order.slice(0,4).every(x=>x[1]==='audio'));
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
console.log(`${count} music/queue regression groups passed`);
})().catch(e=>{console.error(e);process.exitCode=1;});
