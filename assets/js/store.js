/* 本地存储：练习记录 + 设置 */

const K_RECORDS = 'kotoba.records.v1';
const K_SETTINGS = 'kotoba.settings.v1';

export const DEFAULT_SETTINGS = {
  ttsRate: 0.92,
  autoSpeak: true,
  showZh: true,
  showKana: false,
  aiMode: 'local', // 'local' | 'api'
  asrMode: 'local', // 'auto' | 'browser' | 'local'   语音识别引擎（默认离线：浏览器识别在国内手机上拿不到字）
  apiBase: 'https://api.deepseek.com/v1',
  apiModel: 'deepseek-chat',
  apiKey: ''
};

function read(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return fallback;
    const v = JSON.parse(raw);
    return v ?? fallback;
  } catch {
    return fallback;
  }
}

function write(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
    return true;
  } catch {
    return false;
  }
}

/* ---- 设置 ---- */
export function getSettings() {
  return { ...DEFAULT_SETTINGS, ...read(K_SETTINGS, {}) };
}

export function saveSettings(patch) {
  const next = { ...getSettings(), ...patch };
  write(K_SETTINGS, next);
  return next;
}

/* ---- 记录 ---- */
export function listRecords() {
  const arr = read(K_RECORDS, []);
  return Array.isArray(arr) ? arr : [];
}

export function addRecord(record) {
  const arr = listRecords();
  const item = {
    id: `r_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
    at: new Date().toISOString(),
    ...record
  };
  arr.unshift(item);
  // 只保留最近 300 条
  write(K_RECORDS, arr.slice(0, 300));
  return item;
}

/** 原地更新一条记录（不改变它在列表里的位置） */
export function updateRecord(id, patch) {
  const arr = listRecords();
  const i = arr.findIndex((r) => r.id === id);
  if (i < 0) return null;
  arr[i] = { ...arr[i], ...patch };
  write(K_RECORDS, arr);
  return arr[i];
}

export function removeRecord(id) {
  write(K_RECORDS, listRecords().filter((r) => r.id !== id));
}

export function clearRecords() {
  write(K_RECORDS, []);
}

export function getStats() {
  const all = listRecords();
  const reads = all.filter((r) => r.type === 'read' && r.scores && r.scores.total != null);
  const avg = reads.length ? Math.round(reads.reduce((s, r) => s + r.scores.total, 0) / reads.length) : 0;
  const best = reads.reduce((m, r) => Math.max(m, r.scores.total), 0);

  const days = new Set(all.map((r) => String(r.at).slice(0, 10)));
  let streak = 0;
  const d = new Date();
  for (;;) {
    const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    if (days.has(key)) {
      streak++;
      d.setDate(d.getDate() - 1);
    } else break;
  }
  // 今天还没练也不算断
  if (streak === 0) {
    const y = new Date();
    y.setDate(y.getDate() - 1);
    const key = `${y.getFullYear()}-${String(y.getMonth() + 1).padStart(2, '0')}-${String(y.getDate()).padStart(2, '0')}`;
    if (days.has(key)) streak = 0;
  }

  return {
    total: all.length,
    readCount: reads.length,
    chatCount: all.filter((r) => r.type === 'chat').length,
    avg,
    best,
    streak,
    scenes: new Set(all.map((r) => r.sceneId)).size
  };
}

export function formatTime(iso) {
  const d = new Date(iso);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}/${pad(d.getMonth() + 1)}/${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
