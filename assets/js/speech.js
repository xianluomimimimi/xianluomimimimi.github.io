/* 语音能力：朗读（TTS）、录音 + 静音检测（VAD）、浏览器识别（ASR，自动降级） */

import { AUDIO } from '../data/audio-manifest.js';
import { createResampler, ASR_RATE } from './asr-local.js';

/* ---------------- TTS ---------------- */

/* 示范发音优先播预生成的日语 MP3：
   手机没装日语语音包时，系统语音会把「二人」读成中文、假名干脆不读，
   所以这里不再依赖系统语音，改为播放随站点一起发布的录音。
   只有清单里没有的句子（比如大模型临时生成的自由对话）才退回系统语音。 */
const AUDIO_BASE = new URL('../audio/', import.meta.url);
const HAS_AUDIO = Object.keys(AUDIO).length > 0;

export const tts = {
  voices: [],
  jaVoice: null,
  supported: typeof window !== 'undefined' && 'speechSynthesis' in window,
  el: null,

  init() {
    if (!this.supported) return;
    const load = () => {
      this.voices = window.speechSynthesis.getVoices() || [];
      this.jaVoice = this.pick();
    };
    load();
    window.speechSynthesis.onvoiceschanged = load;
  },

  pick() {
    const ja = this.voices.filter((v) => /^ja/i.test(v.lang || ''));
    if (!ja.length) return null;
    const prefer = ['Google 日本語', 'Kyoko', 'Haruka', 'Nanami', 'Ayumi', 'Ichiro', 'Sayaka', 'Mizuki'];
    for (const name of prefer) {
      const hit = ja.find((v) => v.name.includes(name));
      if (hit) return hit;
    }
    return ja[0];
  },

  /** 发音来源：file = 内置日语录音，system = 系统语音，none = 都没有 */
  get source() {
    if (HAS_AUDIO) return 'file';
    if (this.jaVoice || this.pick()) return 'system';
    return 'none';
  },

  get hasJapanese() {
    return this.source !== 'none';
  },

  get label() {
    if (this.source === 'file') return '内置日语录音（Nanami）';
    if (this.source === 'system') return (this.jaVoice || this.pick())?.name || '系统日语语音';
    return '未找到';
  },

  stop() {
    this._token = (this._token || 0) + 1;
    if (this.el) {
      try {
        this.el.pause();
        this.el.currentTime = 0;
        this.el.removeAttribute('src');
        this.el.load();
        this.el.remove();
      } catch {}
      this.el = null;
    }
    /* WebAudio 那条兜底通道也要掐断，否则按了停止声音还在放 */
    if (this._wa) {
      try { this._wa.node.onended = null; this._wa.node.stop(); } catch {}
      try { this._wa.ctx.close(); } catch {}
      this._wa = null;
    }
    if (this.supported) window.speechSynthesis.cancel();
  },

  /** 朗读日语文本，返回 Promise（中断也会 resolve） */
  speak(text, { rate = 0.92, pitch = 1 } = {}) {
    const key = String(text || '').trim();
    if (!key) return Promise.resolve(false);
    this.stop();
    const myToken = this._token;
    const file = AUDIO[key];
    if (!file) return this.speakSystem(key, rate, pitch);
    /* 录音播不出来时退回系统语音：文件 404、手机不支持这个 mp3 编码、
       或者播放被浏览器拦下来，都能靠这条兜底出一条声，不至于「点了一点反应都没有」。
       注意要判断 token —— 用户中途按了停止就不该再冒出一句。 */
    return this.playFile(file, rate).then((ok) => {
      if (ok) return true;
      if (this._token !== myToken) return false;
      return this.speakSystem(key, rate, pitch);
    });
  },

  /* 播放顺序：直链 → 先下成 blob 再播 → WebAudio 解码播放。
     夸克这类浏览器会把 <audio> 的直链请求塞进自家的“云加速/省流”通道，
     经常直接报错（表现就是「这句没有示范音频」，可文件其实好好的）。
     先抓成 blob 再播就绕开了那条通道；万一 <audio> 这条路整体被系统接管，
     再用 decodeAudioData + BufferSource 出声。哪条路成功过就记住，后面都用它。 */
  playFile(file, rate) {
    const src = new URL(file, AUDIO_BASE).href;
    const order = this._playMode === 'blob' ? ['blob', 'direct', 'wa']
      : this._playMode === 'wa' ? ['wa', 'blob', 'direct']
        : ['direct', 'blob', 'wa'];
    const run = (i) => {
      if (i >= order.length) return Promise.resolve(false);
      const mode = order[i];
      const p = mode === 'blob' ? this._playBlob(src, rate)
        : mode === 'wa' ? this._playWebAudio(src, rate)
          : this._playDirect(src, rate);
      return p.then((ok) => {
        if (ok) {
          this._playMode = mode;
          return true;
        }
        return run(i + 1);
      });
    };
    return run(0);
  },

  _makeEl(src, rate) {
    const a = document.createElement('audio');
    a.src = src;
    a.preload = 'auto';
    a.setAttribute('playsinline', '');
    a.style.display = 'none';
    // 音频按 -6% 语速录制，0.94 视为「原速」
    a.playbackRate = Math.min(2, Math.max(0.5, rate / 0.94));
    /* 有些安卓内核要求元素在文档里才肯出声（离屏的空元素也会触发网络加载） */
    document.body.appendChild(a);
    return a;
  },

  _playDirect(src, rate) {
    return new Promise((resolve) => {
      let done = false;
      let timer = null;
      let el = null;
      const finish = (ok) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        try {
          if (el) {
            el.pause();
            el.removeAttribute('src');
            el.load();
            el.remove();
          }
        } catch {}
        resolve(ok);
      };
      try {
        el = this._makeEl(src, rate);
      } catch {
        return finish(false);
      }
      el.onended = () => finish(true);
      el.onerror = () => finish(false);
      timer = setTimeout(() => finish(true), 20000);
      this.el = el;
      try {
        const p = el.play();
        if (p && p.catch) p.catch(() => finish(false));
      } catch {
        finish(false);
      }
    });
  },

  _playBlob(src, rate) {
    return new Promise((resolve) => {
      let done = false;
      let objUrl = null;
      let el = null;
      let timer = null;
      const finish = (ok) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        try {
          if (el) {
            el.pause();
            el.remove();
          }
          if (objUrl) URL.revokeObjectURL(objUrl);
        } catch {}
        resolve(ok);
      };
      timer = setTimeout(() => finish(false), 25000);
      fetch(src)
        .then((r) => (r.ok ? r.blob() : Promise.reject(new Error('HTTP ' + r.status))))
        .then((blob) => {
          if (done) return;
          objUrl = URL.createObjectURL(blob);
          el = this._makeEl(objUrl, rate);
          this.el = el;
          el.onended = () => finish(true);
          el.onerror = () => finish(false);
          const p = el.play();
          if (p && p.catch) p.catch(() => finish(false));
        })
        .catch(() => finish(false));
    });
  },

  /* 第三条兜底：WebAudio 解码后直接出声。
     有的安卓 WebView（夸克、部分厂商浏览器）会把 <audio> 交给系统播放器接管，
     直链和 blob 都点不响，但 decodeAudioData + BufferSource 照样能出声。 */
  _playWebAudio(src, rate) {
    const Ctx = window.AudioContext || window.webkitAudioContext;
    if (!Ctx) return Promise.resolve(false);
    return new Promise((resolve) => {
      let done = false;
      let ctx = null;
      let node = null;
      let timer = null;
      const finish = (ok) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        try {
          if (node) { node.onended = null; node.stop(); }
        } catch {}
        try { ctx && ctx.close(); } catch {}
        if (this._wa && this._wa.ctx === ctx) this._wa = null;
        resolve(ok);
      };
      timer = setTimeout(() => finish(false), 25000);
      fetch(src)
        .then((r) => (r.ok ? r.arrayBuffer() : Promise.reject(new Error('HTTP ' + r.status))))
        .then((ab) => {
          if (done) return;
          try {
            ctx = new Ctx();
            if (ctx.state === 'suspended') ctx.resume().catch(() => {});
          } catch {
            return finish(false);
          }
          const onBuf = (buf) => {
            if (done) return;
            try {
              node = ctx.createBufferSource();
              node.buffer = buf;
              node.playbackRate.value = Math.min(2, Math.max(0.5, rate / 0.94));
              node.connect(ctx.destination);
              node.onended = () => finish(true);
              this._wa = { ctx, node };
              node.start();
              // 有些内核对 ended 不上报，按音频长度兜个底
              const ms = (buf.duration / 0.94) * 1000 + 4000;
              clearTimeout(timer);
              timer = setTimeout(() => finish(true), ms);
            } catch {
              finish(false);
            }
          };
          try {
            const p = ctx.decodeAudioData(ab, onBuf, () => finish(false));
            if (p && p.catch) p.catch(() => finish(false));
          } catch {
            finish(false);
          }
        })
        .catch(() => finish(false));
    });
  },

  speakSystem(text, rate, pitch) {
    return new Promise((resolve) => {
      if (!this.supported) return resolve(false);
      window.speechSynthesis.cancel();
      const u = new SpeechSynthesisUtterance(text);
      const v = this.jaVoice || this.pick();
      if (v) u.voice = v;
      u.lang = 'ja-JP';
      u.rate = rate;
      u.pitch = pitch;
      let done = false;
      const finish = (ok) => {
        if (done) return;
        done = true;
        resolve(ok);
      };
      u.onend = () => finish(true);
      u.onerror = () => finish(false);
      window.speechSynthesis.speak(u);
      // 兜底：某些浏览器不触发 onend
      const guard = Math.max(2500, text.length * 320);
      setTimeout(() => finish(true), guard);
    });
  }
};

tts.init();

/* ---------------- ASR ---------------- */

const SR = typeof window !== 'undefined' ? window.SpeechRecognition || window.webkitSpeechRecognition : null;

export function isAsrSupported() {
  return !!SR;
}

export function isSecureEnough() {
  if (typeof window === 'undefined') return false;
  const h = window.location.hostname;
  return window.isSecureContext || h === 'localhost' || h === '127.0.0.1';
}

/* ---------------- 录音 + VAD ---------------- */

const FRAME_MS = 50;
const VOICE_RMS = 0.012;     // 判定「这一帧有声音」的门限
const DEAD_RMS = 0.0015;     // 低于这个说明麦克风几乎没有输入（全零或纯底噪）
const LOUD_RMS = 0.004;      // 麦克风自检里「能听到」的门限

const AC = typeof window !== 'undefined' ? window.AudioContext || window.webkitAudioContext : null;

/* 唤醒音频上下文。
   注意：被浏览器自动播放策略拦住时，resume() 返回的 Promise 可能**永远不落定**，
   直接 await 会把整条录音流程卡死（表现：一直「正在听…」，按停止也没反应）。
   所以这里加一个硬超时，唤起不来就按挂起状态继续走，让 VAD 如实报「没收到声音」。 */
async function wakeCtx(ctx, timeoutMs = 600) {
  if (!ctx || ctx.state === 'running') return ctx ? ctx.state : 'none';
  try {
    await Promise.race([ctx.resume(), new Promise((r) => setTimeout(r, timeoutMs))]);
  } catch {}
  return ctx.state;
}

const MIME_CANDIDATES = [
  'audio/webm;codecs=opus',
  'audio/webm',
  'audio/mp4;codecs=mp4a.40.2',
  'audio/mp4',
  'audio/aac',
  'audio/ogg;codecs=opus'
];

function pickMime() {
  if (!window.MediaRecorder || !MediaRecorder.isTypeSupported) return '';
  for (const m of MIME_CANDIDATES) {
    try {
      if (MediaRecorder.isTypeSupported(m)) return m;
    } catch {}
  }
  return '';
}

function attachAnalyser(ctx, stream) {
  const src = ctx.createMediaStreamSource(stream);
  const analyser = ctx.createAnalyser();
  analyser.fftSize = 1024;
  analyser.smoothingTimeConstant = 0.4;
  src.connect(analyser);
  // 关键：必须把图连到 destination（音量设为 0，不会有回声）。
  // Web Audio 是从 destination 反向拉取处理的，某些安卓浏览器上
  // analyser 悬空时永远读到 0，表现就是「授权成功但一点声音都没有」。
  try {
    const mute = ctx.createGain();
    mute.gain.value = 0;
    analyser.connect(mute);
    mute.connect(ctx.destination);
  } catch {}
  return analyser;
}

function frameRms(analyser, buf) {
  analyser.getByteTimeDomainData(buf);
  let sum = 0;
  for (let i = 0; i < buf.length; i++) {
    const v = (buf[i] - 128) / 128;
    sum += v * v;
  }
  return Math.sqrt(sum / buf.length);
}

/** 在一段时间内取峰值音量，判断麦克风到底有没有输入 */
async function peakOver(analyser, buf, ms) {
  let peak = 0;
  const t0 = performance.now();
  while (performance.now() - t0 < ms) {
    peak = Math.max(peak, frameRms(analyser, buf));
    await new Promise((r) => setTimeout(r, 40));
  }
  return peak;
}

/**
 * 开始一次跟读录音 + 识别
 * @param {object} opts
 * @param {(text:string, isFinal:boolean)=>void} opts.onInterim 实时识别文本
 * @param {(level:number)=>void} opts.onLevel 音量（0~1）
 * @param {(state:'listening'|'silence'|'no-input')=>void} opts.onState
 * @returns {{ stop: () => void, result: Promise<object> }}
 */
export function startReading({
  onInterim,
  onLevel,
  onState,
  lang = 'ja-JP',
  maxMs = 15000,
  silenceMs = 2200,
  local = false,
  grammar = null,
  expect = null,
  /* guided  = 词表约束优先（跟读、单词：本来就知道要说哪句，约束能提准确率）
     faithful= 自由解码优先（对话：用户可能说任何话，词表约束反而会把开头「框」掉，
               只吐句末几个词就是它的典型症状），词表只在兜底时用一次 */
  mode = 'guided'
} = {}) {
  let stopped = false;
  let cancelled = false;   // 用户主动取消：不识别、不评分、不写记录
  let stopFn = () => {};
  let ready = false;        // stopFn 是否已就绪
  let pendingStop = false;  // 就绪前收到的停止请求，不能丢

  // 关键：AudioContext 必须在用户点击的同一个调用栈里创建。
  // 放到 await getUserMedia 之后创建，安卓浏览器会认为「没有用户手势」而让它一直 suspended，
  // 分析器读到的永远是全零 —— 表现就是「授权了但一点声音都没有」。
  // 本地识别（Vosk）要求 16kHz，所以这种情况下直接把上下文建在 16k 上。
  let ctx = null;
  try {
    if (AC && local) {
      try {
        ctx = new AC({ sampleRate: 16000 });
      } catch {
        ctx = new AC();
      }
    } else {
      ctx = AC ? new AC() : null;
    }
    if (ctx && ctx.state === 'suspended') ctx.resume().catch(() => {});
  } catch {
    ctx = null;
  }

  const result = new Promise((resolve) => {
    const dropCtx = () => {
      try { ctx && ctx.close(); } catch {}
      ctx = null;
    };
    (async () => {
      if (!isSecureEnough()) {
        dropCtx();
        resolve({ asrOk: false, transcript: null, reason: 'insecure', vad: null, audioUrl: null });
        return;
      }
      if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
        dropCtx();
        resolve({ asrOk: false, transcript: null, reason: 'no-media-api', vad: null, audioUrl: null });
        return;
      }

      let stream;
      try {
        stream = await navigator.mediaDevices.getUserMedia({
          audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true }
        });
      } catch (err) {
        dropCtx();
        resolve({ asrOk: false, transcript: null, reason: 'mic-denied', vad: null, audioUrl: null, error: err });
        return;
      }

      // 拿到流之后：确保上下文在跑；不行就按硬件采样率重建一次
      if (cancelled) {
        try { stream.getTracks().forEach((t) => t.stop()); } catch {}
        dropCtx();
        resolve({ cancelled: true, transcript: null, asrOk: false, reason: 'cancelled', vad: null, audioUrl: null });
        return;
      }
      if (!ctx) {
        try { ctx = new AC(); } catch { ctx = null; }
      }
      /* 本地识别（Vosk）要自己收一份 16k 的 PCM。
         必须在拿到流的**第一时刻**就开始抓：下面测峰值要等 300~1200ms，
         如果放到测完再挂，每句话开头都会被切掉，识别出来就是「少字」甚至空。
         用 ScriptProcessor 抓帧，录完再一次性喂给识别器：
         录音期间不做重计算，避免手机上音频卡顿影响 VAD 和录音质量。 */
      let localAudio = null;
      /* 流式识别器：一边录一边喂，说完不用再等整段解码。
         模型此时已经加载好（上层点麦克风前会先 ensureReady），创建很快；
         万一还没好，先攒帧，好了以后补喂。 */
      let streamRec = null;
      let fedFrames = 0;
      /* frames 在多次挂载之间共享：下面「按硬件采样率重建上下文」时，
         脚本节点要重新挂到新上下文上，已经收到的音频不能丢。
         注意 frames 里存的**永远是 16k**：每帧进来先重采样再入队。
         否则重建之后数组里一半 16k、一半 48k，识别器会整段听错或直接吐空。 */
      const frames = [];
      let capRate = 0;
      let capRes = null;
      const startCapture = (c) => {
        if (!local || !c || !c.createScriptProcessor) return;
        try {
          const sp = c.createScriptProcessor(2048, 1, 1);
          sp.onaudioprocess = (e) => {
            if (stopped) return;
            const ch = e.inputBuffer.getChannelData(0);
            const rate = Math.round(c.sampleRate) || ASR_RATE;
            if (!capRes || capRate !== rate) {
              capRate = rate;
              capRes = createResampler(rate, ASR_RATE);
            }
            const f16 = capRes.push(ch);
            if (!f16 || !f16.length) return;
            frames.push(f16);
            if (streamRec && fedFrames < frames.length) {
              streamRec.feed(frames[fedFrames], ASR_RATE);
              fedFrames++;
            }
          };
          const muteGain = c.createGain();
          muteGain.gain.value = 0;
          c.createMediaStreamSource(stream).connect(sp);
          sp.connect(muteGain);
          muteGain.connect(c.destination);
          localAudio = { frames, rate: ASR_RATE, node: sp };
        } catch {
          localAudio = null;
        }
      };
      startCapture(ctx);
      if (local && ctx) {
        import('./asr-local.js')
          .then((mod) => mod.beginStream({ grammar: mode === 'faithful' ? null : grammar || null }))
          .then((rec) => {
            if (stopped || !localAudio) {
              rec.abort();
              return;
            }
            streamRec = rec;
            for (; fedFrames < frames.length; fedFrames++) rec.feed(frames[fedFrames], ASR_RATE);
          })
          .catch(() => {});
      }

      let analyser = null;
      let buf = null;
      let inputPeak = 0;
      let ctxInfo = null;

      if (ctx) {
        try {
          await wakeCtx(ctx);
          analyser = attachAnalyser(ctx, stream);
          buf = new Uint8Array(analyser.fftSize);
          inputPeak = await peakOver(analyser, buf, 300);
          // 刚拿到流的前几百毫秒常常还是全零，别急着下结论，再测一次
          if (inputPeak < DEAD_RMS) {
            inputPeak = Math.max(inputPeak, await peakOver(analyser, buf, 900));
          }

          // 采样率不一致是安卓/iOS 上常见的「有流但没声」原因
          if (inputPeak < DEAD_RMS) {
            /* 先看抓到的 PCM 是不是真有波形。
               分析器读数是 0、但有波形 —— 那是「用户还没开口」，不是设备坏了；
               这种情况下重建上下文毫无意义，反而会把采样率换成 48k。
               （重建后 frames 里就一半 16k 一半 48k，识别器整段听错，
                这就是「三次里有一次识别不出来 / 只听到句末两个词」的根源。） */
            let framePeak = 0;
            for (const f of frames) {
              for (let i = 0; i < f.length; i++) {
                const a = f[i] < 0 ? -f[i] : f[i];
                if (a > framePeak) framePeak = a;
              }
              if (framePeak >= 0.0005) break;
            }
            const tr = stream.getAudioTracks()[0];
            const hwRate = tr && tr.getSettings ? tr.getSettings().sampleRate : null;
            if (framePeak < 0.0005 && hwRate && Math.abs(hwRate - ctx.sampleRate) > 1) {
              const ctx2 = new AC({ sampleRate: hwRate });
              await wakeCtx(ctx2, 400);
              const a2 = attachAnalyser(ctx2, stream);
              const b2 = new Uint8Array(a2.fftSize);
              const p2 = await peakOver(a2, b2, 350);
              if (p2 > inputPeak) {
                try { ctx.close(); } catch {}
                ctx = ctx2;
                analyser = a2;
                buf = b2;
                inputPeak = p2;
                /* 关键：旧的抓音频节点跟着旧上下文一起废了，必须挂到新上下文上，
                   否则「测到声音了，但 PCM 一帧都没进识别器」——表现就是界面在听、
                   最后识别不出（安卓/夸克这类内核最容易走到这条重建分支）。 */
                startCapture(ctx);
              } else {
                try { ctx2.close(); } catch {}
              }
            }
          }
          ctxInfo = { state: ctx.state, sampleRate: ctx.sampleRate };
        } catch {
          analyser = null;
        }
      }

      // 录音（用于回放 / 降级模式）
      let recorder = null;
      const chunks = [];
      let audioUrl = null;
      if (window.MediaRecorder) {
        try {
          const mime = pickMime();
          recorder = mime ? new MediaRecorder(stream, { mimeType: mime }) : new MediaRecorder(stream);
          recorder.ondataavailable = (e) => {
            if (e.data && e.data.size) chunks.push(e.data);
          };
          recorder.start(250);
        } catch {
          recorder = null;
        }
      }

      /* 本地识别（Vosk）的 PCM 缓冲已经在拿到流的第一时间挂好了，见上面 */

      // VAD 状态
      let voicedFrames = 0;
      let silenceRun = 0;
      let pauseCount = 0;
      let speechStartedAt = 0;
      let lastVoicedAt = 0;
      const startedAt = performance.now();
      let warnedNoInput = false;
      /* 自适应门限用的「最近音量峰值」。固定门限 VOICE_RMS=0.012 对轻声说话太高：
         手机远场整段 RMS 可能只有 0.007，句中正常的换气停顿会被判成「说完了」，
         2.2 秒就收工，于是只录到前半句、也只识别出前半句。
         这里改成跟着用户的音量走：门限 = 近期峰值的 22%，上限仍是 VOICE_RMS。
         峰值按帧缓慢衰减（半衰期约 10 秒），所以换人/换距离也能重新贴合。 */
      let peakRms = 0;

      const tick = () => {
        if (stopped) return;
        const now = performance.now();
        let rms = 0;
        if (analyser) {
          rms = frameRms(analyser, buf);
          if (rms > inputPeak) inputPeak = rms;
          peakRms = Math.max(rms, peakRms * 0.9965);
          /* 电平条也跟着自适应，否则轻声说话时进度条几乎不动，看着像没在录 */
          const boost = Math.min(6, Math.max(1, 0.06 / Math.max(peakRms, 0.01)));
          onLevel && onLevel(Math.min(1, rms * 8 * boost));
        }

        const voiceThr = Math.max(DEAD_RMS * 2, Math.min(VOICE_RMS, peakRms * 0.22));
        if (rms > voiceThr) {
          if (silenceRun >= 420 / FRAME_MS + 0.5) pauseCount++;
          silenceRun = 0;
          if (!speechStartedAt) {
            speechStartedAt = now;
            onState && onState('listening');
          }
          voicedFrames++;
          lastVoicedAt = now;
        } else {
          silenceRun++;
        }

        // 开了 3 秒还完全没输入，先提示一次，但继续听（可能只是还没开口）
        if (!warnedNoInput && now - startedAt > 3000 && inputPeak < DEAD_RMS) {
          warnedNoInput = true;
          onState && onState('no-input');
        }

        const idle = now - (lastVoicedAt || startedAt);
        // 一秒钟都没收到输入，等到 8 秒就收工，别让人干等满 15 秒
        const deadMic = inputPeak < DEAD_RMS && now - startedAt > 8000;
        if ((speechStartedAt && idle > silenceMs) || deadMic || now - startedAt > maxMs) {
          stopFn();
          return;
        }
        setTimeout(tick, FRAME_MS);
      };
      setTimeout(tick, FRAME_MS);

      // 识别
      let transcript = '';
      let asrOk = true;
      let asrReason = null;
      let rec = null;
      let sawFinal = false; // 识别器是否已经吐过 final 结果
      let localStateError = null;

      const finishUp = async () => {
        if (stopped) return;
        stopped = true;
        /* 取消：立刻收掉麦克风和录音，**不做识别**（识别要几秒，用户既然按了取消就不该等），
         也不产生分数和记录。上层收到 reason === 'cancelled' 就当什么都没发生。 */
      if (cancelled) {
        try { streamRec && streamRec.abort(); } catch {}
        try { rec && rec.abort(); } catch {}
        try { recorder && recorder.state !== 'inactive' && recorder.stop(); } catch {}
        try { stream.getTracks().forEach((t) => t.stop()); } catch {}
        try { await ctx.close(); } catch {}
        resolve({ cancelled: true, transcript: null, asrOk: false, reason: 'cancelled', vad: null, audioUrl: null });
        return;
      }

      /* 这里必须 stop 而不是立刻 abort：
           abort() 会把识别器缓冲里还没交出来的结果直接丢掉，
           安卓上很容易出现「明明说了，最后一个字都没有」。
           先 stop，最多等 700ms 让最后一段 final 落地，再收尾。 */
        if (rec) {
          try { rec.stop(); } catch {}
          const t0 = performance.now();
          while (!sawFinal && performance.now() - t0 < 700) {
            await new Promise((r) => setTimeout(r, 60));
          }
          try { rec.abort(); } catch {}
        }
        try { recorder && recorder.state !== 'inactive' && recorder.stop(); } catch {}
        if (recorder) {
          await new Promise((r) => setTimeout(r, 260));
          try {
            if (chunks.length) {
              const type = chunks[0].type || pickMime() || 'audio/webm';
              audioUrl = URL.createObjectURL(new Blob(chunks, { type }));
            }
          } catch {}
        }
        try { stream.getTracks().forEach((t) => t.stop()); } catch {}
        try { await ctx.close(); } catch {}

        /* 本地识别：录完把整段 PCM 一次性喂进去。这一步要几秒，先把「识别中」告诉界面 */
        let localText = null;
        let asrPath = null;   // stream/fast = 词表约束，full = 自由解码
        let localCoverage = null;  // 识别文本和预期文本的假名贴合度（0~1），null = 没预期
        let asrMs = null;
        let localAudioMs = null;
        let localAudioPeak = null;
        let localAudioRms = null;
        let localPrep = null;
        if (local && localAudio) {
          const total = localAudio.frames.reduce((a, f) => a + f.length, 0);
          localAudioMs = Math.round((total / localAudio.rate) * 1000);
          if (total / localAudio.rate > 0.3) {
            const pcm = new Float32Array(total);
            let off = 0;
            for (const f of localAudio.frames) {
              pcm.set(f, off);
              off += f.length;
            }
            let lsum = 0;
            let lpeak = 0;
            for (let i = 0; i < pcm.length; i++) {
              lsum += pcm[i] * pcm[i];
              lpeak = Math.max(lpeak, Math.abs(pcm[i]));
            }
            localAudioPeak = Math.round(lpeak * 1000) / 1000;
            localAudioRms = Math.round(Math.sqrt(lsum / pcm.length) * 10000) / 10000;
            onState && onState('recognizing');
            try {
              const { recognizeFloat32, tidyTranscript, kanaCoverage, localState } = await import('./asr-local.js');
              /* 三段式，按「和预期文本有多贴合」挑结果，而不是先到先得：
                 1. 流式（带词表）：边说边算，说完几百毫秒就有；
                 2. 整段词表解码：流式没听清时补一刀，0.5 秒；
                 3. 自由解码：**只在**前两条都没拿到东西、或者贴合度低到没法用时才跑。
                 第 3 步最慢（2~3 秒），而且没有任何约束 —— 单词语音那次
                 「教育学读成了 じゃあ行こか骨格」就是它的产物。 */
              let t = '';
              let cov = -1;
              let grammarOk = true;
              const t0 = performance.now();
              const covOf = (s) => (expect && expect.length ? kanaCoverage(s, expect) : 1);
              const consider = (text, path) => {
                if (!text) return;
                const c = covOf(text);
                if (c > cov) {
                  t = text;
                  cov = c;
                  asrPath = path;
                }
              };
              if (streamRec && streamRec.fedFrames > 3) {
                const sres = await streamRec.finish(5000);
                grammarOk = streamRec.grammarOk !== false;
                streamRec = null;
                consider(sres, 'stream');
              }
              if (mode === 'faithful') {
                /* 对话：先要「听得全」，再谈「听得准」。
                   自由解码拿到的是用户实际说的话，词表约束只当兜底补一刀。 */
                if (!t || cov < 0.55) {
                  const full = await recognizeFloat32(pcm, ASR_RATE, { timeoutMs: 25000 });
                  const cf = covOf(full);
                  if (full && (cf > cov + 0.08 || !t)) {
                    t = full;
                    cov = cf;
                    asrPath = 'full';
                  }
                }
                if (grammar && grammarOk && cov < 0.55) {
                  const fast = await recognizeFloat32(pcm, ASR_RATE, { timeoutMs: 15000, grammar });
                  consider(fast, 'guided');
                }
              } else {
                if (grammar && grammarOk && cov < 0.75) {
                  const fast = await recognizeFloat32(pcm, ASR_RATE, { timeoutMs: 15000, grammar });
                  consider(fast, 'fast');
                }
                if (!t || cov < 0.35) {
                  const full = await recognizeFloat32(pcm, ASR_RATE, { timeoutMs: 25000 });
                  const cf = covOf(full);
                  if (full && cf > cov + 0.08) {
                    t = full;
                    cov = cf;
                    asrPath = 'full';
                  }
                }
              }
              asrMs = Math.round(performance.now() - t0);
              localText = tidyTranscript(t);
              localCoverage = cov >= 0 ? Math.round(cov * 100) / 100 : null;
              transcript = localText || '';
              asrOk = true;
              asrReason = null;
              localPrep = (localState.lastAttempt && localState.lastAttempt.prep) || null;
            } catch (err) {
              asrOk = false;
              asrReason = 'local-failed';
              localStateError = (err && err.message) || String(err);
            }
          }
        }

        const voicedMs = Math.round(voicedFrames * FRAME_MS);
        const noInput = inputPeak < DEAD_RMS;
        // 区分三种「没拿到文本」：服务报错 / 听见了但识别没结果 / 压根没听见
        let reason = asrReason;
        if (asrOk && !(transcript || '').trim()) {
          reason = voicedMs > 250 ? (local ? 'local-no-result' : 'asr-no-result') : 'asr-nothing';
        }
        resolve({
          transcript: asrOk ? transcript.trim() : null,
          asrOk: asrOk && !!transcript.trim(),
          reason,
          engine: local ? 'local' : SR ? 'browser' : 'none',
          audioUrl,
          inputPeak: Math.round(inputPeak * 10000) / 10000,
          noInput,
          ctxInfo,
          localAudioMs,
          asrPath,
          coverage: localCoverage,
          asrMs,
          localAudioPeak,
          localAudioRms,
          localPrep,
          error: localStateError,
          vad: voicedMs > 120 ? {
            voicedMs,
            pauseCount: Math.max(0, pauseCount),
            totalMs: Math.round((lastVoicedAt || startedAt) - startedAt)
          } : null
        });
      };

      stopFn = () => {
        finishUp();
      };
      ready = true;
      if (pendingStop) finishUp();

      if (local) {
        // 本地识别（Vosk）不走浏览器的 Web Speech，音频在 finishUp 里统一处理
        asrOk = true;
        asrReason = null;
      } else if (SR) {
        try {
          rec = new SR();
          rec.lang = lang;
          rec.continuous = true;
          rec.interimResults = true;
          rec.maxAlternatives = 1;
          let finalText = '';
          rec.onresult = (e) => {
            let interim = '';
            for (let i = e.resultIndex; i < e.results.length; i++) {
              const r = e.results[i];
              if (r.isFinal) { finalText += r[0].transcript; sawFinal = true; }
              else interim += r[0].transcript;
            }
            transcript = finalText + interim;
            lastVoicedAt = Math.max(lastVoicedAt, performance.now());
            onInterim && onInterim(transcript, false);
          };
          let asrDeadNoticed = false;
          rec.onerror = (e) => {
            const err = e.error || 'unknown';
            if (err === 'no-speech' || err === 'aborted') return;
            asrOk = false;
            asrReason = err === 'network' || err === 'service-not-allowed' ? 'asr-unavailable' : err;
            /* 关键：这里**绝对不要** stopFn()。
               安卓上浏览器的识别一上来就抛 network（音频要送到 Google 服务器算，国内不通），
               而这时用户刚点完麦克风、一个字都还没开口。
               以前直接收尾，表现就是「点开一秒就结束，完全来不及读」，还会误报「没听到声音」。
               识别服务挂了不影响录音：让 VAD / maxMs 照常收工，录音仍然能回放、能按节奏评分。 */
            if (!asrDeadNoticed) {
              asrDeadNoticed = true;
              onState && onState('asr-dead');
            }
          };
          // 安卓 Chrome 上识别经常「说完一句就自己结束」，或者直接抛 no-speech。
          // 录音还没结束就自动续上，最多续 3 次，避免死循环。
          let restarts = 0;
          rec.onend = () => {
            if (stopped) return;
            // 识别服务已经确定不可用，重启只是白费力气，交给 VAD 正常收工
            if (!asrOk) return;
            if (restarts < 3 && !transcript.trim() && performance.now() - startedAt < maxMs - 600) {
              restarts++;
              setTimeout(() => {
                if (stopped) return;
                try {
                  rec.start();
                } catch {
                  stopFn();
                }
              }, 260);
              return;
            }
            stopFn();
          };
          rec.start();
        } catch (err) {
          asrOk = false;
          asrReason = 'asr-start-failed';
        }
      } else {
        asrOk = false;
        asrReason = 'asr-unsupported';
      }
    })().catch((err) => {
      resolve({ asrOk: false, transcript: null, reason: 'unexpected', error: err, vad: null, audioUrl: null });
    });
  });

  return {
    stop: () => {
      if (ready) stopFn();
      else pendingStop = true;
    },
    /** 取消这次录音：停掉麦克风，丢弃音频，不识别也不评分 */
    cancel: () => {
      cancelled = true;
      if (ready) stopFn();
      else pendingStop = true;
    },
    result
  };
}

/** 用于对话输入的一句话听写 */
export function dictateOnce({ lang = 'ja-JP', maxMs = 8000, onInterim } = {}) {
  return startReading({ lang, maxMs, silenceMs: 1600, onInterim }).result;
}

/**
 * 麦克风自检：把关键事实一条条测出来，方便在手机上定位问题。
 * 只做诊断，不改任何设置。
 */
export async function diagnoseMic({ ms = 2500 } = {}) {
  let localAsr = null;
  let localModel = null;
  let asrBroken = null;
  try {
    const mod = await import('./asr-local.js');
    localAsr = mod.isLocalAsrSupported();
    localModel = mod.localState.phase;
    asrBroken = mod.browserAsrKnownBroken();
  } catch {}

  const info = {
    url: typeof location !== 'undefined' ? location.origin : '-',
    secure: isSecureEnough(),
    ua: typeof navigator !== 'undefined' ? navigator.userAgent : '-',
    mediaDevices: !!(navigator.mediaDevices && navigator.mediaDevices.getUserMedia),
    mediaRecorder: !!window.MediaRecorder,
    mime: window.MediaRecorder ? pickMime() || '(不支持任何已知格式)' : '-',
    /* 国产浏览器（夸克、部分定制内核）常把这几样砍掉，砍了离线识别就跑不起来，
       手机上要一眼能看出是「内核缺能力」而不是「麦克风坏了」。 */
    audioContext: !!AC,
    scriptProcessor: !!(AC && AC.prototype && AC.prototype.createScriptProcessor),
    audioWorklet: typeof AudioWorkletNode !== 'undefined',
    webAssembly: typeof WebAssembly === 'object',
    worker: typeof Worker !== 'undefined',
    // asr=true 只代表浏览器「有」这个接口，它在安卓上经常拿不到结果，别被它骗了
    asr: isAsrSupported(),
    localAsr,
    localModel,
    asrBroken,
    jaVoice: tts.hasJapanese,
    device: null,
    hwSampleRate: null,
    channels: null,
    ctxState: null,
    ctxSampleRate: null,
    peak: null,
    verdict: '',
    error: null
  };

  if (!info.secure) {
    info.verdict = '不是 https / localhost，浏览器不允许调用麦克风';
    return info;
  }
  if (!info.audioContext || !info.scriptProcessor || !info.webAssembly || !info.worker) {
    const miss = [];
    if (!info.audioContext) miss.push('AudioContext');
    if (!info.scriptProcessor) miss.push('ScriptProcessor');
    if (!info.webAssembly) miss.push('WebAssembly');
    if (!info.worker) miss.push('Worker');
    info.verdict = `这个浏览器内核缺少 ${miss.join(' / ')}，离线识别无法运行（换 Chrome 或 Edge）`;
    return info;
  }
  if (!info.mediaDevices) {
    info.verdict = '这个浏览器没有 mediaDevices.getUserMedia，无法录音';
    return info;
  }

  let stream = null;
  let ctx = null;
  try {
    // 自检用最宽松的约束，排除「约束不满足」导致的失败
    stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    const tr = stream.getAudioTracks()[0];
    const s = (tr && tr.getSettings && tr.getSettings()) || {};
    info.device = tr && tr.label ? tr.label : '(浏览器未提供名称)';
    info.hwSampleRate = s.sampleRate || null;
    info.channels = s.channelCount || null;

    if (!AC) {
      info.verdict = '浏览器不支持 AudioContext，无法测量音量';
      return info;
    }
    ctx = new AC();
    await wakeCtx(ctx);
    info.ctxState = ctx.state;
    info.ctxSampleRate = ctx.sampleRate;

    const analyser = attachAnalyser(ctx, stream);
    const buf = new Uint8Array(analyser.fftSize);
    const peak = await peakOver(analyser, buf, ms);
    info.peak = Math.round(peak * 10000) / 10000;

    if (info.ctxState !== 'running') {
      info.verdict = 'AudioContext 一直挂起（没能恢复），音量读不到 —— 通常是浏览器限制音频上下文';
    } else if (peak < DEAD_RMS) {
      info.verdict =
        '连底噪都没有：麦克风没有把声音交给浏览器。检查系统里这个浏览器的麦克风权限、有没有别的 App 占着麦克风、或者手机壳/静音键';
    } else if (peak < LOUD_RMS) {
      info.verdict = '有微弱输入，但没到说话的音量。请靠近麦克风正常音量说一句话再测一次';
    } else {
      info.verdict =
        '麦克风工作正常，能收到声音' +
        (asrBroken ? '；浏览器识别已被判定不可用，跟读会自动走离线模型' : '');
    }
  } catch (err) {
    info.error = (err && (err.name || 'Error')) + ': ' + (err && err.message ? err.message : '');
    info.verdict = '获取麦克风失败，看上面的错误名';
  } finally {
    try { stream && stream.getTracks().forEach((t) => t.stop()); } catch {}
    try { ctx && ctx.close(); } catch {}
  }
  return info;
}
