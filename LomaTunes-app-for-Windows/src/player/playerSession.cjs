/**
 * Central, platform-independent playback session logic for Windows.
 * The native MediaPlayer remains the only playback engine and source of
 * position; this module only guards generations and derives UI state.
 */
const STATES = ['idle','loading','buffering','playing','paused','ended','error'];
function createSession() {
  return {generation:0,state:'idle',track:null,queue:[],index:-1,mode:'audio',
    positionMs:0,durationMs:0,volume:1,muted:false,previousVolume:1,error:null,
    lyrics:{status:'idle',trackKey:null,data:null},renewals:0,lastMediaButton:null};
}
function trackKey(track){return track?.id||track?.video_id||track?.uri||track?.url||track?.title||null;}
function beginLoad(session,track,queue,index,mode='audio'){
  session.generation+=1;session.state='loading';session.track=track||null;
  if(Array.isArray(queue))session.queue=queue.slice();
  if(Number.isInteger(index))session.index=index;
  session.mode=mode;session.positionMs=0;session.durationMs=0;session.error=null;
  session.renewals=0;
  const key=trackKey(track);
  if(session.lyrics.trackKey!==key)session.lyrics={status:'loading',trackKey:key,data:null};
  return session.generation;
}
function isCurrent(session,generation){return generation===session.generation;}
function invalidateSession(session){
  session.generation+=1;session.state='idle';session.track=null;
  session.positionMs=0;session.durationMs=0;session.error=null;
  return session.generation;
}
function applyNativeStatus(session,generation,status={}){
  if(!isCurrent(session,generation))return false;
  if(Number.isFinite(status.positionMillis))session.positionMs=Math.max(0,status.positionMillis);
  if(Number.isFinite(status.durationMillis))session.durationMs=Math.max(0,status.durationMillis);
  if(Number.isFinite(status.volume))session.volume=Math.min(1,Math.max(0,status.volume));
  if(typeof status.isMuted==='boolean')session.muted=status.isMuted;
  if(status.error){session.state='error';session.error=friendlyError(status);}
  else if(status.didJustFinish){session.state='ended';}
  else if(status.isLoaded&&status.isPlaying){session.state='playing';session.error=null;}
  else if(status.isBuffering||status.isLoading){session.state=status.isLoaded?'buffering':'loading';}
  else if(status.isLoaded){session.state='paused';session.error=null;}
  else if(session.state==='playing'||session.state==='paused'||session.state==='buffering'){
    // A non-loaded status without an error is a transition, never proof of
    // continued playback. Controls must stay visible until MediaOpened.
    session.state='loading';
  }
  return true;
}
function friendlyError(status={}){
  if(status.errorCode==='STREAM_URL_EXPIRED'||[401,403,410].includes(status.httpStatus))
    return 'O link de reprodução expirou. Tentando renovar…';
  if(/network|timeout|connection/i.test(String(status.error||'')))
    return 'Falha de rede ao reproduzir. Verifique a conexão e tente novamente.';
  return 'Não foi possível reproduzir esta faixa.';
}
function shouldRenew(session,status,max=2){
  const expired=status?.errorCode==='STREAM_URL_EXPIRED'||[401,403,410].includes(status?.httpStatus);
  if(!expired||session.renewals>=max)return false;
  session.renewals+=1;session.state='loading';return true;
}
function queueMove(session,delta){
  if(!session.queue.length)return null;
  const next=session.index+delta;
  if(next<0||next>=session.queue.length)return null;
  session.index=next;session.track=session.queue[next];return session.track;
}
function previousAction(session){
  // Existing LomaTunes rule: after the opening seconds, previous restarts.
  return session.positionMs>3000?'restart':(session.index>0?'previous':'restart');
}
function setVolume(session,value){
  const v=Math.min(1,Math.max(0,Number(value)||0));
  if(v>0){session.previousVolume=v;session.muted=false;}
  session.volume=v;return v;
}
function toggleMute(session){
  session.muted=!session.muted;
  session.volume=session.muted?0:(session.previousVolume||1);
  return session.volume;
}
function acceptMediaButton(session,button,now=Date.now()){
  const last=session.lastMediaButton;
  if(last&&last.button===button&&now-last.at<350)return false;
  session.lastMediaButton={button,at:now};return true;
}
/** Preserve source granularity; never synthesize word/syllable timestamps. */
function normalizeLyrics(data){
  if(!data)return {syncLevel:'none',lines:[],plainText:''};
  const lines=(data.lines||[]).map(line=>({
    time:Number(line.time??line.startMs??line.start??0),
    endTime:line.endTime??line.endMs??line.end??null,
    text:String(line.text??line.words??''),
    words:Array.isArray(line.words)?line.words:null,
    syllables:Array.isArray(line.syllables)?line.syllables:null,
    characters:Array.isArray(line.characters)?line.characters:null,
  }));
  let syncLevel='plain';
  if(lines.some(l=>l.syllables?.length))syncLevel='syllable';
  else if(lines.some(l=>l.words?.length))syncLevel='word';
  else if(lines.some(l=>l.characters?.length))syncLevel='character';
  else if(data.synced&&lines.length)syncLevel='line';
  return {...data,syncLevel,lines,plainText:data.plainText||lines.map(l=>l.text).join('\n')};
}
function activeLyricIndex(lines,positionMs){
  let active=-1;
  for(let i=0;i<(lines||[]).length;i++){
    // Shared LRCLIB lines use seconds; normalized detailed sources may use ms.
    const t=lines[i].time<10000?lines[i].time*1000:lines[i].time;
    if(t<=positionMs)active=i;else break;
  }
  return active;
}
function clampSeek(positionMs,durationMs){
  const p=Math.max(0,Number(positionMs)||0);
  return durationMs>0?Math.min(p,durationMs):p;
}
module.exports={STATES,createSession,beginLoad,isCurrent,invalidateSession,applyNativeStatus,friendlyError,
 shouldRenew,queueMove,previousAction,setVolume,toggleMute,acceptMediaButton,
 normalizeLyrics,activeLyricIndex,clampSeek,trackKey};
