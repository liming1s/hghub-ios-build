import { forwardRef, useEffect, useImperativeHandle, useRef } from "react";
import Hls from "hls.js";
import workerPath from 'hls.js/dist/hls.worker.js?url';
import { hlsPlaybackPath } from '../plugins/mediaCapabilities';
import { playbackTiming } from '../plugins/playbackTiming';
import { pluginCommand, type PreparedMedia } from "../plugins/client";
import { invoke } from "@tauri-apps/api/core";
import { isIOSDevice } from "../plugins/mediaCapabilities";

export interface VideoHandle {
  el: () => HTMLVideoElement | null;
  play: () => void; pause: () => void; toggle: () => void;
  seek: (time: number, source?: string) => void;
  rate: (rate: number) => void; mute: (muted: boolean) => void; volume: (volume: number) => void;
}
interface Props {
  media: PreparedMedia; position: number; active: boolean; autoPlay?: boolean;
  poster?: string; muted: boolean; volume: number; rate: number; fit: "contain" | "cover";
  scale: number; panX: number; panY: number; isGesturing: boolean;
  onClick: () => void; onTime: (t: number) => void; onDuration: (d: number) => void;
  onSize: (w: number,h: number) => void; onBuffered: (fraction: number) => void;
  onBuffer?: (seconds: number) => void;
  onPlaying: () => void; onPause: () => void; onWaiting: () => void;
  onEnded?: () => void; onError: () => void;
}

const NATIVE_IOS = isIOSDevice();
const nativeCmd = (action: string, params?: Record<string, unknown>) => invoke<any>("ios_player_command", { action, params: params || {} });

/** Same surface/handle as the original player, loading only host-prepared media URLs. */
export default forwardRef<VideoHandle, Props>(function VideoSurface(props, forwarded) {
  const ref=useRef<HTMLVideoElement>(null), latest=useRef(props), hls=useRef<Hls|null>(null), rootRef=useRef<HTMLDivElement>(null);
  const nativeState=useRef({duration:0,playing:false});
  const playAttempt=useRef(0), wantsPlay=useRef(props.autoPlay!==false);
  latest.current=props;
  const play=()=>{
    const v=ref.current;
    if(!v || !latest.current.active || document.hidden)return;
    wantsPlay.current=true;
    if(NATIVE_IOS){latest.current.onWaiting();void nativeCmd("play").catch(()=>{});return;}
    const attempt=++playAttempt.current, sessionId=latest.current.media.sessionId;
    if(v.paused || v.readyState<3)latest.current.onWaiting();
    void v.play().catch((error:unknown)=>{
      if(attempt!==playAttempt.current || sessionId!==latest.current.media.sessionId || !latest.current.active || document.hidden)return;
      const name=(error as {name?:string})?.name;
      if(name==='AbortError')return; // Source changes and pause interrupt pending play promises.
      if(name==='NotAllowedError'){wantsPlay.current=false;latest.current.onPause();}
      else latest.current.onError();
    });
  };
  const pause=()=>{wantsPlay.current=false;playAttempt.current++;if(NATIVE_IOS){void nativeCmd("pause").catch(()=>{});latest.current.onPause();return;}const v=ref.current;if(!v)return;const alreadyPaused=v.paused;v.pause();if(alreadyPaused)latest.current.onPause();};
  useImperativeHandle(forwarded,()=>({
    el:()=>ref.current, play, pause,
    toggle:()=>{if(NATIVE_IOS){if(nativeState.current.playing)pause();else play();return;}const v=ref.current;if(v?.paused)play();else pause();},
    seek:(t)=>{if(NATIVE_IOS){const d=nativeState.current.duration;if(!Number.isFinite(t)||!(d>0))return;const target=Math.max(0,Math.min(d-.15,t));void nativeCmd("seek",{seconds:target}).catch(()=>{});latest.current.onTime(target);return;}const v=ref.current;if(!v || !Number.isFinite(t) || !Number.isFinite(v.duration))return;const target=Math.max(0,Math.min(v.duration-.15,t));hls.current?.startLoad(target);v.currentTime=target;latest.current.onTime(target);},
    rate:r=>{if(NATIVE_IOS){void nativeCmd("set_rate",{rate:r}).catch(()=>{});return;}if(ref.current)ref.current.playbackRate=r;},
    mute:m=>{if(NATIVE_IOS){void nativeCmd("set_volume",{volume:latest.current.volume,muted:m}).catch(()=>{});return;}if(ref.current)ref.current.muted=m;},
    volume:n=>{if(NATIVE_IOS){void nativeCmd("set_volume",{volume:n,muted:latest.current.muted}).catch(()=>{});return;}if(ref.current)ref.current.volume=n;},
  }),[]);
  useEffect(()=>{
    if (NATIVE_IOS) {
      const v = ref.current;
      if (!v) return;
      let disposed = false, failed = false, ended = false, firstFrameDone = false;
      const st = { ready: false, playing: false, waiting: false, lastT: 0, duration: 0 };
      nativeState.current = st;
      wantsPlay.current = latest.current.autoPlay !== false;
      const p = latest.current;
      const fail = () => { if (disposed || failed) return; failed = true; latest.current.onError(); };
      // 让 <video> 及其祖先背景透明，露出后面的原生 AVPlayer 图层
      const restored: { el: HTMLElement; bg: string }[] = [];
      let cur: HTMLElement | null = v;
      while (cur) { restored.push({ el: cur, bg: cur.style.background }); cur.style.background = "transparent"; cur = cur.parentElement; }
      let lastKey = "";
      const syncFrame = () => {
        const box = rootRef.current || v;
        const r = box.getBoundingClientRect();
        const c = latest.current;
        const key = [r.left, r.top, r.width, r.height, c.scale, c.panX, c.panY, c.fit].join(",");
        if (key === lastKey) return;
        lastKey = key;
        void nativeCmd("set_frame", { x: r.left, y: r.top, w: r.width, h: r.height, scale: c.scale, panX: c.panX, panY: c.panY }).catch(() => {});
        void nativeCmd("set_fit", { cover: c.fit === "cover" }).catch(() => {});
      };
      const started = performance.now();
      void (async () => {
        try {
          await nativeCmd("open", { url: p.media.url, autoplay: false, rate: p.rate, muted: p.muted, volume: p.volume });
          if (disposed) { void nativeCmd("close").catch(() => {}); return; }
          syncFrame();
          playbackTiming(p.media.sessionId, 'media-load');
          if (p.position > 0) await nativeCmd("seek", { seconds: p.position });
          if (p.active && wantsPlay.current) await nativeCmd("play");
        } catch { fail(); }
      })();
      const onVis = () => {
        if (document.hidden) { void nativeCmd("pause").catch(() => {}); }
        else if (wantsPlay.current && latest.current.active) { void nativeCmd("play").catch(() => {}); }
      };
      document.addEventListener("visibilitychange", onVis);
      const timer = window.setInterval(async () => {
        if (disposed) return;
        syncFrame();
        let stt: any;
        try { stt = await nativeCmd("state"); } catch { return; }
        if (disposed) return;
        if (stt.error) { fail(); return; }
        const dur = Number(stt.duration) || 0, t = Number(stt.time) || 0, buf = Number(stt.buffered) || 0;
        st.duration = dur;
        if (dur > 0 && !st.ready) {
          st.ready = true;
          latest.current.onDuration(dur);
          if (Number(stt.width) > 0) latest.current.onSize(Number(stt.width), Number(stt.height));
          if (!firstFrameDone && t > 0) { firstFrameDone = true; playbackTiming(p.media.sessionId, 'first-frame', started); }
          if (latest.current.position > 0) void nativeCmd("seek", { seconds: latest.current.position }).catch(() => {});
        }
        if (Number(stt.width) > 0) latest.current.onSize(Number(stt.width), Number(stt.height));
        if (Math.abs(t - st.lastT) >= 0.05 || (t === 0 && st.lastT > 0.5)) {
          const advanced = t > st.lastT + 0.01;
          st.lastT = t;
          latest.current.onTime(t);
          if (advanced && wantsPlay.current && latest.current.active && !document.hidden && dur > 0 && t >= dur - 0.3 && !ended) { ended = true; latest.current.onEnded?.(); }
          if (t < dur - 0.5) ended = false;
        }
        if (dur > 0) {
          latest.current.onBuffered(Math.max(0, Math.min(1, buf / dur)));
          latest.current.onBuffer?.(Math.max(0, buf - t));
        }
        const playing = !!stt.playing;
        nativeState.current.playing = playing;
        if (playing) {
          if (!st.playing) { st.playing = true; st.waiting = false; latest.current.onPlaying(); }
        } else if (st.playing || st.waiting) {
          st.playing = false;
          if (wantsPlay.current && latest.current.active && !document.hidden && dur > 0 && t < dur - 0.35 && t > 0) {
            if (!st.waiting) { st.waiting = true; latest.current.onWaiting(); }
          } else if (!wantsPlay.current) {
            st.waiting = false; latest.current.onPause();
          }
        }
      }, 250);
      return () => {
        disposed = true;
        document.removeEventListener("visibilitychange", onVis);
        window.clearInterval(timer);
        restored.forEach(({ el, bg }) => { el.style.background = bg; });
        void nativeCmd("close").catch(() => {});
      };
    }
    const v=ref.current!;let disposed=false,failed=false,resume=false;
    playAttempt.current++;wantsPlay.current=latest.current.autoPlay!==false;
    const started=performance.now(); let firstFrame: number | undefined;
    const p=latest.current;
    let ended=false, previousTime=v.currentTime;
    const finish=()=>{if(!disposed&&!ended){ended=true;latest.current.onEnded?.();}};
    const timeUpdate=()=>{
      const time=v.currentTime, advanced=time>previousTime+.01;
      if(time<previousTime-.5)ended=false;
      previousTime=time;
      if(advanced&&wantsPlay.current&&latest.current.active&&!document.hidden&&!v.seeking&&Number.isFinite(v.duration)&&v.duration>0&&time>=v.duration-.3)finish();
    };
    const activity=(playing:boolean)=>void pluginCommand("media.activity",{sessionId:p.media.sessionId,version:p.media.version,playing}).then(()=>{if(!playing)window.dispatchEvent(new Event("hpp.playback.idle"));}).catch(()=>{});
    const fail=()=>{if(!disposed&&!failed){failed=true;latest.current.onError();}};
    const metadata=()=>{if(p.position>0&&Number.isFinite(v.duration)){v.currentTime=Math.min(p.position,Math.max(0,v.duration-.15));previousTime=v.currentTime;}if(latest.current.active&&wantsPlay.current)play();};
    const seeked=()=>{previousTime=v.currentTime;};
    const playing=()=>{if(!disposed){activity(true);latest.current.onPlaying();}};
    const paused=()=>{if(!disposed&&v.paused){activity(false);latest.current.onTime(v.currentTime);if(!v.ended){if(wantsPlay.current&&latest.current.active&&v.readyState<3)latest.current.onWaiting();else latest.current.onPause();}}};
    const visibility=()=>{if(document.hidden){resume=!v.paused;v.pause();hls.current?.stopLoad();}else if(resume){resume=false;if(latest.current.active){hls.current?.startLoad(v.currentTime);play();}}};
    v.muted=p.muted;v.volume=p.volume;v.playbackRate=p.rate;
    v.addEventListener("loadedmetadata",metadata);v.addEventListener("error",fail);v.addEventListener("playing",playing);v.addEventListener("pause",paused);v.addEventListener("ended",finish);v.addEventListener("timeupdate",timeUpdate);v.addEventListener("seeked",seeked);document.addEventListener("visibilitychange",visibility);
    if(p.media.format==="hls"&&hlsPlaybackPath(v)==="mse"){
      const engine=new Hls({enableWorker:true,workerPath,autoStartLoad:p.active&&!document.hidden,startPosition:Math.max(0,p.position),backBufferLength:30,capLevelToPlayerSize:false,maxBufferLength:60,maxMaxBufferLength:180,maxBufferSize:120*1024*1024,startFragPrefetch:true,fragLoadingMaxRetry:8,fragLoadingRetryDelay:400,fragLoadingMaxRetryTimeout:20000,manifestLoadingMaxRetry:6,levelLoadingMaxRetry:6,interstitialsController:undefined,contentSteeringController:undefined,enableInterstitialPlayback:false});
      // 默认用多码率里最高的一档（清晰度优先），避免默认从低码率起步
      engine.on(Hls.Events.MANIFEST_PARSED,()=>{
        const levels=engine.levels||[];
        if(!levels.length)return;
        let best=0,bestScore=-1;
        levels.forEach((lv,i)=>{const score=(lv.height||0)*1000000+(lv.bitrate||0);if(score>bestScore){bestScore=score;best=i;}});
        try{engine.startLevel=best;engine.currentLevel=best;}catch{}
      });
      hls.current=engine;engine.loadSource(p.media.url);engine.attachMedia(v);
      engine.on(Hls.Events.ERROR,(_,data)=>{if(data.fatal)fail();});
    }else v.src=p.media.url;
    playbackTiming(p.media.sessionId,'media-load');
    if(v.requestVideoFrameCallback)firstFrame=v.requestVideoFrameCallback(()=>{if(!disposed){playbackTiming(p.media.sessionId,'first-frame',started);if(p.media.requestedAt!==undefined)playbackTiming(p.media.sessionId,'intent-to-first-frame',p.media.requestedAt);}});
    const expiry=p.media.playback.expiresAt;
    const timer=expiry?window.setTimeout(fail,Math.max(1000,Math.min(2_147_483_647,expiry-Date.now()-5000))):undefined;
    return()=>{disposed=true;playAttempt.current++;if(firstFrame!==undefined)v.cancelVideoFrameCallback(firstFrame);clearTimeout(timer);activity(false);document.removeEventListener("visibilitychange",visibility);v.removeEventListener("loadedmetadata",metadata);v.removeEventListener("error",fail);v.removeEventListener("playing",playing);v.removeEventListener("pause",paused);v.removeEventListener("ended",finish);v.removeEventListener("timeupdate",timeUpdate);v.removeEventListener("seeked",seeked);hls.current?.destroy();hls.current=null;v.pause();v.removeAttribute("src");v.load();};
  },[props.media.sessionId,props.media.version]);
  useEffect(()=>{if(NATIVE_IOS){void nativeCmd("set_volume",{volume:props.volume,muted:props.muted}).catch(()=>{});void nativeCmd("set_rate",{rate:props.rate}).catch(()=>{});return;}const v=ref.current;if(v){v.muted=props.muted;v.volume=props.volume;v.playbackRate=props.rate;}},[props.muted,props.volume,props.rate]);
  useEffect(()=>{if(NATIVE_IOS){if(!props.active||document.hidden){void nativeCmd("pause").catch(()=>{});}else if(wantsPlay.current){void nativeCmd("play").catch(()=>{});}return;}if(!props.active||document.hidden){ref.current?.pause();hls.current?.stopLoad();}else if(hls.current)hls.current.startLoad(ref.current?.currentTime||props.position);},[props.active,props.media.sessionId,props.media.version]);
  const dimensions=()=>{const v=ref.current!;if(Number.isFinite(v.duration))latest.current.onDuration(v.duration);if(v.videoWidth)latest.current.onSize(v.videoWidth,v.videoHeight);};
  const buffered=(v:HTMLVideoElement)=>{props.onBuffered(v.duration&&v.buffered.length?v.buffered.end(v.buffered.length-1)/v.duration:0);let ahead=0;for(let i=0;i<v.buffered.length;i++)if(v.buffered.start(i)<=v.currentTime+.1&&v.buffered.end(i)>v.currentTime)ahead=v.buffered.end(i)-v.currentTime;props.onBuffer?.(ahead);};
  return <div ref={rootRef} className="absolute inset-0 overflow-hidden" onClick={props.onClick}>
    <video ref={ref} playsInline preload="auto" autoPlay={props.autoPlay && props.active} crossOrigin="anonymous" poster={NATIVE_IOS?undefined:props.poster} className="w-full h-full"
      style={{opacity:NATIVE_IOS?0:1,objectFit:props.fit,transform:`translate(${props.panX}px, ${props.panY}px) scale(${props.scale})`,transition:props.isGesturing?"none":"transform .18s ease"}}
      onLoadedMetadata={dimensions} onLoadedData={dimensions} onTimeUpdate={e=>{props.onTime(e.currentTarget.currentTime);buffered(e.currentTarget);}}
      onProgress={e=>buffered(e.currentTarget)}
      onPlay={()=>{if(!ref.current?.paused){wantsPlay.current=true;props.onWaiting();}}}
      onWaiting={()=>{if(!ref.current?.paused)props.onWaiting();}} onSeeking={()=>{if(!ref.current?.paused)props.onWaiting();}} onSeeked={()=>{const v=ref.current;if(v&&!v.paused&&v.readyState>=3)props.onPlaying();}}>
      {props.media.playback.subtitles?.filter(t=>t.format==="vtt").map((t,i)=><track key={t.url} kind="subtitles" src={t.url} label={t.label||t.language||`字幕 ${i+1}`} srcLang={t.language} default={t.default}/>)}
    </video>
  </div>;
});
