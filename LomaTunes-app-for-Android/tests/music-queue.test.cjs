const assert = require('node:assert/strict');
const { harness } = require('./regression.cjs');
const song=(id,title='Song')=>({id,uri:`https://youtube.com/watch?v=${id}`,title,resultType:'song',videoType:'MUSIC_VIDEO_TYPE_ATV',artist:'BTS',channel:'BTS - Topic',duration:'03:19'});
const tick=()=>new Promise(r=>setTimeout(r,0));
let count=0;
async function test(name, fn){await fn();count++;console.log(`PASS ${name}`);}
(async()=>{
await test('catalog search keeps distinct recordings and discards videos, duplicates, and invalid IDs', async () => {
 const h = harness();
 h.remote(async()=>({tracks:[song('abcdefghijk'), song('bcdefghijkl'), song('abcdefghijk'),
    {...song('cdefghijklm'), videoType:'MUSIC_VIDEO_TYPE_OMV'},
    {...song('defghijklmn'), resultType:'video'}, song('bad-id')]}));
 const result = await h.load('src/services/searchService.js').searchTracks('Song');
 assert.equal(result.tracks.map(t=>t.videoId).join(','),'abcdefghijk,bcdefghijkl');
});
await test('music search is YouTube Music ATV-only even signed in; clips stay regular YouTube', async () => {
 // Default rule: Músicas = YouTube Music (proven ATV only), signed in
 // or out; Clipes = regular YouTube, behaviour unchanged.
 const h = harness();
 h.bridge.search = async (query, limit, type) => ({ success: true,
   accountSearch: { account: true },
   tracks: type === 'music' ? [
     {...song('abcdefghijk','MANIAC'), artist:'M\u00fasica \u2022 Stray Kids',
      artists:[{name:'M\u00fasica \u2022 Stray Kids'}]},
     {...song('bcdefghijkl','Generic humour video'), videoType:undefined, musicVideoType:undefined},
     {...song('cdefghijklm','Clip'), videoType:'MUSIC_VIDEO_TYPE_OMV'},
     {...song('defghijklmn','Upload'), musicVideoType:'MUSIC_VIDEO_TYPE_UGC'},
     {...song('efghijklmno','Official source'), musicVideoType:'MUSIC_VIDEO_TYPE_OFFICIAL_SOURCE_MUSIC'},
   ] : [
     {id:'abcdefghijk',uri:'https://youtube.com/watch?v=abcdefghijk',title:'Regular video',artist:'Channel',duration:199},
     {id:'bcdefghijkl',uri:'https://youtube.com/watch?v=bcdefghijkl',title:'Another video',artist:'Other',duration:180},
   ]});
 const service = h.load('src/services/searchService.js');
 const music = await service.searchTracks('maniac');
 assert.equal(music.source, 'youtube-music');
 assert.equal(music.tracks.length, 1);
 assert.equal(music.tracks[0].artist, 'Stray Kids');
 assert.equal(music.tracks[0].musicVideoType, 'MUSIC_VIDEO_TYPE_ATV');
 assert.equal(music.tracks[0].videoType, 'MUSIC_VIDEO_TYPE_ATV');
 // Versioned cache key: pre-fix account/TV entries are never read.
 const keys = service.getCacheStats().keys;
 assert.ok(keys.length > 0 && keys.every(k => k.startsWith(`search:${service.SEARCH_CACHE_VERSION}:`)), keys.join(','));
 assert.ok(!keys.some(k => /^search:(local|remote):/.test(k)));
 assert.equal((await service.searchTracks('maniac')).fromCache, true);
 const clips = await service.searchTracks('maniac', {type:'video', forceLocal:true});
 assert.equal(clips.source, 'youtube-account');
 assert.equal(clips.tracks.length, 2);
});
await test('personalized music search cache is isolated by profile and auth scope', async () => {
  let status = { web: { signedIn: true, state: 'connected' } };
  let accountListener = null;
  const h = harness({ './youtubeAccountService': {
    onYouTubeAccountChange: (cb) => { accountListener = cb; return () => {}; },
    getYouTubeAccountStatus: async () => status,
  } });
  const calls = [];
  let bridgeMode = 'account';
  h.bridge.search = async (query, limit, type, personalized) => {
    calls.push({ query, type, personalized });
    const source = !personalized ? 'youtube-music'
      : bridgeMode === 'account' ? 'youtube-music-account'
      : bridgeMode === 'fallback' ? 'youtube-music-anonymous-fallback'
      : 'youtube-music';
    return { success: true,
      accountSearch: { account: source === 'youtube-music-account',
        degraded: source.endsWith('fallback'), source,
        client: 'WEB_REMIX',
        authProof: source === 'youtube-music-account' ? 'sapisid' : '',
        accountState: source.endsWith('fallback') ? 'expired' : 'ok' },
      tracks: [{ ...song('abcdefghijk', `${query} ${source}`) }] };
  };
  const service = h.load('src/services/searchService.js');
  const profiles = h.load('src/services/profileService.js');

  // Connected: account ranking, cached under web-account scope.
  const account = await service.searchTracks('maniac', { personalized: true });
  assert.equal(account.source, 'youtube-music-account');
  assert.deepEqual(calls, [{ query: 'maniac', type: 'music', personalized: true }]);
  assert.equal((await service.searchTracks('maniac', { personalized: true })).fromCache, true);
  assert.equal(calls.length, 1);
  assert.ok(service.getCacheStats().keys.some(k => k.includes(':principal:web-account:')));

  // Signed out: the account entry is never served; anonymous runs
  // and caches separately.
  status = { web: { signedIn: false, state: 'disconnected' } };
  bridgeMode = 'anonymous';
  const anon = await service.searchTracks('maniac', { personalized: true });
  assert.equal(anon.source, 'youtube-music');
  assert.equal(calls.length, 2);
  assert.equal((await service.searchTracks('maniac', { personalized: true })).fromCache, true);
  assert.equal(calls.length, 2);
  assert.ok(service.getCacheStats().keys.some(k => k.includes(':principal:anonymous:')));

  // Internal (non-personalized) search never opts in.
  const internal = await service.searchTracks('internal query');
  assert.equal(internal.source, 'youtube-music');
  assert.equal(calls[calls.length - 1].personalized, false);

  // Connect/disconnect notification invalidates everything.
  accountListener({ signedIn: false });
  assert.equal(service.getCacheStats().size, 0);

  // Expired session: labelled fallback, never cached as account --
  // the next search retries the account instead of serving it.
  status = { web: { signedIn: false, state: 'expired' } };
  bridgeMode = 'fallback';
  const fallback = await service.searchTracks('topline', { personalized: true });
  assert.equal(fallback.source, 'youtube-music-anonymous-fallback');
  assert.equal(fallback.accountSearch.accountState, 'expired');
  const before = calls.length;
  assert.equal((await service.searchTracks('topline', { personalized: true })).source,
    'youtube-music-anonymous-fallback');
  assert.equal(calls.length, before + 1);
  assert.ok(!service.getCacheStats().keys.some(k => k.includes('web-account')));

  // Profile switch invalidates and re-keys: no leak across profiles.
  await profiles.createProfile('Outra pessoa');
  assert.equal(service.getCacheStats().size, 0);
  status = { web: { signedIn: false, state: 'disconnected' } };
  bridgeMode = 'anonymous';
  const other = await service.searchTracks('maniac', { personalized: true });
  assert.equal(other.source, 'youtube-music');
  assert.ok(service.getCacheStats().keys.every(k => !k.includes(':principal:')));
  await profiles.setActiveProfile('principal');
  assert.equal(service.getCacheStats().size, 0);
});
await test('simultaneous identical catalog queries share one request',async()=>{
 const h=harness();let calls=0,resolve;h.remote(()=>{calls++;return new Promise(r=>resolve=r);});
 const s=h.load('src/services/searchService.js');const a=s.searchTracks('same'),b=s.searchTracks('same');
 await tick();assert.equal(calls,1);resolve({tracks:[song('abcdefghijk')]});assert.equal((await a).tracks.length,1);assert.equal((await b).tracks.length,1);
});
await test('a selected track without a URL or video ID fails before extraction',async()=>{
 const h=harness();let calls=0;h.bridge.getAudioStream=async()=>{calls++;};
 const result=await h.load('src/services/mediaService.js').playAudio({title:'Song',artist:'BTS'});
 assert.equal(result.code,'INVALID_URL');assert.equal(calls,0);
});
await test('three related catalog songs arrive after one search without seed/duplicate/nonmusic',async()=>{
 const h=harness({'./musicService':{getMostPlayed:async()=>({tracks:[]}),getHistory:async()=>({history:[]})}});let calls=0;
 h.remote(async()=>{calls++;return {tracks:[song('original123','Seed'),song('abcdefghijk','First'),song('bcdefghijkl','Second'),song('cdefghijklm','Third'),song('abcdefghijk','First'),{...song('efghijklmno'),resultType:'podcast',title:'Podcast'}]};});
 const q=h.load('src/services/recommendationService.js');assert.equal(q.pickArtistQueryName({...song('original123'),artist:'BTS – Topic'}),'bts');
 const r=await q.buildAutomaticQueue(song('original123','Seed'),{localQueueEnabled:true}); // local algorithm preserved behind flagassert.equal(r.tracks.length,3);assert.equal(calls,1);
 assert.equal(q.appendUniqueToQueue(r.tracks,r.tracks).length,3);
});
function prefetchHarness(overrides={}){
 return harness({'./lyricsService':{prefetchLyricsForTrack:async()=>{}},'./trackIdentificationService':{identify:async()=>({})},
 './audioSourceService':{resolveAudioSource:async t=>({uri:t.uri,kind:'topic',fallback:false}),resolveVideoSource:async t=>({uri:t.uri,kind:'official',fallback:false})},...overrides});
}
await test('prefetch resolves audio and clip URLs for exactly the next three tracks, sequentially',async()=>{
 let active=0,max=0;const order=[];
 const h=prefetchHarness({'./mediaService':{getStreamUrl:async(uri,type)=>{active++;max=Math.max(max,active);order.push([uri,type]);await tick();active--;return {success:true,url:`https://media.test/${order.length}`,obtainedAt:Date.now()};}}});
 const p=h.load('src/services/prefetchService.js'),queue=[song('original123'),song('abcdefghijk'),song('bcdefghijkl'),song('cdefghijklm'),song('defghijklmn')];
 p.schedulePrefetch({queue});p.schedulePrefetch({queue});
 for(let i=0;i<60;i++)await tick();
 // One native extraction at a time (performance), audio then clip per
 // track, exactly the next three — never current, never the fourth.
 assert.equal(max,1);
 assert.deepEqual(order,queue.slice(1,4).flatMap(t=>[[t.uri,'audio'],[t.uri,'video']]));
 for(const t of queue.slice(1,4)){
  assert.ok(p.getPrefetchedStream(t,'audio')?.url);
  assert.ok(p.getPrefetchedStream(t,'video')?.url);
  assert.ok(p.getPrefetchedStream(t,'video')?.resolvedSource?.uri);
 }
 assert.equal(p.getPrefetchedStream(queue[0]),null);
 assert.equal(p.getPrefetchedStream(queue[0],'video'),null);
 assert.equal(p.getPrefetchedStream(queue[4]),null);
 assert.equal(p.getPrefetchedStream(queue[4],'video'),null);
 p.cancelPrefetch();
});
await test('queue changes replace stale tasks and reuse the audio URL already being prepared',async()=>{
 const order=[];let finish;
 const h=prefetchHarness({'./mediaService':{getStreamUrl:async uri=>{
  order.push(uri);
  if(order.length===1)await new Promise(resolve=>{finish=resolve;});
  return {success:true,url:'https://media.test/ready'};
 }}});
 const p=h.load('src/services/prefetchService.js');
 const q=['original123','abcdefghijk','bcdefghijkl','cdefghijklm','defghijklmn','efghijklmno'].map(id=>song(id));
 p.schedulePrefetch({queue:q});await tick();
 p.schedulePrefetch({queue:[q[0],q[1],q[4],q[5]]});
 finish();for(let i=0;i<25;i++)await tick();
 assert.deepEqual(order,[q[1].uri,q[1].uri,q[4].uri,q[4].uri,q[5].uri,q[5].uri]);
 p.cancelPrefetch();
});
await test('cancelled prefetch cannot start native extraction after late remote identification',async()=>{
 let resolve,calls=0;
 const h=prefetchHarness({'./audioSourceService':{resolveAudioSource:()=>new Promise(r=>resolve=r)},'./mediaService':{getStreamUrl:async()=>{calls++;return {success:true,url:'https://media.test/a'};}}});
 const p=h.load('src/services/prefetchService.js');p.schedulePrefetch({queue:[song('original123'),song('abcdefghijk')]});await tick();p.cancelPrefetch();
 resolve({uri:'https://youtube.com/watch?v=original123',fallback:false});await tick();await tick();assert.equal(calls,0);
});
await test('a transient catalog error is not cached', async()=>{
 const h=harness();let available=false;
 h.remote(async()=>available?{tracks:[song('abcdefghijk')]}:{success:false,error:'temporary'});
 const service=h.load('src/services/searchService.js');
 assert.equal((await service.searchTracks('Song')).success,false);
 available=true;
 assert.equal((await service.searchTracks('Song')).tracks[0].videoId,'abcdefghijk');
});
await test('an older pending search cannot overwrite an explicit refresh cache',async()=>{
 const h=harness();const requests=[];h.remote(()=>new Promise(r=>requests.push(r)));
 const s=h.load('src/services/searchService.js');const a=s.searchTracks('race');await tick();
 const b=s.searchTracks('race',{useCache:false});await tick();const joined=s.searchTracks('race');await tick();
 requests[1]({tracks:[song('bcdefghijkl','Fresh')]});await b;
 requests[0]({tracks:[song('abcdefghijk','Old')]});await a;await joined;
 assert.equal((await s.searchTracks('race')).tracks[0].title,'Fresh');
});
await test('one failed prefetch does not prevent the following two songs',async()=>{
 const order=[];
 const h=prefetchHarness({'./mediaService':{getStreamUrl:async(uri,type)=>{order.push([uri,type]);return uri.includes('abcdefghijk')?{success:false,code:'NETWORK_ERROR'}:{success:true,url:'https://media.test/ready',obtainedAt:Date.now()};}}});
 const p=h.load('src/services/prefetchService.js');const q=[song('original123'),song('abcdefghijk'),song('bcdefghijkl'),song('cdefghijklm')];
 p.schedulePrefetch({queue:q});for(let i=0;i<40;i++)await tick();
 assert.ok(p.getPrefetchedStream(q[2],'audio'));assert.ok(p.getPrefetchedStream(q[3],'audio'));
 assert.ok(p.getPrefetchedStream(q[2],'video'));assert.ok(p.getPrefetchedStream(q[3],'video'));p.cancelPrefetch();
});
await test('recommendations use catalog songs and exclude unrelated talk videos',async()=>{
 const h=harness({'./musicService':{getMostPlayed:async()=>({tracks:[]}),getHistory:async()=>({history:[]})}});
 h.remote(async()=>({tracks:[song('abcdefghijk','First'),song('bcdefghijkl','Second'),song('cdefghijklm','Third'),{...song('defghijklmn','BTS interview'),resultType:'video'}]}));
 const q=await h.load('src/services/recommendationService.js').buildAutomaticQueue(song('original123','Seed'),{localQueueEnabled:true});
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
await test('a track without an official clip is settled unavailable, not retried, and does not block others',async()=>{
 let videoSearches=0;const native=[];
 const h=prefetchHarness({'./audioSourceService':{
  resolveAudioSource:async track=>({uri:track.uri,fallback:false}),
  resolveVideoSource:async track=>{videoSearches++;return track.uri.includes('abcdefghijk')
   ?{uri:null,fallback:true,fallbackReason:'no-official-video'}
   :{uri:track.uri,kind:'official',fallback:false};}},
  './mediaService':{getStreamUrl:async(uri,type)=>{native.push(type);return {success:true,url:'https://media.test/'+type,obtainedAt:Date.now()};}}});
 const p=h.load('src/services/prefetchService.js');
 const q=[song('original123'),song('abcdefghijk'),song('bcdefghijkl')];
 p.schedulePrefetch({queue:q,mediaType:'video'});
 for(let i=0;i<30;i++)await tick();
 assert.equal(p.getPrefetchState(q[1],'video')?.status,'unavailable');
 assert.equal(p.getPrefetchedStream(q[1],'video'),null);
 assert.ok(p.getPrefetchedStream(q[2],'video')?.url);
 assert.ok(p.getPrefetchedStream(q[1],'audio')?.url);
 const searchesAfterWindow=videoSearches;
 p.schedulePrefetch({queue:q,mediaType:'video'});
 for(let i=0;i<15;i++)await tick();
 assert.equal(videoSearches,searchesAfterWindow);
 p.cancelPrefetch();
});
await test('playing the next track joins its pending prefetch without running yt-dlp twice',async()=>{
 const h=harness();let calls=0,finish;
 h.bridge.getAudioStream=async()=>{
  calls++;
  return new Promise(resolve=>{finish=resolve;});
 };
 const media=h.load('src/services/mediaService.js');
 const track=song('abcdefghijk');
 const preparing=media.getStreamUrl(track.uri,'audio');
 const playing=media.playAudio(track);
 await tick();
 assert.equal(calls,1);
 finish({success:true,url:'https://media.test/ready',ext:'m4a',video_id:'abcdefghijk'});
 assert.ok((await preparing).success);
 const result=await playing;
 assert.equal(result.success,true);
 assert.equal(result.sound.source.uri,'https://media.test/ready');
});

await test('audio/video flip keeps the same queue and recommendations',async()=>{
 const fs=require('node:fs');const path=require('node:path');
 const src=fs.readFileSync(path.join(__dirname,'..','src/screens/player/usePlayerPlayback.js'),'utf8');
 const start=src.indexOf('const handleMediaTypeChange');
 const end=src.indexOf('const playQueueTrack',start);
 const flip=src.slice(start,end);
 assert.ok(start>=0&&end>start);
 assert.doesNotMatch(flip,/rebuildQueueAround|setQueue\(|setQueueIndex\(|buildAutomaticQueue/);
 assert.match(flip,/scheduleQueuePrefetch\(\)/);
});
await test('queue proof fields stay visible in diagnostics log',async()=>{
 const h=harness();
 const diag=h.load('src/services/diagnosticsService.js');
 diag.logInfo('queue','Next queue ready',{attempts:[{
  source:'web-account',authProof:'sapisid',paramsKind:'familiar-watch',
  seedSelected:true,atvCount:49,panelSourceFirst:'queue-tab',
  familiarPresent:true,familiarSelected:true,
  selectedChipKind:'familiar',proofState:'proven',
  chipParamsPresent:true,chipParamsLen:17,headerKind:'familiar',
  overlapAllFamiliar:3,wrapperCount:22,continuationGate:'ok',
  pagesDetail:['p1:queue-tab,items=25,recv=25,atv=25,omv=0,unk=0,wrap=22,cp=22,cont=radio,gate=-',
               'p2:continuation,items=25,recv=25,atv=25,omv=0,unk=0,wrap=0,cp=0,cont=-,gate=ok'],
  accountState:'connected',feedbackTokenCount:12,
  cookie:'SECRETVALUE',params:'SECRETVALUE'}]});
 const line=diag.getLogsText();
 assert.match(line,/authProof":"sapisid/);
 assert.match(line,/familiarSelected":true/);
 assert.match(line,/selectedChipKind":"familiar/);
 assert.match(line,/accountState":"connected/);
 assert.match(line,/chipParamsLen":17/);
 assert.match(line,/headerKind":"familiar/);
 assert.match(line,/overlapAllFamiliar":3/);
 assert.match(line,/wrapperCount":22/);
 assert.match(line,/continuationGate":"ok/);
 assert.match(line,/p2:continuation/);
 assert.doesNotMatch(line,/SECRETVALUE/);
 // Bridges + recommendationService pass the new proof fields
 // through their allowlists (never by spread).
 const fs=require('node:fs');const path=require('node:path');
 for (const rel of ['src/native/YtDlpBridge.js',
   '../../LomaTunes-app-for-Windows/src/adapters/YtDlpBridge.windows.js']) {
   const bridge=fs.readFileSync(path.join(__dirname,'..',rel),'utf8');
   for (const field of ['chipParamsPresent','chipParamsLen','headerKind',
     'overlapAllFamiliar','wrapperCount','pagesDetail','continuationGate']) {
     assert.match(bridge,new RegExp(field),rel+' '+field);
   }
 }
 const rec=fs.readFileSync(path.join(__dirname,'..',
   'src/services/recommendationService.js'),'utf8');
 for (const field of ['chipParamsPresent','headerKind','overlapAllFamiliar',
   'wrapperCount','pagesDetail','continuationGate']) {
   assert.match(rec,new RegExp(field+': a\\.'+field),field);
 }
});

console.log(`${count} music/queue regression groups passed`);
})().catch(e=>{console.error(e);process.exitCode=1;});
