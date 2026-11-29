/* 对话引擎：本地脚本引擎（默认，零配置） + 可选的真实大模型（OpenAI 兼容接口） */

/* ---------------- 本地脚本引擎 ---------------- */

export class LocalEngine {
  constructor(scene) {
    this.scene = scene;
    this.step = 0;
    this.miss = 0;
    this.done = false;
  }

  get totalSteps() {
    return this.scene.dialogue.steps.length;
  }

  opening() {
    const s = this.scene.dialogue.steps[0];
    return { jp: s.ai.jp, kana: s.ai.kana, zh: s.ai.zh };
  }

  /**
   * @param {string} userText
   * @returns {{ai:object, done:boolean, matched:boolean, note:string|null}}
   */
  next(userText) {
    const steps = this.scene.dialogue.steps;
    const cur = steps[this.step];
    const matched = this.match(userText, cur.keys);
    let note = null;

    if (!matched && this.miss < 1 && String(userText).trim()) {
      // 第一次没说到点上：对方再问一次，给你机会换个说法
      this.miss++;
      return {
        ai: cur.fb,
        done: false,
        matched: false,
        note: `可以试试这样说：${cur.options[0].jp}（${cur.options[0].zh}）`
      };
    }

    this.miss = 0;
    this.step++;
    if (!matched) {
      note = `对方能大致听懂。更自然的说法是「${cur.options[0].jp}」（${cur.options[0].zh}）`;
    }

    if (this.step >= steps.length) {
      this.done = true;
      return { ai: this.scene.dialogue.farewell, done: true, matched, note };
    }
    const nx = steps[this.step].ai;
    return { ai: nx, done: false, matched, note };
  }

  match(text, keys) {
    const t = normalizeJa(text);
    if (!t) return false;
    /* 汉字写法的差异不该判成「没听懂」：识别常把「駅」写成「家」、把「町」写成「街」，
       读音对但字不同。所以字面比对失败后，再拿「只剩假名」的版本比一次。 */
    const tKana = kanaOnly(t);
    return keys.some((k) => {
      const nk = normalizeJa(k);
      if (!nk) return false;
      if (t.includes(nk)) return true;
      // 用户只说了关键词的一部分（说「はじめまして」对「はじめまして田中です」）
      if (t.length >= 3 && nk.includes(t)) return true;
      const kKana = kanaOnly(nk);
      if (tKana && kKana) {
        if (tKana.includes(kKana)) return true;
        if (tKana.length >= 2 && kKana.includes(tKana)) return true;
        if (diceRatio(tKana, kKana) >= 0.7) return true;
      }
      // 离线小模型常把假名听成长音/浊音不同的近似写法，给一个相似度兜底
      return diceRatio(t, nk) >= 0.65;
    });
  }
}

/** 只留假名（去掉汉字）：两边读音一致、写法不同时用它兜底比对 */
function kanaOnly(s) {
  return String(s || '')
    .replace(/[\u4e00-\u9fff\u3005\u30f6]/g, '')
    .replace(/[^ぁ-んァ-ヶa-z0-9]/g, '');
}

/** 假名归一化：片假名转平假名，去掉标点、长音符和小写差异，再比对 */
function normalizeJa(s) {
  return String(s || '')
    .replace(/[\u30a1-\u30f6]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0x60))
    .replace(/[\s、。．，,!?！？・「」『』（）()…~〜ー－\-—]/g, '');
}

/** 最长公共子序列的 Dice 系数，0~1，越大越像 */
function diceRatio(a, b) {
  const m = a.length;
  const n = b.length;
  if (!m || !n) return 0;
  let prev = new Uint16Array(n + 1);
  let cur = new Uint16Array(n + 1);
  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      cur[j] = a[i - 1] === b[j - 1] ? prev[j - 1] + 1 : Math.max(prev[j], cur[j - 1]);
    }
    const tmp = prev;
    prev = cur;
    cur = tmp;
    cur.fill(0);
  }
  return (2 * prev[n]) / (m + n);
}

/* ---------------- 真实大模型 ---------------- */

function buildSystemPrompt(scene, role) {
  return [
    `你是日语口语练习 App 中的对话角色「${role}」，场景是「${scene.title}」（${scene.titleZh}）。`,
    `对话对象是一位中国大学二年级的日语学生，水平约 JLPT N5～N4。`,
    ``,
    `必须遵守：`,
    `1. 只用自然的日语说话，难度控制在 N5～N4；单句不超过 22 个假名，避免生僻汉字。`,
    `2. 每次只说 1～2 句，并且必须以一个简单的提问或邀请结尾，把话轮交回给学生。`,
    `3. 始终留在角色里（${role}），不要解释语法、不要跳出场景、不要出现"作为AI"之类的话。`,
    `4. 学生说了中文或明显没听懂时，用更简单的一句日语换个说法重复你的意思。`,
    `5. 不要使用 Markdown、不要分点、不要加括号注释。`,
    ``,
    `严格按以下格式输出，不要有多余内容：`,
    `[jp]日语台词[/jp]`,
    `[zh]这句台词的中文翻译[/zh]`,
    `[tip]一句中文提示，点评学生上一句话的表达是否自然；没问题就写 OK[/tip]`
  ].join('\n');
}

function parseReply(raw) {
  const grab = (tag) => {
    const m = raw.match(new RegExp(`\\[${tag}\\]([\\s\\S]*?)(?:\\[\\/|\\[${tag}\\]|$)`));
    return m ? m[1].replace(/\[\/\w+\]/g, '').trim() : '';
  };
  let jp = grab('jp');
  let zh = grab('zh');
  let tip = grab('tip');
  if (!jp) {
    jp = raw
      .replace(/\[[a-z/]+\]/gi, '')
      .trim()
      .split('\n')
      .filter(Boolean)[0] || '';
  }
  if (tip === 'OK' || tip === 'ok') tip = '';
  return { jp, zh, tip };
}

const ERR_TEXT = {
  401: '接口拒绝了这次请求：API Key 好像不对或已失效。',
  402: '账户余额不足，请到服务商后台充值后再试。',
  403: '这个 Key 没有访问该模型的权限。',
  404: '接口地址或模型名不对，检查一下「设置」里的填写。',
  429: '请求太频繁或超出配额，稍等一下再试。'
};

/**
 * 调用 OpenAI 兼容接口
 * @param {object} p
 * @param {object} p.scene
 * @param {Array<{role:string, content:string}>} p.history 不含 system
 * @param {object} p.settings
 */
export async function apiReply({ scene, history, settings, signal }) {
  const base = String(settings.apiBase || '').replace(/\/+$/, '');
  if (!base || !settings.apiKey) throw new Error('还没配置接口地址或 API Key，去「设置」里填一下。');

  const role = scene.dialogue.name;
  const messages = [
    { role: 'system', content: buildSystemPrompt(scene, role) },
    ...history
  ];

  let res;
  try {
    res = await fetch(`${base}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${settings.apiKey}`
      },
      body: JSON.stringify({
        model: settings.apiModel || 'deepseek-chat',
        messages,
        temperature: 0.7,
        max_tokens: 400
      }),
      signal
    });
  } catch (err) {
    if (err.name === 'AbortError') throw err;
    throw new Error('连不上接口。可能是网络问题，或该服务不允许浏览器直接调用（CORS）。');
  }

  if (!res.ok) {
    const msg = ERR_TEXT[res.status] || `接口返回 ${res.status}，检查设置或稍后重试。`;
    throw new Error(msg);
  }

  const data = await res.json();
  const raw = data?.choices?.[0]?.message?.content || '';
  if (!raw.trim()) throw new Error('模型这次没有返回内容，再试一次。');
  return parseReply(raw);
}

export async function testConnection(settings) {
  const base = String(settings.apiBase || '').replace(/\/+$/, '');
  if (!base || !settings.apiKey) return { ok: false, msg: '请先填写接口地址和 API Key' };
  try {
    const res = await fetch(`${base}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${settings.apiKey}` },
      body: JSON.stringify({
        model: settings.apiModel,
        messages: [
          { role: 'system', content: 'You are a helpful assistant.' },
          { role: 'user', content: 'reply with the single word: ok' }
        ],
        max_tokens: 8
      })
    });
    if (!res.ok) return { ok: false, msg: ERR_TEXT[res.status] || `返回 ${res.status}` };
    const d = await res.json();
    const t = d?.choices?.[0]?.message?.content || '';
    return { ok: true, msg: `连接成功，模型回复：${t.slice(0, 30)}` };
  } catch (err) {
    return { ok: false, msg: '连不上。可能是网络问题，或该服务不允许浏览器直接调用（CORS）。' };
  }
}
