/* npm ci --prefix tests && node tests/focus.test.cjs
 * Tests actual React components with controlled native layout events.
 * An Android TV is still needed to approve native rendering and D-pad behavior.
 */
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const assert = require('node:assert/strict');
const deps = process.env.LOMA_TEST_DEPS || path.join(__dirname, 'node_modules');
const babel = require(path.join(deps, '@babel/core'));
const traverse = require(path.join(deps, '@babel/traverse')).default;
const React = require(path.join(deps, 'react'));
const renderer = require(path.join(deps, 'react-test-renderer'));
const { act } = renderer;
const root = path.resolve(__dirname, '..');
const flatten = style => Array.isArray(style) ? Object.assign({}, ...style.map(flatten)) : style || {};
let passed = 0;
function test(name, run) { run(); passed++; console.log(`PASS ${name}`); }
function harness() {
  const cache = new Map(), registered = new Map();
  const manager = {
    register:(id, config)=>registered.set(id,config), unregister:id=>registered.delete(id),
    updateLayout(){}, on:()=>()=>{},
  };
  class Value { constructor(value) { this.value = value; } setValue(value) { this.value = value; } stopAnimation() {} }
  const rn = {Platform:{OS:'android',isTV:true},StyleSheet:{create:x=>x,flatten},
    AccessibilityInfo: { isReduceMotionEnabled: async () => false, addEventListener: () => ({ remove() {} }) },
    Easing: { bezier: () => value => value },
    Animated:{Value,View:'AnimatedView',timing:(value,config)=>({start:()=>{value.value=config.toValue;},stop(){}})},
    useWindowDimensions:()=>({width:1280,height:720})};
  for (const n of ['View','Text','TextInput','TouchableOpacity','ScrollView','ActivityIndicator']) rn[n]=n;
  function load(file) {
    if(cache.has(file))return cache.get(file).exports;
    const mod={exports:{}};cache.set(file,mod);
    const code=babel.transformSync(fs.readFileSync(file,'utf8'),{filename:file,configFile:false,babelrc:false,
      plugins:[path.join(deps,'@babel/plugin-transform-modules-commonjs'),[path.join(deps,'@babel/plugin-transform-react-jsx'),{runtime:'classic'}]]}).code;
    const req=id=>{
      if(id==='react')return React;
      if(id==='@expo/vector-icons/MaterialIcons')return 'MaterialIcon';
      if(id==='../services/lyricsService')return {romanizeLyricsData:async()=>({success:false})};
      if(id==='../services/diagnosticsService')return {monotonicNowMs:()=>0};
      if(id==='react-native')return rn;
      if(id==='react-native-safe-area-context')return {useSafeAreaInsets:()=>({top:0,left:0,bottom:0,right:0})};
      if(id.endsWith('/FocusManager'))return {__esModule:true,default:manager,FOCUS_EVENTS:{FOCUS_CHANGE:'change'}};
      if(id==='./TrackArtwork')return ()=>React.createElement('Artwork');
      if(id.startsWith('.'))return load(path.resolve(path.dirname(file),id.endsWith('.js')?id:`${id}.js`));
      throw Error(`Unexpected import ${id}`);
    };
    vm.runInNewContext(`(function(require,module,exports){${code}\n})`,{console,setTimeout,clearTimeout})(req,mod,mod.exports);
    return mod.exports;
  }
  const loadComponent=name=>load(path.join(root,'src/components',`${name}.js`));
  const F=loadComponent('Focusable').default;
  let tree;
  return {F,registered,load:loadComponent,
    mount: element=>{act(()=>{tree=renderer.create(element,{createNodeMock:()=>({measure:cb=>cb(0,0,100,100,0,0)})});});return tree;},
    unmount:()=>act(()=>tree.unmount()),
  };
}
const event=(width,height,x=0,y=0)=>({nativeEvent:{layout:{width,height,x,y}}});
const ring=tree=>flatten(tree.root.findByType('AnimatedView').props.style);
function expectBounds(style, rect, radius) {
  for(const k of ['left','top','width','height'])assert.equal(style[k],rect[k],k);
  assert.equal(style.borderRadius,radius);
  assert.equal(style.transform,undefined);assert.equal(style.shadowRadius,undefined);assert.equal(style.elevation,undefined);
}

test('square, rounded rectangle, pill and circle use the native button border box',()=>{
  for(const [width,height,radius] of [[64,64,0],[180,50,8],[150,58,29],[80,80,40]]){
    const h=harness(),tree=h.mount(React.createElement(h.F,{id:'target'},React.createElement('TouchableOpacity',{style:{width,height,borderRadius:radius,marginRight:15,marginBottom:10}})));
    act(()=>tree.root.findByType('TouchableOpacity').props.onLayout(event(width,height,5,7)));
    expectBounds(ring(tree),{left:5,top:7,width,height},radius);h.unmount();
  }
});

test('layout/size changes and corner-only changes update an existing focused control',()=>{
  const h=harness();const element=(size,radius)=>React.createElement(h.F,{id:'play'},React.createElement('TouchableOpacity',{style:[{width:80,height:80,borderRadius:40},{width:size,height:size,borderRadius:radius}]}));
  const tree=h.mount(element(80,40));act(()=>tree.root.findByType('TouchableOpacity').props.onLayout(event(80,80)));
  act(()=>h.registered.get('play').onFocus());assert.equal(ring(tree).opacity.value,1);
  act(()=>tree.update(element(68,34)));act(()=>tree.root.findByType('TouchableOpacity').props.onLayout(event(68,68)));
  expectBounds(ring(tree),{left:0,top:0,width:68,height:68},34);
  act(()=>tree.update(element(68,8)));assert.equal(ring(tree).borderRadius,8);h.unmount();
});

test('per-corner/RTL styles retained; focusStyle cannot distort measured geometry',()=>{
  const h=harness(),tree=h.mount(React.createElement(h.F,{id:'target',focusStyle:{borderRadius:999,left:-7,transform:[{scale:2}],borderColor:'#1DB954'}},React.createElement('TouchableOpacity',{style:[{borderRadius:8},{borderTopLeftRadius:0,borderBottomEndRadius:16}]})));
  act(()=>tree.root.findByType('TouchableOpacity').props.onLayout(event(200,48)));
  assert.equal(ring(tree).borderTopLeftRadius,0);assert.equal(ring(tree).borderBottomEndRadius,16);assert.equal(ring(tree).borderColor,'#1DB954');
  expectBounds(ring(tree),{left:0,top:0,width:200,height:48},8);h.unmount();
});

test('onLayout, action, input ref, directional handling and scroll configuration survive',()=>{
  const h=harness();let layouts=0,presses=0;const ref=React.createRef(),scrollRef={current:null};
  const tree=h.mount(React.createElement(h.F,{id:'input',scrollRef,onPress:()=>presses++,onDirection:d=>d==='right'},React.createElement('TextInput',{ref,style:{borderRadius:10},onLayout:()=>layouts++})));
  act(()=>tree.root.findByType('TextInput').props.onLayout(event(320,54)));
  assert.equal(layouts,1);assert.ok(ref.current);assert.equal(tree.root.findByType('TextInput').props.children,undefined);
  h.registered.get('input').onPress();assert.equal(presses,1);assert.equal(h.registered.get('input').onDirection('right'),true);assert.equal(h.registered.get('input').scrollRef,scrollRef);
  h.unmount();assert.equal(h.registered.size,0);
});

test('MusicCard and PlaylistItem report their internal surface, excluding their margins',()=>{
  for(const name of ['MusicCard','PlaylistItem']){
    const h=harness(),C=h.load(name).default;
    const props=name==='MusicCard'?{track:{title:'Track'},variant:'compact'}:{playlist:{name:'Playlist'}};
    const tree=h.mount(React.createElement(h.F,{id:name},React.createElement(C,props)));
    const target=tree.root.findByType('TouchableOpacity');assert.equal(flatten(target.props.style).marginBottom,10);
    act(()=>target.props.onLayout(event(180,240)));
    expectBounds(ring(tree),{left:0,top:0,width:180,height:240},8);h.unmount();
  }
});

test('PlayerControls covers all five buttons in normal and compact layouts',()=>{
  for(const compact of [false,true]){
    const h=harness(),C=h.load('PlayerControls').default;
    const tree=h.mount(React.createElement(C,{compact,onMediaTypeChange(){}}));
    assert.equal(h.registered.size,5);
    act(()=>{for(const target of tree.root.findAllByType('TouchableOpacity')){
      const style=flatten(target.props.style);target.props.onLayout(event(style.width||160,style.height||style.minHeight));
    }});
    for(const scope of tree.root.findAllByType(h.F)){
      const buttonStyle=flatten(scope.findByType('TouchableOpacity').props.style),outline=flatten(scope.findByType('AnimatedView').props.style);
      assert.equal(outline.borderRadius,buttonStyle.borderRadius||0);assert.equal(outline.height,buttonStyle.height||buttonStyle.minHeight);
    }
    h.unmount();
  }
});

test('lyrics surfaces and nested retry get independent contours; viewport layout still works',()=>{
  const h=harness(),C=h.load('LyricsView').default;
  const tree=h.mount(React.createElement(h.F,{id:'lyrics'},React.createElement(C,{status:'error',style:{flex:1,borderRadius:12},onPressRetry(){}})));
  const outer=tree.root.findAllByType('View').find(v=>v.props.onLayout&&flatten(v.props.style).flex===1&&!v.props.focusable);
  act(()=>outer.props.onLayout(event(600,300)));
  const retry=tree.root.findAllByType('Text').find(t=>t.props.onPress);act(()=>retry.props.onLayout(event(160,40,0,80)));
  const outlines=tree.root.findAllByType('AnimatedView').map(v=>flatten(v.props.style));
  assert.ok(outlines.some(s=>s.width===600&&s.borderRadius===12));assert.ok(outlines.some(s=>s.width===160&&s.borderRadius===0));
  assert.ok(h.registered.has('player-lyrics-retry'));h.unmount();
});

test('disabled controls keep layout but never register or paint a focus indicator',()=>{
  const h=harness(),tree=h.mount(React.createElement(h.F,{id:'disabled',focusable:false,style:{flex:1}},React.createElement('TouchableOpacity',{style:{borderRadius:8}})));
  assert.equal(h.registered.size,0);assert.equal(tree.root.findAllByType('AnimatedView').length,0);assert.equal(flatten(tree.root.findByType('View').props.style).flex,1);h.unmount();
});

test('all focus surfaces and clickable elements in every screen/component are covered',()=>{
  const supported=new Set(['View','Text','TextInput','TouchableOpacity','ScrollView','MusicCard','PlaylistItem','LyricsView']);
  let surfaces=0,clicks=0;
  function walk(dir){for(const file of fs.readdirSync(dir)){const name=path.join(dir,file);if(fs.statSync(name).isDirectory()){walk(name);continue;}if(!file.endsWith('.js'))continue;
    const ast=babel.parseSync(fs.readFileSync(name,'utf8'),{configFile:false,babelrc:false,parserOpts:{plugins:['jsx']}});
    traverse(ast,{JSXElement(p){
      const tag=p.node.openingElement.name.name;
      if(tag==='Focusable'){
        const kids=p.node.children.filter(n=>n.type==='JSXElement');assert.equal(kids.length,1,`${name}: single focus surface`);
        assert.ok(supported.has(kids[0].openingElement.name.name),`${name}: unhandled surface ${kids[0].openingElement.name.name}`);surfaces++;
      }
      if(['TouchableOpacity','Text','TextInput','Pressable','Button'].includes(tag) && (tag==='TextInput'||p.node.openingElement.attributes.some(a=>a.name?.name==='onPress'))){
        const ancestor=p.findParent(a=>a.isJSXElement()&&a.node.openingElement.name.name==='Focusable');
        assert.ok(ancestor||['MusicCard.js','PlaylistItem.js'].includes(file),`${name}: clickable ${tag} outside focus system`);clicks++;
      }
    }});
  }}walk(path.join(root,'src'));
  console.log(`  ${surfaces} focus sites and ${clicks} clickable/input sites audited`);
  assert.ok(surfaces>=40);assert.ok(clicks>=40);
});
console.log(`${passed} focus regression groups passed`);
