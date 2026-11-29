import { renderHome } from './views/home.js';
import { renderScene } from './views/scene.js';
import { renderTextbook } from './views/textbook.js';
import { renderLesson } from './views/lesson.js';
import { renderRecords } from './views/records.js';
import { openSettings } from './views/settings.js';
import { tts } from './speech.js';
import { isModelCached, isLocalAsrSupported, warmUp, localState } from './asr-local.js';
import { getSettings } from './store.js';
import { toast } from './ui.js';

const app = document.getElementById('app');

function route() {
  const raw = location.hash.replace(/^#/, '') || '/';
  const parts = raw.split('/').filter(Boolean);

  tts.stop();
  // 课文详情页也算「课本」这一栏
  const navKey = parts[0] === 'lesson' ? 'textbook' : parts[0] || 'home';
  document.querySelectorAll('.nav a').forEach((a) => {
    const key = a.getAttribute('href').replace('#/', '') || 'home';
    a.classList.toggle('active', key === navKey);
  });

  if (parts[0] === 'scene' && parts[1]) renderScene(app, parts[1], parts[2]);
  else if (parts[0] === 'textbook') renderTextbook(app);
  else if (parts[0] === 'lesson' && parts[1]) renderLesson(app, parts[1]);
  else if (parts[0] === 'records') renderRecords(app);
  else renderHome(app);

  window.scrollTo({ top: 0, behavior: 'instant' in window ? 'instant' : 'auto' });
}

window.addEventListener('hashchange', route);

document.getElementById('settingsBtn').addEventListener('click', () => {
  openSettings(() => {
    // 设置变更后重绘当前页，让开关立即生效
    route();
  });
});

route();

/* 启动提示 */
setTimeout(() => {
  if (!tts.supported) {
    toast('当前浏览器不支持语音朗读，示范发音不可用');
  } else if (!tts.hasJapanese) {
    toast('系统里没找到日语语音包，示范发音可能不标准');
  }
}, 1600);

/* 模型已经在本地存过的话，开机就在后台把它解压加载好。
   解压 48MB 要好几秒（手机更久），放到用户点麦克风的时候做，就会像「卡住」。
   没有存档就什么都不做 —— 下载必须由用户点麦克风触发，不替人偷偷跑流量。 */
if (isLocalAsrSupported() && getSettings().asrMode !== 'browser') {
  isModelCached()
    .then((cached) => {
      if (!cached) return;
      const kick = () => {
        if (localState.phase === 'idle') warmUp();
      };
      if ('requestIdleCallback' in window) requestIdleCallback(kick, { timeout: 2500 });
      else setTimeout(kick, 1200);
    })
    .catch(() => {});
}

/* 方便调试 */
window.__kotoba = { tts };
