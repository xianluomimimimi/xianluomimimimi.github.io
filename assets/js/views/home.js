import { SCENES } from '../../data/scenes.js';
import { BOOK, LESSONS, vocabCount } from '../../data/textbook.js';
import { listRecords, getStats } from '../store.js';
import { esc, scoreColor, scoreTint } from '../ui.js';

export function renderHome(root) {
  const recs = listRecords();
  const stats = getStats();

  const lastByScene = {};
  for (const r of recs) {
    if (!lastByScene[r.sceneId]) lastByScene[r.sceneId] = r;
  }

  const cards = SCENES.map((s, i) => {
    const last = lastByScene[s.id];
    const score = last?.scores?.total;
    return `
    <a class="card" href="#/scene/${s.id}" style="--i:${i}">
      <div class="card-top">
        <div class="card-emoji" style="background:${s.color}4d">${s.emoji}</div>
        <div>
          <div class="card-title">${esc(s.title)}</div>
          <div class="card-sub">${esc(s.titleZh)}</div>
        </div>
        ${
          score != null
            ? `<span class="chip" style="margin-left:auto;background:${scoreTint(score)};color:${scoreColor(score)};font-weight:600">${score} 分</span>`
            : ''
        }
      </div>
      <p class="card-desc">${esc(s.desc)}</p>
      <div class="card-foot">
        <span class="chip lv">${esc(s.level)}</span>
        <span class="chip">${esc(s.tag)}</span>
        <span class="chip">${s.dialogue.steps.length} 轮对话</span>
        <span class="card-go">开始练习 →</span>
      </div>
    </a>`;
  }).join('');

  root.innerHTML = `
    <section class="hero">
      <span class="hero-eyebrow">ことば · 日语口语自练</span>
      <h1>把「看得懂」<br>练成 <em>说得出口</em>。</h1>
      <p>选一个真实场景，和对方用日语完成一轮对话；再跟着示范音频逐句跟读，系统会告诉你哪个音读错了、该怎么改。</p>
      ${
        stats.total
          ? `<div style="margin-top:16px;display:flex;gap:18px;flex-wrap:wrap;font-size:13px;color:var(--ink-3)">
               <span>已练习 <b style="color:var(--ink);font-weight:650">${stats.total}</b> 次</span>
               <span>跟读平均 <b style="color:var(--ink);font-weight:650">${stats.avg || '—'}</b> 分</span>
               <span>连续 <b style="color:var(--ink);font-weight:650">${stats.streak}</b> 天</span>
             </div>`
          : ''
      }
    </section>

    <div class="section-head">
      <h2>课本练习</h2>
      <span>${esc(BOOK.title)} · 已导入 ${LESSONS.length} 课</span>
    </div>
    <div class="lesson-strip">
      ${LESSONS.map((l) => {
        const last = lastByScene[`lesson:${l.id}`];
        const score = last?.scores?.total;
        const lines = l.sections.reduce((n, s) => n + s.lines.length, 0);
        return `
        <a class="lesson-row" href="#/lesson/${l.id}">
          <div class="lr-no">第${l.no}</div>
          <div class="lr-main">
            <div class="lr-title">${esc(l.title)}<span>${esc(l.titleZh)}</span></div>
            <div class="lr-sub">${esc(l.sections.map((s) => s.name).join(' / '))} · ${lines} 句 · ${vocabCount(l)} 词</div>
          </div>
          ${
            score != null
              ? `<span class="chip" style="background:${scoreTint(score)};color:${scoreColor(score)};font-weight:600">${score} 分</span>`
              : '<span class="lr-go">开始 →</span>'
          }
        </a>`;
      }).join('')}
    </div>

    <div class="section-head">
      <h2>选择场景</h2>
      <span>共 ${SCENES.length} 个 · 每天练一个</span>
    </div>
    <div class="grid">${cards}</div>
  `;
}
