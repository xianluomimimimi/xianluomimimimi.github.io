import { listRecords, getStats, removeRecord, clearRecords, formatTime } from '../store.js';
import { esc, scoreColor, scoreTint, markHTML, toast } from '../ui.js';

const ICON_CHAT = '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 11.5a8.4 8.4 0 0 1-9 8.4 8.9 8.9 0 0 1-4-.9L3 21l1.9-4.6a8.4 8.4 0 0 1-.9-3.9 8.4 8.4 0 0 1 8.4-8.4h.6a8.4 8.4 0 0 1 8 8z"/></svg>';

export function renderRecords(root) {
  const recs = listRecords();
  const s = getStats();

  const statsHTML = `
    <div class="stat-grid">
      <div class="stat"><div class="k">练习次数</div><div class="v">${s.total}<small>次</small></div></div>
      <div class="stat"><div class="k">跟读平均</div><div class="v" style="color:${s.avg ? scoreColor(s.avg) : 'var(--ink-3)'}">${s.avg || '—'}<small>分</small></div></div>
      <div class="stat"><div class="k">最高分</div><div class="v">${s.best || '—'}<small>分</small></div></div>
      <div class="stat"><div class="k">连续练习</div><div class="v">${s.streak}<small>天</small></div></div>
      <div class="stat"><div class="k">练过的场景</div><div class="v">${s.scenes}<small>个</small></div></div>
    </div>`;

  if (!recs.length) {
    root.innerHTML = `
      <div class="section-head" style="margin-top:32px"><h2>我的记录</h2><span>自动保存，只存在这台设备上</span></div>
      ${statsHTML}
      <div class="empty">
        <div class="ico">📝</div>
        <p>还没有练习记录。去首页挑一个场景，说上几句吧。</p>
        <a class="btn-primary" href="#/" style="display:inline-flex;align-items:center;text-decoration:none">选择场景</a>
      </div>`;
    return;
  }

  const rows = recs
    .map((r, i) => {
      const isRead = r.type === 'read';
      const score = r.scores?.total;
      return `
      <div class="rec" data-i="${i}">
        <div class="score" style="background:${scoreTint(score)};color:${scoreColor(score)}">
          ${isRead ? (score ?? '—') : ICON_CHAT}
        </div>
        <div class="mid">
          <div class="t1">${esc(r.sceneTitle || '练习')}</div>
          <div class="t2">${
            isRead
              ? esc(r.target || '')
              : `${r.turns || 0} 句对话 · ${r.engine === 'api' ? 'AI 自由对话' : '脚本对话'}`
          }</div>
        </div>
        <div class="meta">
          <div>${isRead ? '跟读' : '会话'}${isRead && r.scores?.grade ? ` · ${r.scores.grade}` : ''}</div>
          <div style="margin-top:2px">${formatTime(r.at)}</div>
        </div>
        <div class="rec-actions">
          <button class="linkbtn" data-toggle="${i}">详情</button>
          <button class="linkbtn" data-del="${r.id}" title="删除">✕</button>
        </div>
      </div>
      <div class="rec-detail" id="detail-${i}" hidden>
        ${detailHTML(r)}
      </div>`;
    })
    .join('');

  root.innerHTML = `
    <div class="section-head" style="margin-top:32px"><h2>我的记录</h2><span>共 ${recs.length} 条 · 只存在这台设备上</span></div>
    ${statsHTML}
    <div id="recList">${rows}</div>
    <div style="margin-top:26px;display:flex;justify-content:flex-end">
      <button class="linkbtn" id="clearAll" style="color:var(--ink-3)">清空全部记录</button>
    </div>`;

  const list = root.querySelector('#recList');

  list.addEventListener('click', (e) => {
    const t = e.target.closest('[data-toggle]');
    const d = e.target.closest('[data-del]');
    if (t) {
      const el = root.querySelector(`#detail-${t.dataset.toggle}`);
      if (el) {
        el.hidden = !el.hidden;
        t.textContent = el.hidden ? '详情' : '收起';
      }
      return;
    }
    if (d) {
      removeRecord(d.dataset.del);
      toast('已删除这条记录');
      renderRecords(root);
    }
  });

  const clearBtn = root.querySelector('#clearAll');
  clearBtn.addEventListener('click', () => {
    if (!confirm('确定要清空全部练习记录吗？这个操作不能撤销。')) return;
    clearRecords();
    toast('记录已清空');
    renderRecords(root);
  });
}

function detailHTML(r) {
  if (r.type === 'chat') {
    const lines = (r.lines || [])
      .map((l) => `<div class="run" style="display:block;padding:3px 0">・${esc(l)}</div>`)
      .join('');
    return `
      <div style="font-size:12.5px;color:var(--ink-3);margin-bottom:8px">你在这轮对话里说的句子</div>
      ${lines || '<div style="color:var(--ink-3)">（没有保存具体句子）</div>'}`;
  }
  return `
    <div style="font-size:13px;line-height:1.7;margin-bottom:10px">
      <span style="color:var(--ink-3)">示范：</span>${esc(r.target || '')}
    </div>
    <div style="font-size:13px;line-height:1.7;margin-bottom:12px">
      <span style="color:var(--ink-3)">识别：</span><span style="font-family:var(--font-jp)">${esc(r.transcript || '')}</span>
    </div>
    ${
      r.marks
        ? `<div class="mark-box" style="margin-top:0">
             <div class="label">逐字对比</div>
             <div class="marked">${markHTML(r.marks)}</div>
           </div>`
        : ''
    }
    ${
      r.scores
        ? `<div style="display:flex;gap:18px;margin-top:12px;font-size:12.5px;color:var(--ink-2);flex-wrap:wrap">
             <span>发音 <b style="color:${scoreColor(r.scores.acc)}">${r.scores.acc}</b></span>
             <span>流利 <b style="color:${scoreColor(r.scores.flu)}">${r.scores.flu ?? '—'}</b></span>
             <span>完整 <b style="color:${scoreColor(r.scores.comp)}">${r.scores.comp}</b></span>
           </div>`
        : ''
    }
    ${
      r.advice?.length
        ? `<ul class="advice">${r.advice.map((a) => `<li>${esc(a)}</li>`).join('')}</ul>`
        : ''
    }`;
}
