/* 跟读评分引擎：字符级对齐 + 三维打分 + 改进建议
 * 纯函数，无 DOM 依赖，方便单独测试。
 *
 * 思路：把示范文本和识别结果都「去标点 + 片假名转平假名」后做 LCS 对齐。
 * 因为示范里是汉字、识别结果可能是假名（反之亦然），所以同时按「原文」和
 * 「假名」两条轨道各算一次，取覆盖率更高的那条，避免把汉字全判成读错。
 */

const IGNORE = /[\s、。，．,.！？!?；;：:「」『』（）()【】\[\]〜~～・…‥—–\-"'"'`]/;

/** 片假名 → 平假名 */
function kataToHira(ch) {
  const c = ch.charCodeAt(0);
  if (c >= 0x30a1 && c <= 0x30f6) return String.fromCharCode(c - 0x60);
  if (c === 0x30f4) return 'ゔ';
  return ch;
}

/** 归一化：去标点空白、片假名转平假名、英文小写；保留原始下标 */
export function normalize(text) {
  const chars = [];
  const idx = [];
  const src = String(text || '');
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (IGNORE.test(ch)) continue;
    let c = kataToHira(ch);
    if (/[A-Za-z]/.test(c)) c = c.toLowerCase();
    chars.push(c);
    idx.push(i);
  }
  return { chars, idx };
}

/** LCS 对齐，返回匹配对 [targetIndex, spokenIndex] */
function align(a, b) {
  const n = a.length;
  const m = b.length;
  if (n === 0 || m === 0) return { lcs: 0, pairs: [] };
  const W = m + 1;
  const dp = new Uint16Array((n + 1) * W);
  for (let i = n - 1; i >= 0; i--) {
    const rowBase = i * W;
    const nextBase = (i + 1) * W;
    for (let j = m - 1; j >= 0; j--) {
      if (a[i] === b[j]) {
        dp[rowBase + j] = dp[nextBase + j + 1] + 1;
      } else {
        const down = dp[nextBase + j];
        const right = dp[rowBase + j + 1];
        dp[rowBase + j] = down >= right ? down : right;
      }
    }
  }
  const pairs = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      pairs.push([i, j]);
      i++;
      j++;
    } else if (dp[(i + 1) * W + j] >= dp[i * W + (j + 1)]) {
      i++;
    } else {
      j++;
    }
  }
  return { lcs: dp[0], pairs };
}

const clamp = (v, lo = 0, hi = 1) => Math.max(lo, Math.min(hi, v));

/** 假名长度 ≈ 莫拉数，用来估算「正常语速下应该说多久」 */
export function moraLength(kana, fallbackText) {
  const base = normalize(kana || fallbackText || '');
  let n = base.chars.length;
  for (let i = 1; i < base.chars.length; i++) {
    const c = base.chars[i];
    if ('ゃゅょぁぃぅぇぉ'.includes(c) && 'きしちにひみりぎじびぴ'.includes(base.chars[i - 1])) n -= 1;
  }
  return Math.max(1, n);
}

/** 单条轨道评估 */
function evaluate(sourceString, S, Sraw) {
  const t = normalize(sourceString);
  const T = t.chars;
  const src = String(sourceString);

  const marks = [];
  for (let i = 0; i < src.length; i++) marks.push({ ch: src[i], status: 'ignore' });
  for (const oi of t.idx) marks[oi].status = 'miss';

  if (!T.length) return { coverage: 0, comp: 0, acc: 0, marks, runs: [], extra: '', L: 0, M: 0 };

  const { lcs, pairs } = align(T, S);
  const matchedTarget = new Set(pairs.map((p) => p[0]));
  pairs.forEach(([ti]) => { marks[t.idx[ti]].status = 'ok'; });
  const matchedSpoken = new Set(pairs.map((p) => p[1]));

  // 错读片段（连续未匹配的目标字）
  const runs = [];
  let i = 0;
  while (i < T.length) {
    if (matchedTarget.has(i)) { i++; continue; }
    let j = i;
    while (j + 1 < T.length && !matchedTarget.has(j + 1)) j++;
    let sPrev = -1;
    let sNext = S.length;
    for (const [ti, si] of pairs) {
      if (ti < i) sPrev = si;
      if (ti > j) { sNext = si; break; }
    }
    const heard = S.slice(sPrev + 1, sNext).join('');
    const targetSlice = t.idx.slice(i, j + 1).map((o) => src[o]).join('');
    runs.push({ target: targetSlice, heard, status: heard ? 'wrong' : 'missing' });
    i = j + 1;
  }

  // 原文里没有、用户却说了的字（更可能是识别噪声或中文直读）
  let extra = '';
  const targetSet = new Set(T);
  for (let k = 0; k < S.length; k++) {
    if (!matchedSpoken.has(k) && !targetSet.has(S[k])) extra += S[k];
  }

  const L = T.length;
  const Slen = S.length;
  const M = lcs;
  const D = L - M;
  const I = Slen - M;
  return {
    coverage: M / L,
    comp: clamp(M / L),
    acc: clamp(1 - (D + I) / (L + I)),
    marks,
    runs,
    extra,
    L,
    M,
    Slen
  };
}

const DAKU_PAIRS = [
  ['か', 'が'], ['き', 'ぎ'], ['く', 'ぐ'], ['け', 'げ'], ['こ', 'ご'],
  ['さ', 'ざ'], ['し', 'じ'], ['す', 'ず'], ['せ', 'ぜ'], ['そ', 'ぞ'],
  ['た', 'だ'], ['て', 'で'], ['と', 'ど'],
  ['は', 'ば'], ['ひ', 'び'], ['ふ', 'ぶ'], ['へ', 'べ'], ['ほ', 'ぼ'],
  ['は', 'ぱ'], ['ひ', 'ぴ'], ['ふ', 'ぷ'], ['へ', 'ぺ'], ['ほ', 'ぽ']
];

const hasCJK = (s) => /[\u4e00-\u9fff]/.test(s);

/**
 * 给一次跟读打分
 * @param {object} p
 * @param {string} p.targetText   示范原文（带标点，用于展示与标注）
 * @param {string} p.targetKana   示范假名（用于估算时长，也用作备用对齐轨道）
 * @param {string} p.spokenText   识别文本
 * @param {object} p.vad          { voicedMs, pauseCount, totalMs }
 */
export function scoreReading({ targetText, targetKana, spokenText, vad }) {
  const s = normalize(spokenText || '');
  const S = s.chars;

  if (S.length === 0) {
    const marks = [];
    for (let i = 0; i < String(targetText).length; i++) {
      marks.push({ ch: String(targetText)[i], status: 'miss' });
    }
    return {
      asrOk: true,
      hasSpeech: false,
      acc: 0, comp: 0, flu: null, total: 0, grade: '—',
      marks, runs: [], extraText: '',
      stats: { targetLen: 0, spokenLen: 0, matched: 0 },
      advice: ['这次没有识别到语音。请确认麦克风已授权，然后靠近一点、用正常音量再读一遍。']
    };
  }

  // 双轨对齐，取覆盖率更高的一条
  let best = evaluate(targetText, S, spokenText);
  if (targetKana && targetKana !== targetText) {
    const alt = evaluate(targetKana, S, targetKana);
    if (alt.coverage > best.coverage + 0.02) best = alt;
  }

  const { comp, acc, marks, runs } = best;
  const L = best.L;

  // --- 流利度 ---
  let flu = null;
  let rateRatio = null;
  if (vad && vad.voicedMs > 0) {
    const mora = moraLength(targetKana, targetText);
    // 只按「实际读到的部分」估算应有时长，避免漏读被误判成「语速太快」
    const expectedMs = mora * 135 * Math.max(0.25, comp);
    rateRatio = vad.voicedMs / expectedMs;
    let rateScore;
    if (rateRatio < 0.62) rateScore = 0.6;
    else if (rateRatio < 0.82) rateScore = 0.84;
    else if (rateRatio <= 1.5) rateScore = 1;
    else if (rateRatio <= 2.0) rateScore = 0.84;
    else rateScore = 0.62;
    const pausePenalty = Math.min(0.26, (vad.pauseCount || 0) * 0.07);
    flu = clamp(rateScore - pausePenalty, 0.15, 1);
  }

  let total;
  if (flu === null) {
    total = Math.round(((0.45 * acc + 0.25 * comp) / 0.7) * 100);
  } else {
    total = Math.round((0.45 * acc + 0.3 * flu + 0.25 * comp) * 100);
  }
  total = Math.round(clamp(total, 0, 100));
  // 等级门槛：漏一个音就不该拿 S，属于「听得懂但还不够干净」
  const grade = total >= 96 ? 'S' : total >= 86 ? 'A' : total >= 74 ? 'B' : total >= 60 ? 'C' : 'D';

  // --- 改进建议 ---
  const advice = [];
  const tKana = String(targetKana || targetText);
  const said = S.join('');

  // 「多读」里的字如果已经归到某个错读片段，就不再重复展示
  const heardChars = new Set();
  for (const r of runs) for (const c of r.heard) heardChars.add(c);
  let extraText = best.extra;
  if (extraText && runs.length && [...extraText].every((c) => heardChars.has(c))) extraText = '';

  const wrongRuns = runs.filter((r) => r.status === 'wrong').slice(0, 2);
  if (wrongRuns.length && acc < 0.93) {
    advice.push(
      `有 ${runs.filter((r) => r.status === 'wrong').length} 处读成了别的音：` +
        wrongRuns.map((x) => `「${x.target}」→「${x.heard}」`).join('、') +
        '。先把这几个词单独念准，再放回整句里。'
    );
  }

  if (tKana.includes('っ') && !said.includes('っ') && runs.length) {
    advice.push('促音「っ」没读出来：它不发音，而是「憋住一拍再放开」，比如「きって」中间要有一小段停顿。');
  }
  if (tKana.includes('ー') && !said.includes('ー') && runs.length) {
    advice.push('长音「ー」要拖长一拍，「コーヒー」是 こ・お・ひ・い 四拍，别读成三拍。');
  }

  const dakuHit = DAKU_PAIRS.find(
    ([vo, da]) => tKana.includes(da) && !said.includes(da) && said.includes(vo)
  );
  if (dakuHit) {
    advice.push(`浊音「${dakuHit[1]}」被读成了清音「${dakuHit[0]}」：发「${dakuHit[1]}」时摸一下喉咙，声带要振动。`);
  }

  const rRow = ['ら', 'り', 'る', 'れ', 'ろ'].filter((c) => tKana.includes(c));
  if (rRow.length && runs.some((r) => rRow.some((c) => r.target.includes(c)))) {
    advice.push('ら行不要读成汉语的「l」或「r」：舌尖轻弹上齿龈一下，像中文「啦」的开头，但更轻更短。');
  }

  if (rateRatio !== null && rateRatio < 0.62) {
    advice.push('语速明显偏快，句子被「吞」掉了。先放慢到每个假名都听得清，再逐步提速。');
  } else if (rateRatio !== null && rateRatio > 2.0) {
    advice.push('语速偏慢、拖得比较长。试着按「一拍一个假名」的节奏读，会更自然。');
  }
  if ((vad?.pauseCount || 0) >= 2) {
    advice.push('中途停顿有点多。建议先以短句为单位练熟，再连成整句，停顿放在逗号处。');
  }

  if (comp < 0.72) {
    advice.push(`有 ${Math.round((1 - comp) * 100)}% 的内容没读到。建议点下面的「逐句跟读」，一句一句过。`);
  } else if (acc < 0.78) {
    advice.push('整体读到了，但有不少字音被替换。对照下面标红的地方，先只练这几个词。');
  }

  if (extraText && extraText.length >= 2 && hasCJK(extraText)) {
    advice.push('检测到像「汉字直读」的发音。日语汉字要按假名读，比如「今日」读「きょう」而不是中文音。');
  }

  if (!advice.length) {
    advice.push(
      total >= 90
        ? '非常棒，发音和节奏都很到位。可以试着提高一点语速，练自然语调。'
        : '基本读对了。注意句尾的「です・ます」不要往上扬，听起来会更自然。'
    );
  }

  return {
    asrOk: true,
    hasSpeech: true,
    acc: Math.round(acc * 100),
    comp: Math.round(comp * 100),
    flu: flu === null ? null : Math.round(flu * 100),
    total,
    grade,
    marks,
    runs,
    extraText,
    stats: { targetLen: L, spokenLen: S.length, matched: best.M, rateRatio },
    advice: advice.slice(0, 4)
  };
}

/**
 * 拿不到识别文本时的兜底评分。
 * 只看录音本身的声学特征：读了多久、停顿几次、有没有声音。
 * 「发音准确度」必须靠文字对齐，这里返回 null，界面上显示 —，不编造分数。
 */
export function scoreAcoustic({ targetText, targetKana, vad, inputPeak }) {
  const mora = moraLength(targetKana, targetText);
  const voicedMs = Math.max(0, (vad && vad.voicedMs) || 0);
  const pauseCount = Math.max(0, (vad && vad.pauseCount) || 0);
  // 正常语速约每个莫拉 135ms
  const expectedMs = Math.max(240, mora * 135);
  const ratio = voicedMs / expectedMs;

  // 完整度：读出来的时长相对「正常读完」的比例
  const comp = clamp(Math.min(1, ratio / 0.92));

  // 流利度：节奏接近正常语速 + 停顿扣分
  let rateScore;
  if (ratio < 0.45) rateScore = 0.45;
  else if (ratio < 0.7) rateScore = 0.72;
  else if (ratio <= 1.55) rateScore = 1;
  else if (ratio <= 2.2) rateScore = 0.8;
  else rateScore = 0.6;
  const pausePenalty = Math.min(0.3, pauseCount * 0.08);
  const flu = clamp(rateScore - pausePenalty, 0.15, 1);

  // 只在「时长 + 停顿」两项上最多也只能给到 90：准确度没验证过，不该出现满分
  const total = Math.min(90, Math.round(clamp((0.55 * flu + 0.45 * comp) * 100, 0, 100)));
  const grade = total >= 86 ? 'A' : total >= 74 ? 'B' : total >= 60 ? 'C' : 'D';

  const pct = Math.round(ratio * 100);
  const advice = [];
  if (ratio < 0.6) advice.push(`这次只读出示范时长的 ${pct}%，像是只念了半句，或者后半句声音太小没录进去。`);
  else if (ratio > 1.8) advice.push(`这次用了示范时长 ${pct}% 的时间，节奏偏慢。试着按「一拍一个假名」读顺。`);
  else if (ratio > 1.35) advice.push('整体读完了，但尾音拖得偏长，句尾稍微收一下会更自然。');

  if (pauseCount >= 2) advice.push(`中间停顿了 ${pauseCount} 次，建议先把句子拆成两段练熟，再把停顿放到逗号处。`);
  if (typeof inputPeak === 'number' && inputPeak < 0.02) advice.push('录音音量偏小，把手机拿近一点、用正常说话的音量再读一次。');
  if (!advice.length) advice.push('节奏听起来是完整的。想确认每个音读准没读准，需要能识别文字的浏览器。');

  advice.push('本次没拿到文字，所以「发音准确度」和逐字标红算不了——这一栏不是 0 分，是没法判断。');

  return {
    asrOk: false,
    acoustic: true,
    hasSpeech: true,
    acc: null,
    comp: Math.round(comp * 100),
    flu: Math.round(flu * 100),
    total,
    grade,
    marks: [],
    runs: [],
    extraText: '',
    stats: { mora, voicedMs, expectedMs, ratio, pauseCount },
    advice: advice.slice(0, 4)
  };
}
