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
  const bridge = {__esModule:true,isAvailable: () => true, logStreamEvent(){}, search: async () => {throw Error('Local must not run');}, getAudioStream: async () => ({success:true,url:'https://media.test/audio?expire=9999999999',ext:'m4a'})};
  let remote = async () => ({ tracks: [{id:'abcdefghijk', title:'Dynamite', artist:'BTS', channel:'BTS – Topic', duration:199, url:'https://www.youtube.com/watch?v=abcdefghijk'}] });
  const rn = {StyleSheet:{create:x=>x}, useWindowDimensions:()=>({width:1000}), Keyboard:{dismiss(){}}, Platform:{OS:'android'}, NativeModules:{}};
  rn.BackHandler={addEventListener:()=>({remove(){}})};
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
 await test('remote default, metadata preserved, cold/cache/second cold and refresh replacement',async()=>{
   const h=harness(), s=h.load('src/services/searchService.js');let calls=0;
   h.remote(async()=>{calls++;return {tracks:[{id:'abcdefghijk',title:`v${calls}`,channel:'BTS – Topic',artist:'BTS',duration:199,url:'https://youtube.com/watch?v=abcdefghijk'}]};});
   const a=await s.searchTracks('cold');assert.equal(a.success,true);assert.equal(a.fromCache,false);assert.equal(a.tracks[0].channel,'BTS – Topic');
   const b=await s.searchTracks('cold');assert.equal(b.fromCache,true);assert.equal(calls,1);assert.notEqual(a.tracks,b.tracks);
   await s.searchTracks('second cold');assert.equal(calls,2);
   const fresh=await s.searchTracks('cold',{useCache:false,refresh:true});assert.equal(calls,3);assert.equal(fresh.tracks[0].title,'v3');
   assert.equal((await s.searchTracks('cold')).tracks[0].title,'v3');
 });
 await test('remote rejects error envelopes and invalid arrays; Lavalink metadata normalizes',async()=>{
   const h=harness(),s=h.load('src/services/searchService.js');
   for(const data of [{success:false,error:'offline'},{tracks:{}},{}]){h.remote(async()=>data);assert.equal((await s.searchTracks('x',{useCache:false})).success,false);}
   h.remote(async()=>({data:{tracks:[{encoded:'opaque',info:{identifier:'abcdefghijk',title:'Test',author:'BTS - Topic',length:199000,uri:'https://youtube.com/watch?v=abcdefghijk'}}]}}));
   const r=await s.searchTracks('x',{useCache:false});assert.equal(r.tracks[0].duration,'03:19');assert.equal(r.tracks[0].channel,'BTS - Topic');
 });
 await test('local remains manually selectable and isolated from remote cache',async()=>{
   const h=harness(),s=h.load('src/services/searchService.js');await s.searchTracks('same');let calls=0;
   h.bridge.search=async()=>{calls++;return {success:true,tracks:[{id:'abcdefghijk',title:'local',url:'https://youtube.com/watch?v=abcdefghijk'}]};};
   assert.equal((await s.searchTracks('same',{forceLocal:true})).source,'local-ytdlp');assert.equal(calls,1);
 });
 await test('Studio Topic variants accepted in one search, positive cache, original Topic reused',async()=>{
   for(const channel of ['BTS - Topic','BTS – Topic','BTS — Topic','BTS Topic','BTS - Topic (2)']){
     const h=harness();let calls=0;h.remote(async()=>{calls++;return {tracks:[{id:'abcdefghijk',title:'Dynamite (Official Audio)',artist:'BTS',channel,duration:199,url:'https://youtube.com/watch?v=abcdefghijk'}]};});
     const a=h.load('src/services/audioSourceService.js');const track={id:'original123',uri:'https://youtube.com/watch?v=original123',artist:'BTS',title:'Dynamite',duration:'03:19'};
     const r=await a.resolveAudioSource(track);assert.equal(r.kind,'topic',channel);assert.ok(r.score>=90);assert.equal(calls,1);
     assert.equal((await a.resolveAudioSource(track)).fromCache,true);assert.equal(calls,1);
     const own=await a.resolveAudioSource({...track,id:'abcdefghijk',uri:r.uri,channel});assert.equal(own.verifiedOrigin,true);assert.equal(calls,1);
   }
 });
 await test('Topic channel used as artist metadata is normalized before identification',async()=>{
   const h=harness();let calls=0;h.remote(async()=>{calls++;throw Error('No search needed for correct origin');});
   const r=await h.load('src/services/audioSourceService.js').resolveAudioSource({id:'abcdefghijk',uri:'https://youtube.com/watch?v=abcdefghijk',title:'Dynamite',artist:'BTS – Topic',channel:'BTS – Topic',duration:'03:19'});
   assert.equal(r.kind,'topic');assert.equal(r.verifiedOrigin,true);assert.equal(calls,0);
 });
 await test('Studio rejects live/cover/remix/instrumental, wrong channel and bad duration',async()=>{
   for(const patch of [{title:'Dynamite (Live)'},{title:'Dynamite cover'},{title:'Dynamite remix'},{title:'Dynamite instrumental'},{channel:'BTS fans - Topic'},{channel:'BTS cover Official'},{duration:500},{title:'Unrelated title'}]){
     const h=harness();h.remote(async()=>({tracks:[{id:'abcdefghijk',title:'Dynamite',artist:'BTS',channel:'BTS - Topic',duration:199,url:'https://youtube.com/watch?v=abcdefghijk',...patch}]}));
     assert.equal((await h.load('src/services/audioSourceService.js').resolveAudioSource({id:'original123',uri:'https://youtube.com/watch?v=original123',artist:'BTS',title:'Dynamite',duration:'03:19'})).fallback,true,JSON.stringify(patch));
   }
 });
 await test('video resolver uses normal YouTube and never accepts Topic as a clip',async()=>{
   const h=harness();let calls=[];h.remote(async(url)=>{calls.push(url);return {tracks:[{id:'abcdefghijk',title:'Dynamite (Official MV)',channel:'BTS Official',artist:'BTS',duration:199,url:'https://youtube.com/watch?v=abcdefghijk'}]};});
   const r=await h.load('src/services/audioSourceService.js').resolveVideoSource({uri:'https://youtube.com/watch?v=original123',title:'Dynamite',artist:'BTS',duration:'03:19'});
   assert.equal(r.fallback,false);assert.ok(calls.every(x=>x.includes('type=video')));
 });
 await test('mounted Search: cold → cache → another cold immediately updates FlatList',async()=>{
   const h=harness(),Screen=h.load('src/screens/Search.js').default;let calls=0;h.remote(async()=>({tracks:[{id:'abcdefghijk',title:`Response ${++calls}`,artist:'BTS',url:'https://youtube.com/watch?v=abcdefghijk'}]}));
   let tree;await act(async()=>{tree=renderer.create(React.createElement(Screen,{navigation:{navigate(){}}}));});
   const input=()=>tree.root.findByType('TextInput');const list=()=>tree.root.findByType('FlatList');
   async function submit(q){await act(async()=>input().props.onChangeText(q));await act(async()=>input().props.onSubmitEditing());}
   await submit('cold');assert.equal(list().props.data[0].title,'Response 1');
   await submit('cold');assert.equal(calls,1);assert.equal(list().props.data[0].title,'Response 1');
   await submit('another cold');assert.equal(list().props.data[0].title,'Response 2');
   await act(async()=>list().props.onRefresh());assert.equal(list().props.data[0].title,'Response 3');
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
   await act(async()=>{pending[0]({tracks:[{id:'abcdefghijk',isMusicTrack:true,title:'old',url:'https://youtube.com/watch?v=abcdefghijk'}]});await sleep(0);});
   assert.equal(list().props.data.length,0);
   act(()=>input().props.onSubmitEditing());await act(async()=>sleep(0));
   await act(async()=>{pending[1]({tracks:[{id:'abcdefghijk',isMusicTrack:true,title:'new',url:'https://youtube.com/watch?v=abcdefghijk'}]});await sleep(0);});
   assert.equal(list().props.data[0].title,'new');
   await act(async()=>input().props.onChangeText('third'));act(()=>input().props.onSubmitEditing());await act(async()=>sleep(0));
   assert.equal(list().props.data[0].title,'new', 'Previous results stay while loading');
   await act(async()=>input().props.onChangeText('fourth'));act(()=>input().props.onSubmitEditing());await act(async()=>sleep(0));
   const row=title=>({tracks:[{id:'abcdefghijk',isMusicTrack:true,title,url:'https://youtube.com/watch?v=abcdefghijk'}]});
   await act(async()=>{pending[3](row('fourth'));await sleep(0);});
   await act(async()=>{pending[2](row('third'));await sleep(0);});
   assert.equal(list().props.data[0].title,'fourth','Late old response cannot replace newest');
   await act(async()=>tree.unmount());
 });
 await test('media URL renewal replaces cache and propagates to audio player, bypassing prefetch',async()=>{
   const h=harness({'./prefetchService':{getPrefetchedStream:()=>({url:'https://stale.test/audio',mediaUrl:'https://youtube.com/watch?v=abcdefghijk'})}});
   let calls=0;h.bridge.getAudioStream=async()=>({success:true,url:`https://media.test/${++calls}?expire=9999999999`,ext:'m4a'});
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
