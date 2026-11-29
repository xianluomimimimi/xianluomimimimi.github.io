import { getSettings, saveSettings, clearRecords } from '../store.js';
import { tts, diagnoseMic } from '../speech.js';
import { ensureReady as ensureLocalAsr, localState, isLocalAsrSupported } from '../asr-local.js';
import { testConnection } from '../ai.js';
import { toast, esc } from '../ui.js';

export function openSettings(onSaved) {
  const host = document.getElementById('settingsModal');
  const s = getSettings();

  host.innerHTML = `
    <div class="overlay" id="ov">
      <div class="dialog" role="dialog" aria-modal="true">
        <h3>设置</h3>
        <div class="sub">改完即时生效，立即保存</div>

        <div class="field">
          <label>示范发音语速 <span id="rateVal" style="color:var(--accent)">${s.ttsRate.toFixed(2)}</span>×</label>
          <input type="range" id="rate" min="0.55" max="1.2" step="0.01" value="${s.ttsRate}" style="width:100%;accent-color:var(--accent)" />
          <div class="hint">${
            tts.source === 'file'
              ? `示范发音用${esc(tts.label)}，不依赖手机语音包。`
              : tts.source === 'system'
                ? `当前音色：${esc(tts.label)}`
                : '⚠️ 既没有内置录音，系统里也没有日语语音包，示范发音会不正常。'
          }</div>
        </div>

        <div class="switch">
          <div><span>对方说话时自动朗读</span><small>关掉的话，手动点每句的 🔊</small></div>
          <button class="toggle ${s.autoSpeak ? 'on' : ''}" id="tAuto"></button>
        </div>
        <div class="switch">
          <div><span>默认显示中文翻译</span><small>熟了就关掉，逼自己看日语</small></div>
          <button class="toggle ${s.showZh ? 'on' : ''}" id="tZh"></button>
        </div>
        <div class="switch">
          <div><span>示范文本显示假名</span><small>初学者建议打开</small></div>
          <button class="toggle ${s.showKana ? 'on' : ''}" id="tKana"></button>
        </div>

        <hr class="hr" />

        <div class="field">
          <label>对话引擎</label>
          <div class="radio-row" id="modeRow">
            <label class="${s.aiMode === 'local' ? 'on' : ''}" data-m="local">内置脚本<span style="display:block;font-size:11px;color:var(--ink-3);font-weight:400">零配置，按场景流程走</span></label>
            <label class="${s.aiMode === 'api' ? 'on' : ''}" data-m="api">接大模型<span style="display:block;font-size:11px;color:var(--ink-3);font-weight:400">自由对话，需填 Key</span></label>
          </div>
          <div class="hint">内置脚本模式下，对方的回答是预设好的，但会针对你的说法给出提示；接上大模型后就是真的自由对话。</div>
        </div>

        <div id="apiBox" ${s.aiMode === 'api' ? '' : 'hidden'}>
          <div class="field">
            <label>接口地址（OpenAI 兼容）</label>
            <input type="text" id="apiBase" value="${esc(s.apiBase)}" placeholder="https://api.deepseek.com/v1" />
            <div class="hint">DeepSeek、Moonshot、智谱、OpenAI 都可以，地址填到 /v1 为止。</div>
          </div>
          <div class="field">
            <label>模型名</label>
            <input type="text" id="apiModel" value="${esc(s.apiModel)}" placeholder="deepseek-chat" />
          </div>
          <div class="field">
            <label>API Key</label>
            <input type="password" id="apiKey" value="${esc(s.apiKey)}" placeholder="sk-..." />
            <div class="hint">Key 只存在你浏览器的 localStorage 里，不会发到任何第三方服务器。</div>
          </div>
          <button class="btn-ghost" id="testBtn">测试连接</button>
          <span id="testMsg" style="font-size:12px;margin-left:10px"></span>
        </div>

        <hr class="hr" />

        <div class="field">
          <label>语音识别引擎</label>
          <div class="radio-row" id="asrRow">
            <label class="${s.asrMode === 'auto' ? 'on' : ''}" data-a="auto">自动<span style="display:block;font-size:11px;color:var(--ink-3);font-weight:400">本地优先</span></label>
            <label class="${s.asrMode === 'browser' ? 'on' : ''}" data-a="browser">浏览器<span style="display:block;font-size:11px;color:var(--ink-3);font-weight:400">快，但常连不上</span></label>
            <label class="${s.asrMode === 'local' ? 'on' : ''}" data-a="local">离线模型<span style="display:block;font-size:11px;color:var(--ink-3);font-weight:400">推荐 · 约 47MB</span></label>
          </div>
          <div class="hint" id="asrHint"></div>
          <div style="display:flex;gap:10px;align-items:center;flex-wrap:wrap;margin-top:10px">
            <button class="btn-ghost" id="asrPrepBtn">下载 / 预热离线模型</button>
            <span id="asrMsg" style="font-size:12px;color:var(--ink-3)"></span>
          </div>
          <div class="hint">手机上的 Chrome / Edge 做日语识别是把录音发到 Google 服务器算的，国内基本连不通，安卓 Edge 甚至没有可用的识别后端——这时只能靠「离线模型」：模型下到手机里，识别在本机算，断网也能用，代价是首次下载约 47MB。</div>
        </div>

        <div class="field">
          <label>麦克风自检</label>
          <div style="display:flex;gap:10px;align-items:center;flex-wrap:wrap">
            <button class="btn-ghost" id="micTestBtn">开始检测</button>
            <span id="micTestMsg" style="font-size:12px;color:var(--ink-3)"></span>
          </div>
          <pre class="diag-out" id="micOut" hidden></pre>
          <div class="hint">跟读没反应、或评分明显不对时先跑这个。点「开始检测」后对着手机正常音量说一句话，2~3 秒出结果。</div>
        </div>

        <div class="switch">
          <div><span>清空全部练习记录</span><small>只删本地数据，不能恢复</small></div>
          <button class="btn-ghost" id="clearBtn" style="border-color:#efc9c5;color:var(--red)">清空</button>
        </div>

        <div class="dialog-actions">
          <button class="btn-primary" id="doneBtn">完成</button>
        </div>
      </div>
    </div>`;

  // 注意：下面既有 $('#rate') 也有 $('rate') 两种写法，这里统一兼容。
  // 之前写成 host.querySelector('#'+id)，遇到 $('#rate') 会拼成 '##rate'，
  // 抛 SyntaxError，导致后面所有事件监听都没绑上 —— 表现就是「设置页点什么都没反应」。
  const $ = (id) => host.querySelector(id.startsWith('#') ? id : `#${id}`);
  const close = () => {
    host.innerHTML = '';
    onSaved && onSaved();
  };

  const persist = (patch) => saveSettings(patch);

  $('#rate').addEventListener('input', (e) => {
    const v = Number(e.target.value);
    $('#rateVal').textContent = v.toFixed(2);
    persist({ ttsRate: v });
  });
  $('#rate').addEventListener('change', () => tts.speak('これは れいぶん です。', { rate: getSettings().ttsRate }));

  const toggle = (btn, key) => {
    btn.addEventListener('click', () => {
      const next = !btn.classList.contains('on');
      btn.classList.toggle('on', next);
      persist({ [key]: next });
    });
  };
  toggle($('tAuto'), 'autoSpeak');
  toggle($('tZh'), 'showZh');
  toggle($('tKana'), 'showKana');

  host.querySelectorAll('#modeRow label').forEach((l) => {
    l.addEventListener('click', () => {
      host.querySelectorAll('#modeRow label').forEach((x) => x.classList.toggle('on', x === l));
      const mode = l.dataset.m;
      persist({ aiMode: mode });
      $('#apiBox').hidden = mode !== 'api';
    });
  });

  /* ---- 识别引擎 ---- */
  const asrHint = () => {
    const mode = getSettings().asrMode;
    const el = $('#asrHint');
    if (!el) return;
    if (mode === 'local') {
      el.textContent =
        localState.phase === 'ready'
          ? '离线模型已就绪，识别不联网。'
          : localState.phase === 'loading'
            ? '离线模型正在加载 / 下载，别关页面。'
            : localState.phase === 'failed'
              ? `离线模型加载失败：${localState.error || '未知原因'}`
              : '首次使用前先点下面按钮把模型下下来（约 47MB，之后一直用本地缓存）。';
    } else if (mode === 'browser') {
      el.textContent = '只走浏览器自带的识别服务，连不上就没有文字（安卓手机上基本拿不到字）。';
    } else {
      el.textContent = isLocalAsrSupported()
        ? '默认就用离线模型在本地算；这个浏览器连 WebAssembly 都不支持时才会退回浏览器识别。'
        : '这个浏览器不支持离线模型，只能用浏览器自带的识别服务。';
    }
  };

  host.querySelectorAll('#asrRow label').forEach((l) => {
    l.addEventListener('click', () => {
      host.querySelectorAll('#asrRow label').forEach((x) => x.classList.toggle('on', x === l));
      persist({ asrMode: l.dataset.a });
      asrHint();
    });
  });

  $('#asrPrepBtn').addEventListener('click', async () => {
    const btn = $('#asrPrepBtn');
    const msg = $('#asrMsg');
    if (!isLocalAsrSupported()) {
      msg.textContent = '这个浏览器不支持 WebAssembly，跑不了离线模型';
      msg.style.color = 'var(--red)';
      return;
    }
    if (localState.phase === 'ready') {
      msg.textContent = `已就绪（耗时 ${(localState.loadMs / 1000).toFixed(1)}s）`;
      msg.style.color = 'var(--green)';
      return;
    }
    btn.disabled = true;
    msg.style.color = 'var(--ink-3)';
    const t0 = Date.now();
    const tick = setInterval(() => {
      msg.textContent = `下载 / 解压中… ${Math.round((Date.now() - t0) / 1000)}s（首次可能要一两分钟，别关页面）`;
    }, 500);
    try {
      await ensureLocalAsr();
      clearInterval(tick);
      msg.textContent = `已就绪，耗时 ${((Date.now() - t0) / 1000).toFixed(1)}s。以后打开直接用，不再下载。`;
      msg.style.color = 'var(--green)';
      toast('离线识别模型已就绪');
    } catch (err) {
      clearInterval(tick);
      msg.textContent = '失败：' + ((err && err.message) || err);
      msg.style.color = 'var(--red)';
    } finally {
      btn.disabled = false;
      asrHint();
    }
  });

  asrHint();

  ['apiBase', 'apiModel', 'apiKey'].forEach((id) => {
    const el = $(id);
    el.addEventListener('change', () => {
      const map = { apiBase: 'apiBase', apiModel: 'apiModel', apiKey: 'apiKey' };
      persist({ [map[id]]: el.value.trim() });
    });
  });

  $('#testBtn').addEventListener('click', async () => {
    const msg = $('#testMsg');
    persist({
      apiBase: $('#apiBase').value.trim(),
      apiModel: $('#apiModel').value.trim(),
      apiKey: $('#apiKey').value.trim()
    });
    msg.textContent = '测试中…';
    msg.style.color = 'var(--ink-3)';
    const r = await testConnection(getSettings());
    msg.textContent = r.msg;
    msg.style.color = r.ok ? 'var(--green)' : 'var(--red)';
    toast(r.ok ? '连接成功' : '连接失败');
  });

  $('#micTestBtn').addEventListener('click', async () => {
    const btn = $('#micTestBtn');
    const msg = $('#micTestMsg');
    const out = $('#micOut');
    btn.disabled = true;
    msg.textContent = '请现在对着手机说一句话…';
    msg.style.color = 'var(--ink-3)';
    const info = await diagnoseMic({ ms: 2500 });
    out.hidden = false;
    out.textContent = Object.entries(info)
      .map(([k, v]) => `${k.padEnd(13)} ${v === null ? '—' : v}`)
      .join('\n');
    const ok = typeof info.peak === 'number' && info.peak >= 0.004;
    msg.textContent = info.verdict;
    msg.style.color = ok ? 'var(--green)' : 'var(--red)';
    btn.disabled = false;
  });

  $('#clearBtn').addEventListener('click', () => {
    if (!confirm('确定清空全部练习记录吗？不能恢复。')) return;
    clearRecords();
    toast('已清空');
  });

  $('#doneBtn').addEventListener('click', close);
  $('#ov').addEventListener('click', (e) => {
    if (e.target.id === 'ov') close();
  });
  document.addEventListener(
    'keydown',
    function onKey(e) {
      if (e.key === 'Escape') {
        document.removeEventListener('keydown', onKey);
        close();
      }
    },
    { once: true }
  );
}
