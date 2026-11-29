/* 通用 UI 小工具 */

export const esc = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

export function toast(msg, ms = 2400) {
  const box = document.getElementById('toast');
  if (!box) return;
  const el = document.createElement('div');
  el.className = 'toast-item';
  el.textContent = msg;
  box.appendChild(el);
  setTimeout(() => {
    el.style.transition = 'opacity .25s, transform .25s';
    el.style.opacity = '0';
    el.style.transform = 'translateY(6px)';
    setTimeout(() => el.remove(), 260);
  }, ms);
}

export function scoreColor(n) {
  if (n == null) return '#8d949e';
  if (n >= 86) return 'var(--green)';
  if (n >= 72) return '#c1871c';
  if (n >= 58) return '#cf7a25';
  return 'var(--red)';
}

export function scoreTint(n) {
  if (n == null) return 'var(--paper-2)';
  if (n >= 86) return 'var(--green-soft)';
  if (n >= 72) return 'var(--amber-soft)';
  if (n >= 58) return '#fdf0e2';
  return 'var(--red-soft)';
}

export function ringHTML(score, size = 104) {
  const r = size / 2 - 8;
  const c = 2 * Math.PI * r;
  const off = c * (1 - Math.max(0, Math.min(100, score)) / 100);
  const color = scoreColor(score);
  return `
    <div class="ring" style="width:${size}px;height:${size}px;flex-basis:${size}px">
      <svg width="${size}" height="${size}" viewBox="0 0 ${size} ${size}">
        <circle cx="${size / 2}" cy="${size / 2}" r="${r}" fill="none" stroke="#efe9df" stroke-width="8"/>
        <circle cx="${size / 2}" cy="${size / 2}" r="${r}" fill="none" stroke="${color}" stroke-width="8"
          stroke-linecap="round" stroke-dasharray="${c.toFixed(1)}" stroke-dashoffset="${c.toFixed(1)}"
          data-target="${off.toFixed(1)}"
          style="transition:stroke-dashoffset .9s cubic-bezier(.2,.8,.2,1)"/>
      </svg>
      <div class="val">${score == null ? '—' : score}<small>/100</small></div>
    </div>`;
}

export function animateRings(root) {
  requestAnimationFrame(() => {
    root.querySelectorAll('circle[data-target]').forEach((c) => {
      c.style.strokeDashoffset = c.dataset.target;
    });
  });
}

export function dimHTML(name, value, extraClass = '') {
  const v = value == null ? null : Math.round(value);
  return `
    <div class="dim ${v == null ? 'na' : ''} ${extraClass}">
      <span class="name">${esc(name)}</span>
      <span class="track"><span class="fill" style="width:${v == null ? 0 : v}%;background:${scoreColor(v)}"></span></span>
      <span class="num" style="color:${v == null ? 'var(--ink-3)' : scoreColor(v)}">${v == null ? '—' : v}</span>
    </div>`;
}

export function markHTML(marks) {
  return marks
    .map((m) => {
      const cls = m.status === 'ok' ? 'm-ok' : m.status === 'miss' ? 'm-miss' : 'm-ignore';
      return `<span class="${cls}">${esc(m.ch)}</span>`;
    })
    .join('');
}

/** 生成结果卡片 HTML（跟读共用） */
export function resultHTML(r) {
  const runsHTML = (r.runs || [])
    .slice(0, 8)
    .map(
      (run) => `
      <div class="run">
        <span class="tag ${run.status === 'missing' ? 'miss' : ''}">${run.status === 'missing' ? '漏读' : '读错'}</span>
        <span>「${esc(run.target)}」</span>
        ${run.heard ? `<span class="arrow">读成了</span><span class="heard">「${esc(run.heard)}」</span>` : ''}
      </div>`
    )
    .join('');

  const hasMarks = (r.marks || []).length > 0;

  return `
  <div class="result">
    <div class="result-head">
      ${ringHTML(r.total)}
      <div class="dims">
        ${dimHTML('发音准确度', r.acc)}
        ${dimHTML('流利度', r.flu)}
        ${dimHTML('完整度', r.comp)}
      </div>
    </div>
    ${r.acc == null && !hasMarks ? '<div class="acc-note">发音准确度需要语音识别，这次浏览器没给文字，所以这一项没法打分（不是 0 分）。</div>' : ''}

    ${
      hasMarks
        ? `<div class="mark-box">
      <div class="label">逐字标注</div>
      <div class="marked">${markHTML(r.marks)}</div>
      <div class="legend">
        <span><i class="dot" style="background:var(--ink)"></i>读对</span>
        <span><i class="dot" style="background:var(--red)"></i>读错 / 漏读</span>
        <span><i class="dot" style="background:var(--line-2)"></i>标点</span>
      </div>
      ${runsHTML ? `<div class="runs">${runsHTML}</div>` : ''}
      ${r.extraText ? `<div class="runs"><div class="run"><span class="tag miss">多读</span><span class="heard">「${esc(r.extraText)}」</span></div></div>` : ''}
    </div>`
        : ''
    }

    <ul class="advice">
      ${(r.advice || []).map((a) => `<li>${esc(a)}</li>`).join('')}
    </ul>
  </div>`;
}
