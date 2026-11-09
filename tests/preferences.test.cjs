const assert = require('node:assert/strict');
const { harness } = require('./regression.cjs');
const song=(id='original123',title='Dynamite')=>({id,uri:`https://youtube.com/watch?v=${id}`,title,artist:'BTS',channel:'BTS - Topic',duration:'03:19'});
const studio={...song('abcdefghijk'),videoId:'abcdefghijk',kind:'topic',fallback:false};
const clip={...song('bcdefghijkl'),videoId:'bcdefghijkl',kind:'official',title:'Dynamite (Official MV)',channel:'BTS Official',fallback:false};
const tick=()=>new Promise(r=>setTimeout(r,0));
let count=0;
async function test(name,fn){await fn();count++;console.log(`PASS ${name}`);}
function environment(){
 const database=new Map();let online=true;const auth={currentUser:{uid:'user-A'}};const reads=[],writes=[];
 const pathOf=(...parts)=>parts.slice(1).join('/');
 const snapshot=key=>({exists:()=>database.has(key),data:()=>JSON.parse(JSON.stringify(database.get(key)||{}))});
 const firestore={
  doc:pathOf,collection:pathOf,
  getDoc:async key=>{reads.push(key);if(!online)throw Object.assign(Error('offline'),{code:'unavailable'});return snapshot(key);},
  getDocs:async prefix=>{if(!online)throw Error('offline');return {forEach:fn=>{for(const key of database.keys())if(key.startsWith(prefix+'/'))fn({id:key.slice(prefix.length+1),data:()=>database.get(key)});}};},
  runTransaction:async(_db,run)=>{if(!online)throw Object.assign(Error('offline'),{code:'unavailable'});const pending=[];
   const result=await run({get:async key=>snapshot(key),set:(key,value)=>pending.push([key,value])});
   for(const [key,value] of pending){database.set(key,JSON.parse(JSON.stringify(value)));writes.push(key);}return result;
  },
 };
 const h=harness({'firebase/firestore':firestore,'../config/firebase':{getDb:()=>({}),getFirebaseAuth:()=>auth,ensurePreferencesSession:async()=>{
  if(!auth.currentUser){if(!online)throw Error('offline');auth.currentUser={uid:'anonymous-device',isAnonymous:true};}return auth.currentUser;
 }},
  './musicService':{getMostPlayed:async()=>({tracks:[]}),getHistory:async()=>({history:[]})}});
 const prefs=h.load('src/services/musicPreferencesService.js');h.mocks['./musicPreferencesService']=prefs;
 return {h,prefs,auth,database,reads,writes,offline:()=>online=false,online:()=>online=true};
}
module.exports={environment,song,studio,clip};
if(require.main===module)(async()=>{
await test('approval saves canonical video link in the shared Firebase catalog',async()=>{
 const e=environment();const result=await e.prefs.approveStudioVersion(song(),{...studio,uri:'https://media.test/file?token=private'});
 assert.equal(result.cloud,'synced');assert.equal(result.approved.uri,'https://www.youtube.com/watch?v=abcdefghijk');
 assert.ok(e.writes[0].startsWith('MusicKnowledge/'));
 assert.ok(!JSON.stringify([...e.database.values()]).includes('private'));
 let calls=0;e.h.remote(async()=>{calls++;throw Error('No search should be needed');});
 const chosen=await e.h.load('src/services/audioSourceService.js').resolveAudioSource(song());
 assert.equal(chosen.userApproved,true);assert.equal(chosen.videoId,'abcdefghijk');assert.equal(calls,0);
});
await test('rejecting a recording excludes only Studio audio, not the same official clip',async()=>{
 const e=environment();await e.prefs.rejectStudioVersion(song(),{...clip});
 e.h.remote(async()=>({tracks:[clip,studio]}));
 const sources=e.h.load('src/services/audioSourceService.js');
 assert.equal((await sources.resolveAudioSource({...song(),channel:'Unknown'})).videoId,'abcdefghijk');
 assert.equal((await sources.resolveVideoSource({...song(),channel:'Unknown'})).videoId,'bcdefghijkl');
 const rejected=await e.prefs.getSongPreferences(song());assert.ok(rejected.rejectedAudioIds.includes('bcdefghijkl'));
 await e.prefs.allowStudioVersion(song(),'bcdefghijkl');assert.equal((await e.prefs.getSongPreferences(song())).rejectedAudioIds.length,0);
});
await test('rejecting an approved source clears approval and cannot survive via source cache',async()=>{
 const e=environment();await e.prefs.approveStudioVersion(song(),studio);
 const sources=e.h.load('src/services/audioSourceService.js');assert.equal((await sources.resolveAudioSource(song())).videoId,'abcdefghijk');
 await e.prefs.rejectStudioVersion(song(),studio);
 e.h.remote(async()=>({tracks:[studio,{...studio,id:'cdefghijklm',videoId:'cdefghijklm',uri:'https://youtube.com/watch?v=cdefghijklm'}]}));
 assert.equal((await sources.resolveAudioSource({...song(),channel:'Unknown'})).videoId,'cdefghijklm');
});
await test('visitor decisions synchronize anonymously and can be read from another account',async()=>{
 const e=environment();e.auth.currentUser=null;
 const guest=await e.prefs.approveStudioVersion(song(),studio);assert.equal(guest.cloud,'synced');assert.equal(e.auth.currentUser.isAnonymous,true);assert.ok(e.writes[0].startsWith('MusicKnowledge/'));
 e.auth.currentUser={uid:'user-B'};assert.equal((await e.prefs.getSongPreferences(song())).approved.videoId,'abcdefghijk');
 e.auth.currentUser=null;assert.equal((await e.prefs.getSongPreferences(song())).approved.videoId,'abcdefghijk');
});
await test('offline decisions are applied locally and retried into a Firebase transaction',async()=>{
 const e=environment();e.offline();const local=await e.prefs.rejectStudioVersion(song(),studio);
 assert.equal(local.cloud,'pending');assert.ok(local.rejectedAudioIds.includes('abcdefghijk'));assert.equal(e.writes.length,0);
 e.online();const result=await e.prefs.retryMusicPreferenceSync(song());assert.equal(result.cloud,'synced');assert.equal(result.pending,0);
 assert.ok([...e.database.values()].some(value=>value.rejectedAudioIds?.includes('abcdefghijk')));
});
await test('concurrent approve/reject operations keep the final decision and pending state consistent',async()=>{
 const e=environment();await Promise.all([e.prefs.approveStudioVersion(song(),studio),e.prefs.rejectStudioVersion(song(),studio)]);
 for(let i=0;i<10;i++)await tick();const data=await e.prefs.getSongPreferences(song(),{cloud:false});
 assert.equal(data.pending,0);assert.equal(data.approved,null);assert.ok(data.rejectedAudioIds.includes('abcdefghijk'));
});
await test('local preferences survive restart and a storage error rolls back the new decision',async()=>{
 const original=environment();original.offline();await original.prefs.approveStudioVersion(song(),studio);
 const restarted=environment();for(const [key,value] of original.h.stored)restarted.h.stored.set(key,value);
 const restored=await restarted.prefs.getSongPreferences(song(),{cloud:false});assert.equal(restored.approved.videoId,studio.videoId);assert.equal(restored.pending,1);
 const storage=restarted.h.mocks['@react-native-async-storage/async-storage'];storage.setItem=async()=>{throw Error('Storage full');};
 await assert.rejects(()=>restarted.prefs.rejectStudioVersion(song(),studio),/Storage full/);
 const unchanged=await restarted.prefs.getSongPreferences(song(),{cloud:false});assert.equal(unchanged.approved.videoId,studio.videoId);assert.equal(unchanged.rejectedAudioIds.length,0);
 assert.equal(restarted.writes.length,0);
});
await test('liked songs rank first, blocked songs leave recommendations but manual search stays available',async()=>{
 const e=environment(),a=song('abcdefghijk','A'),b=song('bcdefghijkl','B'),c=song('cdefghijklm','C');
 await e.prefs.setSongFeedback(a,'blocked');await e.prefs.setSongFeedback(c,'liked');
 const result=await e.prefs.personalizeQueue([a,b,c]);assert.equal(result.map(t=>t.title).join(','),'C,B');
 e.h.remote(async()=>({tracks:[a,b,c]}));assert.equal((await e.h.load('src/services/searchService.js').searchTracks('BTS')).count,3);
 await e.prefs.setSongFeedback(a,'neutral');assert.equal((await e.prefs.personalizeQueue([a,b,c])).length,3);
});
await test('manual alignment is pair-specific, bidirectional, bounded and optional',async()=>{
 const e=environment();await e.prefs.setPairOffset(song(),studio,clip,5000);
 const policy=await e.prefs.getSongPreferences(song());const key=e.prefs.sourcePairKey(studio,clip);assert.equal(policy.offsets[key],5000);
 const map=e.h.load('src/utils/playbackAlignment.js').alignedPlaybackPosition;
 assert.equal(map(30000,'audio','video',5000),33000);assert.equal(map(33000,'video','audio',5000),26000);
 assert.equal(map(1000,'video','audio',5000),0);assert.equal(map(30000,'audio','video'),28000);
 await e.prefs.setPairOffset(song(),studio,clip,999999);assert.equal((await e.prefs.getSongPreferences(song())).offsets[key],120000);
 assert.equal(policy.offsets[e.prefs.sourcePairKey(studio,song('cdefghijklm'))],undefined);
});
await test('data saver preserves next audio tracks and does not prepare clips until chosen',async()=>{
 const e=environment();await e.prefs.setDataSaver(true);assert.equal((await e.prefs.getPlayerPreferences()).dataSaver,true);
 const native=[];e.h.mocks['./lyricsService']={prefetchLyricsForTrack:async()=>{}};e.h.mocks['./trackIdentificationService']={identify:async()=>({})};
 e.h.mocks['./audioSourceService']={resolveAudioSource:async t=>({...t,fallback:false}),resolveVideoSource:async()=>{throw Error('Not in data saver');}};
 e.h.mocks['./mediaService']={getStreamUrl:async(uri,type)=>{native.push(type);return {success:true,url:'https://media.test/a',obtainedAt:Date.now()};}};
 const p=e.h.load('src/services/prefetchService.js');p.setPrefetchDataSaver(true);
 p.schedulePrefetch({queue:[song(),song('abcdefghijk'),song('bcdefghijkl'),song('cdefghijklm')]});
 for(let i=0;i<20;i++)await tick();assert.equal(native.join(','),'audio,audio,audio,audio');p.cancelPrefetch();
});
await test('readiness labels distinguish a reusable URL from an unavailable source',async()=>{
 const deps=process.env.LOMA_TEST_DEPS||require('node:path').join(__dirname,'node_modules');const React=require(deps+'/react'),renderer=require(deps+'/react-test-renderer');
 const e=environment();e.h.mocks['../services/prefetchService']={onPrefetchChange:()=>()=>{},getPrefetchedStream:(_t,type)=>type==='audio'?{url:'https://media.test/a'}:null,getPrefetchState:(_t,type)=>type==='video'?{status:'error'}:{latencyMs:15}};
 const C=e.h.load('src/components/PlaybackReadiness.js').default;let tree;
 renderer.act(()=>tree=renderer.create(React.createElement(C,{track:song(),mediaType:'audio',loading:false})));
 const texts=tree.root.findAllByType('Text').map(t=>t.props.children).join(' ');assert.ok(texts.includes('Áudio: URL pronta'));assert.ok(texts.includes('Clipe: indisponível'));
 renderer.act(()=>tree.unmount());
});
await test('late prefetch extraction cannot resurrect a rejected Studio version',async()=>{
 const e=environment();let finish;
 e.h.mocks['./lyricsService']={prefetchLyricsForTrack:async()=>{}};e.h.mocks['./trackIdentificationService']={identify:async()=>({})};
 e.h.mocks['./audioSourceService']={resolveAudioSource:async()=>studio,resolveVideoSource:async()=>clip};
 e.h.mocks['./mediaService']={getStreamUrl:()=>new Promise(resolve=>{finish=resolve;})};
 const p=e.h.load('src/services/prefetchService.js');p.setPrefetchDataSaver(true);p.schedulePrefetch({queue:[song()]});
 for(let i=0;i<15&&!finish;i++)await tick();assert.ok(finish);
 await e.prefs.rejectStudioVersion(song(),studio);
 finish({success:true,url:'https://media.test/old',obtainedAt:Date.now()});
 for(let i=0;i<10;i++)await tick();assert.equal(p.getPrefetchedStream(song(),'audio'),null);p.cancelPrefetch();
});
await test('cancelling a prefetch releases preparing states so the next window can run',async()=>{
 const e=environment();let finish,calls=0;
 e.h.mocks['./lyricsService']={prefetchLyricsForTrack:async()=>{}};e.h.mocks['./trackIdentificationService']={identify:async()=>({})};
 e.h.mocks['./audioSourceService']={resolveAudioSource:async()=>studio,resolveVideoSource:async()=>clip};
 e.h.mocks['./mediaService']={getStreamUrl:()=>{calls++;return calls===1?new Promise(resolve=>{finish=resolve;}):Promise.resolve({success:true,url:'https://media.test/new',obtainedAt:Date.now()});}};
 const p=e.h.load('src/services/prefetchService.js');p.setPrefetchDataSaver(true);p.schedulePrefetch({queue:[song()]});
 for(let i=0;i<15&&!finish;i++)await tick();assert.equal(p.getPrefetchState(song()).status,'downloading');
 p.cancelPrefetch();assert.equal(p.getPrefetchState(song()).status,'cancelled');
 p.schedulePrefetch({queue:[song()]});finish({success:true,url:'https://media.test/old',obtainedAt:Date.now()});
 for(let i=0;i<15;i++)await tick();assert.equal(p.getPrefetchedStream(song()).url,'https://media.test/new');assert.equal(calls,2);p.cancelPrefetch();
});
await test('player exposes the source actually loaded and refuses a rejection received during extraction',async()=>{
 const e=environment();let created=0,finish;
 e.h.mocks['./prefetchService']={getPrefetchedStream:()=>null};
 e.h.mocks['./audioSourceService']={resolveAudioSource:async()=>studio,getCachedAudioSource:()=>studio};
 e.h.mocks['expo-av']={Audio:{setAudioModeAsync:async()=>{},Sound:{createAsync:async()=>{created++;return {sound:{unloadAsync:async()=>{}}};}}}};
 e.h.bridge.getAudioStream=()=>new Promise(resolve=>{finish=resolve;});
 const media=e.h.load('src/services/mediaService.js');const pending=media.playAudio(song());
 for(let i=0;i<15&&!finish;i++)await tick();assert.ok(finish);
 await e.prefs.rejectStudioVersion(song(),studio);finish({success:true,url:'https://media.test/rejected?expire=9999999999',ext:'m4a'});
 assert.equal((await pending).code,'STUDIO_REJECTED');assert.equal(created,0);assert.equal(media.getActiveAudioSource(song()),null);
 await e.prefs.allowStudioVersion(song(),studio.videoId);
 assert.equal((await media.playAudio(song())).success,true);assert.equal(created,1);assert.equal(media.getActiveAudioSource(song()).videoId,studio.videoId);
 assert.equal(media.getActiveAudioSource(song('different12')),null);
});
await test('preferences screen approves only the heard recording and preserves an unsaved alignment draft',async()=>{
 const deps=process.env.LOMA_TEST_DEPS||require('node:path').join(__dirname,'node_modules'),React=require(deps+'/react'),renderer=require(deps+'/react-test-renderer');
 const e=environment();let prefetchUpdate=()=>{},tree;const groups=[];
 e.h.mocks['./Focusable']=props=>React.createElement('FocusButton',props,props.children);
 e.h.mocks['../native/FocusManager']={setActiveGroups:group=>groups.push(group.join(',')),focus:()=>{}};
 e.h.mocks['../services/musicPreferencesService']=e.prefs;
 e.h.mocks['../services/audioSourceService']={getCachedAudioSource:()=>studio,getCachedVideoSource:()=>clip};
 e.h.mocks['../services/prefetchService']={onPrefetchChange:fn=>{prefetchUpdate=fn;return()=>{};}};
 const C=e.h.load('src/components/MusicPreferencesModal.js').default;
 const props={visible:true,track:song(),onClose:()=>{},onChanged:async()=>{}};
 await renderer.act(async()=>{tree=renderer.create(React.createElement(C,props));for(let i=0;i<8;i++)await tick();});
 const button=id=>tree.root.findAllByType('FocusButton').find(b=>b.props.id===`music-pref-${id}`);
 assert.equal(button('approve').props.focusable,false);
 await renderer.act(async()=>{tree.update(React.createElement(C,{...props,visible:false}));await tick();});
 await renderer.act(async()=>{tree.update(React.createElement(C,{...props,playingAudioSource:studio}));for(let i=0;i<8;i++)await tick();});
 assert.equal(button('approve').props.focusable,true);
 await renderer.act(async()=>{await button('approve').props.onPress();});
 assert.equal((await e.prefs.getSongPreferences(song())).approved.videoId,studio.videoId);
 renderer.act(()=>button('plus').props.onPress());
 await renderer.act(async()=>{prefetchUpdate();for(let i=0;i<4;i++)await tick();});
 await renderer.act(async()=>{await button('save-offset').props.onPress();});
 assert.equal((await e.prefs.getSongPreferences(song())).offsets[e.prefs.sourcePairKey(studio,clip)],1000);
 renderer.act(()=>tree.unmount());assert.ok(groups.includes('music-preferences'));assert.equal(groups.at(-1),'player');
});
await test('performance summary separates completed stages and never counts failures as successful timing',async()=>{
 const e=environment(),d=e.h.load('src/services/diagnosticsService.js');
 const entry=(stage,ms,level='success',extra={})=>({level,durationMs:ms,detail:{performanceStage:stage,...extra}});
 const result=d.getPerformanceSummary([entry('remoteSearch',200),entry('remoteSearch',99999,'error'),entry('remoteSearch',100),entry('audioIdentification',7,'success',{identificationMs:90}),entry('urlExtraction',300),entry('audioStart',1000,'success',{bufferMs:80})]);
 assert.equal(result[0].lastMs,200);assert.equal(result[0].medianMs,150);assert.equal(result[0].count,2);
 assert.equal(result[1].lastMs,90);assert.equal(result[2].lastMs,300);assert.equal(result[3].lastMs,80);assert.equal(result[4].lastMs,1000);
 assert.ok(d.getPerformanceSummary([]).every(item=>item.lastMs===null));
});
console.log(`${count} preference regression groups passed`);
})().catch(error=>{console.error(error);process.exitCode=1;});
