import { getScene, readTargets } from '../../data/scenes.js';
import { LocalEngine, apiReply } from '../ai.js';
import { tts, isAsrSupported, startReading } from '../speech.js';
import { ensureReady as ensureLocalAsr, localState, isLocalAsrSupported, buildGrammar, MODEL_MB } from '../asr-local.js';
import { getSettings, addRecord, updateRecord } from '../store.js';
import { esc, toast } from '../ui.js';
import { mountReader } from './reader.js';

const ICON_MIC = (size = 18) =>
  `<svg viewBox="0 0 24 24" width="${size}" height="${size}" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="2" width="6" height="11" rx="3"/><path d="M5 11a7 7 0 0 0 14 0"/><path d="M12 18v3"/></svg>`;
const ICON_X = (size = 16) =>
  `<svg viewBox="0 0 24 24" width="${size}" height="${size}" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18"/></svg>`;
const ICON_SPEAK = (size = 16) =>
  `<svg viewBox="0 0 24 24" width="${size}" height="${size}" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M11 5 6 9H3v6h3l5 4V5z"/><path d="M15.5 8.5a5 5 0 0 1 0 7"/><path d="M18.5 5.5a9 9 0 0 1 0 13"/></svg>`;

export function renderScene(root, id, initialTab) {
  const scene = getScene(id);
  if (!scene) {
    root.innerHTML = `<div class="empty"><div class="ico">🤔</div><p>找不到这个场景</p><a class="btn-ghost" href="#/">回到首页</a></div>`;
    return;
  }
  const settings = getSettings();

  root.innerHTML = `
    <a class="backlink" href="#/">← 全部场景</a>
    <div class="scene-head">
      <div class="card-emoji" style="background:${scene.color}4d">${scene.emoji}</div>
      <div>
        <h1>${esc(scene.title)}</h1>
        <div class="zh">${esc(scene.titleZh)} · ${esc(scene.level)} · ${esc(scene.tag)}</div>
        <div class="scene-goal">${esc(scene.goal)}</div>
      </div>
    </div>
    <div class="tabs" id="sceneTabs">
      <button data-tab="chat" class="on">对话练习</button>
      <button data-tab="read">跟读练习</button>
    </div>
    <div id="panel-chat"></div>
    <div id="panel-read" hidden></div>
  `;

  const tabs = root.querySelector('#sceneTabs');
  const pChat = root.querySelector('#panel-chat');
  const pRead = root.querySelector('#panel-read');

  tabs.addEventListener('click', (e) => {
    const b = e.target.closest('button[data-tab]');
    if (!b || b.classList.contains('on')) return;
    tabs.querySelectorAll('button').forEach((x) => x.classList.toggle('on', x === b));
    const isChat = b.dataset.tab === 'chat';
    pChat.hidden = !isChat;
    pRead.hidden = isChat;
    tts.stop();
  });

  mountChat(pChat, scene, settings);
  mountRead(pRead, scene, settings);

  if (initialTab === 'read') {
    tabs.querySelectorAll('button').forEach((x) => x.classList.toggle('on', x.dataset.tab === 'read'));
    pChat.hidden = true;
    pRead.hidden = false;
  }
}

/* ==================== 对话练习 ==================== */

function mountChat(panel, scene, settings) {
  const useApi = settings.aiMode === 'api' && !!settings.apiKey;
  const engine = new LocalEngine(scene);
  const steps = scene.dialogue.steps;
  let userCount = 0;
  let busy = false;
  let savedId = null;
  let finished = false;
  const userLines = [];
  let apiHistory = [];

  panel.innerHTML = `
    <div class="panel">
      <div class="chat-wrap">
        <div class="chat-scroll" id="chatScroll"></div>
        <div class="composer">
          <div class="suggest" id="suggest"></div>
          <div class="input-row">
            <textarea id="chatInput" rows="1" placeholder="用日语说点什么…（也可以点上面的提示）"></textarea>
            <button class="icon-btn" id="chatMic" title="语音输入">${ICON_MIC()}</button>
            <button class="btn-primary" id="sendBtn">发送</button>
          </div>
          <div style="display:flex;justify-content:space-between;align-items:center;margin-top:9px;gap:10px;flex-wrap:wrap">
            <button class="btn-ghost" id="endBtn">结束练习</button>
            <span style="font-size:11.5px;color:var(--ink-3)">
              ${useApi ? 'AI 模式 · 可以自由说' : '脚本模式 · 说完会在提示里给出更自然的说法'}
            </span>
          </div>
        </div>
      </div>
    </div>`;

  const scroll = panel.querySelector('#chatScroll');
  const input = panel.querySelector('#chatInput');
  const suggest = panel.querySelector('#suggest');
  const sendBtn = panel.querySelector('#sendBtn');
  const micBtn = panel.querySelector('#chatMic');

  const toBottom = () => {
    scroll.scrollTop = scroll.scrollHeight;
  };

  function makeBubble(side, { jp, kana, zh, hint }) {
    const wrap = document.createElement('div');
    wrap.className = `msg ${side === 'me' ? 'me' : 'them'}`;
    const avatar =
      side === 'me'
        ? '<span style="font-family:var(--font-jp);font-size:15px">あ</span>'
        : `<span style="font-family:var(--font-jp);font-size:15px">${esc(scene.dialogue.avatar || scene.dialogue.name.slice(0, 1))}</span>`;
    wrap.innerHTML = `
      <div class="avatar">${avatar}</div>
      <div>
        <div class="bubble">
          <div class="jp">${esc(jp)}</div>
          ${kana ? `<div class="kana" ${settings.showKana ? '' : 'hidden'}>${esc(kana)}</div>` : ''}
          ${zh ? `<div class="zh" ${settings.showZh ? '' : 'hidden'}>${esc(zh)}</div>` : ''}
          ${hint ? `<div class="hint">${esc(hint)}</div>` : ''}
          ${
            side === 'me'
              ? ''
              : `<div class="bubble-tools">
                   <button class="mini" data-a="play">🔊 听</button>
                   ${kana ? '<button class="mini" data-a="kana">かな</button>' : ''}
                   ${zh ? '<button class="mini" data-a="zh">中文</button>' : ''}
                 </div>`
          }
        </div>
      </div>`;
    wrap.querySelectorAll('button[data-a]').forEach((b) => {
      b.addEventListener('click', () => {
        const act = b.dataset.a;
        if (act === 'play') tts.speak(jp, { rate: settings.ttsRate });
        if (act === 'kana') {
          const el = wrap.querySelector('.kana');
          if (el) el.hidden = !el.hidden;
        }
        if (act === 'zh') {
          const el = wrap.querySelector('.zh');
          if (el) el.hidden = !el.hidden;
        }
      });
    });
    scroll.appendChild(wrap);
    toBottom();
    return wrap;
  }

  function showTyping() {
    const el = document.createElement('div');
    el.className = 'msg them';
    el.innerHTML = `<div class="avatar"><span style="font-family:var(--font-jp);font-size:15px">${esc(scene.dialogue.avatar || '')}</span></div><div class="bubble"><span class="typing"><i></i><i></i><i></i></span></div>`;
    scroll.appendChild(el);
    toBottom();
    return el;
  }

  function aiSay(line, { speak = settings.autoSpeak } = {}) {
    const typing = showTyping();
    return new Promise((resolve) => {
      setTimeout(() => {
        typing.remove();
        makeBubble('them', line);
        if (speak && line.jp) tts.speak(line.jp, { rate: settings.ttsRate });
        resolve();
      }, 420);
    });
  }

  function renderSuggest() {
    const i = useApi ? Math.min(userCount, steps.length - 1) : Math.min(engine.step, steps.length - 1);
    const opts = steps[i]?.options || [];
    suggest.innerHTML = opts
      .map((o) => `<button data-s="${esc(o.jp)}" data-z="${esc(o.zh)}">${esc(o.jp)}<small>${esc(o.zh)}</small></button>`)
      .join('');
    suggest.querySelectorAll('button').forEach((b) => {
      b.addEventListener('click', () => {
        input.value = b.dataset.s;
        input.focus();
      });
    });
    if (finished) suggest.innerHTML = '';
  }

  function finishCard() {
    finished = true;
    renderSuggest();
    const el = document.createElement('div');
    el.className = 'banner info';
    el.style.marginTop = '10px';
    el.innerHTML = `🎉 这轮对话完成了，共说了 <b>${userCount}</b> 句。<br>记录已自动存到「我的记录」，也可以切到「跟读练习」把这几句读准。`;
    scroll.appendChild(el);
    toBottom();
    saveRecord();
  }

  /* 每说一句就落盘：中途切走、关页面也不会丢 */
  function saveRecord() {
    if (userCount === 0) return;
    const patch = {
      type: 'chat',
      sceneId: scene.id,
      sceneTitle: `${scene.title} · ${scene.titleZh}`,
      turns: userCount,
      engine: useApi ? 'api' : 'local',
      lines: userLines.slice(0, 40),
      scores: null
    };
    if (savedId) updateRecord(savedId, patch);
    else savedId = addRecord(patch).id;
  }

  async function send() {
    const text = input.value.trim();
    if (!text || busy) return;
    if (finished) {
      toast('这轮对话已经结束了，可以切到「跟读练习」继续练');
      return;
    }
    busy = true;
    sendBtn.disabled = true;
    input.value = '';
    userLines.push(text);
    makeBubble('me', { jp: text });
    userCount++;

    if (useApi) {
      apiHistory.push({ role: 'user', content: text });
      const typing = showTyping();
      try {
        const r = await apiReply({ scene, history: apiHistory, settings });
        typing.remove();
        apiHistory.push({ role: 'assistant', content: r.jp });
        makeBubble('them', { jp: r.jp, zh: r.zh, hint: r.tip });
        if (settings.autoSpeak) tts.speak(r.jp, { rate: settings.ttsRate });
        renderSuggest();
      } catch (err) {
        typing.remove();
        makeBubble('them', { jp: '（连接出错）', zh: err.message || '请求失败，请检查设置。' });
        toast(err.message || '请求失败');
      }
    } else {
      const r = engine.next(text);
      await aiSay(r.ai);
      if (r.note) {
        const last = scroll.querySelector('.msg:last-child .bubble');
        if (last) {
          const h = document.createElement('div');
          h.className = 'hint';
          h.textContent = r.note;
          last.appendChild(h);
        }
      }
      userCount; // 保持与 api 模式一致
      if (r.done) {
        finishCard();
      } else {
        renderSuggest();
      }
    }

    saveRecord();
    busy = false;
    sendBtn.disabled = false;
    input.focus();
  }

  /* ---- 语音输入 ---- */
  /* 这里过去直接调 startReading 而没传 local，走的是浏览器的 Web Speech：
     安卓 Chrome / Edge 把音频发到 Google 服务器算，国内这条路不通，
     表现就是「说了话，输入框一动不动」。现在按设置里的引擎走，默认用离线模型。 */
  const PH = '用日语说点什么…（也可以点上面的提示）';
  function useLocalAsr() {
    const mode = getSettings().asrMode;
    if (mode === 'browser') return false;
    /* 内核跑不了离线（缺 ScriptProcessor / WASM）就别硬走：那样听到「正在听」但永远没结果 */
    return isLocalAsrSupported();
  }

  /* 当前这一步可能被说的句子（三个提示）就是最好的词表：
     约束解码比自由解码快 6 倍，也不会把「トイレ」听成「どう」。 */
  function stepTexts() {
    const i = useApi ? Math.min(userCount, steps.length - 1) : Math.min(engine.step, steps.length - 1);
    const opts = steps[i]?.options || [];
    const texts = [];
    for (const o of opts) {
      texts.push(o.jp);
      if (o.kana) texts.push(o.kana);
    }
    return texts;
  }

  let dictating = false;
  let dictSession = null;
  micBtn.addEventListener('click', async () => {
    // 录音中再点一次麦克风 = 取消这次语音输入
    if (dictating) {
      if (dictSession) dictSession.cancel();
      return;
    }
    const local = useLocalAsr();
    if (!local && !isAsrSupported()) {
      toast('这个浏览器不支持语音输入，可以先打字');
      return;
    }
    dictating = true;
    micBtn.classList.add('rec');
    tts.stop();
    try {
      // 首次用离线识别要先下模型，给个进度，别让人以为按了没反应
      if (local && isLocalAsrSupported() && localState.phase !== 'ready') {
        const tick = () => {
          const mb = (localState.loaded / 1048576).toFixed(1);
          const all = localState.total ? (localState.total / 1048576).toFixed(1) : String(MODEL_MB);
          const pct = localState.total ? ` · ${Math.floor((localState.loaded / localState.total) * 100)}%` : '';
          input.placeholder = localState.cached
            ? '正在载入离线识别模型（本地已存，不耗流量）'
            : `首次要下载离线识别模型 ${mb}/${all}MB${pct}（只需一次，下完不再下载）`;
        };
        tick();
        const timer = setInterval(tick, 800);
        try {
          await ensureLocalAsr();
        } catch (err) {
          toast('离线识别模型没加载起来：' + ((err && err.message) || '未知原因'));
          return;
        } finally {
          clearInterval(timer);
          input.placeholder = PH;
        }
      }

      input.placeholder = '正在听…说完会自动停（点麦克风可取消）';
      micBtn.innerHTML = ICON_X(18);
      micBtn.title = '取消录音';
      dictSession = startReading({
        local,
        /* 对话是自由说话，不拿剧本词表去框它。
           以前这里传了 buildGrammar(stepTexts())，解码器被限死在这几句的词里，
           遇到剧本外的说法就会「跳过听不懂的开头、只把句末几个词对上」，
           于是识别结果总是半截。改成 faithful：先自由解码听全，再用词表兜底。 */
        grammar: local ? buildGrammar(stepTexts()) : null,
        mode: 'faithful',
        expect: stepTexts(),
        maxMs: 12000,
        silenceMs: 1500,
        onState: (st) => {
          if (st === 'recognizing') input.placeholder = '识别中…（本地计算，几秒）';
        }
      });
      const res = await dictSession.result;
      dictSession = null;

      /* 贴合度太低就当没听清：与其把一句完全不相干的话塞进输入框，
         不如让人再说一次（或者直接点上面的提示句）。 */
      const lowCov = typeof res.coverage === 'number' && res.coverage < 0.35;
      if (res.transcript && !lowCov) {
        input.value = res.transcript;
        input.focus();
      } else if (lowCov) {
        toast('没听清，再说一次，或者点上面的提示句');
      } else if (res.noInput) {
        toast('麦克风没收到声音，换个浏览器或去设置里自检');
      } else if (res.reason === 'local-no-result') {
        toast('听到了，但没听清，再说一次试试');
      } else if (res.reason === 'asr-unavailable') {
        toast('语音识别服务连不上，先打字吧');
      }
    } finally {
      dictating = false;
      dictSession = null;
      micBtn.classList.remove('rec');
      micBtn.innerHTML = ICON_MIC();
      micBtn.title = '语音输入';
      input.placeholder = PH;
    }
  });

  sendBtn.addEventListener('click', send);
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      send();
    }
  });
  input.addEventListener('input', () => {
    input.style.height = 'auto';
    input.style.height = Math.min(120, input.scrollHeight) + 'px';
  });

  panel.querySelector('#endBtn').addEventListener('click', () => {
    if (userCount === 0) {
      toast('还没开口呢，先说一句吧');
      return;
    }
    saveRecord();
    toast('已保存到「我的记录」');
  });

  // 开场
  renderSuggest();
  aiSay(engine.opening());
}

/* ==================== 跟读练习 ==================== */

function mountRead(panel, scene, settings) {
  mountReader(
    panel,
    {
      targets: readTargets(scene),
      script: scene.script,
      phrases: scene.phrases,
      meta: { id: scene.id, title: `${scene.title} · ${scene.titleZh}` }
    },
    settings
  );
}
