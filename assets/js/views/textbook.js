/* 课本列表页 */

import { BOOK, LESSONS, vocabCount } from '../../data/textbook.js';
import { listRecords } from '../store.js';
import { esc, scoreColor, scoreTint } from '../ui.js';

export function renderTextbook(root) {
  const recs = listRecords().filter((r) => r.type === 'read' && String(r.sceneId || '').startsWith('lesson:'));
  const lastByLesson = {};
  for (const r of recs) if (!lastByLesson[r.sceneId]) lastByLesson[r.sceneId] = r;

  const cards = LESSONS.map((l, i) => {
    const last = lastByLesson[`lesson:${l.id}`];
    const score = last?.scores?.total;
    const lines = l.sections.reduce((n, s) => n + s.lines.length, 0);
    return `
    <a class="card" href="#/lesson/${l.id}" style="--i:${i}">
      <div class="card-top">
        <div class="card-emoji" style="background:#7aa7d94d;font-family:var(--font-jp);font-size:15px;font-weight:700;color:#3f6291">第${l.no}</div>
        <div>
          <div class="card-title">${esc(l.title)}</div>
          <div class="card-sub">${esc(l.titleZh)} · ${esc(l.theme)}</div>
        </div>
        ${
          score != null
            ? `<span class="chip" style="margin-left:auto;background:${scoreTint(score)};color:${scoreColor(score)};font-weight:600">${score} 分</span>`
            : ''
        }
      </div>
      <p class="card-desc">${esc(l.sections.map((s) => s.name).join(' / '))}</p>
      <div class="card-foot">
        <span class="chip lv">${esc(l.level)}</span>
        <span class="chip">${lines} 句</span>
        <span class="chip">${vocabCount(l)} 词</span>
        <span class="card-go">开始 →</span>
      </div>
    </a>`;
  }).join('');

  root.innerHTML = `
    <section class="hero" style="padding-bottom:6px">
      <span class="hero-eyebrow">课本 · ことば</span>
      <h1>一课的单词和课文<br>都能<em>读出声</em>。</h1>
      <p>${esc(BOOK.title)}（${esc(BOOK.publisher)}）。会话和正文按句拆开，一句一句跟着示范读，读完立刻知道哪里没读准；单词可以单独听、单独读。</p>
    </section>

    <div class="section-head">
      <h2>课文列表</h2>
      <span>已导入 ${LESSONS.length} 课</span>
    </div>
    <div class="grid">${cards}</div>

    <div class="panel" style="margin-top:18px">
      <div class="section-head" style="margin:0 0 8px"><h2>关于导入</h2></div>
      <div style="font-size:13px;color:var(--ink-2);line-height:1.8">
        这本教材共 16 课，目前导入了第 ${LESSONS.length} 课（含基础会话、应用会话 1/2、正文、全部单词）。
        先看看这个结构用起来顺不顺，确认之后我再按同样格式往下导。
      </div>
    </div>
  `;
}
