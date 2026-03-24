// ==UserScript==
// @name         Telegram Media Batch Downloader
// @name:zh-CN   Telegram 媒体批量下载器
// @version      1.0
// @namespace    https://github.com/zhouc94/Telegram-Media-Downloader
// @description  Batch download with folder picker and auto-traverse
// @description:zh-CN 批量下载 · 支持选择保存文件夹 · 自动翻页遍历
// @author       Nestor Qin (modified for batch download)
// @license      GNU GPLv3
// @match        https://web.telegram.org/*
// @match        https://webk.telegram.org/*
// @match        https://webz.telegram.org/*
// @icon         https://img.icons8.com/color/452/telegram-app--v5.png
// @grant        unsafeWindow
// ==/UserScript==

(function () {
  'use strict';

  // ─── Logger ───────────────────────────────────────────────────────────────
  const logger = {
    info:  (msg, f) => console.log(`[TelBatch] ${f ? f + ': ' : ''}${msg}`),
    error: (msg, f) => console.error(`[TelBatch] ${f ? f + ': ' : ''}${msg}`),
  };

  // ─── Constants ────────────────────────────────────────────────────────────
  const contentRangeRegex = /^bytes (\d+)-(\d+)\/(\d+)$/;
  const REFRESH_DELAY     = 600;
  const MAX_CONCURRENT    = 3;

  // ─── Save settings ────────────────────────────────────────────────────────
  // dirHandle: FileSystemDirectoryHandle | null  (File System Access API)
  // prefix:    string  (filename prefix for browser-default-folder fallback)
  let dirHandle  = null;   // selected folder handle
  let filePrefix = '';     // e.g. "channel_name_"

  // ─── Auto-traverse state ──────────────────────────────────────────────────
  let autoTraversing   = false;
  let traverseLimit    = 0;
  let traverseCount    = 0;
  let traverseDelay    = 1200;
  let stopTraverseFlag = false;

  // ─── Collected media store ────────────────────────────────────────────────
  const collectedMedia = new Map();

  // ─── Utilities ────────────────────────────────────────────────────────────
  const sleep = ms => new Promise(r => setTimeout(r, ms));

  const hashCode = s => {
    let h = 0;
    for (let i = 0; i < s.length; i++) h = ((h << 5) - h + s.charCodeAt(i)) | 0;
    return (h >>> 0).toString(36);
  };

  const addMedia = (url, type) => {
    if (!url || collectedMedia.has(url)) return false;
    collectedMedia.set(url, { type, addedAt: Date.now() });
    updateFloatBtn();
    return true;
  };

  // Build the final filename: prefix + hash + ext
  const buildFileName = (url, ext) => {
    const base = hashCode(url);
    const p    = filePrefix.trim().replace(/[/\\:*?"<>|]/g, '_'); // sanitize
    return (p ? p + '_' : '') + base + '.' + ext;
  };

  // ─── Folder picker (File System Access API) ───────────────────────────────
  const supportsDirectoryPicker = () =>
    typeof window.showDirectoryPicker === 'function' ||
    typeof (typeof unsafeWindow !== 'undefined' ? unsafeWindow.showDirectoryPicker : undefined) === 'function';

  const pickFolder = async () => {
    const picker = (typeof unsafeWindow !== 'undefined' && unsafeWindow.showDirectoryPicker)
      ? unsafeWindow.showDirectoryPicker.bind(unsafeWindow)
      : window.showDirectoryPicker?.bind(window);

    if (!picker) {
      showToast('当前浏览器不支持文件夹选择，将使用前缀模式');
      return false;
    }
    try {
      dirHandle = await picker({ mode: 'readwrite' });
      updateFolderUI();
      showToast(`✅ 已选择文件夹：${dirHandle.name}`);
      logger.info('Folder selected: ' + dirHandle.name);
      return true;
    } catch (e) {
      if (e.name !== 'AbortError') logger.error(e);
      return false;
    }
  };

  const clearFolder = () => {
    dirHandle = null;
    updateFolderUI();
  };

  // Write a blob directly into the selected folder
  const writeToFolder = async (blob, fileName) => {
    if (!dirHandle) return false;
    try {
      const fileHandle = await dirHandle.getFileHandle(fileName, { create: true });
      const writable   = await fileHandle.createWritable();
      await writable.write(blob);
      await writable.close();
      logger.info('Saved to folder: ' + fileName);
      return true;
    } catch (e) {
      logger.error('writeToFolder failed: ' + e.message);
      return false;
    }
  };

  // Fallback: trigger browser's Save dialog via <a download>
  const triggerBrowserDownload = (blob, fileName) => {
    const url = URL.createObjectURL(blob);
    const a   = Object.assign(document.createElement('a'), { href: url, download: fileName });
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  };

  // Unified save: folder first, then fallback
  const saveBlob = async (blob, fileName) => {
    if (dirHandle) {
      const ok = await writeToFolder(blob, fileName);
      if (ok) return;
    }
    triggerBrowserDownload(blob, fileName);
  };

  // For images (url → fetch → blob → save)
  const saveImageUrl = async (url, fileName) => {
    if (dirHandle) {
      try {
        const res  = await fetch(url);
        const blob = await res.blob();
        await writeToFolder(blob, fileName);
        return;
      } catch (e) { logger.error(e); }
    }
    // Fallback: direct <a> click (browser may open save dialog for cross-origin)
    const a = Object.assign(document.createElement('a'), { href: url, download: fileName });
    document.body.appendChild(a); a.click(); document.body.removeChild(a);
  };

  // ─── Intercept fetch → collect video/audio stream URLs ───────────────────
  const originalFetch = window.fetch.bind(window);
  window.fetch = function (...args) {
    const url = typeof args[0] === 'string' ? args[0] : args[0]?.url || '';
    if (url.includes('/stream/') || url.includes('tgcalls')) {
      return originalFetch(...args).then(res => {
        const clone = res.clone();
        const ct = res.headers.get('Content-Type') || '';
        if (ct.startsWith('video/')) addMedia(url, 'video');
        else if (ct.startsWith('audio/')) addMedia(url, 'audio');
        return clone;
      });
    }
    return originalFetch(...args);
  };

  // ─── Find the next navigation button ─────────────────────────────────────
  const findNextBtn = () => {
    const selectors = [
      '#MediaViewer .navigation-next',
      '#MediaViewer [class*="NavigationRight"]',
      '#MediaViewer [class*="navigation-right"]',
      '.media-viewer-whole .navigation-next',
      '.media-viewer-whole [class*="nav-right"]',
    ];
    for (const sel of selectors) {
      const el = document.querySelector(sel);
      if (el) return el;
    }
    return null;
  };

  const getCurrentViewerUrl = () => {
    const video = document.querySelector(
      '#MediaViewer .MediaViewerSlide--active video, .media-viewer-movers video'
    );
    if (video?.currentSrc) return video.currentSrc;
    const img = document.querySelector(
      '#MediaViewer .MediaViewerSlide--active .MediaViewerContent img, .media-viewer-movers img.thumbnail'
    );
    return img?.src || null;
  };

  const clickNext = () => {
    const btn = findNextBtn();
    if (btn) { btn.click(); return true; }
    const targets = [
      document.querySelector('#MediaViewer'),
      document.querySelector('.media-viewer-whole'),
      document.body, document,
    ].filter(Boolean);
    for (const t of targets) {
      t.dispatchEvent(new KeyboardEvent('keydown', {
        key: 'ArrowRight', code: 'ArrowRight',
        keyCode: 39, which: 39, bubbles: true, cancelable: true,
      }));
    }
    return true;
  };

  // ─── Auto traverse ────────────────────────────────────────────────────────
  const startAutoTraverse = async () => {
    if (autoTraversing) return;
    if (!document.querySelector('#MediaViewer, .media-viewer-whole')) {
      showToast('请先打开媒体查看器（点击任意图片/视频）');
      return;
    }
    autoTraversing   = true;
    stopTraverseFlag = false;
    traverseCount    = 0;
    setTraverseUI(true);
    showToast('▶ 开始自动翻页…');

    while (!stopTraverseFlag) {
      if (traverseLimit > 0 && traverseCount >= traverseLimit) {
        showToast(`已翻 ${traverseCount} 张，达到上限`);
        break;
      }
      collectFromViewer();
      const beforeUrl = getCurrentViewerUrl();
      clickNext();
      traverseCount++;
      updateTraverseCount();
      await sleep(traverseDelay);
      if (!document.querySelector('#MediaViewer, .media-viewer-whole')) {
        showToast('查看器已关闭，停止遍历');
        break;
      }
      const afterUrl = getCurrentViewerUrl();
      if (afterUrl && afterUrl === beforeUrl) {
        await sleep(700);
        if (getCurrentViewerUrl() === beforeUrl) {
          showToast(`已到达末尾，共遍历 ${traverseCount} 张`);
          break;
        }
      }
    }

    autoTraversing = false;
    setTraverseUI(false);
    updatePanel();
  };

  const stopAutoTraverse = () => {
    stopTraverseFlag = true;
    showToast(`■ 已停止 · 遍历 ${traverseCount} 张 · 收集 ${collectedMedia.size} 个`);
  };

  const collectFromViewer = () => {
    const aSlide = document.querySelector('#MediaViewer .MediaViewerSlide--active');
    if (aSlide) {
      const video = aSlide.querySelector('video');
      if (video?.currentSrc) addMedia(video.currentSrc, 'video');
      const img = aSlide.querySelector('.MediaViewerContent img');
      if (img?.src && !img.src.startsWith('blob:')) addMedia(img.src, 'image');
    }
    const kAspecter = document.querySelector('.media-viewer-movers .media-viewer-aspecter');
    if (kAspecter) {
      const video = kAspecter.querySelector('video');
      if (video?.src) addMedia(video.src, 'video');
      const img = kAspecter.querySelector('img.thumbnail');
      if (img?.src && !img.src.startsWith('blob:')) addMedia(img.src, 'image');
    }
  };

  // ─── Download: video ──────────────────────────────────────────────────────
  const tel_download_video = async (url) => {
    let _blobs = [], _next_offset = 0, _total_size = null;
    let ext = 'mp4', fileName;
    try {
      const meta = JSON.parse(decodeURIComponent(url.split('/').pop()));
      fileName = meta.fileName;
    } catch {}
    if (!fileName) fileName = buildFileName(url, ext);

    const fetchPart = () => fetch(url, {
      method: 'GET', headers: { Range: `bytes=${_next_offset}-` }
    }).then(res => {
      if (![200, 206].includes(res.status)) throw new Error('Bad status: ' + res.status);
      const ct = res.headers.get('Content-Type').split(';')[0];
      if (!ct.startsWith('video/')) throw new Error('Not video: ' + ct);
      ext      = ct.split('/')[1];
      fileName = buildFileName(url, ext);
      const m  = res.headers.get('Content-Range').match(contentRangeRegex);
      _next_offset = parseInt(m[2]) + 1;
      _total_size  = parseInt(m[3]);
      updateVideoProgress(url, Math.round(_next_offset * 100 / _total_size));
      return res.blob();
    }).then(blob => { _blobs.push(blob); })
    .then(async () => {
      if (_next_offset < _total_size) return fetchPart();
      const blob = new Blob(_blobs, { type: 'video/mp4' });
      await saveBlob(blob, fileName);
      markDone(url);
    }).catch(e => { logger.error(e); markFailed(url); });

    return fetchPart();
  };

  // ─── Download: audio ──────────────────────────────────────────────────────
  const tel_download_audio = async (url) => {
    let _blobs = [], _next_offset = 0, _total_size = null;
    const fileName = buildFileName(url, 'ogg');

    const fetchPart = () => fetch(url, {
      method: 'GET', headers: { Range: `bytes=${_next_offset}-` }
    }).then(res => {
      if (![200, 206].includes(res.status)) throw new Error('Bad status');
      const m = res.headers.get('Content-Range').match(contentRangeRegex);
      _next_offset = parseInt(m[2]) + 1;
      _total_size  = parseInt(m[3]);
      return res.blob();
    }).then(blob => { _blobs.push(blob); })
    .then(async () => {
      if (_next_offset < _total_size) return fetchPart();
      const blob = new Blob(_blobs, { type: 'audio/ogg' });
      await saveBlob(blob, fileName);
      markDone(url);
    }).catch(e => { logger.error(e); markFailed(url); });

    return fetchPart();
  };

  // ─── Download: image ──────────────────────────────────────────────────────
  const tel_download_image = async (url) => {
    const fileName = buildFileName(url, 'jpeg');
    await saveImageUrl(url, fileName);
    markDone(url);
  };

  // ─── Batch download queue ─────────────────────────────────────────────────
  let activeDownloads = 0;

  const triggerDownload = async (url, type) => {
    if (type === 'video') await tel_download_video(url);
    else if (type === 'audio') await tel_download_audio(url);
    else await tel_download_image(url);
    activeDownloads--;
  };

  const batchDownloadAll = async () => {
    const items = [...collectedMedia.entries()].filter(([, v]) => !v.done && !v.failed);
    if (items.length === 0) { showToast('没有可下载的媒体'); return; }
    showToast(`开始下载 ${items.length} 个文件…`);
    const queue = [...items];
    const runNext = async () => {
      if (queue.length === 0) return;
      const [url, meta] = queue.shift();
      activeDownloads++;
      triggerDownload(url, meta.type).then(runNext);
      await sleep(300);
      if (activeDownloads < MAX_CONCURRENT) runNext();
    };
    for (let i = 0; i < MAX_CONCURRENT; i++) { runNext(); await sleep(200); }
  };

  // ─── Progress tracking ────────────────────────────────────────────────────
  const videoProgress = {};
  const updateVideoProgress = (url, pct) => { videoProgress[url] = pct; updatePanel(); };
  const markDone   = url => { const m = collectedMedia.get(url); if (m) { m.done = true;   m.failed = false; } updatePanel(); updateFloatBtn(); };
  const markFailed = url => { const m = collectedMedia.get(url); if (m) { m.failed = true; } updatePanel(); };

  // ─── UI: float button ─────────────────────────────────────────────────────
  const floatBtn = document.createElement('div');
  floatBtn.id = 'tel-batch-float';
  floatBtn.innerHTML = `<div style="font-size:22px">⬇</div><div id="tel-batch-count" style="margin-top:1px;font-size:11px">0/0</div>`;
  Object.assign(floatBtn.style, {
    position:'fixed', bottom:'90px', right:'20px',
    width:'56px', height:'56px', borderRadius:'50%',
    background:'linear-gradient(135deg,#2AABEE,#1a7abf)',
    color:'white', display:'flex', flexDirection:'column',
    alignItems:'center', justifyContent:'center',
    cursor:'pointer', zIndex:'99999',
    boxShadow:'0 4px 16px rgba(42,171,238,0.5)',
    fontFamily:'sans-serif', userSelect:'none', transition:'transform 0.15s',
  });
  floatBtn.addEventListener('mouseenter', () => floatBtn.style.transform='scale(1.1)');
  floatBtn.addEventListener('mouseleave', () => floatBtn.style.transform='scale(1)');
  floatBtn.addEventListener('click', () => togglePanel());
  document.body.appendChild(floatBtn);

  const updateFloatBtn = () => {
    const total = collectedMedia.size;
    const done  = [...collectedMedia.values()].filter(v => v.done).length;
    floatBtn.querySelector('#tel-batch-count').textContent = `${done}/${total}`;
  };

  // ─── UI: panel ────────────────────────────────────────────────────────────
  const panel = document.createElement('div');
  panel.id = 'tel-batch-panel';
  Object.assign(panel.style, {
    position:'fixed', bottom:'160px', right:'20px',
    width:'350px', maxHeight:'640px',
    background:'#1e2837', borderRadius:'16px',
    color:'#e8f0fe', fontFamily:'sans-serif',
    boxShadow:'0 8px 32px rgba(0,0,0,0.6)',
    zIndex:'99999', overflow:'hidden',
    display:'none', flexDirection:'column',
    border:'1px solid rgba(42,171,238,0.3)',
  });

  panel.innerHTML = `
    <!-- Header -->
    <div style="padding:14px 16px;background:linear-gradient(135deg,#2AABEE22,#1a2030);
      display:flex;align-items:center;justify-content:space-between;
      border-bottom:1px solid rgba(255,255,255,0.07);flex-shrink:0;">
      <span style="font-weight:700;font-size:15px">📥 批量下载 v4</span>
      <div style="display:flex;gap:8px;align-items:center;">
        <button id="tel-clear-btn" style="background:rgba(255,255,255,0.08);border:none;color:#aaa;
          border-radius:8px;padding:4px 10px;cursor:pointer;font-size:12px;">清空</button>
        <button id="tel-close-btn" style="background:none;border:none;color:#aaa;font-size:20px;
          cursor:pointer;line-height:1;padding:0 4px;">×</button>
      </div>
    </div>

    <!-- ① Save location section -->
    <div style="padding:12px 16px;background:rgba(255,200,50,0.06);
      border-bottom:1px solid rgba(255,255,255,0.06);flex-shrink:0;">
      <div style="font-size:12px;color:#e8c84a;margin-bottom:8px;font-weight:700;letter-spacing:0.5px;">
        📁 保存位置
      </div>

      <!-- Folder picker row -->
      <div style="display:flex;gap:8px;align-items:center;margin-bottom:8px;">
        <button id="tel-pick-folder-btn" style="flex:1;padding:7px 10px;border-radius:8px;border:none;
          background:linear-gradient(135deg,#e8c84a,#b89a20);color:#1a1a00;
          font-size:12px;font-weight:700;cursor:pointer;">
          📂 选择文件夹
        </button>
        <button id="tel-clear-folder-btn" style="padding:7px 10px;border-radius:8px;border:none;
          background:rgba(255,255,255,0.08);color:#aaa;font-size:12px;cursor:pointer;display:none;">
          ✕ 取消
        </button>
      </div>

      <!-- Folder status badge -->
      <div id="tel-folder-status" style="font-size:11px;color:#8aa;
        padding:5px 8px;background:rgba(0,0,0,0.2);border-radius:6px;
        border:1px solid rgba(255,255,255,0.06);word-break:break-all;min-height:24px;
        display:flex;align-items:center;gap:6px;">
        <span>📂</span>
        <span id="tel-folder-name">未选择 — 将使用浏览器默认下载文件夹</span>
      </div>

      <!-- Filename prefix row -->
      <div style="display:flex;gap:8px;align-items:center;margin-top:8px;">
        <label style="font-size:12px;color:#8aa;white-space:nowrap;flex-shrink:0;">文件名前缀</label>
        <input id="tel-prefix-input" type="text" placeholder="可选，如：channel_name" value=""
          style="flex:1;background:#0d1724;border:1px solid rgba(42,171,238,0.3);color:#e8f0fe;
          border-radius:6px;padding:5px 8px;font-size:12px;outline:none;"/>
      </div>
      <div style="font-size:10px;color:#556;margin-top:4px;">
        前缀 + 随机ID + 扩展名，方便按频道归类到同一文件夹
      </div>
    </div>

    <!-- ② Auto-traverse section -->
    <div style="padding:12px 16px;background:rgba(42,171,238,0.07);
      border-bottom:1px solid rgba(255,255,255,0.06);flex-shrink:0;">
      <div style="font-size:12px;color:#7bc8e8;margin-bottom:8px;font-weight:700;letter-spacing:0.5px;">
        🤖 自动翻页遍历
      </div>
      <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin-bottom:8px;">
        <label style="font-size:12px;color:#8aa;">翻页间隔</label>
        <input id="tel-delay-input" type="number" value="1200" min="500" max="10000" step="100"
          style="width:68px;background:#0d1724;border:1px solid rgba(42,171,238,0.4);color:#e8f0fe;
          border-radius:6px;padding:4px 6px;font-size:12px;"/>
        <span style="font-size:11px;color:#6aa;">ms</span>
        <label style="font-size:12px;color:#8aa;">最多张数</label>
        <input id="tel-limit-input" type="number" value="0" min="0"
          style="width:56px;background:#0d1724;border:1px solid rgba(42,171,238,0.4);color:#e8f0fe;
          border-radius:6px;padding:4px 6px;font-size:12px;" placeholder="0"/>
        <span style="font-size:11px;color:#6aa;">0=不限</span>
      </div>
      <div style="display:flex;gap:8px;">
        <button id="tel-traverse-btn" style="flex:1;padding:9px;border-radius:8px;border:none;
          background:linear-gradient(135deg,#43b89c,#2a8a72);color:white;font-size:13px;
          font-weight:700;cursor:pointer;">▶ 开始自动翻页</button>
        <button id="tel-stop-btn" style="flex:1;padding:9px;border-radius:8px;border:none;
          background:#b04040;color:white;font-size:13px;font-weight:700;cursor:pointer;display:none;">
          ■ 停止</button>
      </div>
      <div id="tel-traverse-status" style="font-size:11px;color:#5bb;margin-top:6px;min-height:15px;"></div>
    </div>

    <!-- ③ Stats -->
    <div id="tel-panel-stats" style="padding:7px 16px;font-size:12px;color:#8aa;
      background:rgba(0,0,0,0.15);border-bottom:1px solid rgba(255,255,255,0.05);flex-shrink:0;">
      打开媒体查看器后开始收集
    </div>

    <!-- ④ List -->
    <div id="tel-panel-list" style="flex:1;overflow-y:auto;max-height:180px;padding:4px 0;"></div>

    <!-- ⑤ Footer -->
    <div style="padding:12px 16px;border-top:1px solid rgba(255,255,255,0.07);flex-shrink:0;">
      <button id="tel-download-all-btn" style="width:100%;padding:11px;border-radius:10px;border:none;
        background:linear-gradient(135deg,#2AABEE,#1a7abf);color:white;font-size:14px;
        font-weight:700;cursor:pointer;box-shadow:0 2px 12px rgba(42,171,238,0.4);">
        ⬇ 一键下载全部
      </button>
    </div>
  `;

  document.body.appendChild(panel);

  // ── Wire up folder picker ──
  panel.querySelector('#tel-pick-folder-btn').onclick = async () => {
    await pickFolder();
  };
  panel.querySelector('#tel-clear-folder-btn').onclick = () => {
    clearFolder();
  };
  panel.querySelector('#tel-prefix-input').addEventListener('input', e => {
    filePrefix = e.target.value;
  });

  // ── Wire up other buttons ──
  panel.querySelector('#tel-close-btn').onclick    = () => togglePanel(false);
  panel.querySelector('#tel-clear-btn').onclick    = () => { collectedMedia.clear(); updatePanel(); updateFloatBtn(); };
  panel.querySelector('#tel-download-all-btn').onclick = batchDownloadAll;
  panel.querySelector('#tel-traverse-btn').onclick = () => {
    traverseDelay = parseInt(panel.querySelector('#tel-delay-input').value) || 1200;
    traverseLimit = parseInt(panel.querySelector('#tel-limit-input').value) || 0;
    startAutoTraverse();
  };
  panel.querySelector('#tel-stop-btn').onclick = stopAutoTraverse;

  // ── Folder UI update ──
  const updateFolderUI = () => {
    const nameEl     = panel.querySelector('#tel-folder-name');
    const clearBtn   = panel.querySelector('#tel-clear-folder-btn');
    const pickBtn    = panel.querySelector('#tel-pick-folder-btn');
    if (dirHandle) {
      nameEl.textContent = '✅ ' + dirHandle.name;
      nameEl.style.color = '#6ecf6e';
      clearBtn.style.display = 'block';
      pickBtn.textContent    = '🔄 更换文件夹';
    } else {
      nameEl.textContent = '未选择 — 将使用浏览器默认下载文件夹';
      nameEl.style.color = '#8aa';
      clearBtn.style.display = 'none';
      pickBtn.textContent    = '📂 选择文件夹';
    }
  };

  const setTraverseUI = (running) => {
    panel.querySelector('#tel-traverse-btn').style.display = running ? 'none' : 'block';
    panel.querySelector('#tel-stop-btn').style.display     = running ? 'block' : 'none';
  };

  const updateTraverseCount = () => {
    panel.querySelector('#tel-traverse-status').textContent =
      `已翻页 ${traverseCount} 次 · 已收集 ${collectedMedia.size} 个媒体`;
  };

  let panelVisible = false;
  const togglePanel = (force) => {
    panelVisible = force !== undefined ? force : !panelVisible;
    panel.style.display = panelVisible ? 'flex' : 'none';
    if (panelVisible) updatePanel();
  };

  const updatePanel = () => {
    const list   = panel.querySelector('#tel-panel-list');
    const stats  = panel.querySelector('#tel-panel-stats');
    const total  = collectedMedia.size;
    const done   = [...collectedMedia.values()].filter(v => v.done).length;
    const failed = [...collectedMedia.values()].filter(v => v.failed).length;

    stats.textContent = total === 0
      ? '打开媒体查看器后开始收集'
      : `已收集 ${total} 个 · 已下载 ${done} · 失败 ${failed}`;

    list.innerHTML = '';
    [...collectedMedia.entries()].reverse().forEach(([url, meta]) => {
      const row = document.createElement('div');
      Object.assign(row.style, {
        display:'flex', alignItems:'center', gap:'10px',
        padding:'6px 16px', borderBottom:'1px solid rgba(255,255,255,0.04)', fontSize:'12px',
      });
      const icon = { video:'🎬', audio:'🎵', image:'🖼️' }[meta.type] || '📄';
      const shortUrl = url.split('/').pop().substring(0, 24) + '…';
      const pct = videoProgress[url];
      let statusColor = '#8aa', statusText = '待下载';
      if (meta.done)   { statusColor = '#6ecf6e'; statusText = '完成'; }
      if (meta.failed) { statusColor = '#e06060'; statusText = '失败'; }
      if (!meta.done && !meta.failed && pct !== undefined) { statusColor = '#2AABEE'; statusText = pct + '%'; }
      row.innerHTML = `
        <span style="font-size:15px">${icon}</span>
        <span style="flex:1;color:#b0c4de;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${shortUrl}</span>
        <span style="color:${statusColor};min-width:44px;text-align:right">${statusText}</span>
        <span class="tel-row-dl" style="cursor:pointer;color:#2AABEE;font-size:14px;flex-shrink:0" title="单独下载">⬇</span>
      `;
      row.querySelector('.tel-row-dl').onclick = () => triggerDownload(url, meta.type);
      list.appendChild(row);
    });
  };

  // ─── Toast ────────────────────────────────────────────────────────────────
  const showToast = (msg) => {
    let t = document.getElementById('tel-batch-toast');
    if (!t) {
      t = document.createElement('div');
      t.id = 'tel-batch-toast';
      Object.assign(t.style, {
        position:'fixed', bottom:'170px', right:'20px',
        background:'#1e2837', color:'#e8f0fe', borderRadius:'10px',
        padding:'10px 16px', fontSize:'13px', zIndex:'100000',
        boxShadow:'0 4px 16px rgba(0,0,0,0.4)', maxWidth:'280px',
        border:'1px solid rgba(42,171,238,0.3)', transition:'opacity 0.3s', pointerEvents:'none',
      });
      document.body.appendChild(t);
    }
    t.textContent = msg;
    t.style.opacity = '1';
    clearTimeout(t._timer);
    t._timer = setTimeout(() => { t.style.opacity = '0'; }, 3500);
  };

  // ─── Background passive scan ──────────────────────────────────────────────
  setInterval(() => {
    document.querySelectorAll('.media-photo, img.PVZ8TOWS').forEach(img => {
      if (img.src && !img.src.startsWith('blob:') && img.src.startsWith('http'))
        addMedia(img.src, 'image');
    });
    document.querySelectorAll('audio').forEach(a => { if (a.src) addMedia(a.src, 'audio'); });
  }, REFRESH_DELAY);

  // Check folder picker support and show hint if unavailable
  if (!supportsDirectoryPicker()) {
    setTimeout(() => {
      panel.querySelector('#tel-pick-folder-btn').style.opacity = '0.4';
      panel.querySelector('#tel-pick-folder-btn').title = '当前浏览器不支持，请使用 Chrome/Edge';
    }, 500);
  }

  logger.info('Telegram Batch Downloader v4.0 loaded ✓');
})();