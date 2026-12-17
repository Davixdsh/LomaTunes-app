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
 h.remote(async()=>({tracks:[{...song('abcdefghijk','Stray Kids(스트레이 키즈) "소리꾼 (Thunderous)" M/V'),artist:'Stray Kids',channel:'JYP Entertainment'}]}));
 const result=await h.load('src/services/audioSourceService.js').resolveVideoSource({...song('original123','Thunderous'),artist:'Stray Kids',resultType:'song'});
 assert.equal(result.videoId,'abcdefghijk');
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
 const result=await h.load('src/services/searchService.js').searchTracks('BTS',{type:'video'});assert.equal(result.tracks[1].channel,'HYBE LABELS');
 const sources=h.load('src/services/audioSourceService.js');assert.equal((await sources.resolveVideoSource(song())).videoId,'bcdefghijkl');
});
await test('enrichment preserves the original title and channel of an explicit clip', async()=>{
 const h=harness(),artists=h.load('src/services/artistService.js');
 const clip={...song('bcdefghijkl','BTS - Dynamite (Official Music Video)'),channel:'HYBE LABELS',track:'Dynamite'};
 const enriched=artists.enrichTrack(clip,artists.parseArtistFromTrack(clip));
 assert.equal(enriched.originalTitle,clip.title);assert.equal(enriched.channel,'HYBE LABELS');
 assert.equal((await h.load('src/services/audioSourceService.js').resolveVideoSource(enriched)).videoId,'bcdefghijkl');
});
await test('normal music video wins over official audio and structured art tracks',async()=>{
 const h=harness();h.remote(async()=>({tracks:[{...song('abcdefghijk','Dynamite (Official Audio)'),channel:'BTS Official'},
 {...song('cdefghijklm'),channel:'BTS',resultType:'song',artists:['BTS']},
 {...song('bcdefghijkl','BTS "Dynamite" Official MV'),channel:'HYBE LABELS'}]}));
 const result=await h.load('src/services/audioSourceService.js').resolveVideoSource(song('original123'));assert.equal(result.videoId,'bcdefghijkl');
});
await test('video search uses the selected artist and title, excludes other sources, and can retry another MV',async()=>{
 const h=harness();const queries=[];
 const clips=[{...song('barevideo01'),channel:'BTS',duration:199},
  {...song('abcdefghijk','BTS "Dynamite" M/V'),channel:'BTS Official',duration:199},
  {...song('wrongfilm01','Outro artista - Dynamite (Official Music Video)'),artist:'Outro artista',channel:'Outro artista'},
  {...song('bcdefghijkl','BTS "Dynamite" Official Music Video'),channel:'HYBE LABELS',duration:221}];
 h.remote(async url=>{queries.push(new URL(url).searchParams);return {tracks:clips};});
 const resolver=h.load('src/services/audioSourceService.js'), track={...song('original123'),resultType:'song'};
 assert.equal((await resolver.resolveAudioSource(track)).videoId,'original123');assert.equal(queries.length,0);
 assert.equal((await resolver.resolveVideoSource(track)).videoId,'abcdefghijk');
 assert.equal((await resolver.resolveVideoSource(track,{excludedVideoId:'abcdefghijk'})).videoId,'bcdefghijkl');
 assert.ok(queries.every(q=>q.get('type')==='video'&&q.get('q').startsWith('BTS Dynamite')));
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
await test('verified channel with a non-artist name and a second local phrasing still find the clip', async () => {
  const h = harness();
  h.remote(async () => ({ tracks: [] }));
  const queries = [];
  h.bridge.search = async (query, _limit, type) => {
    queries.push(query);
    assert.equal(type, 'video');
    if (!query.endsWith('M/V')) return { success: true, tracks: [] };
    return { success: true, tracks: [
      { ...song('bcdefghijkl', 'BTS - Dynamite (Official Clip)'), channel: '방탄소년단', channel_is_verified: true, duration: 199 },
      { ...song('abcdefghijk', 'Outro - Dynamite (Official Video)'), channel: 'Canal Verificado', channel_is_verified: true, duration: 199 },
    ] };
  };
  const resolver = h.load('src/services/audioSourceService.js');
  const result = await resolver.resolveVideoSource({ ...song('original123'), channel: 'BTS - Topic' }, { allowLocalSearch: true });
  assert.equal(result.videoId, 'bcdefghijkl');
  assert.equal(queries.length, 2, 'first local phrasing missed, second found it without the remote catalog');
});
await test('history, playlists and most-played retain source evidence after saving a cleaned title',async()=>{
 const writes=[];const firestore={doc:(...parts)=>parts.slice(1).join('/'),collection:(...parts)=>parts.slice(1).join('/'),getDoc:async()=>({exists:()=>false}),
  setDoc:async(path,data)=>writes.push([path,data]),serverTimestamp:()=>0,where:()=>null,orderBy:()=>null,limit:()=>null,query:value=>value,
  writeBatch:()=>({set:()=>{},delete:()=>{},commit:async()=>{}}),deleteDoc:async()=>{},
  getDocs:async()=>({docs:[],forEach:fn=>{for(const [path,data] of writes.filter(([path])=>path.includes('Most played songs')))fn({id:'track',data:()=>data});}})};
 const h=harness({'firebase/firestore':firestore,'../config/firebase':{getDb:()=>({}),getFirebaseAuth:()=>({currentUser:null})},
  './userService':{getUserId:async()=>'user'}});const service=h.load('src/services/musicService.js');
 const track={...song('abcdefghijk'),title:'Dynamite',originalTitle:'BTS - Dynamite (Official MV)',videoType:'MUSIC_VIDEO_TYPE_OMV'};
 await service.reportPlay('user',track);
 const created=await service.createPlaylist('user','Lista');await service.addToPlaylist('user',created.playlistId,track);
 assert.ok(writes.length>=2);assert.ok(writes.every(([,data])=>data.originalTitle===track.originalTitle));
 // Playlists are offline-first: the track evidence lives in local storage.
 const local=[...h.stored.values()].join(' ');assert.ok(local.includes(track.originalTitle));
 const playlistTracks=await service.getPlaylistTracks('user',created.playlistId);
 assert.equal(playlistTracks.tracks[0].originalTitle,track.originalTitle);
 assert.equal(playlistTracks.tracks[0].videoType,'MUSIC_VIDEO_TYPE_OMV');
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
 e.h.mocks['../native/FocusManager']={setActiveGroups(){},focus(){},pushBackHandler:()=>()=>{}};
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
await test('karaoke segments: Latin word gap is a margin, Korean syllables stay joined',async()=>{
 const e=environment();e.h.mocks['./Focusable']={__esModule:true,default:props=>React.createElement('FocusButton',props,props.children),useFocusTarget:(_style,fn)=>fn};
 e.h.mocks['../services/lyricsService']={romanizeLyricsData:async()=>({success:false})};
 const C=e.h.load('src/components/LyricsView.js').default;let tree;
 const latin={synced:true,syncLevel:'word',lines:[{time:1,text:'Quaking reality',segments:[{text:'Quaking',startMs:1000,endMs:1400},{text:'reality',startMs:1400,endMs:2000}]}]};
 renderer.act(()=>{tree=renderer.create(React.createElement(C,{status:'ready',positionMs:1500,data:latin}));});
 const segmentViews=tree.root.findAllByType('View').filter(node=>node.props.style&&typeof node.props.style==='object'&&'marginRight' in node.props.style);
 assert.equal(segmentViews.length,2);
 assert.ok(segmentViews[0].props.style.marginRight>0,'word space must be a real margin, not a trimmed trailing space');
 assert.equal(segmentViews[1].props.style.marginRight,0);
 const latinTexts=tree.root.findAllByType('Text').map(node=>node.props.children);
 assert.ok(latinTexts.includes('Quaking')&&latinTexts.includes('reality'));
 assert.ok(!latinTexts.includes('Quaking '),'no trailing space encoded in segment text');
 const korean={synced:true,syncLevel:'syllable',lines:[{time:1,text:'딩동댕 아니면',segments:['딩','동','댕','아','니','면'].map((text,i)=>({text,startMs:1000+i*100,endMs:1100+i*100}))}]};
 renderer.act(()=>tree.update(React.createElement(C,{status:'ready',positionMs:1500,data:korean})));
 const koreanViews=tree.root.findAllByType('View').filter(node=>node.props.style&&typeof node.props.style==='object'&&'marginRight' in node.props.style);
 // Margins live on WORD groups now (wrap only between words): two Korean
 // words, space after the first, syllables joined inside each group.
 assert.deepEqual(koreanViews.map(node=>node.props.style.marginRight>0),[true,false]);
 const koreanTexts=tree.root.findAllByType('Text').map(node=>node.props.children);
 assert.ok(['딩','동','댕','아','니','면'].every(syllable=>koreanTexts.includes(syllable)));
 renderer.act(()=>tree.unmount());
});
console.log(`${count} shared-source/UX regression groups passed`);
})().catch(error=>{console.error(error);process.exitCode=1;});
