/* npm ci --prefix tests && node tests/regression.cjs
 * Native modules/network are controlled doubles; this does not replace Android QA.
 */
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const assert = require('node:assert/strict');
const deps = process.env.LOMA_TEST_DEPS || path.join(__dirname, 'node_modules');
const babel = require(path.join(deps, '@babel/core'));
const React = require(path.join(deps, 'react'));
const renderer = require(path.join(deps, 'react-test-renderer'));
const { act } = renderer;
const root = path.resolve(__dirname, '..');
let passed = 0;
async function test(name, fn) { await fn(); console.log(`PASS ${name}`); passed++; }
function harness(extra = {}) {
  const cache = new Map(), stored = new Map(), events = [], timers = new Map();
  const storage = {getItem: async k => stored.get(k) || null, setItem: async (k,v) => stored.set(k,v), removeItem: async k => stored.delete(k), getAllKeys: async()=>[...stored.keys()]};
  const bridge = {__esModule:true,isAvailable: () => true, logStreamEvent(){}, search: async (query, limit, type) => {
    const result = await remote(`https://catalog.test/search?q=${encodeURIComponent(query)}&type=${type}&limit=${limit}`);
    return { success: true, ...result };
  }, getAudioStream: async (url) => ({success:true,url:'https://media.test/audio?expire=9999999999',ext:'m4a',video_id:(String(url).match(/[?&]v=([A-Za-z0-9_-]{11})/)||[])[1]})};
  let remote = async () => ({ tracks: [{id:'abcdefghijk', resultType:'song',videoType:'MUSIC_VIDEO_TYPE_ATV', title:'Dynamite', artist:'BTS', channel:'BTS – Topic', duration:199, url:'https://www.youtube.com/watch?v=abcdefghijk'}] });
  const rn = {StyleSheet:{create:x=>x}, useWindowDimensions:()=>({width:1000}), Keyboard:{dismiss(){}}, Platform:{OS:'android'}, NativeModules:{}};
  rn.BackHandler={addEventListener:()=>({remove(){}})};
  rn.AccessibilityInfo = { isReduceMotionEnabled: async () => false, addEventListener: () => ({ remove() {} }) };
  rn.Easing = { bezier: () => value => value, out: easing => easing, in: easing => easing, cubic: value => value, quad: value => value };
  rn.Animated = {
    Value: class {
      constructor(value) { this.value = value; this.listeners = new Set(); }
      setValue(value) { this.value = value; this.listeners.forEach(listener => listener({ value })); }
      addListener(listener) { this.listeners.add(listener); return listener; }
      removeListener(listener) { this.listeners.delete(listener); }
      stopAnimation() {}
    },
    View: 'AnimatedView',
    timing: (value, config) => ({ start(callback) { value.setValue(config.toValue); callback?.({ finished: true }); }, stop() {} }),
  };
  for(const n of ['View','Text','TextInput','FlatList','TouchableOpacity','ActivityIndicator','ScrollView','Image']) rn[n]=n;
  const mocks = {'react':React, 'react-native':rn, '@react-native-async-storage/async-storage':storage,
    '@react-navigation/native':{useFocusEffect: cb => React.useEffect(cb,[cb])},
    '../native/YtDlpBridge':bridge,
    '../components/Focusable':({children})=>React.createElement('Focusable',null,children),
    '../components/TrackArtwork':()=>React.createElement('Artwork'),
    './musicPreferencesService':{getPreferenceScope:()=> 'test',getSongPreferences:async()=>({approved:null,rejectedAudioIds:[],offsets:{},feedback:'neutral'}),onMusicPreferencesChange:()=>()=>{},personalizeQueue:async tracks=>tracks},
    './cacheMaintenanceService':{registerDownloadedFile:async()=>{},releaseInUse:async()=>{}},
    'expo-av':{Audio:{setAudioModeAsync:async()=>{}, Sound:{createAsync:async(source)=>({sound:{source,unloadAsync:async()=>{}}})}}},
    ...extra};
  const sandbox = {console:{log(){},warn(){},error(){}},__DEV__:false,process:{env:{}},performance,Date,URL,AbortController,
    setTimeout:(fn,ms)=>{const t=setTimeout(()=>{timers.delete(t);fn();},ms);t.unref();timers.set(t,{fn,ms});return t;},clearTimeout:t=>{timers.delete(t);clearTimeout(t);}, setInterval:(fn,ms)=>{const timer=setInterval(fn,ms);timer.unref();return timer;}, clearInterval,
    fetch:async (...args)=>({ok:true,status:200,text:async()=>JSON.stringify(await remote(...args))})};
  sandbox.global = sandbox;
  function load(file) {
    if (cache.has(file)) return cache.get(file).exports;
    const module={exports:{}};cache.set(file,module);
    const code=babel.transformSync(fs.readFileSync(file,'utf8'),{filename:file, configFile:false,babelrc:false,
      plugins:[path.join(deps,'@babel/plugin-transform-modules-commonjs'), [path.join(deps,'@babel/plugin-transform-react-jsx'), {runtime:'classic'}], function({types:t}){return {visitor:{ImportExpression(p){p.replaceWith(t.callExpression(t.memberExpression(t.identifier('Promise'),t.identifier('resolve')),[t.callExpression(t.identifier('require'),[p.node.source])]))}}};}]}).code;
    const req=(id)=>{
      if (Object.hasOwn(mocks,id)) return mocks[id];
      if (id.startsWith('.')) return load(path.resolve(path.dirname(file), id.endsWith('.js')?id:`${id}.js`));
      throw Error(`Unmocked import ${id} from ${file}`);
    };
    vm.runInNewContext(`(function(require,module,exports){${code}\n})`,sandbox,{filename:file})(req,module,module.exports);
    return module.exports;
  }
  return {load:p=>load(path.join(root,p)),mocks,bridge,stored,env:sandbox.process.env,remote:fn=>remote=fn,runTimer:ms=>{const item=[...timers].find(([,value])=>value.ms===ms);if(!item)return false;const [id,value]=item;clearTimeout(id);timers.delete(id);value.fn();return true;}};
}
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
module.exports = { harness };
if (require.main === module) (async()=>{
 await test('static: all JS/JSX parse and relative imports resolve',()=>{
   let count=0;function walk(dir){for(const f of fs.readdirSync(dir)){const p=path.join(dir,f);if(fs.statSync(p).isDirectory())walk(p);else if(/\.jsx?$/.test(f)){
     const ast=babel.parseSync(fs.readFileSync(p,'utf8'),{filename:p,configFile:false,babelrc:false,parserOpts:{plugins:['jsx']}});
     for(const n of ast.program.body) if(n.type==='ImportDeclaration'&&n.source.value.startsWith('.')) {
       const target=path.resolve(path.dirname(p),n.source.value); assert.ok([target,`${target}.js`,path.join(target,'index.js')].some(p=>fs.existsSync(p)),`${p}: ${target}`);
     } count++;
   }}}walk(path.join(root,'src'));console.log(`  ${count} source files checked`);
 });
await test('catalog search keeps provider order and metadata through cache and refresh', async () => {
   const h = harness(), service = h.load('src/services/searchService.js');
   let calls = 0;
   h.bridge.search = async (query, limit, type) => {
     assert.equal(type, 'music');
     return { success: true, tracks: [{ id: 'abcdefghijk', resultType: 'song', videoType: 'MUSIC_VIDEO_TYPE_ATV', title: `${query} ${++calls}`, artists: [{ name: 'BTS' }], album: { name: 'BE' }, duration: 199 }] };
   };
   const first = await service.searchTracks('cold');
   assert.equal(first.source, 'youtube-music');
   assert.equal(first.tracks[0].album, 'BE');
   assert.equal(first.tracks[0].artist, 'BTS');
   assert.equal(first.tracks[0].duration, '03:19');
   assert.equal((await service.searchTracks('cold')).fromCache, true);
   await service.searchTracks('second cold');
   assert.equal(calls, 2);
   await service.searchTracks('cold', { useCache: false, refresh: true });
   assert.equal((await service.searchTracks('cold')).tracks[0].title, 'cold 3');
 });
await test('video search rejects bad remote responses and normalizes provider metadata', async () => {
   const h = harness(), service = h.load('src/services/searchService.js');
   for (const data of [{success:false,error:'offline'},{tracks:{}},{}]) {
     h.remote(async()=>data);
     assert.equal((await service.searchTracks('x',{type:'video',useCache:false})).success,false);
   }
   h.remote(async()=>({data:{tracks:[{encoded:'opaque',info:{identifier:'abcdefghijk',title:'Test',author:'BTS - Topic',length:199000,uri:'https://youtube.com/watch?v=abcdefghijk'}}]}}));
   const result = await service.searchTracks('x', { type: 'video', useCache: false });
   assert.equal(result.tracks[0].duration, '03:19');
   assert.equal(result.tracks[0].channel, 'BTS - Topic');
 });
await test('video searches keep the remote and on-device caches independent', async () => {
   const h = harness(), service = h.load('src/services/searchService.js');
   await service.searchTracks('same', { type: 'video' });
   let local = 0;
   h.bridge.search = async () => { local++; return { success: true, tracks: [{ id: 'abcdefghijk', title: 'local' }] }; };
   const result = await service.searchTracks('same', { type: 'video', forceLocal: true });
   assert.equal(result.source, 'youtube-innertube');
   assert.equal(local, 1);
 });
await test('selected catalog and saved tracks retain their exact video ID without searching again', async () => {
   const h = harness();
   h.remote(async () => { throw Error('Playback must not search again'); });
   const resolver = h.load('src/services/audioSourceService.js');
   const chosen = { videoId: 'abcdefghijk', resultType: 'song', videoType: 'MUSIC_VIDEO_TYPE_ATV', title: 'Dynamite', artist: 'BTS' };
   const source = await resolver.resolveAudioSource(chosen);
   assert.equal(source.uri, 'https://www.youtube.com/watch?v=abcdefghijk');
   assert.equal(source.kind, 'catalog');
   const saved = await resolver.resolveAudioSource('https://youtube.com/watch?v=original123');
   assert.equal(saved.videoId, 'original123');
 });
 await test('video resolver never searches a clip version without counterpart',async()=>{
   const h=harness();let calls=[];h.remote(async(url)=>{calls.push(url);return {tracks:[{id:'abcdefghijk',title:'Dynamite (Official MV)',channel:'BTS Official',artist:'BTS',duration:199,url:'https://youtube.com/watch?v=abcdefghijk'}]};});
   const r=await h.load('src/services/audioSourceService.js').resolveVideoSource({uri:'https://youtube.com/watch?v=original123',title:'Dynamite',artist:'BTS',duration:'03:19'});
   assert.equal(r.fallback,true);assert.equal(r.fallbackReason,'no-counterpart');assert.equal(calls.length,0);
 });
await test('mounted Search lists same-title songs and opens the Player only after a choice', async () => {
   const h = harness(), Screen = h.load('src/screens/Search.js').default;
   const navigation = [];
   let calls = 0, tree;
   h.bridge.search = async (query, _limit, type) => {
     calls++;
     assert.equal(type, 'music');
     return { success: true, tracks: [
       {id:'abcdefghijk', resultType:'song',videoType:'MUSIC_VIDEO_TYPE_ATV', title:query, artist:'BTS', album:'BE', duration:199},
       {id:'bcdefghijkl', resultType:'song',videoType:'MUSIC_VIDEO_TYPE_ATV', title:query, artist:'Outro artista', album:'Outro álbum', duration:211},
     ] };
   };
   await act(async()=>{tree=renderer.create(React.createElement(Screen,{navigation:{navigate:(...args)=>navigation.push(args)}}));});
   const input = () => tree.root.findByType('TextInput');
   const list = () => tree.root.findByType('FlatList');
   async function submit(query) {
     await act(async()=>input().props.onChangeText(query));
     await act(async()=>input().props.onSubmitEditing());
   }
   await submit('Dynamite');
   assert.equal(list().props.data.length,2);
   assert.equal(navigation.length,0);
   assert.equal(list().props.data[1].album,'Outro álbum');
   const row = list().props.renderItem({item:list().props.data[1],index:1});
   row.props.onPress();
   assert.equal(navigation[0][0],'Player');
   assert.equal(navigation[0][1].track.videoId,'bcdefghijkl');
   await submit('Dynamite');
   assert.equal(calls,1);
   await submit('Thunderous');
   assert.equal(list().props.data[0].title,'Thunderous');
   await act(async()=>list().props.onRefresh());
   assert.equal(calls,3);
   await act(async()=>list().props.onViewableItemsChanged({viewableItems:[{index:0}]}));
   assert.ok(h.load('src/services/diagnosticsService.js').getLogs({category:'REFRESH'}).some(e=>e.message==='Resultados visíveis na lista'));
   await act(async()=>tree.unmount());
 });
 await test('mounted Search: stale response during debounce cannot replace current results',async()=>{
   const h=harness(),Screen=h.load('src/screens/Search.js').default;const pending=[];
   h.remote(()=>new Promise(resolve=>pending.push(resolve)));let tree;
   await act(async()=>{tree=renderer.create(React.createElement(Screen,{navigation:{navigate(){}}}));});
   const input=()=>tree.root.findByType('TextInput'),list=()=>tree.root.findByType('FlatList');
   await act(async()=>input().props.onChangeText('old'));let old;
   act(()=>{old=input().props.onSubmitEditing();});await act(async()=>sleep(0));
   await act(async()=>input().props.onChangeText('new'));
   await act(async()=>{pending[0]({tracks:[{id:'abcdefghijk',resultType:'song',videoType:'MUSIC_VIDEO_TYPE_ATV',title:'old',url:'https://youtube.com/watch?v=abcdefghijk'}]});await sleep(0);});
   assert.equal(list().props.data.length,0);
   act(()=>input().props.onSubmitEditing());await act(async()=>sleep(0));
   await act(async()=>{pending[1]({tracks:[{id:'abcdefghijk',resultType:'song',videoType:'MUSIC_VIDEO_TYPE_ATV',title:'new',url:'https://youtube.com/watch?v=abcdefghijk'}]});await sleep(0);});
   assert.equal(list().props.data[0].title,'new');
   await act(async()=>input().props.onChangeText('third'));act(()=>input().props.onSubmitEditing());await act(async()=>sleep(0));
   assert.equal(list().props.data[0].title,'new', 'Previous results stay while loading');
   await act(async()=>input().props.onChangeText('fourth'));act(()=>input().props.onSubmitEditing());await act(async()=>sleep(0));
   const row=title=>({tracks:[{id:'abcdefghijk',resultType:'song',videoType:'MUSIC_VIDEO_TYPE_ATV',title,url:'https://youtube.com/watch?v=abcdefghijk'}]});
   await act(async()=>{pending[3](row('fourth'));await sleep(0);});
   await act(async()=>{pending[2](row('third'));await sleep(0);});
   assert.equal(list().props.data[0].title,'fourth','Late old response cannot replace newest');
   await act(async()=>tree.unmount());
 });
 await test('mounted Search: fast typing collapses to one debounced search',async()=>{
   const h=harness(),Screen=h.load('src/screens/Search.js').default;
   const queries=[];
   h.bridge.search=async(query)=>{
     queries.push(query);
     return {success:true,tracks:[{id:'abcdefghijk',resultType:'song',videoType:'MUSIC_VIDEO_TYPE_ATV',title:query,artist:'Stray Kids',duration:204}]};
   };
   let tree;
   await act(async()=>{tree=renderer.create(React.createElement(Screen,{navigation:{navigate(){}}}));});
   const input=()=>tree.root.findByType('TextInput'),list=()=>tree.root.findByType('FlatList');
   // Every keystroke inside the 350ms window resets the timer: no
   // intermediate prefix (t, to, top, ...) reaches the bridge.
   for(const text of ['t','to','top','topl','topli','toplin','topline']){
     await act(async()=>input().props.onChangeText(text));
   }
   assert.deepEqual(queries,[]);
   await act(async()=>{assert.equal(h.runTimer(350),true);await sleep(0);});
   assert.deepEqual(queries,['topline']);
   assert.equal(list().props.data[0].title,'topline');
   await act(async()=>tree.unmount());
 });
 await test('media URL renewal replaces cache and propagates to audio player, bypassing prefetch',async()=>{
   const h=harness({'./prefetchService':{getPrefetchedStream:()=>({url:'https://stale.test/audio',mediaUrl:'https://youtube.com/watch?v=abcdefghijk'})}});
   let calls=0;h.bridge.getAudioStream=async(url)=>({success:true,url:`https://media.test/${++calls}?expire=9999999999`,ext:'m4a',video_id:(String(url).match(/[?&]v=([A-Za-z0-9_-]{11})/)||[])[1]});
   const m=h.load('src/services/mediaService.js'),uri='https://youtube.com/watch?v=abcdefghijk';
   assert.ok((await m.getStreamUrl(uri)).url.includes('/1?'));assert.equal((await m.getStreamUrl(uri)).fromCache,true);
   assert.ok((await m.getStreamUrl(uri,'audio',{bypassCache:true})).url.includes('/2?'));
   assert.ok((await m.getStreamUrl(uri)).url.includes('/2?'));
   const result=await m.playAudio({uri,title:'Dynamite',artist:'BTS',channel:'BTS - Topic'},null,'initial-retry',{cacheInvalidated:true});
   assert.equal(result.success,true,JSON.stringify(result));assert.ok(result.sound.source.uri.includes('/3?'));
 });
 await test('diagnostics preserve pending logs on reload and redact URL parameters',async()=>{
   const h=harness(),d=h.load('src/services/diagnosticsService.js');const op=d.startOperation('REFRESH','request');op.info('received');op.success('used');
   d.logEvent('CACHE','https://example.test/file?token=hidden',{detail:{password:'hidden'}});
   await d.reloadLogs();assert.equal(d.getLogs({category:'REFRESH'}).length,3);assert.ok(d.getLogs({category:'REFRESH'}).every(e=>e.detail.operationId===op.id));assert.ok(!d.getLogsText().includes('hidden'));
   await sleep(1400);assert.ok([...h.stored.values()].some(v=>v.includes('request')));
 });
 console.log(`${passed} regression groups passed`);
})().catch(e=>{console.error(e);process.exitCode=1;});
