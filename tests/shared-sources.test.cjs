const assert=require('node:assert/strict');
const {harness}=require('./regression.cjs');
const {environment,song,studio}=require('./preferences.test.cjs');
const deps=process.env.LOMA_TEST_DEPS||require('node:path').join(__dirname,'node_modules');
const React=require(deps+'/react'),renderer=require(deps+'/react-test-renderer');
const tick=()=>new Promise(resolve=>setTimeout(resolve,0));
let count=0;
async function test(name,fn){await fn();count++;console.log('PASS '+name);}
(async()=>{
await test('Korean/Japanese names, quoted apostrophes and bilingual titles retain their identity',async()=>{
 const h=harness(),a=h.load('src/services/artistService.js');
 assert.equal(a.normalizeName('스트레이 키즈'),'스트레이 키즈');assert.equal(a.normalizeName('神메뉴'),'神메뉴');
 assert.equal(a.parseArtistFromTrack({title:'Stray Kids(스트레이 키즈) "God\'s Menu" M/V',channel:'JYP Entertainment'}).title,"God's Menu");
 const e=environment(),long={artist:'가'.repeat(200),title:'노래'.repeat(200)};assert.ok(e.prefs.recordingPreferenceId(long).length<1200);assert.notEqual(e.prefs.recordingPreferenceId(long),e.prefs.recordingPreferenceId({...long,title:long.title+'끝'}));
 h.remote(async()=>({tracks:[{...song('abcdefghijk','소리꾼 (Thunderous)'),artist:'Stray Kids',channel:'Stray Kids (스트레이 키즈) - Topic'}]}));
 const result=await h.load('src/services/audioSourceService.js').resolveAudioSource({...song('original123','Thunderous'),artist:'Stray Kids',channel:'Unknown'});
 assert.equal(result.kind,'topic');assert.equal(result.fallback,false);
});
await test('company music videos are selected and an enriched original clip needs no new search',async()=>{
 for(const publisher of ['HYBE LABELS','SMTOWN','JYP Entertainment','1theK']){
  const h=harness(),a=h.load('src/services/artistService.js');let calls=0;
  const clip={...song('bcdefghijkl','[MV] BTS "Dynamite" Official MV'),channel:publisher};
  h.remote(async()=>{calls++;return {tracks:[clip]};});
  const resolver=h.load('src/services/audioSourceService.js');
  assert.equal((await resolver.resolveVideoSource({...song('original123'),channel:'BTS - Topic'})).videoId,'bcdefghijkl',publisher);
  const enriched=a.enrichTrack(clip,a.parseArtistFromTrack(clip));
  const before=calls;assert.equal((await resolver.resolveVideoSource(enriched)).verifiedOrigin,true);assert.equal(calls,before);
 }
});
await test('remote object metadata is normalized and official publishers outrank fan uploads',async()=>{
 const h=harness();h.remote(async()=>({tracks:[{...song('abcdefghijk','Dynamite (Official MV)'),channel:'Fan upload'},
  {...song('bcdefghijkl','BTS "Dynamite" Official MV'),channel:{name:'HYBE LABELS'},author:{name:'HYBE LABELS',isVerified:true},artist:{name:'BTS'}}]}));
 const result=await h.load('src/services/searchService.js').searchTracks('BTS');assert.equal(result.tracks[0].id,'bcdefghijkl');assert.equal(result.tracks[0].channel,'HYBE LABELS');
 const sources=h.load('src/services/audioSourceService.js');assert.equal((await sources.resolveVideoSource(result.tracks[0])).fallback,false);
});
await test('enrichment preserves studio and clip evidence instead of replacing the channel/title',async()=>{
 const h=harness(),artists=h.load('src/services/artistService.js');
 const clip={...song('bcdefghijkl','BTS - Dynamite (Official Music Video)'),channel:'HYBE LABELS',track:'Dynamite'};
 const enriched=artists.enrichTrack(clip,artists.parseArtistFromTrack(clip));assert.equal(enriched.originalTitle,clip.title);assert.equal(enriched.channel,'HYBE LABELS');
 h.remote(async()=>({tracks:[enriched]}));
 assert.equal((await h.load('src/services/audioSourceService.js').resolveAudioSource({...song('original123'),channel:'Unknown'})).fallback,true,'a clip must not turn into confirmed studio audio after cleaning its title');
});
await test('a structured YouTube Music song is accepted as studio without inventing a Topic channel',async()=>{
 const h=harness();let calls=0;h.remote(async()=>{calls++;return {tracks:[{videoId:'abcdefghijk',title:'Dynamite',artists:[{name:'BTS'}],album:{name:'BE'},resultType:'song',videoType:'MUSIC_VIDEO_TYPE_ATV',duration_seconds:199}]};});
 const result=await h.load('src/services/audioSourceService.js').resolveAudioSource({...song('original123'),channel:'Unknown'});
 assert.equal(result.fallback,false);assert.equal(result.kind,'catalog');assert.equal(calls,1);
});
await test('normal music video wins over official audio and structured art tracks',async()=>{
 const h=harness();h.remote(async()=>({tracks:[{...song('abcdefghijk','Dynamite (Official Audio)'),channel:'BTS Official'},
 {...song('cdefghijklm'),channel:'BTS',resultType:'song',artists:['BTS']},
 {...song('bcdefghijkl','BTS "Dynamite" Official MV'),channel:'HYBE LABELS'}]}));
 const result=await h.load('src/services/audioSourceService.js').resolveVideoSource(song('original123'));assert.equal(result.videoId,'bcdefghijkl');
});
await test('Topic takes precedence over the original official audio and non-studio versions', async () => {
 const h = harness();
 const original = { ...song('original123', 'Dynamite (Official Audio)'), channel: 'BTS Official' };
 h.remote(async url => ({ tracks: url.includes('type=music') ? [original] : [
   { ...song('wronglive01'), channel: 'BTS - Topic', live_status: 'was_live' },
   { ...song('abcdefghijk'), channel: 'BTS - Topic', duration: 220 },
 ] }));
 const result = await h.load('src/services/audioSourceService.js').resolveAudioSource(original);
 assert.equal(result.videoId, 'abcdefghijk');
 assert.equal(result.kind, 'topic');
});
await test('publisher M/V beats a bare artist upload, and an inaccessible clip can be excluded', async () => {
 const h = harness();
 const clips = [
   { ...song('barevideo01'), channel: 'BTS', duration: 199 },
   { ...song('abcdefghijk', 'BTS "Dynamite" M/V'), channel: 'HYBE LABELS', duration: 221 },
 ];
 h.remote(async () => ({ tracks: clips }));
 const resolver = h.load('src/services/audioSourceService.js');
 const selected = await resolver.resolveVideoSource(song('original123'));
 assert.equal(selected.videoId, 'abcdefghijk');
 assert.equal((await resolver.resolveVideoSource(song('original123'), { excludedVideoId: selected.videoId })).videoId, 'barevideo01');
});
await test('foreground video search recovers from an empty remote catalog without accepting a Topic video', async () => {
 const h = harness();
 h.remote(async () => ({ tracks: [] }));
 let localSearches = 0;
 h.bridge.search = async (_query, _limit, type) => {
   localSearches++;
   assert.equal(type, 'video');
   return { success: true, tracks: [
     { ...song('abcdefghijk'), channel: 'BTS - Topic' },
     { ...song('bcdefghijkl', 'Dynamite [Official Music Video]'), channel: 'BTS' },
   ] };
 };
 const track = { ...song('original123'), channel: 'BTS - Topic' };
 const resolver = h.load('src/services/audioSourceService.js');
 assert.equal((await resolver.resolveVideoSource(track)).uri, null);
 assert.equal(localSearches, 0);
 assert.equal((await resolver.resolveVideoSource(track, { allowLocalSearch: true })).videoId, 'bcdefghijkl');
 assert.equal(localSearches, 1);
});
await test('missing flat Studio evidence can be enriched remotely without executing local search or metadata',async()=>{
 const h=harness();let metadata=0;h.bridge.extractInfo=async()=>{throw Error('Native metadata must not interrupt prefetch');};
 h.remote(async url=>{if(url.includes('type=info')){metadata++;return {info:{id:'abcdefghijk',title:'Dynamite',artist:'BTS',channel:'BTS',description:'Provided to YouTube by the distributor',duration:199}};}return {tracks:[{...song('abcdefghijk'),channel:'BTS'}]};});
 const result=await h.load('src/services/audioSourceService.js').resolveAudioSource({...song('original123'),channel:'Unknown'});assert.equal(result.fallback,false);assert.equal(metadata,1);
});
await test('history, playlists and most-played retain source evidence after saving a cleaned title',async()=>{
 const writes=[];const firestore={doc:(...parts)=>parts.slice(1).join('/'),collection:(...parts)=>parts.slice(1).join('/'),getDoc:async()=>({exists:()=>false}),
  setDoc:async(path,data)=>writes.push([path,data]),serverTimestamp:()=>0,where:()=>null,orderBy:()=>null,limit:()=>null,query:value=>value,
  getDocs:async()=>({docs:[],forEach:fn=>{for(const [path,data] of writes.filter(([path])=>path.includes('Most played songs')))fn({id:'track',data:()=>data});}})};
 const h=harness({'firebase/firestore':firestore,'../config/firebase':{getDb:()=>({})}});const service=h.load('src/services/musicService.js');
 const track={...song('abcdefghijk'),title:'Dynamite',originalTitle:'BTS - Dynamite (Official MV)',videoType:'MUSIC_VIDEO_TYPE_OMV'};
 await service.reportPlay('user',track);await service.addToPlaylist('user','list',track);
 assert.ok(writes.length>=3);assert.ok(writes.every(([,data])=>data.originalTitle===track.originalTitle));
 const result=await service.getMostPlayed('user');assert.equal(result.tracks[0].originalTitle,track.originalTitle);assert.equal(result.tracks[0].videoType,'MUSIC_VIDEO_TYPE_OMV');
});
await test('guest offline decisions reach the shared catalog on retry and another device can reuse them',async()=>{
 const e=environment();e.auth.currentUser=null;e.offline();const saved=await e.prefs.approveStudioVersion(song(),studio);assert.equal(saved.cloud,'pending');assert.equal(saved.pending,1);
 e.online();await e.prefs.retryMusicPreferenceSync(song());assert.ok(e.database.has('MusicKnowledge/'+e.prefs.recordingPreferenceId(song())));
 const device=environment();device.auth.currentUser={uid:'other-user'};for(const [key,value] of e.database)device.database.set(key,value);
 assert.equal((await device.prefs.getSongPreferences(song())).approved.videoId,studio.videoId);
});
await test('the existing Firebase configuration initializes and deduplicates anonymous authentication without showing a logged-in profile',async()=>{
 let calls=0,initializations=0;const auth={currentUser:null,authStateReady:async()=>{await tick();}};
 const h=harness({'firebase/app':{getApps:()=>[],initializeApp:()=>{initializations++;return{};}},'firebase/firestore':{getFirestore:()=>({})},'firebase/auth':{
  initializeAuth:()=>auth,getAuth:()=>auth,getReactNativePersistence:()=>({}),signInAnonymously:async()=>{calls++;await tick();auth.currentUser={uid:'anonymous-sdk',isAnonymous:true};return {user:auth.currentUser};}
 }});
 Object.assign(h.env,{EXPO_PUBLIC_FIREBASE_API_KEY:'test-key',EXPO_PUBLIC_FIREBASE_AUTH_DOMAIN:'test.firebaseapp.com',EXPO_PUBLIC_FIREBASE_APP_ID:'test-app'});
 const config=h.load('src/config/firebase.js');const result=await Promise.all([config.ensurePreferencesSession(),config.ensurePreferencesSession()]);
 assert.equal(initializations,1);assert.equal(calls,1);assert.equal(result[1].uid,'anonymous-sdk');
 const profile=await h.load('src/services/userService.js').getCurrentUser();assert.equal(profile.isAnonymous,true);assert.equal(profile.uid,'anonymous-sdk');
 auth.authStateReady=undefined;auth.currentUser=null;
 h.mocks['firebase/auth'].onAuthStateChanged=(_auth,callback)=>{setTimeout(()=>{auth.currentUser={uid:'restored-user',isAnonymous:false};callback(auth.currentUser);},0);return()=>{};};
 assert.equal((await config.ensurePreferencesSession()).uid,'restored-user');assert.equal(calls,1,'restored real accounts must never be replaced by an anonymous session');
});
await test('manager lists shared approvals and clearing them cannot resurrect old per-user copies',async()=>{
 const e=environment();await e.prefs.approveStudioVersion(song(),studio);await e.prefs.approveLyricsVersion(song(),{id:12,title:'Dynamite',artist:'BTS',plainText:'Example'});
 const id=e.prefs.recordingPreferenceId(song());e.database.set('users/user-A/MusicPreferences/'+id,{approved:studio,approvedLyrics:{id:12,plainText:'Legacy'}});
 let list=await e.prefs.listApprovedChoices();assert.equal(list.records.length,1);
 await e.prefs.clearSavedChoice(id,'lyrics');assert.equal((await e.prefs.getSongPreferences(song())).approvedLyrics,null);
 await e.prefs.clearSavedChoice(id);list=await e.prefs.listApprovedChoices();assert.equal(list.records.length,0);assert.ok(e.database.has('MusicKnowledge/'+id),'clear tombstone remains');
 e.auth.currentUser={uid:'user-B'};assert.equal((await e.prefs.getSongPreferences(song())).approved,null);
});
await test('shared choices do not turn personal recommendation feedback into global blocks',async()=>{
 const e=environment();await e.prefs.approveStudioVersion(song(),studio);await e.prefs.setSongFeedback(song(),'blocked');
 e.auth.currentUser={uid:'user-B'};const policy=await e.prefs.getSongPreferences(song());assert.equal(policy.feedback,'neutral');assert.equal(policy.approved.videoId,studio.videoId);
});
await test('opening the manager migrates queued visitor choices after signing in',async()=>{
 const e=environment();e.auth.currentUser=null;e.offline();await e.prefs.approveStudioVersion(song(),studio);
 e.auth.currentUser={uid:'user-A'};e.online();const result=await e.prefs.listApprovedChoices();assert.equal(result.cloudError,null);assert.equal(result.records[0].approved.videoId,studio.videoId);
 assert.ok(e.database.has('MusicKnowledge/'+e.prefs.recordingPreferenceId(song())));
});
await test('twenty lyric alternatives stay within their own scrolling viewport',async()=>{
 const e=environment();e.h.mocks['./Focusable']=props=>React.createElement('FocusButton',props,props.children);
 e.h.mocks['../native/FocusManager']={setActiveGroups(){},focus(){}};
 e.h.mocks['../services/musicPreferencesService']=e.prefs;
 e.h.mocks['../services/lyricsService']={searchLyricsVersions:async()=>({ok:true,records:Array.from({length:20},(_,i)=>({id:i+1,title:'Version '+(i+1),artist:'BTS',plainText:'Example',lines:[]}))})};
 let tree;const C=e.h.load('src/components/LyricsPickerModal.js').default;
 await renderer.act(async()=>{tree=renderer.create(React.createElement(C,{visible:true,track:song(),onClose(){}}));for(let i=0;i<5;i++)await tick();});
 const viewport=tree.root.findAllByType('ScrollView').find(node=>node.props.style?.maxHeight===240);assert.ok(viewport);assert.equal(viewport.findAllByType('FocusButton').length,20);
 renderer.act(()=>viewport.findAllByType('FocusButton')[19].props.onPress());assert.ok(tree.root.findAllByType('Text').some(node=>JSON.stringify(node.props.children).includes('Version 20')));
 renderer.act(()=>tree.unmount());
});
await test('manager UI removes a selected approval and restores focus on close',async()=>{
 const e=environment();await e.prefs.approveStudioVersion(song(),studio);let tree;const groups=[];
 e.h.mocks['./Focusable']=props=>React.createElement('FocusButton',props,props.children);
 e.h.mocks['../native/FocusManager']={setActiveGroups:items=>groups.push(items.join(',')),pushBackHandler:()=>()=>{},focus(){}};
 e.h.mocks['../services/musicPreferencesService']=e.prefs;
 const C=e.h.load('src/components/ApprovedChoicesModal.js').default;
 await renderer.act(async()=>{tree=renderer.create(React.createElement(C,{visible:true,onClose(){}}));for(let i=0;i<15;i++)await tick();});
 const remove=tree.root.findAllByType('FocusButton').find(node=>node.props.id.endsWith('-audio'));assert.ok(remove);
 await renderer.act(async()=>{await remove.props.onPress();for(let i=0;i<5;i++)await tick();});
 assert.equal((await e.prefs.getSongPreferences(song())).approved,null);
 renderer.act(()=>tree.unmount());assert.equal(groups.at(-1),'profile,default');
});
await test('artwork reports the real aspect ratio and exhausts bad thumbnails into a placeholder',async()=>{
 const h=harness(),C=h.load('src/components/TrackArtwork.js').default;let ratio,tree;
 renderer.act(()=>tree=renderer.create(React.createElement(C,{uri:'https://image.test/one',onAspectRatio:value=>ratio=value})));
 const image=tree.root.findByType('Image');assert.equal(image.props.resizeMode,'contain');renderer.act(()=>image.props.onLoad({nativeEvent:{source:{width:1600,height:900}}}));assert.equal(ratio,16/9);
 renderer.act(()=>image.props.onError());assert.equal(tree.root.findAllByType('Image').length,0);renderer.act(()=>tree.unmount());
});
await test('romanization coalesces requests and preserves line order and original timestamps',async()=>{
 const e=environment();let calls=0;e.h.bridge.romanizeLyrics=async lines=>{calls++;return {success:true,language:'ko',lines:lines.map(()=> 'annyeong')};};
 const lyrics=e.h.load('src/services/lyricsService.js'),data={synced:true,lines:[{time:1,text:'안녕'},{time:4,text:'안녕'}]};
 const [a,b]=await Promise.all([lyrics.romanizeLyricsData(data,'ko'),lyrics.romanizeLyricsData(data,'ko')]);assert.equal(calls,1);assert.equal(a.lines.length,2);assert.equal(b.success,true);assert.equal(data.lines[1].time,4);
});
await test('LyricsView can show original and romanization together without changing synchronization',async()=>{
 const e=environment();e.h.mocks['./Focusable']={__esModule:true,default:props=>React.createElement('FocusButton',props,props.children),useFocusTarget:(_style,fn)=>fn};
 e.h.mocks['../services/lyricsService']={romanizeLyricsData:async()=>({success:true,language:'ko',lines:['annyeong']})};
 const C=e.h.load('src/components/LyricsView.js').default;let tree;
 await renderer.act(async()=>{tree=renderer.create(React.createElement(C,{status:'ready',positionMs:2000,displayPreferences:{script:'both'},data:{synced:true,lines:[{time:1,text:'안녕'}]}}));await tick();});
 const texts=tree.root.findAllByType('Text').map(node=>node.props.children);assert.ok(texts.includes('안녕'));assert.ok(texts.includes('annyeong'));renderer.act(()=>tree.unmount());
});
console.log(`${count} shared-source/UX regression groups passed`);
})().catch(error=>{console.error(error);process.exitCode=1;});
