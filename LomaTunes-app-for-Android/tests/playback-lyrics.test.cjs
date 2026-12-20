const assert=require('node:assert/strict');
const {harness}=require('./regression.cjs');
const {environment,song,studio}=require('./preferences.test.cjs');
const deps=process.env.LOMA_TEST_DEPS||require('node:path').join(__dirname,'node_modules');
const React=require(deps+'/react'),renderer=require(deps+'/react-test-renderer');
const tick=()=>new Promise(resolve=>setTimeout(resolve,0));
let count=0;
async function test(name,run){await run();count++;console.log('PASS '+name);}
const record=(id=1,name='Dynamite')=>({id,trackName:name,artistName:'BTS',albumName:'Album',duration:199,plainLyrics:'Test line one\nTest line two',syncedLyrics:'[00:00.00] Test line one\n[00:02.00] Test line two'});
(async()=>{
await test('a saved track plays its original audio without a catalog lookup',async()=>{
 const e=environment();e.h.remote(async()=>{throw Error('unexpected search');});
 const media=e.h.load('src/services/mediaService.js');const result=await media.playAudio({...song(),channel:'Unknown'});
 assert.equal(result.success,true,JSON.stringify(result));
 assert.equal(media.getActiveAudioSource(song()).videoId,'original123');
});
await test('HLS container metadata survives extraction and the audio player receives m3u8',async()=>{
 const e=environment();e.h.mocks['./audioSourceService']={resolveAudioSource:async()=>studio,getCachedAudioSource:()=>studio};e.h.mocks['./prefetchService']={getPrefetchedStream:()=>null};
 e.h.bridge.getAudioStream=async()=>({success:true,url:'https://media.test/manifest?secret=hidden',ext:'mp4',protocol:'m3u8_native'});
 const result=await e.h.load('src/services/mediaService.js').playAudio(song());assert.equal(result.success,true);assert.equal(result.sound.source.overrideFileExtensionAndroid,'m3u8');
 const make=e.h.load('src/utils/streamMetadata.js').createPlaybackSource;
 assert.equal(make({url:'https://media.test/a',ext:'mp4',playback_ext:'m3u8'},'video').overrideFileExtensionAndroid,'m3u8');
 assert.equal(make({url:'https://media.test/a',format:{ext:'m4a'}}).overrideFileExtensionAndroid,'m4a');
 assert.throws(()=>make({url:song().uri}),/URL de mídia/);
});
await test('remote and prefetched HLS keep their manifest type without relying on the URL extension',async()=>{
 const e=environment();e.h.bridge.isAvailable=()=>false;
 e.h.mocks['./audioSourceService']={resolveAudioSource:async()=>studio,resolveVideoSource:async()=>studio,getCachedAudioSource:()=>studio};
 e.h.remote(async()=>({url:'https://media.test/manifest',ext:'mp4',playback_ext:'m3u8',mime_type:'application/vnd.apple.mpegurl'}));
 const media=e.h.load('src/services/mediaService.js'),stream=e.h.load('src/services/streamService.js'),make=e.h.load('src/utils/streamMetadata.js').createPlaybackSource;
 assert.equal(make(await media.getStreamUrl(song().uri,'video'),'video').overrideFileExtensionAndroid,'m3u8');
 assert.equal(make(await stream.getVideoStream(song()),'video').overrideFileExtensionAndroid,'m3u8');
 e.h.mocks['./prefetchService']={getPrefetchedStream:()=>({url:'https://media.test/cached',mediaUrl:studio.uri,ext:'mp4',mimeType:'application/vnd.apple.mpegurl',resolvedSource:studio})};
 const played=await media.playAudio(song());assert.equal(played.success,true);assert.equal(played.sound.source.overrideFileExtensionAndroid,'m3u8');
});
await test('video load gate requires native load, rejects errors/timeouts and settles only once',async()=>{
 const create=harness().load('src/utils/videoLoadGate.js').createVideoLoadGate;
 const gate=create(200);let loaded=false;gate.promise.then(()=>loaded=true);await tick();assert.equal(loaded,false);
 gate.resolve({isLoaded:true});gate.reject(Error('late'));assert.equal((await gate.promise).isLoaded,true);
 const failure=create();const checked=assert.rejects(failure.promise,/decoder/);failure.reject(Error('decoder'));await checked;
 const timeout=create(10);const checkTimeout=assert.rejects(timeout.promise,/tempo limite/);await new Promise(resolve=>setTimeout(resolve,20));await checkTimeout;
});
await test('lyrics search offers multiple versions, IDs and explicit queries without auto-approving them',async()=>{
 const e=environment(),urls=[];e.h.remote(async url=>{urls.push(url);return [record(1),record(2,'Other version'),{...record(3),instrumental:true},record(1)];});
 const result=await e.h.load('src/services/lyricsService.js').searchLyricsVersions(song(),{query:'BTS album & title'});
 assert.equal(result.ok,true);assert.equal(result.records.length,2);assert.equal(result.records[0].id,1);assert.equal(result.records[0].synced,true);assert.ok(urls[0].includes('q=BTS%20album%20%26%20title'));
 assert.equal((await e.prefs.getSongPreferences(song())).approvedLyrics,null);
});
await test('approved lyrics override automatic cache and remain usable offline after restart',async()=>{
 const e=environment();e.h.remote(async()=>record(1));const lyrics=e.h.load('src/services/lyricsService.js');const automatic=await lyrics.fetchLyricsForTrack(song());assert.equal(automatic.data.id,1);
 await e.prefs.approveLyricsVersion(song(),{id:2,title:'Correct',artist:'BTS',plainText:'Chosen test text'});e.h.remote(async()=>{throw Error('Must use approved choice');});
 assert.equal((await lyrics.fetchLyricsForTrack(song(),{force:true})).data.id,2);
 const restarted=environment();restarted.offline();for(const [key,value] of e.h.stored)restarted.h.stored.set(key,value);
 const restored=await restarted.h.load('src/services/lyricsService.js').fetchLyricsForTrack(song());assert.equal(restored.data.plainText,'Chosen test text');
 await e.prefs.clearApprovedLyrics(song());e.h.remote(async()=>record(3));assert.equal((await lyrics.fetchLyricsForTrack(song(),{force:true})).data.id,3);
});
await test('approving lyrics during an automatic lookup prevents the old result from replacing the choice',async()=>{
 const e=environment();let finish;e.h.remote(url=>String(url).includes('lrclib')?new Promise(resolve=>{finish=resolve;}):Promise.resolve({}));const lyrics=e.h.load('src/services/lyricsService.js');const pending=lyrics.fetchLyricsForTrack(song());
 for(let i=0;i<10&&!finish;i++)await tick();assert.ok(finish);await e.prefs.approveLyricsVersion(song(),{id:9,plainText:'Chosen'});finish(record(1));assert.equal((await pending).data.id,9);
});
await test('lyrics display settings are bounded and shared through the existing Firebase preferences',async()=>{
 const e=environment();await e.prefs.setLyricsDisplay({fontScale:9,contrast:'high'});const settings=await e.prefs.getPlayerPreferences();assert.equal(settings.lyricsDisplay.fontScale,1.8);assert.equal(settings.lyricsDisplay.contrast,'high');
 const other=await e.prefs.getSongPreferences(song());assert.equal(other.approvedLyrics,null);assert.ok(e.writes.some(path=>path.endsWith('/player_settings')));
 await assert.rejects(()=>e.prefs.approveLyricsVersion(song(),{id:3,plainText:''}),/vazia/);
});
await test('malformed stored lyric rows do not crash playback preference reads',async()=>{
 const e=environment();const normalize=e.h.load('src/utils/lyricsPreferences.js').normalizeLyricsChoice;
 const choice=normalize({id:1,lines:[null,{},false,{time:0,text:'Valid'},{time:NaN,text:'Invalid'}]});
 assert.equal(choice.lines.length,1);assert.equal(choice.lines[0].text,'Valid');
 assert.equal(normalize({id:0,plainText:'Text'}),null);
});
await test('a delayed preference lookup cannot show approved lyrics from an account that was left',async()=>{
 const e=environment();let scope='A',finish;
 e.h.mocks['./musicPreferencesService']={getPreferenceScope:()=>scope,getSongPreferences:()=>new Promise(resolve=>{finish=resolve;})};
 e.h.remote(async()=>{throw Error('Must not fetch after account switch');});
 const pending=e.h.load('src/services/lyricsService.js').fetchLyricsForTrack(song());
 scope='B';finish({approvedLyrics:{id:1,plainText:'From A'}});
 assert.equal((await pending).status,'cancelled');
});
await test('lyrics picker previews alternatives, ignores stale queries, approves and changes appearance',async()=>{
 const e=environment(),waiting=[];
 e.h.mocks['./Focusable']=props=>React.createElement('FocusButton',props,props.children);
 e.h.mocks['../native/FocusManager']={setActiveGroups(){},focus(){},pushBackHandler:()=>()=>{}};
 e.h.mocks['../services/musicPreferencesService']=e.prefs;
 e.h.mocks['../services/searchService']={searchTracks:async()=>({tracks:[]})};
 e.h.mocks['../services/lyricsService']={searchLyricsVersions:(_song,options)=>new Promise(resolve=>waiting.push({query:options.query,resolve}))};
 const C=e.h.load('src/components/LyricsPickerModal.js').default;let tree;
 await renderer.act(async()=>{tree=renderer.create(React.createElement(C,{visible:true,track:song(),onClose(){},onChanged:async()=>{}}));await tick();});
 const button=id=>tree.root.findAllByType('FocusButton').find(node=>node.props.id==='lyrics-picker-'+id);
 const normalized=id=>({id,title:'Test '+id,artist:'BTS',plainText:'Preview '+id,lines:[],synced:false});
 renderer.act(()=>tree.root.findByType('TextInput').props.onChangeText('new query'));
 let queryPromise;renderer.act(()=>{queryPromise=button('search').props.onPress();});
 await renderer.act(async()=>{waiting[1].resolve({ok:true,records:[normalized(2)]});await queryPromise;});
 await renderer.act(async()=>{waiting[0].resolve({ok:true,records:[normalized(1)]});await tick();});
 assert.ok(button('version-2'));assert.equal(button('version-1'),undefined);
 renderer.act(()=>button('version-2').props.onPress());
 const preview=button('preview').findByType('ScrollView');
 renderer.act(()=>{preview.props.onLayout({nativeEvent:{layout:{height:200}}});preview.props.onContentSizeChange(300,1000);});
 renderer.act(()=>{assert.equal(button('preview').props.onDirection('DOWN'),true);assert.equal(button('preview').props.onDirection('UP'),true);assert.equal(button('preview').props.onDirection('UP'),false);});
 await renderer.act(async()=>{await button('approve').props.onPress();});
 assert.equal((await e.prefs.getSongPreferences(song())).approvedLyrics.id,2);
 await renderer.act(async()=>{await button('larger').props.onPress();await button('contrast').props.onPress();});
 assert.ok((await e.prefs.getPlayerPreferences()).lyricsDisplay.fontScale>1);assert.equal((await e.prefs.getPlayerPreferences()).lyricsDisplay.contrast,'high');
 renderer.act(()=>tree.unmount());
});
await test('profile changes default lyric appearance without a playing track', async () => {
  const e = environment();
  const groups = [];
  e.h.mocks['./Focusable'] = props => React.createElement('FocusButton', props, props.children);
  e.h.mocks['../native/FocusManager'] = {
    setActiveGroups: (_groups, active) => groups.push(active),
    focus() {},
    pushBackHandler: () => () => {},
  };
  e.h.mocks['../services/musicPreferencesService'] = e.prefs;
  e.h.mocks['../services/lyricsService'] = { searchLyricsVersions: () => assert.fail('No lookup without a track') };
  const Picker = e.h.load('src/components/LyricsPickerModal.js').default;
  let tree;
  await renderer.act(async () => {
    tree = renderer.create(React.createElement(Picker, { visible: true, returnGroup: 'profile', onClose() {} }));
    await tick();
  });
  assert.equal(tree.root.findAllByType('TextInput').length, 0);
  const contrast = tree.root.findAllByType('FocusButton').find(node => node.props.id === 'lyrics-picker-contrast');
  await renderer.act(async () => { await contrast.props.onPress(); });
  assert.equal((await e.prefs.getPlayerPreferences()).lyricsDisplay.contrast, 'high');
  renderer.act(() => tree.unmount());
  assert.deepEqual(groups, ['lyrics-picker', 'profile']);
});
await test('mounted LyricsView applies font scale and high contrast to synced and plain lyrics',async()=>{
 const e=environment();e.h.mocks['./Focusable']={__esModule:true,default:props=>React.createElement('FocusButton',props,props.children),useFocusTarget:(_style,handler)=>handler};
 e.h.mocks['react-native'].useWindowDimensions=()=>({width:1280,height:720});
 const C=e.h.load('src/components/LyricsView.js').default;let tree;
 renderer.act(()=>{tree=renderer.create(React.createElement(C,{status:'ready',positionMs:1000,displayPreferences:{fontScale:1.5,contrast:'high'},data:{synced:true,lines:[{time:0,text:'Active'}]}}));});
 const text=tree.root.findAllByType('Text').find(node=>node.props.children==='Active');const flatten=style=>Object.assign({},...style.filter(Boolean));
 assert.equal(flatten(text.props.style).fontSize,63);assert.equal(flatten(text.props.style).color,'#fff500');
 renderer.act(()=>tree.update(React.createElement(C,{status:'ready',displayPreferences:{fontScale:1.5,contrast:'high'},data:{synced:false,plainText:'Plain'}})));
 const plain=tree.root.findAllByType('Text').find(node=>node.props.children==='Plain');assert.equal(flatten(plain.props.style).fontSize,63);assert.equal(flatten(plain.props.style).color,'#ffffff');renderer.act(()=>tree.unmount());
});
await test('windows wide lyrics anchor higher, other layouts stay centered',async()=>{
 const {lyricsContentPadding,lyricsDesiredOffset}=harness().load('src/utils/lyricsScroll.js');
 // Windows landscape: quarter-height top gap instead of half, so the
 // lyrics appear further up; scrolling behavior itself is unchanged.
 const widePadding=lyricsContentPadding(true,700);assert.equal(widePadding.paddingTop,175);assert.equal(widePadding.paddingBottom,525);
 const centeredPadding=lyricsContentPadding(false,700);assert.equal(centeredPadding.paddingTop,350);assert.equal(centeredPadding.paddingBottom,350);
 const base={viewport:700,contentHeight:5000,lineHeight:60};
 // Active line held at 25% of the panel on Windows wide...
 assert.equal(lyricsDesiredOffset({...base,windowsWide:true,lineY:3000}),3030-175);
 // ...and still centered everywhere else.
 assert.equal(lyricsDesiredOffset({...base,windowsWide:false,lineY:3000}),3030-350);
});
await test('mounted Player keeps audio on failed native clip load and switches only after native success',async()=>{
 const e=environment(),calls=[];let active=song(),status={isLoaded:true,isPlaying:true,position:30000},statusCallback;
 const rn=e.h.mocks['react-native'];class Value{setValue(){}stopAnimation(){}};
 rn.Animated={Value,View:'AnimatedView',timing:()=>({start(callback){callback?.({finished:true});}})};rn.useWindowDimensions=()=>({width:1280,height:720});
 const video=React.forwardRef((props,ref)=>{React.useImperativeHandle(ref,()=>({setStatusAsync:async value=>{calls.push(['video-status',value]);},unloadAsync:async()=>{}}));return React.createElement('NativeVideo',props);});
 e.h.mocks['expo-av']={Video:video};
 e.h.mocks['../components/Focusable']=props=>React.createElement('FocusButton',props,props.children);
 e.h.mocks['../components/PlayerControls']=props=>React.createElement('PlayerControls',props);
 for(const component of ['PlaybackReadiness','MusicPreferencesModal','AddToPlaylistModal','LyricsPickerModal'])e.h.mocks['../components/'+component]=()=>null;
 e.h.mocks['../components/TrackArtwork']=props=>React.createElement('TrackArtwork',props);
 e.h.mocks['../components/LyricsView']=React.forwardRef(()=>null);
 e.h.mocks['../native/FocusManager']={getGroup:()=> 'player',focus(){},getFocusedId:()=>null,ensureVisible(){}};
 // Refactor refactor/split-lomatunes: usePlayerControls (src/screens/player/)
 // imports FocusManager with the '../../...' specifier.
 e.h.mocks['../../native/FocusManager']=e.h.mocks['../native/FocusManager'];
 e.h.mocks['../native/YtDlpBridge']={cancelCurrentRequest:async()=>{},isAvailable:()=>true};
 const artists=e.h.load('src/services/artistService.js');e.h.mocks['../services/artistService']={...artists,startTrackIdentification:()=>()=>{}};
 e.h.mocks['../services/trackIdentificationService']={identify:async()=>({})};
 const queueTracks = (offset, count = 50) => Array.from({length:count}, (_, i) => song(`queue${String(offset+i).padStart(6,'0')}`, `Queue ${offset+i}`));
 e.h.mocks['../services/recommendationService']={
   buildAutomaticQueue:async(_track,{maxResults})=>{assert.equal(maxResults,50);return {tracks:queueTracks(0, maxResults),radioSource:'web-account',gridSource:'account',localQueue:'disabled'};},
   extendAutomaticQueue:async(_track,{maxResults})=>{calls.push(['queue-extend']);assert.equal(maxResults,50);return {tracks:queueTracks(calls.filter(call=>call[0]==='queue-extend').length*50, maxResults),radioSource:'web-account',gridSource:'account',localQueue:'disabled'};},
   appendUniqueToQueue:(q,tracks)=>q.concat(tracks),trackIdentityKey:t=>t?.uri,queueIdsHash:tracks=>String(tracks.length),
 };
 e.h.mocks['../services/prefetchService']={schedulePrefetch(){},cancelPrefetch(){},clearPrefetchState(){},getPrefetchStates:()=>({}),getPrefetchedStream:()=>null,setPrefetchDataSaver(){}};
 e.h.mocks['../services/lyricsService']={fetchLyricsForTrack:async()=>({ok:false,status:'unavailable'})};
 e.h.mocks['../services/cacheMaintenanceService']={runCacheCleanup:async()=>({}),releaseInUse:async()=>{}};
 e.h.mocks['../services/userService']={getUserId:async()=> 'user-A'};e.h.mocks['../services/musicService']={reportPlay:async()=>{}};
 e.h.mocks['../services/musicPreferencesService']=e.prefs;
 e.h.mocks['../services/audioSourceService']={resolveVideoSource:async(_track, options)=>{
   calls.push(['video-lookup']);
   if (options.excludedVideoId) {calls.push(['excluded-clip', options.excludedVideoId]);return {uri:null,fallback:true};}
   return {uri:'https://youtube.com/watch?v=bcdefghijkl',videoId:'bcdefghijkl',fallback:false};
 },getSelectedAudioSource:()=>studio,getCachedVideoSource:()=>null};
 e.h.mocks['../services/mediaService']={setupAudioMode:async()=>{},getLastMediaTypePreference:async()=> 'audio',saveMediaTypePreference(){},playAudio:async t=>{calls.push(['play-audio']);active=t;return {success:true};},pauseAudio:async()=>({success:true}),resumeAudio:async()=>({success:true}),stopAudio:async()=>{calls.push(['stop-audio']);active=null;status={isLoaded:false};},seekTo:async()=>({success:true}),onPlaybackStatusChange:fn=>{statusCallback=fn;return()=>{};},getPlaybackStatus:()=>status,getCurrentTrack:()=>active,rememberPlaybackTrack(){},getActiveMediaFilePath:()=>null,getActiveAudioSource:()=>studio,getCurrentStreamDiagnostics:()=>({}),invalidateStreamCache(){},invalidateActiveStream(){},getStreamUrl:async(_uri,_type,options)=>{
   if (options.preferRemote) {calls.push(['remote-video']);return {success:false,code:'REMOTE_STREAM_ERROR'};}
   if (options.alternateClient) {calls.push(['alternate-video']);return {success:false,code:'YTDLP_PROVIDER_BLOCKED',category:'bot',extraction_attempts:[{client:'android_vr',account:false,outcome:'YTDLP_PROVIDER_BLOCKED',category:'bot'}]};}
   return {success:true,url:'https://media.test/hls',protocol:'m3u8_native',ext:'mp4',source:'local-ytdlp'};
 }};
 // Refactor refactor/split-lomatunes: usePlayerQueue (src/screens/player/)
 // imports the same modules with the '../../...' specifier.
 for (const key of ['../services/recommendationService','../services/prefetchService','../services/cacheMaintenanceService','../services/mediaService','../services/musicPreferencesService','../components/Focusable','../services/audioSourceService','../services/artistService','../services/trackIdentificationService','../native/YtDlpBridge','../services/musicService','../components/PlayerControls','../components/TrackArtwork','../components/AddToPlaylistModal','../components/LyricsView']) e.h.mocks['../'+key]=e.h.mocks[key];
 const C=e.h.load('src/screens/Player.js').default;let tree;
 await renderer.act(async()=>{tree=renderer.create(React.createElement(C,{route:{params:{track:song()}},navigation:{goBack(){}}}));for(let i=0;i<10;i++)await tick();});
 assert.equal(calls.filter(call=>call[0]==='video-lookup').length,0,'opening the selected track starts audio only');
 const rows = () => tree.root.findAllByType('FocusButton').filter(node=>node.props.id?.startsWith('queue-item-'));
 assert.equal(rows().length,50);
 assert.ok(tree.root.findAllByType('TrackArtwork').some(node=>node.props.blurRadius===24 && !node.props.highResolution)); // backdrop: small rendition, blur hides it
 await renderer.act(async()=>{rows()[39].props.onFocus();await tick();});
 assert.equal(rows().length,100);
 await renderer.act(async()=>{rows()[39].props.onFocus();await tick();});
 assert.equal(rows().length,100,'reopening an already visited page does not append another batch');
 await renderer.act(async()=>{rows()[79].props.onFocus();await tick();});
 assert.equal(rows().length,150);
 renderer.act(()=>statusCallback(status));
 renderer.act(()=>{assert.equal(e.h.runTimer(3500),true);});
 assert.equal(tree.root.findAllByType('PlayerControls').length,0,'idle controls become automatic lyrics');
 assert.ok(tree.root.findAllByType('FocusButton').some(node=>node.props.id==='player-lyrics-scroll'));
 renderer.act(()=>tree.root.findAllByType('View').find(node=>node.props.onTouchEnd).props.onTouchEnd());
 assert.equal(tree.root.findAllByType('PlayerControls').length,1,'touch restores controls');
 assert.ok(!tree.root.findAllByType('FocusButton').some(node=>node.props.id==='player-lyrics-toggle'));
 let change;renderer.act(()=>{change=tree.root.findByType('PlayerControls').props.onMediaTypeChange('video');});
 await renderer.act(async()=>{for(let i=0;i<10;i++)await tick();});
 let native=tree.root.findByType('NativeVideo');assert.equal(native.props.source.overrideFileExtensionAndroid,'m3u8');assert.equal(calls.filter(c=>c[0]==='stop-audio').length,0);
 await renderer.act(async()=>{native.props.onError('decoder failure');await change;});
 assert.ok(active);assert.equal(calls.filter(c=>c[0]==='play-audio').length,0,'failure preserves existing audio without reloading it');
 assert.ok(!calls.some(c=>c[0]==='remote-video'),'rejected clip never waits on the remote server when local extraction exists');assert.ok(calls.some(c=>c[0]==='alternate-video'));assert.ok(calls.some(c=>c[0]==='excluded-clip'&&c[1]==='bcdefghijkl'));
 renderer.act(()=>{change=tree.root.findByType('PlayerControls').props.onMediaTypeChange('video');});
 await renderer.act(async()=>{for(let i=0;i<10;i++)await tick();});
 native=tree.root.findByType('NativeVideo');await renderer.act(async()=>{native.props.onLoad({isLoaded:true});await change;});
 assert.equal(calls.filter(c=>c[0]==='stop-audio').length,1);
 assert.equal(tree.root.findAllByType('PlayerControls').length,0,'the clip opens without an overlay');
 assert.equal(calls.find(c=>c[0]==='video-status')[1].shouldPlay,true);
 renderer.act(()=>tree.root.findAllByType('View').find(node=>node.props.onTouchEnd).props.onTouchEnd());
 assert.equal(tree.root.findByType('PlayerControls').props.mediaType,'video');
 renderer.act(()=>{assert.equal(e.h.runTimer(3500),true);});
 assert.equal(tree.root.findAllByType('PlayerControls').length,0);
 assert.equal(tree.root.findAllByType('NativeVideo').length,1);
 assert.ok(!tree.root.findAllByType('FocusButton').some(node=>node.props.id==='player-lyrics-scroll'));
 renderer.act(()=>tree.root.findAllByType('View').find(node=>node.props.onTouchEnd).props.onTouchEnd());
 assert.equal(tree.root.findAllByType('PlayerControls').length,1);
 await renderer.act(async()=>{tree.root.findByType('NativeVideo').props.onError('decoder failed after load');await tick();});
 assert.ok(JSON.stringify(tree.toJSON()).includes('decoder failed after load'),'runtime video errors still reach the existing diagnostics');
 renderer.act(()=>tree.unmount());
 await renderer.act(async()=>{
   tree=renderer.create(React.createElement(C,{route:{params:{track:song()}},navigation:{goBack(){}}}));
   for(let i=0;i<10;i++)await tick();
 });
 const unloadedChoice = rows()[8];
 await renderer.act(async()=>{await unloadedChoice.props.onPress();});
 assert.equal(active.title,'Queue 8','a choice outside the prefetch window still plays');
 renderer.act(()=>tree.unmount());
});
await test('generic Windows player load failure enters the automatic recovery ladder',async()=>{
 const errors=harness().load('src/utils/errors.js');
 // Screenshot case: m4a googlevideo, PLAYER_LOAD_ERROR, no HTTP status.
 assert.equal(errors.isRetryablePlayerLoadError({code:'PLAYER_LOAD_ERROR',message:'Falha de rede ao abrir a fonte de mídia.'}),true);
 assert.equal(errors.isRetryablePlayerLoadError({code:'STREAM_HTTP_410',httpStatus:410}),true);
 assert.equal(errors.isRetryablePlayerLoadError({code:'PLAYER_LOAD_TIMEOUT'}),true);
 assert.equal(errors.isRetryablePlayerLoadError({code:'YTDLP_VIDEO_UNAVAILABLE'}),false);
 assert.equal(errors.isRetryablePlayerLoadError({code:'CANCELLED'}),false);
 const fs=require('node:fs'),path=require('node:path');
 const hook=fs.readFileSync(path.join(__dirname,'../src/screens/player/usePlayerPlayback.js'),'utf8');
 assert.match(hook,/MAX_LOAD_ATTEMPTS = 3/);
 assert.match(hook,/alternateClient: retryAttempt \+ 1 >= MAX_LOAD_ATTEMPTS/);
 const stream=fs.readFileSync(path.join(__dirname,'../../shared/python/ytdlp/stream.py'),'utf8');
 assert.match(stream,/alternate_client: bool = False/);
 const main=fs.readFileSync(path.join(__dirname,'../../shared/python/ytdlp/main.py'),'utf8');
 assert.match(main,/alternate_client=payload\.get\("alternateClient"\) is True/);
});
console.log(`${count} playback/lyrics regression groups passed`);
})().catch(error=>{console.error(error);process.exitCode=1;});
