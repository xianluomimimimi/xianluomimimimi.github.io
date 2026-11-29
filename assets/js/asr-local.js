/* 离线日语语音识别：在浏览器里跑 Vosk（Kaldi 的 WASM 版），全程不需要服务器。
 *
 * 为什么非做这个不可：
 *   Web Speech API 在安卓上的 Chrome / Edge 里，识别是把音频发到 Google 服务器算的。
 *   国内这条链路基本不通；Edge 安卓版更是连识别后端都没有。
 *   表现就是——麦克风明明收到了声音（峰值正常），识别器却一个字都不给，
 *   一直回 no-speech，最后只能按录音节奏打分。
 *   Vosk 把模型下载到本机，识别在本地 Worker 里算，任何浏览器、断网都能用。
 *
 * 两个必须踩对的细节（踩过，别再改回去）：
 * 1. 模型包**必须带一层顶层目录**。vosk-browser 解压时固定 stripFirstComponent=true，
 *    会把路径第一层砍掉。如果 tar.gz 条目直接是 am/final.mdl，砍完就变成 final.mdl，
 *    am/ graph/ ivector/ 全被拍平，于是 ivector 维度读不到，
 *    报 "Ivector feature dimension mismatch: got -1 but network expects 40"，识别器创建失败。
 * 2. 模型必须**自己存一份**。vosk-browser 0.0.8 里根本没有缓存（翻过它的源码：
 *    没有任何 indexedDB / caches 调用，每次 createModel 都重新下载 + 重新解压），
 *    所以「第二次打开不用再下」只能由我们保证 —— 见下面 loadArchive()。
 *    浏览器 HTTP 缓存指望不上：手机浏览器动辄清缓存，夸克这类还会代理/限速。
 */

const VOSK_SRC = new URL('../asr/vosk.js', import.meta.url).href;
const MODEL_URL = new URL('../asr/model.tar.gz', import.meta.url).href;
/* 分片模式：Cloudflare Pages 之类的主机限制「单个文件 25MiB」，
   47MB 的模型包放不进去，所以构建时切成 model.part1..N（各 16MB）并写一份清单。
   清单不存在（本地开发、Netlify）就退回整包下载，两条路结果一样。 */
const PARTS_MANIFEST = new URL('../data/model-parts.json', import.meta.url).href;
const BROKEN_KEY = 'kotoba.asrBrowserBroken';

/* 模型本体存在 Cache Storage 里（磁盘上，不占 JS 内存）。
 * 换模型文件时把版本号加一，旧的自然作废。 */
const CACHE_NAME = 'kotoba-asr-v1';
/* 多久没动静算「断了」。20 秒对手机热点够用，但 github.io 这种被限速到
   20KB/s 的线路经常几十秒才吐一个数据块，20 秒就误判成卡死。
   放到 45 秒：真断网也会在 45 秒内报错，慢速线路则能活下来。 */
const DOWNLOAD_STALL_MS = 45000;
const CREATE_TIMEOUT_MS = 120000;  // 解压 48MB + 起 WASM，慢机器也要给够

/** 首次需要下载的模型体积（MB），只用于文案 */
export const MODEL_MB = 47;

/* 模型只认 16kHz。这是硬约束，不是建议值。 */
export const ASR_RATE = 16000;

/* ---------------- 采样率归一 ----------------

   为什么必须自己重采样（踩过，代价很大）：
   模型是 16k 训练的，而手机的 AudioContext 常见是 48k。万一抓音频的上下文中途
   被重建（我们确实会在「测不到声音」时按硬件采样率重建一次），frames 里就会
   一半 16k、一半 48k，喂给识别器只有两种结果：
     · 整段乱码（听起来像日语、但完全是别的词）
     · 干脆一个字都不出
   vosk-browser 的 worker 发现「这块音频的采样率和识别器不一致」时，会**重建识别器**，
   前面已经解过的音频直接丢掉 —— 表现就是「只识别出句末两三个词」。
   所以音频在进入 frames 之前就统一成 16k，识别器永远按 16k 建，
   重启上下文、换设备、换浏览器都不会再错配。
*/

/** 流式线性插值重采样器：跨块保持相位，输出恒定 toRate */
export function createResampler(fromRate, toRate = ASR_RATE) {
  const from = Math.max(1, Math.round(fromRate) || toRate);
  const to = Math.max(1, Math.round(toRate) || ASR_RATE);
  if (from === to) return { push: (chunk) => chunk, ratio: 1 };

  const step = from / to;
  let buf = new Float32Array(0);   // 还没消费完的输入
  let pos = 0;                     // 下一个输出点在 buf 里的位置（浮点）
  return {
    ratio: step,
    push(chunk) {
      if (!chunk || !chunk.length) return new Float32Array(0);
      const merged = new Float32Array(buf.length + chunk.length);
      merged.set(buf, 0);
      merged.set(chunk, buf.length);
      buf = merged;
      const out = [];
      while (pos + 1 < buf.length) {
        const i = pos | 0;
        const frac = pos - i;
        out.push(buf[i] * (1 - frac) + buf[i + 1] * frac);
        pos += step;
      }
      const drop = Math.floor(pos);
      if (drop > 0) {
        buf = buf.slice(drop);
        pos -= drop;
      }
      return Float32Array.from(out);
    }
  };
}

/** 整段重采样到 16k */
export function resampleTo16k(pcm, fromRate) {
  const from = Math.round(fromRate) || ASR_RATE;
  if (from === ASR_RATE || !pcm || !pcm.length) return pcm;
  return createResampler(from, ASR_RATE).push(pcm);
}

/**
 * 前后各垫一段静音（秒）。返回新数组，不改原数组。
 * 见 recognizeFloat32 里的说明：短音频尾巴被切掉时，Kaldi 不会吐 final。
 */
function padEdges(pcm, headSec = 0, tailSec = 0, rate = ASR_RATE) {
  const h = Math.max(0, Math.round(headSec * rate));
  const t = Math.max(0, Math.round(tailSec * rate));
  if (!h && !t) return pcm;
  const out = new Float32Array(pcm.length + h + t);
  out.set(pcm, h);
  return out;
}

/* ---------------- 状态 ---------------- */

export const localState = {
  phase: 'idle',   // idle | loading | ready | failed
  loaded: 0,       // 已下载字节
  total: 0,        // 总字节（拿不到 content-length 时为 0）
  startedAt: 0,    // 本次加载开始的时刻，用于显示耗时
  cached: false,   // 本次是不是直接用的本地存档（true 时不会跑流量）
  fromNetwork: false,
  error: null,
  lastError: null,
  loadMs: 0
};

let voskNs = null;
let model = null;
let modelPromise = null;

/* 浏览器识别是不是已经被证实不可用（存下来，下次直接走离线） */
export function browserAsrKnownBroken() {
  try {
    return localStorage.getItem(BROKEN_KEY) === '1';
  } catch {
    return false;
  }
}

export function markBrowserAsrBroken() {
  try {
    localStorage.setItem(BROKEN_KEY, '1');
  } catch {}
}

export function clearBrowserAsrBroken() {
  try {
    localStorage.removeItem(BROKEN_KEY);
  } catch {}
}

export function isLocalAsrSupported() {
  if (typeof window === 'undefined') return false;
  const hasWasm = typeof WebAssembly === 'object';
  const hasWorker = typeof Worker !== 'undefined';
  const AC = window.AudioContext || window.webkitAudioContext;
  const hasAC = !!AC;
  /* ScriptProcessor 是录音抓帧的唯一手段（AudioWorklet 在 http / 国产内核上更不可靠）。
     夸克这类深度定制内核有可能把它摘掉 —— 摘掉了就抓不到 PCM，识别永远出不来，
     而界面只会一直「正在听…」。所以必须算进「能不能用离线」的判断里。 */
  const hasSP = !!(AC && AC.prototype && AC.prototype.createScriptProcessor);
  return hasWasm && hasWorker && hasAC && hasSP;
}

/* ---------------- 本机存档 ---------------- */

async function openModelCache() {
  try {
    if (typeof caches === 'undefined') return null;
    return await caches.open(CACHE_NAME);
  } catch {
    return null;
  }
}

/** 模型是否已经存在本机：true=有，false=没有，null=这个浏览器查不了 */
export async function isModelCached() {
  const c = await openModelCache();
  if (!c) return null;
  try {
    const hit = await c.match(MODEL_URL);
    return !!hit;
  } catch {
    return null;
  }
}

/** 设置页「清理模型」用，释放 48MB */
export async function clearModelCache() {
  try {
    if (typeof caches !== 'undefined') await caches.delete(CACHE_NAME);
  } catch {}
  localState.cached = false;
}

/* ---------------- 加载 ---------------- */

function loadVoskScript() {
  if (voskNs) return Promise.resolve(voskNs);
  if (window.Vosk) {
    voskNs = window.Vosk;
    return Promise.resolve(voskNs);
  }
  return new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = VOSK_SRC;
    s.async = true;
    s.onload = () => {
      if (window.Vosk) {
        voskNs = window.Vosk;
        resolve(voskNs);
      } else {
        reject(new Error('vosk.js 加载完但没挂上 Vosk'));
      }
    };
    s.onerror = () => reject(new Error('vosk.js 加载失败'));
    document.head.appendChild(s);
  });
}

/**
 * 下载模型包。
 * 用 XHR 而不是 fetch：fetch 的流式读取（res.body.getReader）在夸克这类国产内核上
 * 经常一个字节都不给 —— 界面就永远停在 0.0MB。XHR 有 onprogress 原生进度，
 * 兼容性好得多，出错也有明确回调。
 * 另外加「停滞看门狗」：20 秒进度不动就主动放弃并报错，
 * 宁可让人看到「下载卡住了」，也别盯着 0.0MB 怀疑是自己网坏了。
 */
/**
 * 分块下载（Range）。为什么不一次性请求 48MB：
 *   手机网络（尤其国内到境外 CDN）上，一个 48MB 的长连接经常中途被掐断，
 *   前面下的几十兆全废 —— 夸克上「进度一直 0.0MB」就是这样。
 *   切成 4MB 一块，每块单独重试，卡住只损失这一块；而且进度是真实可见的。
 * 服务器若忽略 Range（返回 200 整包），就退回一次性下载，不影响正确性。
 */
const CHUNK_BYTES = 4 * 1024 * 1024;
const CHUNK_TRIES = 3;

function sendRange(start, end, onBytes) {
  return new Promise((resolve, reject) => {
    let xhr;
    try {
      xhr = new XMLHttpRequest();
    } catch (e) {
      return reject(new Error('这个浏览器不支持 XMLHttpRequest'));
    }
    let settled = false;
    let lastSeen = 0;
    let lastMoveAt = Date.now();
    let timer = null;

    const cleanup = () => {
      settled = true;
      if (timer) clearInterval(timer);
      timer = null;
      xhr.onprogress = xhr.onload = xhr.onerror = null;
    };
    const fail = (msg) => {
      if (settled) return;
      cleanup();
      try { xhr.abort(); } catch {}
      reject(new Error(msg));
    };

    try {
      xhr.open('GET', MODEL_URL, true);
      xhr.responseType = 'arraybuffer';
      xhr.setRequestHeader('Range', `bytes=${start}-${end}`);
    } catch (e) {
      return reject(new Error('模型下载请求发不出去：' + ((e && e.message) || e)));
    }

    xhr.onprogress = (e) => {
      if (!e || !e.loaded) return;
      if (e.loaded !== lastSeen) {
        lastSeen = e.loaded;
        lastMoveAt = Date.now();
      }
      onBytes && onBytes(e.loaded);
    };
    xhr.onload = () => {
      if (settled) return;
      const buf = xhr.response;
      if (!buf || !buf.byteLength) return fail(`模型下载失败（HTTP ${xhr.status}）`);
      const partial = xhr.status === 206;
      let total = 0;
      if (partial) {
        const cr = xhr.getResponseHeader('Content-Range') || '';
        const m = /\/(\d+)\s*$/.exec(cr);
        if (m) total = Number(m[1]) || 0;
      }
      cleanup();
      resolve({ buf, partial, total });
    };
    xhr.onerror = () => fail('下载中断（网络错误）');

    timer = setInterval(() => {
      if (settled) return;
      if (Date.now() - lastMoveAt > DOWNLOAD_STALL_MS) {
        fail(`下载卡住了（${Math.round(DOWNLOAD_STALL_MS / 1000)} 秒没有进度）`);
      }
    }, 2000);

    try {
      xhr.send();
    } catch (e) {
      fail('模型下载启动失败：' + ((e && e.message) || e));
    }
  });
}

/* ---------------- 分片下载（mainline：绕过 25MiB 单文件上限） ---------------- */

async function readPartsManifest() {
  try {
    const r = await fetch(PARTS_MANIFEST, { cache: 'no-cache' });
    if (!r.ok) return null;
    const m = await r.json();
    return m && Number(m.parts) > 0 && Number(m.size) > 0 ? m : null;
  } catch {
    return null;   // 没有清单 = 走整包下载
  }
}

/* ---------------- 分片下载：多段并发 + 断点续传 ----------------

   为什么不是「一个分片一个请求」：github.io 在国内被限速得很厉害，
   单连接实测只有 20–40KB/s，三个 16MB 分片并发也才 ~114KB/s，50MB 要下七分钟。
   但限速是**按连接**的，所以把每个分片再切成 4MB 的段、多段并发，
   带宽能叠起来（实测 12 个连接约 500KB/s，首次载入压到一分半左右）。

   另一个要点：每个分片下完立刻写进 Cache Storage。手机上 50MB 下到一半切走、
   熄屏、断网都很常见，有了分片级存档就只补没下完的那一片，不用整个重来。
*/
const PARTS_CACHE = 'kotoba-asr-parts-v1';
const SEG_BYTES = 4 * 1024 * 1024;
const SEG_CONCURRENCY = 3;   // 全局并发请求数上限（见下方说明，别再往上调）

async function openPartsCache() {
  try { return await caches.open(PARTS_CACHE); } catch { return null; }
}

async function readCachedPart(cache, url, want) {
  if (!cache) return null;
  try {
    const r = await cache.match(url);
    if (!r) return null;
    const buf = await r.arrayBuffer();
    return buf && buf.byteLength === want ? buf : null;
  } catch {
    return null;
  }
}

async function saveCachedPart(cache, url, buf) {
  if (!cache) return;
  try {
    await cache.put(url, new Response(buf, { headers: { 'Content-Type': 'application/octet-stream' } }));
  } catch {}
}

/** 单段 Range 请求（默认 4MB），带「卡住」看门狗 */
function fetchSeg(url, start, end, onBytes) {
  return new Promise((resolve, reject) => {
    let xhr;
    try { xhr = new XMLHttpRequest(); } catch { return reject(new Error('这个浏览器不支持 XMLHttpRequest')); }
    let settled = false;
    let lastSeen = 0;
    let lastMoveAt = Date.now();
    let timer = null;
    const fail = (msg, code) => {
      if (settled) return;
      settled = true;
      if (timer) clearInterval(timer);
      try { xhr.abort(); } catch {}
      const err = new Error(msg);
      if (code) err.code = code;
      reject(err);
    };
    try {
      xhr.open('GET', url, true);
      xhr.responseType = 'arraybuffer';
      xhr.setRequestHeader('Range', `bytes=${start}-${end}`);
    } catch (e) {
      return reject(new Error('分片请求发不出去：' + ((e && e.message) || e)));
    }
    xhr.onprogress = (e) => {
      if (!e || !e.loaded) return;
      if (e.loaded !== lastSeen) { lastSeen = e.loaded; lastMoveAt = Date.now(); }
      onBytes && onBytes(e.loaded);
    };
    xhr.onload = () => {
      if (settled) return;
      const buf = xhr.response;
      if (!buf || !buf.byteLength) return fail(`分片下载失败（HTTP ${xhr.status}）`);
      settled = true;
      if (timer) clearInterval(timer);
      // 只有 206 才是真给了这一区间；200 = 服务器忽略 Range，把整包塞回来了
      resolve({ buf, partial: xhr.status === 206 });
    };
    xhr.onerror = () => fail('分片下载中断（网络错误）');
    timer = setInterval(() => {
      if (settled) return;
      if (Date.now() - lastMoveAt > DOWNLOAD_STALL_MS) {
        fail(`分片下载卡住了（${Math.round(DOWNLOAD_STALL_MS / 1000)} 秒没有进度）`);
      }
    }, 2000);
    try { xhr.send(); } catch (e) { fail('分片下载启动失败：' + ((e && e.message) || e)); }
  });
}

/** 整片下载（服务器不支持 Range 时的退路） */
function fetchWhole(url, onBytes) {
  return new Promise((resolve, reject) => {
    let xhr;
    try { xhr = new XMLHttpRequest(); } catch { return reject(new Error('这个浏览器不支持 XMLHttpRequest')); }
    let settled = false;
    let lastSeen = 0;
    let lastMoveAt = Date.now();
    let timer = null;
    const fail = (msg) => {
      if (settled) return;
      settled = true;
      if (timer) clearInterval(timer);
      try { xhr.abort(); } catch {}
      reject(new Error(msg));
    };
    try { xhr.open('GET', url, true); xhr.responseType = 'arraybuffer'; }
    catch (e) { return reject(new Error('分片请求发不出去：' + ((e && e.message) || e))); }
    xhr.onprogress = (e) => {
      if (!e || !e.loaded) return;
      if (e.loaded !== lastSeen) { lastSeen = e.loaded; lastMoveAt = Date.now(); }
      onBytes && onBytes(e.loaded);
    };
    xhr.onload = () => {
      if (settled) return;
      const buf = xhr.response;
      if (!buf || !buf.byteLength) return fail(`分片下载失败（HTTP ${xhr.status}）`);
      settled = true;
      if (timer) clearInterval(timer);
      resolve(buf);
    };
    xhr.onerror = () => fail('分片下载中断（网络错误）');
    timer = setInterval(() => {
      if (settled) return;
      if (Date.now() - lastMoveAt > DOWNLOAD_STALL_MS) fail('分片下载卡住了');
    }, 2000);
    try { xhr.send(); } catch (e) { fail('分片下载启动失败'); }
  });
}

/** 把一组任务按并发上限跑完 */
async function runPool(tasks, limit) {
  let cursor = 0;
  const worker = async () => {
    while (cursor < tasks.length) {
      const i = cursor++;
      await tasks[i]();
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, tasks.length) }, () => worker()));
}

/**
 * 并行拉全部分片再拼起来。
 * 每片先查分片存档，命中就不走网络；没命中就把它切成 4MB 段并发拉，下完立刻存档。
 */
async function downloadParts(m, onProgress) {
  const n = Number(m.parts);
  const total = Number(m.size);
  const partBytes = Number(m.partBytes) || Math.ceil(total / n);
  const sizeOf = (i) => Math.min(partBytes, total - i * partBytes);

  const loaded = new Array(n).fill(0);
  const want = Array.from({ length: n }, (_, i) => sizeOf(i));
  const bufs = new Array(n).fill(null);
  const partSegs = new Array(n).fill(null);
  const emit = () => {
    localState.loaded = loaded.reduce((a, b) => a + b, 0);
    localState.total = total;
    onProgress && onProgress({ phase: 'loading', loaded: localState.loaded, total });
  };

  const cache = await openPartsCache();

  // 先扫一遍存档，命中的直接算已下载（进度条不会从 0 开始骗人）
  const urls = Array.from({ length: n }, (_, i) => new URL(`../asr/model.part${i + 1}`, import.meta.url).href);
  await Promise.all(
    urls.map(async (u, i) => {
      const hit = await readCachedPart(cache, u, want[i]);
      if (hit) { bufs[i] = hit; loaded[i] = hit.byteLength; }
    })
  );
  emit();

  const concat = () => {
    const all = new Uint8Array(total);
    let p = 0;
    for (const b of bufs) { all.set(new Uint8Array(b), p); p += b.byteLength; }
    if (p !== total) throw new Error(`分片拼接失败（${p} / ${total} 字节）`);
    localState.loaded = total;
    localState.total = total;
    onProgress && onProgress({ phase: 'loading', loaded: total, total });
    return all.buffer;
  };

  /* 有没有 Range 支持，先探一次：拿第一个「还没存档」的分片只请求 1KB。
     WorkBuddy 托管那条会忽略 Range（照样回 200 + 整个 16MB），
     不先探的话每个 4MB 段都要白下 16MB。 */
  const firstMissing = Array.from({ length: n }, (_, i) => i).find((i) => !bufs[i]);
  let ranged = true;
  if (firstMissing !== undefined) {
    try {
      const probe = await fetchSeg(urls[firstMissing], 0, 1023, null);
      ranged = probe.partial;
      if (!ranged && probe.buf.byteLength === want[firstMissing]) {
        // 整包正好是这一片，收下不浪费
        bufs[firstMissing] = probe.buf;
        loaded[firstMissing] = probe.buf.byteLength;
        emit();
        await saveCachedPart(cache, urls[firstMissing], probe.buf);
      }
    } catch {
      ranged = true;   // 探测失败就按支持 Range 走，后面每段还有 3 次重试
    }
  }

  if (!ranged) {
    // 服务器不认 Range：整片下载，仍然 3 路并发，下完一片存一片
    const todo = Array.from({ length: n }, (_, i) => i).filter((i) => !bufs[i]);
    await runPool(
      todo.map((i) => async () => {
        const buf = await fetchWhole(urls[i], (got) => { loaded[i] = got; emit(); });
        bufs[i] = buf;
        await saveCachedPart(cache, urls[i], buf);
      }),
      SEG_CONCURRENCY
    );
    return concat();
  }

  const tasks = [];
  for (let i = 0; i < n; i++) {
    if (bufs[i]) continue;
    const url = urls[i];
    const size = want[i];
    const segCount = Math.max(1, Math.ceil(size / SEG_BYTES));
    const segBufs = new Array(segCount).fill(null);
    const segLoaded = new Array(segCount).fill(0);
    partSegs[i] = { segBufs, segLoaded, size, url };

    for (let s = 0; s < segCount; s++) {
      const start = s * SEG_BYTES;
      const end = Math.min(start + SEG_BYTES, size) - 1;
      tasks.push(async () => {
        let lastErr = null;
        for (let attempt = 0; attempt < 3; attempt++) {
          try {
            const r = await fetchSeg(url, start, end, (got) => {
              segLoaded[s] = got;
              loaded[i] = segLoaded.reduce((a, b) => a + b, 0);
              emit();
            });
            if (!r.partial) {
              const e = new Error('服务器不支持 Range');
              e.code = 'NO_RANGE';
              throw e;
            }
            segBufs[s] = r.buf;
            segLoaded[s] = r.buf.byteLength;
            loaded[i] = segLoaded.reduce((a, b) => a + b, 0);
            emit();
            return;
          } catch (e) {
            lastErr = e;
            if (e && e.code === 'NO_RANGE') throw e;
            segLoaded[s] = 0;
            loaded[i] = segLoaded.reduce((a, b) => a + b, 0);
            emit();
            if (attempt < 2) await new Promise((r) => setTimeout(r, 700 * (attempt + 1)));
          }
        }
        throw lastErr || new Error('分片下载失败');
      });
    }
  }

  try {
    /* 全局 3 路并发。别贪多：浏览器对一个域名只开一条 HTTP/2 连接，
       8 个流挤在一条被限速的管道上，每个流都慢到像卡死（实测会触发看门狗）。
       3 路是把 curl 实测的带宽叠满又不互相饿死的值。 */
    await runPool(tasks, SEG_CONCURRENCY);
  } catch (e) {
    if (e && e.code === 'NO_RANGE') {
      // 中途才发现不支持 Range：退回整片并发下载
      const todo = Array.from({ length: n }, (_, i) => i).filter((i) => !bufs[i]);
      await runPool(
        todo.map((i) => async () => {
          const buf = await fetchWhole(urls[i], (got) => { loaded[i] = got; emit(); });
          bufs[i] = buf;
          await saveCachedPart(cache, urls[i], buf);
        }),
        SEG_CONCURRENCY
      );
      return concat();
    }
    throw e;
  }

  // 段都到齐了，拼成整片并立刻存档（存档粒度 = 分片，失败重来时只需补没下完的片）
  for (let i = 0; i < n; i++) {
    if (bufs[i]) continue;
    const { segBufs, size, url } = partSegs[i];
    const out = new Uint8Array(size);
    let p = 0;
    for (const b of segBufs) { out.set(new Uint8Array(b), p); p += b.byteLength; }
    if (p !== size) throw new Error(`分片 ${i + 1} 拼接不完整（${p}/${size}）`);
    bufs[i] = out.buffer;
    await saveCachedPart(cache, url, out.buffer);
  }

  return concat();
}

async function downloadRanged(onProgress) {
  localState.loaded = 0;
  localState.total = 0;

  const parts = [];
  let offset = 0;
  let total = 0;

  for (let guard = 0; guard < 200; guard++) {
    const startAt = offset;
    const end = total ? Math.min(startAt + CHUNK_BYTES - 1, total - 1) : startAt + CHUNK_BYTES - 1;
    const want = end - startAt + 1;
    let res = null;
    let lastErr = null;
    for (let attempt = 0; attempt < CHUNK_TRIES && !res; attempt++) {
      try {
        res = await sendRange(startAt, end, (inChunk) => {
          localState.loaded = startAt + inChunk;
          onProgress &&
            onProgress({ phase: 'loading', loaded: localState.loaded, total: total || localState.total });
        });
      } catch (e) {
        lastErr = e;
        if (attempt < CHUNK_TRIES - 1) await new Promise((r) => setTimeout(r, 800 * (attempt + 1)));
      }
    }
    if (!res) throw lastErr || new Error('模型下载失败');

    // 服务器忽略了 Range，整包给回来了：直接用它
    if (!res.partial) {
      localState.loaded = res.buf.byteLength;
      localState.total = res.buf.byteLength;
      onProgress &&
        onProgress({ phase: 'loading', loaded: localState.loaded, total: localState.total });
      return res.buf;
    }

    if (!total && res.total) {
      total = res.total;
      localState.total = total;
    }
    parts.push(res.buf);
    offset += res.buf.byteLength;
    localState.loaded = offset;
    onProgress &&
      onProgress({ phase: 'loading', loaded: offset, total: total || localState.total || offset });

    if (total && offset >= total) break;
    // 拿不到总长时：这一块没吃满就说明到头了
    if (!total && res.buf.byteLength < want) break;
  }

  const out = new Uint8Array(offset);
  let o = 0;
  for (const p of parts) {
    out.set(new Uint8Array(p), o);
    o += p.byteLength;
  }
  return out.buffer;
}

/** 超时包装：worker 挂掉时 createModel 的 Promise 会永远不落定 */
function withTimeout(promise, ms, msg) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(msg)), ms);
    promise.then(
      (v) => {
        clearTimeout(t);
        resolve(v);
      },
      (e) => {
        clearTimeout(t);
        reject(e instanceof Error ? e : new Error(msg));
      }
    );
  });
}

/** 有分片清单就并行拉分片，否则整包（带 Range）下载 */
async function downloadArchive(onProgress) {
  localState.loaded = 0;
  localState.total = 0;
  const m = await readPartsManifest();
  if (m) return downloadParts(m, onProgress);
  return downloadRanged(onProgress);
}

/**
 * 取模型包：先本机存档，没有才走网络，下完存一份。
 * 命中的时候一个字节流量都不用跑，只剩解压时间。
 */
async function loadArchive(onProgress) {
  const cache = await openModelCache();

  if (cache) {
    try {
      const hit = await cache.match(MODEL_URL);
      if (hit) {
        const blob = await hit.blob();
        if (blob && blob.size > 1024 * 1024) {
          localState.cached = true;
          localState.loaded = blob.size;
          localState.total = blob.size;
          onProgress &&
            onProgress({ phase: 'loading', loaded: localState.loaded, total: localState.total, cached: true });
          return blob;
        }
        // 存档坏了（只有几百字节），删掉重下
        try { await cache.delete(MODEL_URL); } catch {}
      }
    } catch {}
  }

  const buf = await downloadArchive(onProgress);
  localState.fromNetwork = true;

  // 存一份，下次直接读。存不下也不要紧，本次照样能用。
  if (cache) {
    try {
      await cache.put(
        MODEL_URL,
        new Response(buf, {
          headers: { 'content-type': 'application/gzip', 'content-length': String(buf.byteLength) }
        })
      );
      localState.cached = true;
    } catch {}
  }
  return new Blob([buf], { type: 'application/gzip' });
}

/**
 * 准备好模型（已就绪则立即返回）。
 * 首次从网络下载约 48MB；之后从 Cache Storage 读，不再耗流量。
 * @param {(p:{phase:string,loaded?:number,total?:number,ms?:number,cached?:boolean,unpacking?:boolean})=>void} onProgress
 */
export function ensureReady(onProgress) {
  if (model) return Promise.resolve(model);
  if (modelPromise) return modelPromise;

  const t0 = Date.now();
  modelPromise = (async () => {
    if (!isLocalAsrSupported()) {
      const AC = window.AudioContext || window.webkitAudioContext;
      throw new Error(
        !AC
          ? '这个浏览器没有 AudioContext，离线识别跑不起来'
          : !(AC.prototype && AC.prototype.createScriptProcessor)
            ? '这个浏览器没有 ScriptProcessor，抓不到麦克风数据（换 Chrome 或 Edge 打开即可）'
            : '这个浏览器缺 WebAssembly / Worker，跑不了离线识别'
      );
    }
    localState.phase = 'loading';
    localState.startedAt = Date.now();
    localState.error = null;
    localState.cached = false;
    localState.fromNetwork = false;
    onProgress && onProgress({ phase: 'loading', loaded: 0, total: 0 });

    // 尽量让浏览器别把这份存档清掉（48MB，清了就得重下）
    try {
      if (navigator.storage && navigator.storage.persist) await navigator.storage.persist();
    } catch {}

    const blob = await loadArchive(onProgress);

    onProgress &&
      onProgress({
        phase: 'loading',
        loaded: localState.loaded,
        total: localState.total,
        unpacking: true,
        cached: localState.cached
      });

    const Vosk = await loadVoskScript();
    /* 把 blob 地址递给 worker。以前误以为「blob 地址每次都变会打不中 vosk 的缓存」——
       vosk-browser 根本没有缓存（源码里搜不到 indexedDB / caches），
       真正的缓存由上面的 Cache Storage 负责，这里只负责把字节交过去。 */
    const url = URL.createObjectURL(blob);
    try {
      model = await withTimeout(
        Vosk.createModel(url),
        CREATE_TIMEOUT_MS,
        '模型解压超时（这个设备的性能或内存可能不够）'
      );
    } catch (e) {
      throw new Error(
        (e && e.message) || '离线模型解压失败（内存不足，或这个内核不支持 WASM 版 Kaldi）'
      );
    } finally {
      // createModel resolve 之后 worker 已经读完，晚一点再释放
      setTimeout(() => {
        try { URL.revokeObjectURL(url); } catch {}
      }, 8000);
    }

    localState.loadMs = Date.now() - t0;
    localState.phase = 'ready';
    onProgress && onProgress({ phase: 'ready', ms: localState.loadMs, cached: localState.cached });
    return model;
  })();

  modelPromise.catch((err) => {
    localState.phase = 'failed';
    localState.error = (err && err.message) || String(err);
    modelPromise = null;
  });

  return modelPromise;
}

/** 预热：页面空闲时偷偷把模型准备好（不阻塞交互） */
export function warmUp() {
  if (model || modelPromise) return;
  ensureReady().catch(() => {});
}

/* 调试用：拿到已加载的模型（没加载就返回 null） */
export function peekModel() {
  return model;
}

/* ---------------- 词表约束 ---------------- */

/* 把「这一刻用户可能会说的话」编成 Vosk 的词表，做约束解码。
 * 同一段音频、同一台机器的实测对比：
 *   无约束  3340ms → 駅 は どこ です か
 *   带词表   507ms → えき は どこ です か      ← 快 6 倍，而且不会跑到别的词上
 * 因为跟读知道目标句、单词跟读知道那个词、脚本对话知道那几个选项，
 * 这些场合都应该带词表；只有完全自由说话（没有候选）时才不带。
 *
 * 约束解码的另一个好处是输出偏假名（词表里给的是假名读音），
 * 正好和 scoring.js 的「假名轨」对齐，不会被汉字写法差异扣分。 */

/* 只切「格助词」和常见助动词。
   别把 も/な/か/ね/よ 当分隔符：这样「もう」「なりました」会被切成
   「も＋う」「な＋り＋ました」，词库里反而查不到。 */
const AUX = ['ください', 'ましょう', 'ません', 'ました', 'まして', 'です', 'ます', 'でし', 'した', 'して', 'たい', 'ない', 'から', 'まで', 'けど', 'ので'];
const PARTICLES = new Set('はがをにでとのへ'.split(''));

function toHiragana(s) {
  return String(s || '').replace(/[\u30a1-\u30f6]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0x60));
}

function stripPunct(s) {
  return String(s || '').replace(/[\s、。．，,!?！？・「」『』（）()…~〜ー－\-—]/g, '');
}

/** 粗切词：内容词成块，助词/助动词单独成 token（Vosk 词表是按词喂的） */
function tokenize(src) {
  const s = stripPunct(src);
  const out = [];
  let buf = '';
  const flush = () => {
    if (buf) out.push(buf);
    buf = '';
  };
  for (let i = 0; i < s.length; ) {
    let hit = null;
    for (const a of AUX) {
      if (s.startsWith(a, i)) {
        hit = a;
        break;
      }
    }
    if (hit) {
      flush();
      out.push(hit);
      i += hit.length;
      continue;
    }
    const c = s[i];
    if (PARTICLES.has(c)) {
      flush();
      out.push(c);
      i++;
      continue;
    }
    buf += c;
    i++;
  }
  flush();
  return out;
}

/**
 * 由候选句构造 Vosk 词表。
 * @param {string[]} texts 候选文本（汉字写法、假名写法都传进来，模型词库里总有一种能命中）
 * @returns {string|null} JSON 数组字符串；候选太少时返回 null（无约束）
 */
export function buildGrammar(texts = []) {
  const set = new Set();
  for (const raw of texts) {
    const t = String(raw || '').trim();
    if (!t) continue;
    /* 汉字写法和假名写法各切一遍：词库里有「トイレ」没有「といれ」这种情况很常见 */
    /* 先按标点断句再切词：跨逗号合并会造出「ません道」这种不存在的词 */
    for (const clause of t.split(/[、。．，,!?！？\s]+/)) {
      if (!clause) continue;
      for (const variant of [stripPunct(clause), toHiragana(stripPunct(clause))]) {
      const parts = tokenize(variant).filter((w) => w && w.length <= 12);
      for (const w of parts) set.add(w);
      /* 再补「相邻两个 token 合并」的形式：词库里究竟收的是「なりました」
         还是「なり＋ました」无从知道，两种都给。合并只在同一句内做，
         跨句合并会造出「かえき」这种不存在的词，只会添乱。 */
      for (let i = 0; i + 1 < parts.length; i++) {
        const merged = parts[i] + parts[i + 1];
        if (merged.length <= 12) set.add(merged);
      }
      }
    }
  }
  const words = [...set];
  if (words.length < 2) return null;
  return JSON.stringify(words);
}

/**
 * 识别结果和「预期文本」的贴合度（0~1）。
 * 两条轨道取高：假名轨（读音）和文字轨（汉字也算）。
 * 为什么要文字轨：词表里给了「教育学」，模型的输出就可能直接是汉字
 * 「教育学」——只按假名比会把完全正确的识别算成 0 分贴合度。
 * 为什么要假名轨：同一句话可能一边出汉字、一边出假名，读音才是真正的判据。
 * 用来判断「这次是不是真听对了」，所以两边取最大值最稳。
 */
export function kanaCoverage(spoken, expectList = []) {
  const aK = kanaSeq(spoken);
  const aT = charSeq(spoken);
  if (!aK && !aT) return 0;
  let best = 0;
  for (const e of expectList) {
    const bK = kanaSeq(e);
    const bT = charSeq(e);
    if (aK && bK) {
      const hit = lcsLen(aK, bK);
      /* 分母取两者的较长者：只读到半句、或者词表把句子听成残缺的一串，
         都不能算「贴合」。只用 expect 长度当分母会给残缺结果虚高的分。 */
      best = Math.max(best, hit / Math.max(1, Math.max(aK.length, bK.length)));
    }
    if (aT && bT) {
      const hit = lcsLen(aT, bT);
      best = Math.max(best, hit / Math.max(1, Math.max(aT.length, bT.length)));
    }
  }
  return Math.min(1, best);
}

function kanaSeq(s) {
  return toHiragana(stripPunct(s)).replace(/[^ぁ-ゖーa-z0-9]/g, '');
}

/* 文字轨：保留汉字和假名（片假名先转平假名），去掉标点、空白、英文数字 */
function charSeq(s) {
  return toHiragana(stripPunct(s)).replace(/[^\u3041-\u3096\u4e00-\u9fff々ー]/g, '');
}

function lcsLen(a, b) {
  const n = a.length;
  const m = b.length;
  if (!n || !m) return 0;
  let prev = new Uint16Array(m + 1);
  let cur = new Uint16Array(m + 1);
  for (let i = 1; i <= n; i++) {
    const ca = a[i - 1];
    for (let j = 1; j <= m; j++) {
      cur[j] = ca === b[j - 1] ? prev[j - 1] + 1 : Math.max(prev[j], cur[j - 1]);
    }
    const t = prev;
    prev = cur;
    cur = t;
    cur.fill(0);
  }
  return prev[m];
}

/* ---------------- 识别 ---------------- */

/**
 * 识别前的音频整形。手机远场录音有三个问题会让小模型直接吐空：
 *   1. 音量偏小（用户在手臂距离说话，AGC 又被浏览器关掉了）——Kaldi 训练数据是归一化的，
 *      输入峰值只有 0.02 时识别率断崖式下跌；
 *   2. 首尾各带 1~2 秒静音（VAD 要等 2.2 秒静音才收工，尾巴一定很长）；
 *   3. 有直流偏置（部分安卓机麦克风路径带 offset）。
 * 这里依次去直流、裁首尾静音、把峰值拉到 0.9。放大倍数封顶 20 倍，避免把底噪一起轰起来。
 * 返回的 info 会写进 localState.lastAttempt，手机上出问题时能看出来是哪一步没做对。
 */
export function conditionPcm(pcm, sampleRate = 16000) {
  const n = pcm.length;
  const info = { inSec: +(n / sampleRate).toFixed(2), peak: 0, rms: 0, gain: 1, trimmedSec: 0, outSec: 0 };
  if (!n) return { pcm, rate: sampleRate, info };

  let peak = 0;
  let sum = 0;
  let dc = 0;
  for (let i = 0; i < n; i++) {
    const v = pcm[i];
    sum += v * v;
    dc += v;
    const a = v < 0 ? -v : v;
    if (a > peak) peak = a;
  }
  info.peak = Math.round(peak * 1000) / 1000;
  info.rms = Math.round(Math.sqrt(sum / n) * 10000) / 10000;
  dc /= n;

  let src = pcm;
  if (Math.abs(dc) > 0.005) {
    src = new Float32Array(n);
    for (let i = 0; i < n; i++) src[i] = pcm[i] - dc;
  }

  /* 端点：20ms 一窗判断有声。
     绝对门限必须放得很低（0.0015）：说话轻的人整段峰值可能只有 0.03，
     用 0.006 这种固定门限会把句中较轻的后半句当成静音裁掉，
     表现就是「只识别出前半句」。主要判据用相对峰值 4%。 */
  const win = Math.max(1, Math.round(sampleRate * 0.02));
  const thr = Math.max(0.0015, peak * 0.04);
  let first = -1;
  let last = -1;
  for (let s = 0; s + win <= n; s += win) {
    let e = 0;
    for (let i = s; i < s + win; i++) e += src[i] * src[i];
    if (Math.sqrt(e / win) > thr) {
      if (first < 0) first = s;
      last = s + win;
    }
  }

  let a = 0;
  let b = n;
  if (first >= 0 && last > first) {
    const head = Math.round(sampleRate * 0.15); // 前留 150ms，别切掉起音
    const tail = Math.round(sampleRate * 0.3);  // 后留 300ms，留住句尾
    const a2 = Math.max(0, first - head);
    const b2 = Math.min(n, last + tail);
    if (b2 - a2 >= sampleRate * 0.25) {
      a = a2;
      b = b2;
      info.trimmedSec = +((n - (b - a)) / sampleRate).toFixed(2);
    }
  }

  const out = new Float32Array(b - a);
  let outPeak = 0;
  for (let i = a; i < b; i++) {
    const v = src[i];
    out[i - a] = v;
    const av = v < 0 ? -v : v;
    if (av > outPeak) outPeak = av;
  }
  if (outPeak > 0.0005 && outPeak < 0.9) {
    const g = Math.min(25, 0.9 / outPeak);
    for (let i = 0; i < out.length; i++) out[i] *= g;
    info.gain = Math.round(g * 100) / 100;
  }
  info.outSec = +(out.length / sampleRate).toFixed(2);
  return { pcm: out, rate: sampleRate, info };
}

/**
 * 识别一段 16kHz 单声道 PCM。
 * @param {Float32Array} pcm
 * @param {number} sampleRate
 * @param {{grammar?: string, timeoutMs?: number}} opts grammar 是 JSON 数组字符串，限定词表能显著提高小模型准确率
 * @returns {Promise<string>}
 */
export async function recognizeFloat32(pcm, sampleRate = ASR_RATE, { grammar, timeoutMs = 20000 } = {}) {
  const m = await ensureReady();
  if (!pcm || !pcm.length) return '';

  /* 传进来的音频一律先归一到 16k：识别器按 16k 建，音频也必须是 16k，
     否则 worker 会重建识别器并把已经解过的东西全丢掉（见文件顶部说明）。 */
  const rate = Math.round(sampleRate) || ASR_RATE;
  const src = resampleTo16k(pcm, rate);

  /* 两头各垫一点静音：Kaldi 的端点要靠「静音」才会把最后一个词收进 final。
     单词这种零点几秒的短音频，尾巴直接切断时经常一个 result 都等不到，
     表现就是「明明读了两遍，却说没识别出来」。垫 0.1s + 0.35s 是纯增益。
     注意必须垫在 conditionPcm **之后**——它的端点检测会把静音裁掉。 */
  const shaped = conditionPcm(src, ASR_RATE);
  const padded = padEdges(shaped.pcm, 0.1, 0.35);

  /* 冷启动竞态：worker 里创建识别器是异步的，刚发完 create 就把音频塞过去，
     音频会先到、识别器还没进 map，worker 直接「Not ready」丢掉整段音频，
     表现是识别结果为空且不报错。第一次用必然踩到。
     所以这里重试几次，间隔逐次拉长（第一次编译解码图最慢）。

     第三次换成**原始音频**再试：整形对绝大多数录音是加分，但万一某段录音被裁坏了
     （比如整句都很轻，端点判断把它裁成一小截），原始音频还有机会救回来。 */
  const tries = [
    { data: padded, rate: ASR_RATE, wait: 0, tag: 'shaped' },
    { data: padded, rate: ASR_RATE, wait: 250, tag: 'shaped-retry' },
    { data: src, rate: ASR_RATE, wait: 700, tag: 'raw' }
  ];
  /* 带词表时解码是强约束的，同一段音频重跑结果基本一样，
     所以只需「整形音频 → 原始音频」两次；少一次重试就少一半等待时间。 */
  const plan = grammar ? [tries[0], tries[2]] : tries;
  for (const t of plan) {
    if (t.wait) await new Promise((r) => setTimeout(r, t.wait));
    const text = await recognizeOnce(m, t.data, t.rate, grammar, timeoutMs, { prep: shaped.info, tag: t.tag });
    if (text) return text;
  }
  return '';
}

/**
 * 流式识别：录音的同时就把音频喂进去，说完只需等最后一个 final。
 * 整段解码要等录音结束才开始算（5.7 秒的句子约 5.5 秒），流式把这个时间
 * 和说话时间重叠掉，说完基本就出结果。
 *
 * 坑：worker 会 transfer 掉传进去的 buffer，所以每次都要传副本，
 * 否则上层留着的录音会变成全 0，后面兜底的整段识别就废了。
 */
export async function beginStream({ grammar = null, sampleRate = ASR_RATE } = {}) {
  const m = await ensureReady();
  /* 识别器固定按 16k 建：音频侧由下面的 feed 统一重采样到 16k。
     以前这里用调用方传进来的采样率（可能是 48k），一旦中途换了上下文，
     worker 会悄悄重建识别器，前半段音频直接丢 —— 就是「只听到句末两个词」。 */
  const sr = ASR_RATE;
  let rec = null;
  let grammarOk = !!grammar;
  try {
    rec = grammar ? new m.KaldiRecognizer(sr, grammar) : new m.KaldiRecognizer(sr);
  } catch (e) {
    grammar = null;
    grammarOk = false;
    localState.lastError = '词表建不起来，退化成自由解码：' + ((e && e.message) || e);
    rec = new m.KaldiRecognizer(sr);
  }
  const parts = [];
  let fed = 0;
  let closed = false;
  let onFinal = null;
  let rsRate = ASR_RATE;
  let rs = null;   // 输入采样率变化时换一个重采样器（输出永远是 16k）

  const flushFinal = () => {
    const f = onFinal;
    onFinal = null;
    if (f) f();
  };
  rec.on('result', (msg) => {
    const t = msg && msg.result && msg.result.text;
    if (t && t !== '[unk]') parts.push(t);
    if (closed) flushFinal();
  });
  rec.on('error', (msg) => {
    localState.lastError = (msg && msg.error) || 'stream error';
    flushFinal();
  });

  return {
    get fedFrames() {
      return fed;
    },
    /** 词表是不是真的用上了（false = 建不起来，退成自由解码） */
    grammarOk,
    /* 上层传进来的每帧音频可能是任意采样率（16k / 44.1k / 48k，中途还可能从 16k
       变成硬件采样率）。这里就地归一成 16k 再喂，识别器不用重建，音频也不会串味。 */
    feed(frame, rate) {
      if (closed || !frame || !frame.length) return;
      fed++;
      const r = Math.round(rate) || ASR_RATE;
      let data = frame;
      if (r !== ASR_RATE) {
        if (!rs || rsRate !== r) { rsRate = r; rs = createResampler(r, ASR_RATE); }
        data = rs.push(frame);
        if (!data.length) return;
      }
      try {
        rec.acceptWaveformFloat(new Float32Array(data), ASR_RATE);
      } catch {}
    },
    finish(timeoutMs = 5000) {
      return new Promise((resolve) => {
        if (closed) return resolve(tidyTranscript(parts.join(' ')));
        closed = true;
        let settled = false;
        const timer = setTimeout(done, timeoutMs);
        function done() {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          try {
            rec.remove();
          } catch {}
          resolve(tidyTranscript(parts.join(' ')));
        }
        onFinal = done;
        try {
          rec.retrieveFinalResult();
        } catch {
          done();
        }
      });
    },
    abort() {
      closed = true;
      try {
        rec.abort();
      } catch {}
      try {
        rec.remove();
      } catch {}
    }
  };
}

function recognizeOnce(m, pcm, sampleRate, grammar, timeoutMs, extra = {}) {
  const dbg = { t: Date.now(), results: 0, errors: 0, threw: null, ms: 0, len: pcm.length, sr: sampleRate };
  if (extra.prep) dbg.prep = extra.prep;
  if (extra.tag) dbg.tag = extra.tag;
  localState.lastAttempt = dbg;
  let rec = null;
  try {
    rec = grammar ? new m.KaldiRecognizer(sampleRate, grammar) : new m.KaldiRecognizer(sampleRate);
  } catch {
    rec = new m.KaldiRecognizer(sampleRate);
  }

  const parts = [];
  return new Promise((resolve) => {
    let done = false;
    let finalizing = false;
    const finish = () => {
      if (done) return;
      done = true;
      dbg.ms = Date.now() - dbg.t;
      dbg.text = parts.join('');
      try {
        rec.remove();
      } catch {}
      resolve(parts.join(''));
    };

    const timer = setTimeout(finish, timeoutMs);

    // 一段话里可能有多个断句，Kaldi 每断一次发一次 result；
    // retrieveFinalResult 之后收到的才算最后一段，收到就收工。
    rec.on('result', (msg) => {
      const t = msg && msg.result && msg.result.text;
      dbg.results++;
      dbg.last = t;
      if (t && t !== '[unk]') parts.push(t);
      if (finalizing) {
        clearTimeout(timer);
        finish();
      }
    });
    rec.on('error', (msg) => {
      dbg.errors++;
      dbg.err = (msg && msg.error) || 'recognizer error';
      localState.lastError = dbg.err;
      clearTimeout(timer);
      finish();
    });

    try {
      /* 一次性整段喂，**不要**改成分块循环。
         试过按 4096 采样分块喂，结果长句只识别出前半句：
         vosk-browser 内部会把送进去的 Float32Array 底层 buffer transfer 给 worker，
         第一次 transfer 之后整个 ArrayBuffer 被 detach，后面几块全是 0。 */
      rec.acceptWaveformFloat(pcm, sampleRate);
      finalizing = true;
      rec.retrieveFinalResult();
      setTimeout(() => {
        clearTimeout(timer);
        finish();
      }, 12000);
    } catch (e) {
      dbg.threw = String((e && e.message) || e);
      clearTimeout(timer);
      finish();
    }
  });
}

/** Vosk 输出是空格分隔的片假名，去掉空格和 [unk] 之后跟假名轨对齐 */
export function tidyTranscript(text) {
  return String(text || '')
    .replace(/\[unk\]/g, '')
    .replace(/\s+/g, '')
    .trim();
}
