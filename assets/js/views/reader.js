/* 通用「逐句跟读」面板
 *
 * 场景页（scenes.js）和课本页（textbook.js）共用这一套：
 *   ctx = {
 *     targets: [{ jp, kana, zh, index, group? }],   // 要跟读的句子（index 指向 script 下标）
 *     script:  [{ jp, kana, zh, who, name, group? }], // 示范文本全文
 *     phrases: [{ jp, zh }]?,                        // 可选：核心表达
 *     meta: { id, title },                           // 写进练习记录
 *     allReadable: false,                            // true = 每一行都能跟读（课文用）
 *     showScript: true
 *   }
 */

import { tts, startReading, diagnoseMic, isAsrSupported, isSecureEnough } from '../speech.js';
import {
  markBrowserAsrBroken,
  ensureReady as ensureLocalAsr,
  localState,
  isLocalAsrSupported,
  isModelCached,
  buildGrammar,
  MODEL_MB
} from '../asr-local.js';
import { scoreReading, scoreAcoustic } from '../scoring.js';
import { getSettings, saveSettings, addRecord } from '../store.js';
import { esc, toast, resultHTML, animateRings } from '../ui.js';

const ICON_MIC = (size = 18) =>
  `<svg viewBox="0 0 24 24" width="${size}" height="${size}" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="2" width="6" height="11" rx="3"/><path d="M5 11a7 7 0 0 0 14 0"/><path d="M12 18v3"/></svg>`;
const ICON_SPEAK = (size = 16) =>
  `<svg viewBox="0 0 24 24" width="${size}" height="${size}" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M11 5 6 9H3v6h3l5 4V5z"/><path d="M15.5 8.5a5 5 0 0 1 0 7"/><path d="M18.5 5.5a9 9 0 0 1 0 13"/></svg>`;

export function mountReader(panel, ctx, settings) {
  const targets = ctx.targets;
  if (!targets.length) {
    panel.innerHTML = '<div class="panel"><p style="color:var(--ink-3);font-size:13.5px">这一段还没有可跟读的句子。</p></div>';
    return;
  }
  const meta = ctx.meta || {};
  const allReadable = !!ctx.allReadable;
  const canRead = (line) => allReadable || line.who === 'you';

  let idx = 0;
  let session = null;
  let gateAbort = false;   // 模型准备阶段按了取消
  let gateTimer = null;    // 准备阶段刷进度的定时器（取消时要停掉，否则会把提示词盖回去）

  panel.innerHTML = `
    <div class="banner" id="asrBanner" hidden>
      <span>⚠️</span>
      <div id="asrBannerText"></div>
    </div>

    <div class="panel">
      <div class="read-target">
        <div class="idx" id="readIdx"></div>
        <div class="jp" id="readJp"></div>
        <div class="kana" id="readKana"></div>
        <div class="zh" id="readZh"></div>
      </div>

      <div class="read-controls">
        <button class="btn-ghost" id="prevBtn">← 上一句</button>
        <button class="big-mic" id="micBtn" title="点击开始录音">${ICON_MIC(26)}</button>
        <button class="btn-ghost" id="nextBtn">下一句 →</button>
      </div>

      <div class="read-controls" style="margin-top:12px;gap:10px">
        <button class="btn-ghost" id="playBtn" style="display:inline-flex;align-items:center;gap:6px">${ICON_SPEAK()} 听示范</button>
        <div class="meter" id="meter">${'<i></i>'.repeat(9)}</div>
        <button class="btn-ghost" id="slowBtn">慢速</button>
      </div>

      <div class="asr-badge" id="asrBadge"></div>
      <div class="rec-bar" id="recBar" hidden>
        <i class="rec-dot"></i>
        <span class="rec-txt">正在录音…读完会自动停</span>
        <button class="btn-ghost" id="cancelRecBtn">取消</button>
      </div>
      <div class="live-text" id="liveText"><span class="ph">点麦克风开始跟读</span></div>
      <div id="resultBox"></div>
    </div>

    ${
      ctx.showScript === false
        ? ''
        : `<div class="panel">
      <div class="section-head" style="margin:0 0 6px">
        <h2>示范文本</h2>
        <span>点扬声器听发音，点麦克风练这一句</span>
      </div>
      <div id="scriptList"></div>
    </div>`
    }

    ${
      ctx.phrases && ctx.phrases.length
        ? `<div class="panel">
      <div class="section-head" style="margin:0 0 10px"><h2>核心表达</h2><span>背下来就能用</span></div>
      <div class="phrases">
        ${ctx.phrases
          .map(
            (p, i) => `<button class="phrase" data-p="${i}" style="text-align:left">
              <div class="jp">${esc(p.jp)}</div>
              <div class="zh">${esc(p.zh)}</div>
            </button>`
          )
          .join('')}
      </div>
    </div>`
        : ''
    }`;

  const $ = (s) => panel.querySelector(s);
  const recBar = $('#recBar');
  const cancelBtn = $('#cancelRecBtn');

  /* 朗读：优先播随站点发布的日语录音。
     万一某句没有录音、设备又没装日语语音包，这里会返回 false ——
     以前就是「点了没反应」，现在明确说一句，别让人以为播放键坏了。 */
  let warnedNoAudio = false;
  function speak(text, opts) {
    tts.speak(text, opts).then((ok) => {
      if (ok === false && !warnedNoAudio) {
        warnedNoAudio = true;
        toast('这句没有示范音频，这台设备也没装日语语音');
      }
    });
  }

  function showAsrBanner(kind) {
    const box = $('#asrBanner');
    const txt = $('#asrBannerText');
    if (!box) return;
    const msg =
      kind === 'insecure'
        ? '<b>麦克风需要安全环境。</b><br>请用 http://localhost:5173 打开，或部署到 https 之后再录音。'
        : kind === 'unsupported'
          ? '<b>这个浏览器不支持语音识别。</b><br>你仍然可以听示范、录音回放；录音会被按<b>节奏</b>评估（流利度 / 完整度），但逐字准确度算不了。'
          : '<b>这个浏览器没给出识别文字。</b><br>手机上的 Chrome / Edge 是把音频发到 Google 服务器做识别的，国内基本连不通。点下面的「改用离线识别」就能在手机本地算，不需要联网。';
    txt.innerHTML = msg;
    box.hidden = false;
  }

  if (!isSecureEnough()) showAsrBanner('insecure');
  else if (!isAsrSupported() && !isLocalAsrSupported()) showAsrBanner('unsupported');

  const readJp = $('#readJp');
  const readKana = $('#readKana');
  const readZh = $('#readZh');
  const readIdx = $('#readIdx');
  const liveText = $('#liveText');
  const resultBox = $('#resultBox');
  const micBtn = $('#micBtn');
  const meter = $('#meter');
  const bars = [...meter.querySelectorAll('i')];

  let kanaOn = ctx.kanaDefault ?? settings.showKana;
  // 课本里的汉字更多，假名默认展开；场景页仍跟随全局设置
  const showKanaList = settings.showKana || !!ctx.kanaDefault;

  /* ---- 识别引擎选择 ---- */
  let localPrefetch = null;
  let badgeTimer = null;

  function useLocalAsr() {
    const mode = getSettings().asrMode;
    if (mode === 'browser') return false;
    /* 选「离线」但内核跑不了离线（缺 ScriptProcessor / WASM）时不能硬走离线：
       那样 startReading 抓不到 PCM，界面会永远停在「正在听」。退回浏览器识别。 */
    return isLocalAsrSupported();
  }

  function prefetchLocal() {
    if (!isLocalAsrSupported() || localState.phase === 'ready') return;
    if (localPrefetch) return;
    localPrefetch = ensureLocalAsr((p) => {
      paintAsrBadge();
      if (p.phase === 'ready') {
        toast(localState.cached && !localState.fromNetwork ? '离线模型已就绪（本地存档，没走流量）' : '离线识别模型准备好了');
      }
    }).catch(() => {
      // 失败后要能重试：不清掉的话下一次点麦克风会直接拿到这个 rejected promise
      localPrefetch = null;
      paintAsrBadge();
    });
  }

  function paintAsrBadge() {
    const el = $('#asrBadge');
    if (!el) return;
    if (badgeTimer) {
      clearInterval(badgeTimer);
      badgeTimer = null;
    }
    el.classList.remove('warn', 'ok');
    if (useLocalAsr()) {
      if (!isLocalAsrSupported()) {
        el.textContent = '离线识别 · 这个浏览器不支持 WebAssembly';
        el.classList.add('warn');
      } else if (localState.phase === 'ready') {
        el.textContent = '识别 · 离线模型（已就绪，不联网）';
        el.classList.add('ok');
      } else if (localState.phase === 'loading') {
        const tick = () => {
          if (!el.isConnected) {
            clearInterval(badgeTimer);
            badgeTimer = null;
            return;
          }
          /* 加载完成/失败时重画一次，否则进度停在「100% 下载中」不动 */
          if (localState.phase !== 'loading') {
            paintAsrBadge();
            return;
          }
          const mb = (localState.loaded / 1048576).toFixed(1);
          const all = localState.total ? (localState.total / 1048576).toFixed(1) : String(MODEL_MB);
          const pct = localState.total ? Math.floor((localState.loaded / localState.total) * 100) : null;
          const s = Math.round((Date.now() - (localState.startedAt || Date.now())) / 1000);
          const verb = localState.cached ? '载入' : '下载';
          const doneDl = localState.total && localState.loaded >= localState.total;
          el.textContent = doneDl
            ? `识别 · 离线模型解压中…（${s}s，首次载入要几秒）`
            : pct === null
              ? `识别 · 离线模型${verb}中 ${mb}MB / 约${all}MB（${s}s）`
              : `识别 · 离线模型${verb}中 ${mb}/${all}MB（${pct}%，${s}s）`;
        };
        tick();
        badgeTimer = setInterval(tick, 1000);
      } else if (localState.phase === 'failed') {
        el.textContent = `离线模型加载失败：${localState.error || '未知原因'}`;
        el.classList.add('warn');
      } else {
        el.textContent = `识别 · 离线模型（首次约 ${MODEL_MB}MB，点麦克风开始下载，只需一次）`;
      }
    } else {
      el.textContent = isAsrSupported()
        ? '识别 · 浏览器服务（连不上会自动切离线）'
        : '识别 · 当前浏览器没有语音识别';
    }
  }

  function paintKana() {
    readKana.textContent = kanaOn ? targets[idx].kana : '点句子看假名';
    readKana.classList.toggle('ph', !kanaOn);
  }

  function paintTarget() {
    const t = targets[idx];
    readIdx.textContent = `${t.group ? t.group + ' · ' : ''}第 ${idx + 1} / ${targets.length} 句`;
    readJp.textContent = t.jp;
    paintKana();
    readZh.textContent = t.zh || '';
    readZh.hidden = !settings.showZh || !t.zh;
    resultBox.innerHTML = '';
    liveText.innerHTML = '<span class="ph">点麦克风开始跟读</span>';
    $('#prevBtn').disabled = idx === 0;
    $('#nextBtn').disabled = idx === targets.length - 1;
  }

  readJp.title = '点一下显示 / 隐藏假名';
  readJp.addEventListener('click', () => {
    kanaOn = !kanaOn;
    paintKana();
  });
  readKana.addEventListener('click', () => {
    kanaOn = !kanaOn;
    paintKana();
  });

  function setMeter(level) {
    bars.forEach((b, i) => {
      const h = Math.max(0, Math.min(1, level * (0.7 + Math.random() * 0.7) * (1 - Math.abs(i - 4) / 8)));
      b.style.setProperty('--h', h.toFixed(2));
    });
  }

  function scriptLineHTML(line, i, prevGroup) {
    const head =
      line.group && line.group !== prevGroup
        ? `<div class="script-group">${esc(line.group)}</div>`
        : '';
    return (
      head +
      `
      <div class="script-line ${line.who === 'you' ? 'you' : ''}">
        <div class="who">${esc(line.name || '')}</div>
        <div class="body">
          <div class="jp">${esc(line.jp)}</div>
          ${showKanaList && line.kana ? `<div class="kana">${esc(line.kana)}</div>` : ''}
          ${settings.showZh && line.zh ? `<div class="zh">${esc(line.zh)}</div>` : ''}
        </div>
        <div class="ops">
          <button class="round-btn small" data-play="${i}" title="播放">${ICON_SPEAK(13)}</button>
          ${canRead(line) ? `<button class="round-btn small" data-read="${i}" title="跟读这一句">${ICON_MIC(13)}</button>` : ''}
        </div>
      </div>`
    );
  }

  const scriptList = $('#scriptList');
  if (scriptList) {
    let prevGroup = null;
    scriptList.innerHTML = ctx.script.map((line, i) => {
      const html = scriptLineHTML(line, i, prevGroup);
      prevGroup = line.group || prevGroup;
      return html;
    }).join('');
    scriptList.addEventListener('click', (e) => {
      const b = e.target.closest('button');
      if (!b) return;
      if (b.dataset.play != null) {
        speak(ctx.script[Number(b.dataset.play)].jp, { rate: settings.ttsRate });
      }
      if (b.dataset.read != null) {
        const targetIndex = targets.findIndex((t) => t.index === Number(b.dataset.read));
        if (targetIndex >= 0) {
          idx = targetIndex;
          paintTarget();
          panel.querySelectorAll('.panel')[0].scrollIntoView({ behavior: 'smooth', block: 'center' });
        }
      }
    });
  }

  if (ctx.phrases && ctx.phrases.length) {
    panel.querySelectorAll('.phrase').forEach((b) => {
      b.addEventListener('click', () => {
        const p = ctx.phrases[Number(b.dataset.p)];
        speak(p.jp, { rate: settings.ttsRate });
      });
    });
  }

  /* ---- 录音 → 识别 → 评分 ---- */
  async function record() {
    if (session) {
      session.stop();
      return;
    }
    tts.stop();
    resultBox.innerHTML = '';

    const local = useLocalAsr();
    if (local) prefetchLocal();

    if (local && isLocalAsrSupported() && localState.phase !== 'ready') {
      /* 模型还没就绪时也要能取消：这几十秒里用户完全有权改主意 */
      recBar.hidden = false;
      const recTxt = recBar.querySelector('.rec-txt');
      if (recTxt) recTxt.textContent = '正在准备离线模型…';
      gateAbort = false;
      micBtn.disabled = true;
      const paintGate = () => {
        if (!liveText.isConnected) return;
        const mb = (localState.loaded / 1048576).toFixed(1);
        const all = localState.total ? (localState.total / 1048576).toFixed(1) : String(MODEL_MB);
        const pct = localState.total ? ` · ${Math.floor((localState.loaded / localState.total) * 100)}%` : '';
        const doneDl = localState.total && localState.loaded >= localState.total;
        liveText.innerHTML = doneDl
          ? '<span class="ph">模型已经下好，正在解压载入（几秒）…<br>马上就开始录音，别切走</span>'
          : localState.cached && !localState.fromNetwork
            ? `<span class="ph">离线模型已存在本机，正在载入 ${mb}/${all}MB${pct}<br>不用重新下载，稍等几秒</span>`
            : `<span class="ph">首次要下载离线模型 ${mb}/${all}MB${pct}<br>只需下载一次，下完会自动开始，别切走页面</span>`;
        if (gateAbort) liveText.innerHTML = '<span class="ph">已取消这次录音</span>';
      };
      paintGate();
      gateTimer = setInterval(paintGate, 800);
      try {
        await ensureLocalAsr();
        clearInterval(gateTimer);
        gateTimer = null;
        micBtn.disabled = false;
        paintAsrBadge();
        if (gateAbort) {
          recBar.hidden = true;
          if (recTxt) recTxt.textContent = '正在录音…读完会自动停';
          liveText.innerHTML = '<span class="ph">已取消这次录音</span>';
          return;
        }
      } catch (err) {
        clearInterval(gateTimer);
        gateTimer = null;
        micBtn.disabled = false;
        recBar.hidden = true;
        if (recTxt) recTxt.textContent = '正在录音…读完会自动停';
        liveText.innerHTML = '<span class="ph" style="color:var(--red)">离线模型没加载起来</span>';
        resultBox.innerHTML = `<div class="mark-box"><div class="label">离线模型加载失败</div><div class="tip">${esc(
          (err && err.message) || localState.error || '未知原因'
        )}</div><div class="tip">再试一次；如果一直不行，去 设置 → 语音识别引擎 里点「下载 / 预热离线模型」，或者先切成「浏览器」识别。</div>
          <div class="replay"><button class="btn-ghost" id="gateRetry">重试</button></div></div>`;
        const gateRetry = resultBox.querySelector('#gateRetry');
        if (gateRetry) gateRetry.onclick = record;
        micBtn.classList.remove('rec');
        meter.classList.remove('live');
        return;
      }
    }

    micBtn.classList.add('rec');
    liveText.innerHTML = '<span class="ph">正在听…请朗读上面这句</span>';
    meter.classList.add('live');
    recBar.hidden = false;
    if (cancelBtn) cancelBtn.disabled = false;

    const s = startReading({
      local,
      /* 把当前这句的「汉字 + 假名」都作为词表交给识别器：约束解码比自由解码快 6 倍，
         而且输出落在这一句的词上，不会把「駅」听成「家」。 */
      /* 词表约束只对短句有利（实测 0.5 秒出结果，是自由解码的 1/6）。
         长句里生词多、词表覆盖不全，约束反而会把句子听残，
         所以超过 20 个字就不带词表，直接自由解码，省掉一次注定失败的尝试。 */
      grammar: local && targets[idx].jp.length <= 20 ? buildGrammar([targets[idx].jp, targets[idx].kana]) : null,
      expect: [targets[idx].jp, targets[idx].kana],
      /* 读完到收工只等 1.7 秒（原 2.2 秒）：朗读时句中停顿很少超过 1.5 秒，
         而每多等 1 秒，用户就多干等 1 秒。 */
      silenceMs: 1700,
      onInterim: (text) => {
        liveText.innerHTML = `<span style="font-family:var(--font-jp)">${esc(text)}</span>`;
      },
      onLevel: setMeter,
      onState: (st) => {
        if (st === 'no-input')
          liveText.innerHTML =
            '<span class="ph" style="color:var(--red)">没检测到任何声音输入…请看下面的提示</span>';
        if (st === 'asr-dead')
          liveText.innerHTML =
            '<span class="ph" style="color:var(--red)">浏览器识别连不上（国内常见），录音还在继续<br>读完会自动结束，按节奏评分</span>';
        if (st === 'recognizing')
          liveText.innerHTML = `<span class="ph">识别中…${
            localState.phase === 'loading' ? `（正在准备离线模型，首次约 ${MODEL_MB}MB，请稍候）` : '（本地计算，几秒）'
          }</span>`;
      }
    });
    session = s;

    const res = await s.result;
    session = null;
    micBtn.classList.remove('rec');
    meter.classList.remove('live');
    recBar.hidden = true;
    bars.forEach((b) => b.style.setProperty('--h', '0'));
    paintAsrBadge();

    // 用户按了取消：什么都不做，连「没听到声音」都不该提示
    if (res.reason === 'cancelled') {
      liveText.innerHTML = '<span class="ph">已取消这次录音</span>';
      return;
    }

    if (res.reason === 'mic-denied') {
      liveText.innerHTML = '<span class="ph">没有拿到麦克风权限</span>';
      toast('请允许使用麦克风后再试');
      return;
    }
    if (res.reason === 'insecure') {
      liveText.innerHTML = '<span class="ph">需要 https 或 localhost</span>';
      return;
    }

    if (res.reason === 'no-media-api' || res.noInput) {
      liveText.innerHTML = '<span class="ph">麦克风没有收到声音</span>';
      const peakText = typeof res.inputPeak === 'number' ? res.inputPeak : '—';
      resultBox.innerHTML = `
        <div class="mark-box">
          <div class="label">麦克风没有收到任何声音</div>
          <div class="tip">授权是成功的，但浏览器一个音量都没读到（峰值 ${peakText}）。按可能性从高到低排查：</div>
          <ol class="tip-list">
            <li><b>先换个浏览器</b>：部分安卓自带浏览器、微信内置浏览器不给网页麦克风，用 Chrome 或 Edge 打开同一地址即可。</li>
            <li><b>系统权限</b>：手机「设置 → 应用 → 浏览器 → 权限 → 麦克风」确认是「允许」。</li>
            <li><b>麦克风被占用</b>：录音时别切到别的 App；戴着蓝牙耳机时声音会走耳机麦，先摘掉试。</li>
          </ol>
          <div class="replay">
            <button class="btn-ghost" id="diagBtn">诊断麦克风</button>
            <button class="btn-ghost" id="retryBtn">再试一次</button>
          </div>
          <pre class="diag-out" id="diagOut" hidden></pre>
        </div>`;
      const retry = resultBox.querySelector('#retryBtn');
      if (retry) retry.onclick = record;
      const diagBtn = resultBox.querySelector('#diagBtn');
      if (diagBtn)
        diagBtn.onclick = async () => {
          const out = resultBox.querySelector('#diagOut');
          diagBtn.disabled = true;
          diagBtn.textContent = '检测中… 说一句话';
          const info = await diagnoseMic({ ms: 2500 });
          out.hidden = false;
          out.textContent = Object.entries(info)
            .map(([k, v]) => `${k.padEnd(13)} ${v === null ? '—' : v}`)
            .join('\n');
          diagBtn.disabled = false;
          diagBtn.textContent = '重新检测';
          toast(info.peak !== null && info.peak >= 0.004 ? '麦克风能收到声音' : '麦克风没有输入');
        };
      return;
    }

    /* 识别文本和这句差得太远（贴合度 < 0.2）：不拿它打分。
       小模型偶尔会把一句日语听成完全不相干的词（以前就出现过
       「教育学」听成「じゃあ行こか骨格」这种），那时给 0 分、还把
       「读成了 XX」摆出来，只会让人以为自己读错了。
       门槛放到 0.2 而不是更高：只读了半句（贴合度 0.3 左右）仍应照常打分，
       那确实读得不完整，得让人看见缺了多少。 */
    if (res.asrOk && res.transcript && typeof res.coverage === 'number' && res.coverage < 0.2) {
      res.unclearText = res.transcript;
      res.transcript = '';
      res.asrOk = false;
      res.reason = 'local-no-result';
    }

    if (!res.asrOk) {
      const wasLocal = res.engine === 'local';
      const serviceDown = [
        'asr-unavailable',
        'asr-unsupported',
        'asr-start-failed',
        'local-failed',
        'not-allowed'
      ].includes(res.reason);
      const heardYou = res.reason === 'asr-no-result' || res.reason === 'local-no-result';
      const peakText = typeof res.inputPeak === 'number' ? res.inputPeak : '—';
      const audioBlock = res.audioUrl
        ? `<div class="replay"><audio controls playsinline preload="metadata" src="${res.audioUrl}"></audio></div>`
        : '';

      if (!wasLocal && (heardYou || serviceDown) && isLocalAsrSupported()) {
        markBrowserAsrBroken();
      }

      if (heardYou || serviceDown) {
        /* 只是「这次没听准」就别挂「浏览器不支持识别」的横幅，那是两回事 */
        if (!res.unclearText) showAsrBanner('unavailable');

        const tNow = targets[idx];
        const ac = res.vad
          ? scoreAcoustic({
              targetText: tNow.jp,
              targetKana: tNow.kana,
              vad: res.vad,
              inputPeak: res.inputPeak
            })
          : null;

        const localFailNote =
          wasLocal && res.reason === 'local-failed'
            ? `<div class="tip">离线模型没跑起来：<b>${esc(res.error || localState.error || '未知原因')}</b></div>`
            : '';

        if (ac) {
          liveText.innerHTML = wasLocal
            ? '<span class="ph">这次离线识别没把握（已按录音节奏评估）</span>'
            : '<span class="ph">听到了，但浏览器没转成文字（已按录音节奏评估）</span>';
          resultBox.innerHTML =
            `<div class="acc-note">${
              res.unclearText
                ? `离线模型这次听到的是「<b style="font-family:var(--font-jp)">${esc(res.unclearText)}</b>」，和这句差得太远，不敢拿它打分`
                : wasLocal
                  ? '这次离线识别没有返回文字'
                  : '这个浏览器没有做日语语音识别' + (serviceDown ? '（连不上识别服务）' : '')
            }，这次按你录音的<b>时长和停顿</b>评估流利度和完整度；逐字准确度算不了。</div>` +
            localFailNote +
            resultHTML(ac) +
            audioBlock +
            `<div class="replay">
               <button class="btn-ghost" id="retryBtn">再试一次</button>
               ${idx < targets.length - 1 ? '<button class="btn-ghost" id="nextInline">下一句 →</button>' : ''}
             </div>`;
          animateRings(resultBox);

          addRecord({
            type: 'read',
            sceneId: meta.id,
            sceneTitle: meta.title,
            target: tNow.jp,
            kana: tNow.kana,
            transcript: null,
            scores: { acc: null, comp: ac.comp, flu: ac.flu, total: ac.total, grade: ac.grade },
            advice: ac.advice,
            marks: [],
            runs: []
          });

          const retry = resultBox.querySelector('#retryBtn');
          if (retry) retry.onclick = record;
          const nextInline = resultBox.querySelector('#nextInline');
          if (nextInline)
            nextInline.onclick = () => {
              idx++;
              paintTarget();
            };
          return;
        }

        liveText.innerHTML = '<span class="ph">听到了，但没转成文字</span>';
        const switchBtn =
          !wasLocal && isLocalAsrSupported()
            ? `<button class="btn-ghost" id="goLocalBtn">改用离线识别（约 ${MODEL_MB}MB，一次下载）</button>`
            : '';
        resultBox.innerHTML = `
          <div class="mark-box">
            <div class="label">${wasLocal ? '离线识别没有给出结果' : '识别服务没给出结果'}</div>
            <div class="tip">我们确实收到了你的声音（峰值 ${peakText}），但${
              wasLocal ? '离线模型' : '这个浏览器'
            }没把日语转成文字，所以算不出分数。</div>
            ${
              wasLocal
                ? localFailNote
                : '<div class="tip">手机上 Chrome / Edge 的语音识别是发到 Google 服务器算的，国内基本连不通；Edge 安卓版甚至没有可用的识别后端。换成别的手机浏览器也还是一样。</div>'
            }
            ${audioBlock}
            <div class="replay">
              <button class="btn-ghost" id="retryBtn">再试一次</button>
              ${switchBtn}
            </div>
          </div>`;
        const retry = resultBox.querySelector('#retryBtn');
        if (retry) retry.onclick = record;
        const goLocal = resultBox.querySelector('#goLocalBtn');
        if (goLocal)
          goLocal.onclick = () => {
            saveSettings({ asrMode: 'local' });
            markBrowserAsrBroken();
            paintAsrBadge();
            prefetchLocal();
            toast('已切到离线识别，首次要下载模型，稍等再录一次');
            liveText.innerHTML = `<span class="ph">离线模型准备中…（约 ${MODEL_MB}MB，下完就一次说完）</span>`;
          };

        return;
      }

      liveText.innerHTML = '<span class="ph">这次没听清，再说一次试试</span>';
      resultBox.innerHTML = `
        <div class="mark-box">
          <div class="label">没听到声音</div>
          <div style="font-size:13px;color:var(--ink-2);line-height:1.7">
            麦克风是通的，但这次没抓到语音（峰值 ${peakText}）。可能是声音太小、离麦克风太远，或者按下后还没开口就停了。
          </div>
          ${audioBlock}
          <div class="replay">
            <button class="btn-ghost" id="retryBtn">再说一次</button>
          </div>
        </div>`;
      const retry = resultBox.querySelector('#retryBtn');
      if (retry) retry.onclick = record;
      return;
    }

    const t = targets[idx];
    liveText.innerHTML = `<span style="font-family:var(--font-jp);color:var(--ink)">${esc(res.transcript)}</span>`;
    const result = scoreReading({
      targetText: t.jp,
      targetKana: t.kana,
      spokenText: res.transcript,
      vad: res.vad
    });

    resultBox.innerHTML =
      resultHTML(result) +
      (res.audioUrl
        ? `<div class="replay"><span style="font-size:12px;color:var(--ink-3)">你的录音</span><audio controls playsinline preload="metadata" src="${res.audioUrl}"></audio></div>`
        : '') +
      `<div class="replay">
         <button class="btn-ghost" id="againBtn">再来一次</button>
         ${idx < targets.length - 1 ? '<button class="btn-ghost" id="nextInline">下一句 →</button>' : ''}
       </div>`;
    animateRings(resultBox);
    const again = resultBox.querySelector('#againBtn');
    if (again) again.onclick = record;
    const nextInline = resultBox.querySelector('#nextInline');
    if (nextInline)
      nextInline.onclick = () => {
        idx++;
        paintTarget();
      };

    addRecord({
      type: 'read',
      sceneId: meta.id,
      sceneTitle: meta.title,
      target: t.jp,
      kana: t.kana,
      transcript: res.transcript,
      scores: { acc: result.acc, comp: result.comp, flu: result.flu, total: result.total, grade: result.grade },
      advice: result.advice,
      marks: result.marks,
      runs: result.runs
    });
  }

  micBtn.addEventListener('click', record);

  if (cancelBtn)
    cancelBtn.onclick = () => {
      if (session) {
        cancelBtn.disabled = true;
        liveText.innerHTML = '<span class="ph">正在取消…</span>';
        session.cancel();
        return;
      }
      // 还在准备离线模型，取消就是「别录了」
      gateAbort = true;
      if (gateTimer) { clearInterval(gateTimer); gateTimer = null; }
      recBar.hidden = true;
      micBtn.disabled = false;
      liveText.innerHTML = '<span class="ph">已取消这次录音</span>';
    };
  $('#playBtn').addEventListener('click', () => speak(targets[idx].jp, { rate: settings.ttsRate }));
  $('#slowBtn').addEventListener('click', () =>
    speak(targets[idx].jp, { rate: Math.max(0.5, settings.ttsRate * 0.7) })
  );
  $('#prevBtn').addEventListener('click', () => {
    if (idx > 0) {
      idx--;
      paintTarget();
    }
  });
  $('#nextBtn').addEventListener('click', () => {
    if (idx < targets.length - 1) {
      idx++;
      paintTarget();
    }
  });

  paintTarget();
  paintAsrBadge();
  /* 只有本机已经有存档时才在后台预热 —— 48MB 的下载不该在进页面时就偷偷跑掉；
     没存档的话等用户点麦克风（那一下也算用户手势），下载过程会显示进度和取消键。 */
  if (useLocalAsr() && isLocalAsrSupported()) {
    isModelCached()
      .then((cached) => {
        if (cached) {
          paintAsrBadge();
          prefetchLocal();
        }
      })
      .catch(() => {});
  }
}

export { ICON_MIC, ICON_SPEAK };
