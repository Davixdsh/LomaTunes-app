const fs=require('fs'),path=require('path');
const deps=process.env.LOMA_TEST_DEPS || path.join(__dirname,'node_modules');
const {Linter}=require(path.join(deps,'eslint'));
const sourceRoot=path.resolve(__dirname,'../src');
const linter=new Linter({cwd:path.dirname(sourceRoot)});let output=[];
function walk(dir){for(const f of fs.readdirSync(dir)){const p=path.join(dir,f);if(fs.statSync(p).isDirectory())walk(p);else if(f.endsWith('.js')){
 const messages=linter.verify(fs.readFileSync(p,'utf8'),[{languageOptions:{parserOptions:{ecmaFeatures:{jsx:true}},ecmaVersion:'latest',sourceType:'module',globals:Object.fromEntries(['console','process','global','globalThis','performance','fetch','AbortController','URL','setTimeout','clearTimeout','setInterval','clearInterval','__DEV__','require','module','exports','Promise','Map','Set'].map(n=>[n,'readonly']))},plugins:{jsx:{rules:{uses:{create(context){return {JSXOpeningElement(n){context.sourceCode.markVariableAsUsed('React',n);let tag=n.name;while(tag.type==='JSXMemberExpression')tag=tag.object;if(tag.type==='JSXIdentifier')context.sourceCode.markVariableAsUsed(tag.name,n);},JSXFragment(n){context.sourceCode.markVariableAsUsed('React',n);}};}}}}},rules:{'jsx/uses':'error','no-unused-vars':['warn',{args:'none',caughtErrors:'none',ignoreRestSiblings:true}],'no-undef':'error','no-unreachable':'error','no-dupe-args':'error','no-dupe-keys':'error','no-dupe-else-if':'error','valid-typeof':'error','use-isnan':'error'}}],{filename:p,allowInlineConfig:false});
 for(const m of messages)output.push({file:p,...m});
}}}walk(sourceRoot);
console.log(JSON.stringify(output.map(m=>({...m,file:path.relative(sourceRoot,m.file)})),null,2));
if(output.length)process.exitCode=1;
