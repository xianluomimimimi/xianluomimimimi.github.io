/* 课本：单课页（跟读 / 单词 / 要点） */

import { getLesson, lessonTargets, lessonScript, vocabCount } from '../../data/textbook.js';
import { tts, startReading } from '../speech.js';
import { ensureReady as ensureLocalAsr, isLocalAsrSupported, localState, buildGrammar, kanaCoverage, MODEL_MB } from '../asr-local.js';
import { scoreReading } from '../scoring.js';
import { getSettings } from '../store.js';
import { esc, toast, scoreColor } from '../ui.js';
import { mountReader, ICON_MIC, ICON_SPEAK } from './reader.js';

/* 单词朗读：文件播不出来、设备又没日语语音时给个明话，别静默失败 */
let warnedNoAudio = false;

/**
 * 这一课所有单词（汉字写法 + 假名写法）。
 *
 * 单词跟读的词表**不能只放目标词**：只给一个候选时，解码器没有别的选择，
 * 任何一段有点人声的录音都会被「凑」成那个词，分数永远接近满分 ——
 * 这正是「不是最高分就是十几分」里「最高分」那一半的来源。
 * 把整课单词都放进去，模型才有得选：读歪了会听成同课里音近的词，
 * 或者干脆一个都不像，这样分数才有区分度。
 */
function lessonVocabTexts(lesson) {
  const out = [];
  for (const g of lesson.vocab || []) {
    for (const it of g.items || []) {
      if (it.jp) out.push(it.jp);
      if (it.kana) out.push(it.kana);
    }
  }
  return out;
}

function speakWord(text, rate) {
  tts.speak(text, { rate }).then((ok) => {
    if (ok === false && !warnedNoAudio) {
      warnedNoAudio = true;
      toast('这个示范音频播不出来，这台设备也没装日语语音');
    }
  });
}

export function renderLesson(root, id) {
  const lesson = getLesson(id);
  if (!lesson) {
    root.innerHTML = `<div class="empty"><div class="ico">📘</div><p>找不到这一课</p><a class="btn-ghost" href="#/textbook">回到课本</a></div>`;
    return;
  }
  const settings = getSettings();
  const targets = lessonTargets(lesson);
  const words = vocabCount(lesson);

  root.innerHTML = `
    <a class="backlink" href="#/textbook">← 全部课文</a>
    <div class="scene-head">
      <div class="card-emoji" style="background:#7aa7d94d">
        <span style="font-family:var(--font-jp);font-size:17px;font-weight:700">第${lesson.no}</span>
      </div>
      <div>
        <h1>${esc(lesson.title)}</h1>
        <div class="zh">第 ${lesson.no} 课 · ${esc(lesson.titleZh)} · ${esc(lesson.level)}</div>
        <div class="scene-goal">${esc(lesson.goal[0])}</div>
      </div>
    </div>
    <div class="tabs" id="lessonTabs">
      <button data-tab="read" class="on">课文跟读</button>
      <button data-tab="vocab">单词 ${words}</button>
      <button data-tab="grammar">语法要点</button>
    </div>
    <div id="panel-read"></div>
    <div id="panel-vocab" hidden></div>
    <div id="panel-grammar" hidden></div>
  `;

  const tabs = root.querySelector('#lessonTabs');
  const pRead = root.querySelector('#panel-read');
  const pVocab = root.querySelector('#panel-vocab');
  const pGram = root.querySelector('#panel-grammar');

  tabs.addEventListener('click', (e) => {
    const b = e.target.closest('button[data-tab]');
    if (!b || b.classList.contains('on')) return;
    // 切 tab 前把单词跟读里正在录的那次收掉，别让麦克风在后台开着
    if (typeof pVocab.__cleanup === 'function') pVocab.__cleanup();
    tabs.querySelectorAll('button').forEach((x) => x.classList.toggle('on', x === b));
    pRead.hidden = b.dataset.tab !== 'read';
    pVocab.hidden = b.dataset.tab !== 'vocab';
    pGram.hidden = b.dataset.tab !== 'grammar';
    tts.stop();
  });

  mountReader(
    pRead,
    {
      targets,
      script: lessonScript(lesson),
      allReadable: true,
      kanaDefault: true,
      meta: { id: `lesson:${lesson.id}`, title: `第${lesson.no}課 ${lesson.title} · ${lesson.titleZh}` }
    },
    settings
  );

  mountVocab(pVocab, lesson, settings);
  mountGrammar(pGram, lesson);
}

/* ==================== 单词 ==================== */

/* 一条单词的练习面板以前是固定在列表最下面的一个 #wordBox —— 点第 5 行的麦克风，
 * 反馈跑到两屏之外的底部去了，手机上看起来就是「点了没反应」。改成插在点的那一行下面。 */
function mountVocab(panel, lesson, settings) {
  let hideZh = false;
  let cur = null; // { box, row, session, cancelled }

  const groupsHTML = lesson.vocab
    .map(
      (g, gi) => `
      <div class="vocab-group" data-g="${gi}">
        <div class="vocab-head">${esc(g.group)}<span>${g.items.length} 词</span></div>
        <div class="vocab-rows">
          ${g.items
            .map(
              (w, wi) => `
            <div class="vocab-row" data-k="${gi}-${wi}">
              <div class="v-main">
                <div class="v-jp">${esc(w.jp)}${w.tone ? `<i class="v-tone">${esc(w.tone)}</i>` : ''}</div>
                <div class="v-kana">${esc(w.kana)}</div>
              </div>
              <div class="v-pos">${esc(w.pos || '')}</div>
              <div class="v-zh">${esc(w.zh)}</div>
              <div class="v-ops">
                <button class="round-btn small" data-act="play" title="播放">${ICON_SPEAK(13)}</button>
                <button class="round-btn small" data-act="read" title="跟读这个词">${ICON_MIC(13)}</button>
              </div>
            </div>`
            )
            .join('')}
        </div>
      </div>`
    )
    .join('');

  panel.innerHTML = `
    <div class="banner info" style="display:flex;align-items:center;gap:12px;flex-wrap:wrap">
      <span>💡</span>
      <div style="flex:1;min-width:200px">点词听发音；点麦克风单独读这一个词，系统会比对读得对不对。数字是课本标的声调。</div>
      <button class="btn-ghost" id="maskBtn">遮住中文</button>
    </div>
    <div class="panel">
      <div class="section-head" style="margin:0 0 12px">
        <h2>本课单词</h2><span>共 ${vocabCount(lesson)} 个</span>
      </div>
      ${groupsHTML}
    </div>`;

  panel.querySelector('#maskBtn').addEventListener('click', (e) => {
    hideZh = !hideZh;
    panel.querySelectorAll('.v-zh').forEach((el) => {
      el.classList.toggle('masked', hideZh);
    });
    e.target.textContent = hideZh ? '显示中文' : '遮住中文';
  });

  function closePrac() {
    if (cur) {
      if (cur.session) {
        try { cur.session.cancel(); } catch {}
      }
      cur.cancelled = true;
      try { cur.box.remove(); } catch {}
      cur.row.classList.remove('practicing');
      cur = null;
    }
  }

  function openPrac(row) {
    closePrac();
    const box = document.createElement('div');
    box.className = 'word-prac';
    row.after(box);
    row.classList.add('practicing');
    cur = { box, row, session: null, cancelled: false };
    // 行在屏幕下缘时把面板带进视野，否则又变成「点了没反应」
    try { box.scrollIntoView({ block: 'nearest', behavior: 'smooth' }); } catch {}
    // 面板里所有按钮走事件委托：内容会反复重画，逐次绑定容易漏
    box.addEventListener('click', (e) => {
      const b = e.target.closest('button[data-wp]');
      if (!b || !cur || b.disabled) return;
      const w = lesson.vocab[row.dataset.k.split('-')[0]].items[row.dataset.k.split('-')[1]];
      if (b.dataset.wp === 'cancel') {
        // 取消 = 立刻收麦克风、扔掉这次录音，并把面板收掉（面板留着会一直停在「正在听」）
        closePrac();
      } else if (b.dataset.wp === 'retry') {
        recordWord(w, row);
      } else if (b.dataset.wp === 'play') {
        speakWord(w.jp, getSettings().ttsRate);
      }
    });
    return box;
  }

  panel.addEventListener('click', (e) => {
    const b = e.target.closest('button[data-act]');
    if (!b) return;
    const row = b.closest('.vocab-row');
    if (!row) return;
    const [gi, wi] = row.dataset.k.split('-').map(Number);
    const w = lesson.vocab[gi].items[wi];
    if (b.dataset.act === 'play') {
      speakWord(w.jp, getSettings().ttsRate);
    } else {
      recordWord(w, row);
    }
  });

  // 切到别的 tab 时把正在录的单词收掉，别让麦克风在后台一直开着
  panel.__cleanup = closePrac;

  async function recordWord(w, row) {
    if (cur && cur.row === row && cur.session) {
      // 同一个词正在录：再点一下就是停止
      cur.session.stop();
      return;
    }
    const box = openPrac(row);
    const my = cur;
    const paint = (html) => {
      if (my.cancelled || !box.isConnected) return;
      box.innerHTML = html;
    };
    const settings2 = getSettings();
    const local = settings2.asrMode !== 'browser' && isLocalAsrSupported();

    /* ---- 1. 模型还没就绪：先把它下好，过程要看得见、能取消 ---- */
    if (local && localState.phase !== 'ready') {
      const paintProgress = () => {
        const mb = (localState.loaded / 1048576).toFixed(1);
        const all = localState.total ? (localState.total / 1048576).toFixed(1) : String(MODEL_MB);
        const pct = localState.total ? Math.floor((localState.loaded / localState.total) * 100) : null;
        const doneDl = localState.total && localState.loaded >= localState.total;
        const note =
          localState.phase === 'failed'
            ? ''
            : doneDl
              ? '模型已下好，正在解压载入（几秒）…'
              : localState.cached && !localState.fromNetwork
                ? '离线模型已存在本机，正在载入（不耗流量）…'
                : '正在下载离线语音模型（只需一次，以后不再下载）';
        paint(`<div class="wp-head">${note}</div>
          <div class="wp-bar"><i style="width:${pct == null ? 6 : Math.max(3, pct)}%"></i></div>
          <div class="wp-note">${mb} / ${all}MB${pct == null ? '' : ` · ${pct}%`}
            <button class="btn-ghost wp-mini" data-wp="cancel">取消</button></div>`);
      };
      paintProgress();
      const timer = setInterval(paintProgress, 700);
      try {
        await ensureLocalAsr(paintProgress);
      } catch (err) {
        clearInterval(timer);
        paint(`<div class="mark-box">
          <div class="label">离线模型没加载起来</div>
          <div class="tip">${esc((err && err.message) || localState.error || '未知原因')}</div>
          <div class="tip">可以再试一次；如果一直不行，去「设置 → 语音识别引擎」里看看这台设备缺哪项能力。</div>
          <div class="replay"><button class="btn-ghost" data-wp="retry">再试一次</button>
            <button class="btn-ghost" data-wp="cancel">关掉</button></div>
        </div>`);
        return;
      }
      clearInterval(timer);
      if (my.cancelled || !box.isConnected) return;
    }

    /* ---- 2. 开始听 ---- */
    paint(`<div class="wp-head">正在听…请读「<b style="font-family:var(--font-jp)">${esc(w.jp)}</b>」</div>
      <div class="live-text"><span class="ph" id="wpLive">读完会自动停</span></div>
      <div class="wp-note"><button class="btn-ghost wp-mini" data-wp="cancel">取消</button></div>`);

    const s = startReading({
      local,
      grammar: local ? buildGrammar(lessonVocabTexts(lesson)) : null,
      expect: [w.jp, w.kana],
      maxMs: 6000,
      silenceMs: 1000,
      onInterim: (t) => {
        const el = box.querySelector('#wpLive');
        if (el) el.innerHTML = `<span style="font-family:var(--font-jp)">${esc(t)}</span>`;
      },
      onState: (st) => {
        const el = box.querySelector('#wpLive');
        if (!el) return;
        if (st === 'recognizing') el.textContent = '识别中…（本地计算，几秒）';
        if (st === 'no-input') el.innerHTML = '<span class="ph" style="color:var(--red)">没听到声音</span>';
      }
    });
    if (cur) cur.session = s;

    const res = await s.result;
    if (cur && cur.session === s) cur.session = null;
    if (my.cancelled || !box.isConnected) return;

    if (res.reason === 'cancelled') {
      if (cur) closePrac();
      return;
    }

    /* 识别结果和这个词差得太远（假名贴合度 < 0.4）：当成「没听准」，不打分。
       单词只有两三个音，小模型偶尔会听成完全不相干的词，那时给 0 分并写
       「读错：教育学 读成了 じゃあ行こか骨格」，只会让人以为自己读错了。 */
    if (res.transcript && typeof res.coverage === 'number' && res.coverage < 0.4) {
      res.unclearText = res.transcript;
      /* 听到的如果是**同课里另一个词**，那不是「没听清」，是真的说了别的词
         （或者把这个词读成了那个词）。这两种情况的提示语不该一样。 */
      const alt = lessonVocabTexts(lesson).find(
        (t) => t !== w.jp && t !== w.kana && kanaCoverage(res.transcript, [t]) >= 0.9
      );
      res.altWord = alt || null;
      res.transcript = '';
      res.asrOk = false;
    }

    if (!res.asrOk || !res.transcript) {
      paint(`<div class="mark-box">
        <div class="label">这个词没识别出来</div>
        <div class="tip">${
          res.altWord
            ? `这次听到的是「<b style="font-family:var(--font-jp)">${esc(res.altWord)}</b>」，和「${esc(
                w.jp
              )}」是两个词。是不是读串了，或者这个词的某个音被吞掉了？再读一次试试。`
            : res.unclearText
            ? `这次听到的是「<b style="font-family:var(--font-jp)">${esc(res.unclearText)}</b>」，和「${esc(
                w.jp
              )}」差得太远，多半是没听清，不是读错。再读一次试试。`
            : res.noInput
              ? '麦克风没收到声音，靠近一点再说；手机请用 Chrome / Edge 打开。'
              : res.reason === 'mic-denied'
                ? '没拿到麦克风权限，请在地址栏左边的锁里允许麦克风。'
                : '单个词比整句更难识别，可以连着读两遍，或者回到「课文跟读」练整句。'
        }</div>
        <div class="replay"><button class="btn-ghost" data-wp="retry">再读一次</button>
          <button class="btn-ghost" data-wp="play">听示范</button></div>
      </div>`);
      return;
    }

    const r = scoreReading({ targetText: w.jp, targetKana: w.kana, spokenText: res.transcript });
    paint(`<div class="mark-box">
      <div class="label">你读的是「${esc(res.transcript)}」</div>
      <div style="display:flex;align-items:center;gap:14px;margin-top:8px;flex-wrap:wrap">
        <b style="font-size:26px;color:${scoreColor(r.total)}">${r.total}</b>
        <span style="font-size:12.5px;color:var(--ink-3)">准确度 ${r.acc == null ? '—' : r.acc} · 完整度 ${r.comp}</span>
      </div>
      ${
        (r.runs || []).length
          ? `<div class="runs" style="margin-top:6px">${r.runs
              .slice(0, 3)
              .map(
                (x) =>
                  `<div class="run"><span class="tag ${x.status === 'missing' ? 'miss' : ''}">${
                    x.status === 'missing' ? '漏读' : '读错'
                  }</span><span>「${esc(x.target)}」</span>${
                    x.heard ? `<span class="arrow">读成了</span><span class="heard">「${esc(x.heard)}」</span>` : ''
                  }</div>`
              )
              .join('')}</div>`
          : ''
      }
      <div class="replay">
        <button class="btn-ghost" data-wp="play">听一遍</button>
        <button class="btn-ghost" data-wp="retry">再读一次</button>
        <button class="btn-ghost" data-wp="cancel">收起</button>
      </div>
    </div>`);
  }
}

/* ==================== 语法要点 ==================== */

function mountGrammar(panel, lesson) {
  panel.innerHTML = `
    <div class="panel">
      <div class="section-head" style="margin:0 0 10px"><h2>学习目标</h2></div>
      <ul class="goal-list">
        ${lesson.goal.map((g) => `<li>${esc(g)}</li>`).join('')}
      </ul>
    </div>
    <div class="panel">
      <div class="section-head" style="margin:0 0 10px">
        <h2>语法要点</h2><span>课本第 ${lesson.no} 课的句型顺序</span>
      </div>
      <div class="grammar-list">
        ${lesson.grammar
          .map(
            (g, i) => `<div class="grammar-item">
              <span class="g-no">${i + 1}</span>
              <div>
                <div class="g-p">${esc(g.p)}</div>
                <div class="g-zh">${esc(g.zh)}</div>
              </div>
            </div>`
          )
          .join('')}
      </div>
      <div class="acc-note" style="margin-top:12px">例句在课本上；这里只列句型，练的时候回到「课文跟读」，句子里就能碰到它们。</div>
    </div>`;
}
