/* Kestrel Mobile Web Edition — Web Audio replacement for the Android/Oboe bridge.
 * Mobile-first Web Audio implementation. Audio starts/resumes only after a user gesture.
 */
(() => {
  "use strict";
  if (typeof window === "undefined" || window.KestrelNativeAudio) return;
  const clamp=(v,a,b)=>Math.max(a,Math.min(b,Number.isFinite(+v)?+v:a));
  const midiHz=n=>440*Math.pow(2,(n-69)/12);
  const decodeB64=s=>{const bin=atob(s||"");const out=new Uint8Array(bin.length);for(let i=0;i<bin.length;i++)out[i]=bin.charCodeAt(i);return out;};
  const bytesToFloats=(bytes,channels=2)=>{const view=new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength);const frames=Math.floor(bytes.byteLength/(channels*2));const l=new Float32Array(frames),r=new Float32Array(frames);for(let i=0;i<frames;i++){l[i]=view.getInt16(i*channels*2,true)/32768;r[i]=channels>1?view.getInt16(i*channels*2+2,true)/32768:l[i];}return {left:l,right:r};};
  class KestrelWebAudio {
    constructor(){
      this.ctx=null;this.master=null;this.analyser=null;this.masterMeterL=0;this.masterMeterR=0;
      this.started=false;this.playing=false;this.project=null;this.samples=new Map();this.voices=new Map();this.previewVoices=new Set();
      this.trackNodes=new Map();this.trackMix=new Map();this.masterVolume=1;this.masterPan=0;this.loopEnabled=true;
      this.startTime=0;this.pauseStep=0;this.currentStep=0;this.timer=null;this.nextStepTime=0;this.scheduleAhead=.12;this.tickMs=25;
      this.bufferLengthMs=42;this.metronome=false;this.metronomeVolume=.65;this.lastError="";this.meterTimer=null;
      this._boundVisibility=()=>{if(document.hidden&&this.playing)this.pauseTransport();};
      document.addEventListener("visibilitychange",this._boundVisibility);
    }
    isAvailable(){return true;} isAndroidHost(){return false;} getLoadError(){return this.lastError;}
    isEngineRunning(){return !!(this.ctx&&this.ctx.state!=="closed");} isStarted(){return this.started;}
    _ensure(){
      if(!this.ctx){
        const C=window.AudioContext||window.webkitAudioContext;
        if(!C){this.lastError="Web Audio API is not supported";return false;}
        try{
          this.ctx=new C({latencyHint:"interactive"});
          this.master=this.ctx.createGain();this.analyser=this.ctx.createAnalyser();this.analyser.fftSize=2048;
          this.masterMeter=this.ctx.createAnalyser();this.masterMeter.fftSize=256;
          this.master.gain.value=this.masterVolume;
          this.masterPanNode=this.ctx.createStereoPanner?this.ctx.createStereoPanner():null;
          if(this.masterPanNode){this.masterPanNode.pan.value=this.masterPan;this.master.connect(this.masterPanNode);}
          this._connectEffects(this.masterPanNode||this.master,this.analyser,this.project?.masterEffects||[]);
          this.analyser.connect(this.masterMeter);this.masterMeter.connect(this.ctx.destination);
          this.started=true;
          if(this.project)this._buildTracks();
        }catch(e){this.lastError=String(e);return false;}
      }
      if(this.ctx.state==="suspended") this.ctx.resume().catch(e=>this.lastError=String(e));
      return true;
    }
    startEngine(){return this._ensure();}
    ensureStarted(){return this._ensure();}
    stopEngine(){this.stopTransport();this.stopAllNotes();if(this.ctx){this.ctx.close().catch(()=>{});this.ctx=null;}this.started=false;this.trackNodes.clear();}
    getEngineInfoJson(){return JSON.stringify({audioApi:"Web Audio API",streamFormat:"Float32",sampleRate:this.ctx?.sampleRate||48000,running:this.ctx?.state==="running",latencyMs:this.ctx?.baseLatency?this.ctx.baseLatency*1000:0,baseLatency:this.ctx?.baseLatency||0,outputLatency:this.ctx?.outputLatency||0,bufferSize:128,bufferCapacity:512,framesPerBurst:128,xRunCount:0,callbackCount:0,targetBufferMs:this.bufferLengthMs});}
    setBufferLengthMs(ms){this.bufferLengthMs=clamp(ms,10,250);return true;}
    setMasterVolume(v){this.masterVolume=clamp(v,0,2);if(this.master)this.master.gain.setTargetAtTime(this.masterVolume,this.ctx.currentTime,.015);}
    setMasterPan(v){this.masterPan=clamp(v,-1,1);if(this.masterPanNode)this.masterPanNode.pan.setTargetAtTime(this.masterPan,this.ctx.currentTime,.015);}
    setMasterMix(v,p){this.setMasterVolume(v);this.setMasterPan(p);}
    setTrackMix(id,volume,pan){this.trackMix.set(String(id),{volume:clamp(volume,0,2),pan:clamp(pan,-1,1)});const n=this.trackNodes.get(String(id));if(n){n.gain.gain.setTargetAtTime(clamp(volume,0,2),this.ctx.currentTime,.015);if(n.pan)n.pan.pan.setTargetAtTime(clamp(pan,-1,1),this.ctx.currentTime,.015);}}
    setTrackFilter(id,cutoff,resonance){const n=this.trackNodes.get(String(id));if(n?.filter){n.filter.frequency.setTargetAtTime(clamp(cutoff,20,20000),this.ctx.currentTime,.02);n.filter.Q.setTargetAtTime(clamp(resonance,.1,20),this.ctx.currentTime,.02);}}
    setEqBandListen(){return true;}
    setMetronome(on,volume){this.metronome=!!on;this.metronomeVolume=clamp(volume,0,1);}
    triggerMetronomeClick(accent,volume){if(!this._ensure())return;this._click(this.ctx.currentTime,!!accent,clamp(volume,0,1));}
    setLoopEnabled(v){this.loopEnabled=!!v;}
    syncProjectJson(json){
      try{
        const p=typeof json==="string"?JSON.parse(json):json;
        if(!p||!Array.isArray(p.tracks)||!Array.isArray(p.clips))throw new Error("Invalid project snapshot");
        this.project=p;if(this.ctx){try{if(this.masterPanNode)this.masterPanNode.disconnect();else this.master.disconnect();this._connectEffects(this.masterPanNode||this.master,this.analyser,p.masterEffects||[]);}catch{}this._buildTracks();}return true;
      }catch(e){this.lastError="Project sync: "+e.message;return false;}
    }
    _buildTracks(){
      if(!this.ctx)return;
      for(const n of this.trackNodes.values()){try{n.input.disconnect();}catch{}}
      this.trackNodes.clear();
      for(const t of (this.project?.tracks||[])){
        const input=this.ctx.createGain(),gain=this.ctx.createGain(),pan=this.ctx.createStereoPanner?this.ctx.createStereoPanner():null,filter=this.ctx.createBiquadFilter();
        const mix=this.trackMix.get(String(t.id))||{volume:clamp(t.volume??1,0,2),pan:clamp(t.pan??0,-1,1)};
        input.connect(filter);filter.type="lowpass";filter.frequency.value=20000;filter.Q.value=.7;
        filter.connect(gain);gain.gain.value=t.muted?0:mix.volume;
        let tail= gain;
        if(pan){tail.connect(pan);pan.pan.value=mix.pan;tail=pan;}
        this._connectEffects(tail,this.master,t.effects||[]);
        this.trackNodes.set(String(t.id),{input,gain,pan,filter});
      }
    }
    _connectEffects(input,output,effects){
      let tail=input;
      for(const fx of (effects||[])){
        if(!fx||fx.enabled===false)continue;
        const type=String(fx.type||"").toLowerCase(),p=fx.params||{},mix=clamp(p.mix??.5,0,1);
        let node=null;
        if(type.includes("eq")){
          node=this.ctx.createBiquadFilter();node.type="peaking";
          node.frequency.value=clamp(200+Number(p.param1||.5)*9000,30,18000);
          node.Q.value=clamp(.5+Number(p.param2||.5)*5,.2,12);
          node.gain.value=clamp((Number(p.param3||.5)-.5)*24,-18,18);
        }else if(type.includes("compress")){
          node=this.ctx.createDynamicsCompressor();node.threshold.value=-24+clamp(p.param1??.5,0,1)*20;
          node.ratio.value=1+clamp(p.param2??.5,0,1)*11;node.attack.value=.003+clamp(p.param3??.2,0,1)*.1;node.release.value=.05+clamp(p.param4??.5,0,1)*.5;
        }else if(type.includes("delay")||type.includes("echo")){
          const inputFx=this.ctx.createGain(),dry=this.ctx.createGain(),wet=this.ctx.createGain(),delay=this.ctx.createDelay(2),fb=this.ctx.createGain(),sum=this.ctx.createGain();
          delay.delayTime.value=.08+clamp(p.param1??.35,0,1)*.65;fb.gain.value=clamp(p.param2??.25,0,.75);wet.gain.value=mix;dry.gain.value=1-mix;
          inputFx.connect(dry);inputFx.connect(delay);delay.connect(fb);fb.connect(delay);delay.connect(wet);dry.connect(sum);wet.connect(sum);tail.connect(inputFx);tail=sum;continue;
        }else if(type.includes("reverb")){
          const inputFx=this.ctx.createGain(),dry=this.ctx.createGain(),wet=this.ctx.createGain(),conv=this.ctx.createConvolver(),sum=this.ctx.createGain();
          const length=Math.max(1,Math.floor(this.ctx.sampleRate*(1+clamp(p.param1??.4,0,1)*2))),imp=this.ctx.createBuffer(2,length,this.ctx.sampleRate);
          for(let c=0;c<2;c++){const d=imp.getChannelData(c);for(let i=0;i<length;i++)d[i]=(Math.random()*2-1)*Math.pow(1-i/length,2.5);}
          conv.buffer=imp;wet.gain.value=mix;dry.gain.value=1-mix;inputFx.connect(dry);inputFx.connect(conv);conv.connect(wet);dry.connect(sum);wet.connect(sum);tail.connect(inputFx);tail=sum;continue;
        }else if(type.includes("satur")||type.includes("distort")){
          node=this.ctx.createWaveShaper();const curve=new Float32Array(1024),amount=1+clamp(p.param1??.35,0,1)*24;
          for(let i=0;i<curve.length;i++){const x=i*2/(curve.length-1)-1;curve[i]=Math.tanh(amount*x)/Math.tanh(amount);}
          node.curve=curve;node.oversample="2x";
        }else if(type.includes("chorus")){
          const inputFx=this.ctx.createGain(),dry=this.ctx.createGain(),wet=this.ctx.createGain(),delay=this.ctx.createDelay(.08),lfo=this.ctx.createOscillator(),depth=this.ctx.createGain(),sum=this.ctx.createGain();
          delay.delayTime.value=.018;depth.gain.value=.008;wet.gain.value=mix;dry.gain.value=1-mix;lfo.frequency.value=.15+clamp(p.param1??.4,0,1)*1.5;
          lfo.connect(depth);depth.connect(delay.delayTime);lfo.start();inputFx.connect(dry);inputFx.connect(delay);delay.connect(wet);dry.connect(sum);wet.connect(sum);tail.connect(inputFx);tail=sum;continue;
        }
        if(node){const dry=this.ctx.createGain(),wet=this.ctx.createGain(),sum=this.ctx.createGain();dry.gain.value=1-mix;wet.gain.value=mix;tail.connect(dry);tail.connect(node);node.connect(wet);dry.connect(sum);wet.connect(sum);tail=sum;}
      }
      tail.connect(output);
    }
    _trackOut(trackId){return this.trackNodes.get(String(trackId))?.input||this.master;}
    _osc(freq,duration,velocity=0.8,wave="sawtooth",pan=0,when=null,trackId=null){
      if(!this._ensure())return null;
      const c=this.ctx,t=when==null?c.currentTime:Math.max(c.currentTime,when),osc=c.createOscillator(),g=c.createGain();
      const p=c.createStereoPanner?c.createStereoPanner():null;
      osc.type=["sine","square","triangle","sawtooth"].includes(wave)?wave:"sawtooth";
      osc.frequency.setValueAtTime(clamp(freq,8,18000),t);
      g.gain.setValueAtTime(0.0001,t);g.gain.linearRampToValueAtTime(clamp(velocity,0,1),t+.008);
      const end=t+Math.max(.025,duration||.25);g.gain.setTargetAtTime(.0001,Math.max(t+.012,end-.04),.025);
      osc.connect(g);if(p){g.connect(p);p.pan.value=clamp(pan,-1,1);p.connect(trackId?this._trackOut(trackId):this.master);}else g.connect(trackId?this._trackOut(trackId):this.master);
      osc.start(t);osc.stop(end+.15);osc.onended=()=>{try{osc.disconnect();g.disconnect();p?.disconnect();}catch{}};
      return {osc,g,pan:p};
    }
    _noteFreq(note){if(typeof note==="number")return midiHz(note);const m=String(note||"C4").match(/^([A-G])([#b]?)(-?\d+)$/i);if(!m)return 261.6256;const sem={C:0,D:2,E:4,F:5,G:7,A:9,B:11}[m[1].toUpperCase()]+(m[2]==="#"?1:m[2]==="b"?-1:0);return midiHz((+m[3]+1)*12+sem);}
    noteOnFull(note,velocity,key,wave,pan=0){const id=String(key??note);this.noteOffKey(id);const v=this._osc(this._noteFreq(note),8,clamp(velocity,0,1),typeof wave==="string"?wave:"sawtooth",pan);if(v)this.voices.set(id,v);}
    noteOffKey(key){const v=this.voices.get(String(key));if(v){try{const t=this.ctx.currentTime;v.g.gain.cancelScheduledValues(t);v.g.gain.setTargetAtTime(.0001,t,.025);v.osc.stop(t+.12);}catch{}this.voices.delete(String(key));}}
    noteOn(note,velocity,channel){this.noteOnFull(note,velocity,"midi-"+channel+"-"+note,"sawtooth",0);}
    noteOff(note,channel){this.noteOffKey("midi-"+channel+"-"+note);}
    previewNote(note,velocity,wave,pan=0){const v=this._osc(this._noteFreq(note),1.2,clamp(velocity,0,1),typeof wave==="string"?wave:"triangle",pan);if(v){this.previewVoices.add(v);setTimeout(()=>this.previewVoices.delete(v),1600);}}
    previewNoteWithPan(note,velocity,wave,pan){this.previewNote(note,velocity,wave,pan);}
    stopAllNotes(){for(const k of [...this.voices.keys()])this.noteOffKey(k);for(const v of this.previewVoices){try{v.osc.stop();}catch{}}this.previewVoices.clear();}
    loadSamplePcm16Base64(slot,sampleRate,b64){try{const b=decodeB64(b64),p=bytesToFloats(b,1);return this._storeSample(slot,p.left,p.left,sampleRate);}catch(e){this.lastError=String(e);return false;}}
    loadStereoSamplePcm16Base64(slot,sampleRate,channels,loopStart,loopEnd,b64){try{const p=bytesToFloats(decodeB64(b64),channels>1?2:1);return this._storeSample(slot,p.left,p.right,sampleRate,loopStart,loopEnd);}catch(e){this.lastError=String(e);return false;}}
    _storeSample(slot,left,right,sampleRate,loopStart=-1,loopEnd=-1){if(!this._ensure())return false;const b=this.ctx.createBuffer(2,left.length,sampleRate||this.ctx.sampleRate);b.copyToChannel(left,0);b.copyToChannel(right,1);this.samples.set(+slot,{buffer:b,loopStart:Number.isFinite(+loopStart)?+loopStart:-1,loopEnd:Number.isFinite(+loopEnd)?+loopEnd:-1});return true;}
    beginStereoSampleUpload(slot,bytes){this._upload={slot,bytes,chunks:[]};return true;}
    appendStereoSampleChunkBase64(slot,b64){if(!this._upload||this._upload.slot!==slot)return false;this._upload.chunks.push(decodeB64(b64));return true;}
    commitStereoSampleUpload(slot,sr,ch,ls,le){if(!this._upload||this._upload.slot!==slot)return false;const len=this._upload.chunks.reduce((a,b)=>a+b.length,0),all=new Uint8Array(len);let o=0;for(const b of this._upload.chunks){all.set(b,o);o+=b.length;}this._upload=null;return this._storeSample(slot,...Object.values(bytesToFloats(all,2)),sr,ls,le);}
    triggerSample(slot,volume=1,pan=0,pitch=0,loopStart=-1,loopEnd=-1){const s=this.samples.get(+slot);if(!s||!this._ensure())return;const src=this.ctx.createBufferSource(),g=this.ctx.createGain(),p=this.ctx.createStereoPanner?this.ctx.createStereoPanner():null;src.buffer=s.buffer;src.playbackRate.value=Math.pow(2,clamp(pitch,-48,48)/12);src.loop=loopEnd>loopStart&&loopStart>=0;if(src.loop){src.loopStart=loopStart/s.buffer.sampleRate;src.loopEnd=loopEnd/s.buffer.sampleRate;}g.gain.value=clamp(volume,0,2);src.connect(g);if(p){g.connect(p);p.pan.value=clamp(pan,-1,1);p.connect(this.master);}else g.connect(this.master);src.start();src.onended=()=>{src.disconnect();g.disconnect();p?.disconnect();};}
    triggerDrum(slot,volume=1,pan=0,pitch=0){this.triggerSample(slot,volume,pan,pitch);}
    previewDrumFull(role,slot,volume=1,pan=0,pitch=0){this.triggerSample(slot,volume,pan,pitch);}
    _click(when,accent,volume){if(!this._ensure())return;const o=this.ctx.createOscillator(),g=this.ctx.createGain();o.type="square";o.frequency.value=accent?1500:950;g.gain.setValueAtTime(volume*.35,when);g.gain.exponentialRampToValueAtTime(.0001,when+.045);o.connect(g);g.connect(this.master);o.start(when);o.stop(when+.05);}
    startTransport(){if(!this._ensure()||!this.project)return;this.stopTransport();this.playing=true;this.startTime=this.ctx.currentTime;this.nextStepTime=this.ctx.currentTime+.03;this._schedule();}
    _stepDuration(){const bpm=clamp(this.project?.bpm||120,20,400);return 60/bpm/4;}
    _schedule(){
      if(!this.playing||!this.ctx)return;
      const stepDur=this._stepDuration(),totalSteps=Math.max(16,Math.round((this.project.totalBars||1)*16)),now=this.ctx.currentTime;
      // The project stores the visible loop range in bars; the transport runs in 16 steps per bar.
      const loopStart=Math.max(0,Math.round((Number(this.project.loopStartBar)||0)*16));
      const rawLoopEnd=Number(this.project.loopEndBar);
      const loopEnd=Number.isFinite(rawLoopEnd)?Math.max(loopStart,Math.round(rawLoopEnd*16)):totalSteps;
      const hasProjectLoop=loopEnd>loopStart;
      while(this.nextStepTime<now+this.scheduleAhead){
        if(this.loopEnabled){
          const end=hasProjectLoop?loopEnd:totalSteps;
          const start=hasProjectLoop?loopStart:0;
          if(this.currentStep>=end)this.currentStep=start;
        }else if(this.currentStep>=totalSteps){
          this.playing=false;
          this.currentStep=totalSteps;
          break;
        }
        const bar=Math.floor(this.currentStep/16),within=this.currentStep%16;
        this._scheduleStep(bar,within,this.nextStepTime);
        if(this.metronome&&within%4===0)this._click(this.nextStepTime,within===0,this.metronomeVolume);
        this.currentStep++;this.nextStepTime+=stepDur;
      }
      if(this.playing)this.timer=setTimeout(()=>this._schedule(),this.tickMs);
    }
    _scheduleStep(bar,within,when){
      const p=this.project;if(!p)return;
      const tracks=new Map((p.tracks||[]).map(t=>[String(t.id),t]));
      for(const clip of p.clips||[]){
        const t=tracks.get(String(clip.trackId));if(!t||t.muted||(p.tracks.some(x=>x.solo)&&!t.solo))continue;
        const clipStart=Math.round((clip.startBar||0)*16),local=this.currentStep-clipStart;
        if(local<0||local>=Math.round((clip.lengthBars||1)*16))continue;
        if(Array.isArray(clip.notes))for(const n of clip.notes){if(Math.round(n.startStep||0)===local){const dur=Math.max(.04,(n.durationSteps||1)*this._stepDuration());this._playTrackNote(t,n,dur,when);}}
        if(Array.isArray(clip.drumChannels))for(let i=0;i<clip.drumChannels.length;i++){const d=clip.drumChannels[i];if(d.muted)continue;const on=Array.isArray(d.steps)?!!d.steps[local]:false;if(on){const slot=Number(t.drumSampleSlotIds?.[d.slotIndex??i]??-1);if(slot>=0)this._triggerAt(slot,d.volume??1,d.pan??0,d.pitch??0,when);else this._drumSynth(d.role,when,d.volume??1);}}
      }
    }
    _playTrackNote(track,n,duration,when){const vel=clamp(n.velocity??.8,0,1),pan=clamp(n.pan??track.pan??0,-1,1),pitch=(n.pitch??60)+(n.finePitch||0)/100;
      if(track.instrument==="sampler"&&track.sampler?.sampleSlotId>=0){this._triggerAt(track.sampler.sampleSlotId,vel,pan,pitch-(track.sampler.rootNote??60),when,duration);}
      else this._osc(midiHz(pitch),duration,vel,track.synth?.waveform||track.synth?.oscillator||"sawtooth",pan,when,track.id);
    }
    _triggerAt(slot,volume,pan,pitch,when,duration){const s=this.samples.get(+slot);if(!s)return;const src=this.ctx.createBufferSource(),g=this.ctx.createGain(),p=this.ctx.createStereoPanner?this.ctx.createStereoPanner():null;src.buffer=s.buffer;src.playbackRate.value=Math.pow(2,clamp(pitch,-48,48)/12);g.gain.value=clamp(volume,0,2);src.connect(g);if(p){g.connect(p);p.pan.value=clamp(pan,-1,1);p.connect(this.master);}else g.connect(this.master);src.start(when);if(duration)src.stop(when+duration);src.onended=()=>{src.disconnect();g.disconnect();p?.disconnect();};}
    _drumSynth(role,when,vol){const freq=role==="kick"?65:role==="snare"?180:role==="crash"?6500:role==="clap"?1200:800;this._osc(freq,role==="kick"?.18:.08,clamp(vol,0,1),role==="kick"?"sine":"square",0,when);}
    pauseTransport(){if(!this.playing)return;this.playing=false;if(this.timer)clearTimeout(this.timer);this.pauseStep=this.currentStep;}
    stopTransport(){this.playing=false;if(this.timer)clearTimeout(this.timer);this.currentStep=0;this.pauseStep=0;}
    seekStep(step){this.currentStep=Math.max(0,Math.floor(+step||0));this.pauseStep=this.currentStep;this.nextStepTime=this.ctx?this.ctx.currentTime+.03:0;}
    getCurrentStep(){return this.currentStep;} isPlaying(){return this.playing;}
    getMasterPeakL(){return this._peak()[0];}getMasterPeakR(){return this._peak()[1];}
    _peak(){if(!this.masterMeter)return [0,0];const a=new Float32Array(this.masterMeter.fftSize);this.masterMeter.getFloatTimeDomainData(a);let l=0,r=0;for(let i=0;i<a.length;i++)l=Math.max(l,Math.abs(a[i]));r=l;return [l,r];}
    getMeterSnapshotCsv(count=0){const [l,r]=this._peak();return [l,r,...Array(Math.max(0,count)*2).fill(0)].join(",");}
    getTelemetryCsv(count=0){const [l,r]=this._peak();return [this.currentStep,this.playing?1:0,l,r,...Array(Math.max(0,count)*2).fill(0)].join(",");}
    getSpectrumBinsCsv(source,track,lo,hi,count){if(!this.analyser)return Array(count).fill(0).join(",");const a=new Uint8Array(this.analyser.frequencyBinCount);this.analyser.getByteFrequencyData(a);const out=[];for(let i=0;i<count;i++){const j=Math.min(a.length-1,Math.floor(i/count*a.length));out.push(a[j]/255);}return out.join(",");}
    async decodeAudioFileNativeAsync(arrayBuffer){try{if(!this._ensure())return null;const b=await this.ctx.decodeAudioData(arrayBuffer.slice(0));return {left:b.getChannelData(0).slice(),right:(b.numberOfChannels>1?b.getChannelData(1):b.getChannelData(0)).slice(),sampleRate:b.sampleRate,sourceChannels:b.numberOfChannels};}catch(e){this.lastError=String(e);return null;}}
    exportProjectWavAndShare(json,includeTail=true,seconds=2){return this.exportProjectWavAndShareAsync(json,"kestrel-export.wav",includeTail,seconds);}
    async exportProjectWavAndShareAsync(json,filename="kestrel-export.wav",includeTail=true,tailSeconds=2){
      try{const p=typeof json==="string"?JSON.parse(json):json;if(!p)throw new Error("No project");const Offline=window.OfflineAudioContext||window.webkitOfflineAudioContext;if(!Offline)throw new Error("OfflineAudioContext unavailable");
        const bars=Math.max(1,p.totalBars||1),bpm=clamp(p.bpm||120,20,400),duration=bars*4*60/bpm+(includeTail?clamp(tailSeconds,0,10):0),sr=44100,off=new Offline(2,Math.ceil(duration*sr),sr);
        const master=off.createGain();master.gain.value=clamp(p.masterVolume??1,0,2);master.connect(off.destination);
        const tracks=new Map((p.tracks||[]).map(t=>[String(t.id),t]));
        for(const clip of p.clips||[]){const t=tracks.get(String(clip.trackId));if(!t||t.muted)continue;const gain=off.createGain();gain.gain.value=clamp(t.volume??1,0,2);gain.connect(master);
          for(const n of clip.notes||[]){
            const start=(clip.startBar*16+(n.startStep||0))*60/bpm/4;if(start>=duration)continue;
            if(t.instrument==="sampler"&&t.sampler&&this.samples.has(+t.sampler.sampleSlotId)){
              const sample=this.samples.get(+t.sampler.sampleSlotId),src=off.createBufferSource(),g=off.createGain();
              const copied=off.createBuffer(sample.buffer.numberOfChannels,sample.buffer.length,sample.buffer.sampleRate);
              for(let c=0;c<sample.buffer.numberOfChannels;c++)copied.copyToChannel(sample.buffer.getChannelData(c),c);
              src.buffer=copied;src.playbackRate.value=Math.pow(2,((n.pitch??60)-(t.sampler.rootNote??60))/12);
              g.gain.value=clamp(n.velocity??.8,0,1);src.connect(g);g.connect(gain);src.start(start);
              if(n.durationSteps)src.stop(Math.min(duration,start+n.durationSteps*60/bpm/4));
            }else{
              const osc=off.createOscillator(),g=off.createGain();osc.type=t.synth?.waveform||"sawtooth";osc.frequency.value=midiHz(n.pitch??60);
              g.gain.setValueAtTime(clamp(n.velocity??.8,0,1),start);g.gain.setTargetAtTime(.0001,start+Math.max(.02,(n.durationSteps||1)*60/bpm/4)-.03,.02);
              osc.connect(g);g.connect(gain);osc.start(start);osc.stop(Math.min(duration,start+Math.max(.05,(n.durationSteps||1)*60/bpm/4)+.1));
            }
          }
          for(let i=0;i<(clip.drumChannels||[]).length;i++){
            const d=clip.drumChannels[i];if(d.muted)continue;const slot=t.drumSampleSlotIds?.[d.slotIndex??i];
            if(slot==null||slot<0||!this.samples.has(+slot))continue;const sample=this.samples.get(+slot);
            for(let step=0;step<(d.steps||[]).length;step++)if(d.steps[step]){
              const start=(clip.startBar*16+step)*60/bpm/4;if(start>=duration)continue;
              const copied=off.createBuffer(sample.buffer.numberOfChannels,sample.buffer.length,sample.buffer.sampleRate);
              for(let c=0;c<sample.buffer.numberOfChannels;c++)copied.copyToChannel(sample.buffer.getChannelData(c),c);
              const src=off.createBufferSource(),g=off.createGain();src.buffer=copied;src.playbackRate.value=Math.pow(2,clamp(d.pitch??0,-48,48)/12);
              g.gain.value=clamp(d.volume??1,0,2);src.connect(g);g.connect(gain);src.start(start);
            }
          }
        }
        const rendered=await off.startRendering();const wav=this._wav(rendered);const blob=new Blob([wav],{type:"audio/wav"});const a=document.createElement("a");a.href=URL.createObjectURL(blob);a.download=String(filename||"kestrel-export.wav").replace(/[\\/:*?"<>|]/g,"_");a.click();setTimeout(()=>URL.revokeObjectURL(a.href),30000);return true;
      }catch(e){this.lastError="WAV export: "+e.message;console.error(this.lastError);return false;}
    }
    _wav(buffer){const ch=2,frames=buffer.length,bytes=44+frames*ch*2,out=new ArrayBuffer(bytes),v=new DataView(out);const str=(o,s)=>{for(let i=0;i<s.length;i++)v.setUint8(o+i,s.charCodeAt(i));};str(0,"RIFF");v.setUint32(4,bytes-8,true);str(8,"WAVE");str(12,"fmt ");v.setUint32(16,16,true);v.setUint16(20,1,true);v.setUint16(22,ch,true);v.setUint32(24,buffer.sampleRate,true);v.setUint32(28,buffer.sampleRate*ch*2,true);v.setUint16(32,ch*2,true);v.setUint16(34,16,true);str(36,"data");v.setUint32(40,frames*ch*2,true);const l=buffer.getChannelData(0),r=buffer.getChannelData(1);let o=44;for(let i=0;i<frames;i++){for(const x of [l[i],r[i]]){const n=clamp(x,-1,1);v.setInt16(o,n<0?n*32768:n*32767,true);o+=2;}}return out;}
  }
  window.KestrelNativeAudio=new KestrelWebAudio();
  window.KestrelWebAudio=window.KestrelNativeAudio;
  window.dispatchEvent(new CustomEvent("kestrel-webaudio-ready"));
})();
