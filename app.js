let D = window.DOLL_WORKBENCH_DATA;
let catMap = Object.fromEntries((D.categories || []).map(c => [c.id, c]));

const FAV_KEY = 'doll_wb_favs_v1';
const VIS_OVERRIDE_KEY = 'doll_wb_vis_v1';
const GH_CFG_KEY = 'doll_wb_github_cfg_v1';
const DATA_CHECK_KEY = 'doll_wb_last_data_check_v1';

function safeGetStorage(storage, key, fallback) {
  try { return storage.getItem(key) ?? fallback; } catch (e) { return fallback; }
}
function safeSetStorage(storage, key, val) {
  try { storage.setItem(key, val); } catch (e) {}
}
function safeRemoveStorage(storage, key) {
  try { storage.removeItem(key); } catch (e) {}
}

const favs = JSON.parse(safeGetStorage(localStorage, FAV_KEY, '{}') || '{}');
const visOverrides = JSON.parse(safeGetStorage(localStorage, VIS_OVERRIDE_KEY, '{}') || '{}');
let ghCfg = JSON.parse(safeGetStorage(localStorage, GH_CFG_KEY, 'null') || 'null') || {
  repo: (D.meta && D.meta.defaultGithubRepo) || '',
  branch: 'main',
  token: ''
};
if (!ghCfg.repo && D.meta && D.meta.defaultGithubRepo) ghCfg.repo = D.meta.defaultGithubRepo;

let activeTab = 'looks';
let activeCat = 'all';
let activeWikiGroup = 'all';
let audienceMode = false;
let favOnly = false;
let searchQuery = '';
let currentBriefingIdx = 0;

let cloudUserLooks = [];
let localDbLooks = [];
let cachedAllLooks = null;
let filteredLooksList = [];
let renderedLookCount = 0;
const LOOK_PAGE_SIZE = 16;
let lookObserver = null;

// Lazy tab rendering tracking so hidden tabs never block first paint or compete for bandwidth
const tabDirty = {
  looks: true,
  news: true,
  wiki: true,
  radar: true
};

let draftImageDataUrl = '';
let draftPalette = ['#d96b52', '#f5efe6', '#8c7d72', '#4f7f6b'];

/* ---------------- IndexedDB for Local High-Capacity Photos ---------------- */
const DB_NAME = 'DollWorkbenchPhotoDB';
const STORE_NAME = 'user_looks';

function openPhotoDB() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = e => {
      const db = e.target.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME, { keyPath: 'id' });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function dbGetAllLooks() {
  try {
    const db = await openPhotoDB();
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const req = tx.objectStore(STORE_NAME).getAll();
      req.onsuccess = () => resolve((req.result || []).sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0)));
      req.onerror = () => reject(req.error);
    });
  } catch (e) {
    return [];
  }
}

async function dbPutLook(item) {
  const db = await openPhotoDB();
  return await new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readwrite');
    tx.objectStore(STORE_NAME).put(item);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

async function dbDeleteLook(id) {
  const db = await openPhotoDB();
  return await new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readwrite');
    tx.objectStore(STORE_NAME).delete(id);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

/* ---------------- Image Compression + Auto 5-Color Palette ---------------- */
function processImageFile(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const img = new Image();
      img.onload = () => {
        const maxW = 840;
        let w = img.width;
        let h = img.height;
        if (w > maxW) {
          h = Math.round(h * (maxW / w));
          w = maxW;
        }
        const canvas = document.createElement('canvas');
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext('2d');
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, w, h);
        ctx.drawImage(img, 0, 0, w, h);
        const dataUrl = canvas.toDataURL('image/jpeg', 0.78);
        const palette = extractPaletteFromImage(img);
        resolve({ dataUrl, palette, width: w, height: h });
      };
      img.onerror = reject;
      img.src = reader.result;
    };
    reader.onerror = reject;
    reader.readAsDataURL(file);
  });
}

function extractPaletteFromImage(img) {
  const c = document.createElement('canvas');
  const s = 48;
  c.width = s;
  c.height = s;
  const ctx = c.getContext('2d');
  ctx.drawImage(img, 0, 0, s, s);
  const data = ctx.getImageData(0, 0, s, s).data;
  const buckets = {};
  for (let i = 0; i < data.length; i += 4) {
    if (data[i + 3] < 200) continue;
    const r = Math.round(data[i] / 32) * 32;
    const g = Math.round(data[i + 1] / 32) * 32;
    const b = Math.round(data[i + 2] / 32) * 32;
    const key = `${Math.min(255, r)},${Math.min(255, g)},${Math.min(255, b)}`;
    buckets[key] = (buckets[key] || 0) + 1;
  }
  const sorted = Object.entries(buckets).sort((a, b) => b[1] - a[1]);
  const picked = [];
  for (const [rgbStr] of sorted) {
    const [r, g, b] = rgbStr.split(',').map(Number);
    const tooClose = picked.some(p => Math.hypot(p[0] - r, p[1] - g, p[2] - b) < 62);
    if (!tooClose) picked.push([r, g, b]);
    if (picked.length >= 5) break;
  }
  if (!picked.length) return ['#d96b52', '#f5efe6', '#8c7d72', '#4f7f6b'];
  return picked.map(([r, g, b]) => '#' + [r, g, b].map(v => v.toString(16).padStart(2, '0')).join('').toUpperCase());
}

/* ---------------- GitHub Cloud Sync (Zero-Server, Pure Static Repo) ---------------- */
function utf8ToBase64(str) {
  return btoa(unescape(encodeURIComponent(str)));
}
function base64ToUtf8(b64) {
  return decodeURIComponent(escape(atob(b64.replace(/\n/g, ''))));
}

async function ghFetchJson(url, opts = {}) {
  const headers = Object.assign({
    'Accept': 'application/vnd.github+json',
    'Authorization': `Bearer ${ghCfg.token.trim()}`
  }, opts.headers || {});
  const res = await fetch(url, { ...opts, headers });
  const txt = await res.text();
  let json = null;
  try { json = txt ? JSON.parse(txt) : null; } catch (e) {}
  if (!res.ok) throw new Error((json && json.message) || `GitHub HTTP ${res.status}`);
  return json;
}

async function uploadLookToGitHub(item, jpegDataUrl) {
  const repo = (ghCfg.repo || '').trim();
  const branch = (ghCfg.branch || 'main').trim() || 'main';
  if (!repo || !ghCfg.token) throw new Error('未配置 GitHub 仓库或 Token');

  const imgPath = `assets/user/${item.id}.jpg`;
  const base64Img = jpegDataUrl.split(',')[1];

  await ghFetchJson(`https://api.github.com/repos/${repo}/contents/${imgPath}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      message: `Add doll look photo: ${item.title}`,
      content: base64Img,
      branch
    })
  });

  let sha = undefined;
  let list = [];
  try {
    const existing = await ghFetchJson(`https://api.github.com/repos/${repo}/contents/user_looks.json?ref=${encodeURIComponent(branch)}`);
    sha = existing.sha;
    list = JSON.parse(base64ToUtf8(existing.content));
    if (!Array.isArray(list)) list = [];
  } catch (e) {
    list = [];
  }

  const cloudItem = { ...item, image: `./${imgPath}`, syncedToCloud: true };
  delete cloudItem._searchText;
  list.unshift(cloudItem);

  await ghFetchJson(`https://api.github.com/repos/${repo}/contents/user_looks.json`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      message: `Update user_looks.json: ${item.title}`,
      content: utf8ToBase64(JSON.stringify(list, null, 2)),
      sha,
      branch
    })
  });

  return cloudItem;
}

/* ---------------- Helpers ---------------- */
function esc(s) {
  return String(s || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function showToast(msg) {
  const el = document.getElementById('toast');
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(window.__toastTimer);
  window.__toastTimer = setTimeout(() => el.classList.remove('show'), 2300);
}

function copyText(text, okMsg) {
  if (!text) return;
  const done = okMsg || '✅ 已复制到剪贴板';
  if (navigator.clipboard && window.isSecureContext) {
    navigator.clipboard.writeText(text).then(() => showToast(done)).catch(() => fallbackCopy(text, done));
  } else {
    fallbackCopy(text, done);
  }
}

function fallbackCopy(text, done) {
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.style.position = 'fixed';
  ta.style.opacity = '0';
  document.body.appendChild(ta);
  ta.focus();
  ta.select();
  try { document.execCommand('copy'); showToast(done); } catch (e) { showToast('请长按文本手动复制'); }
  document.body.removeChild(ta);
}

let isRefreshing = false;

async function hardRefresh() {
  if (isRefreshing) return;
  isRefreshing = true;
  safeRemoveStorage(sessionStorage, DATA_CHECK_KEY);

  const btn = document.getElementById('refreshBtn');
  if (btn) {
    btn.disabled = true;
    btn.textContent = '⏳ 刷新中...';
  }
  showToast('⏳ 正在拉取云端最新数据...');

  if (!location.protocol.startsWith('http')) {
    setTimeout(() => {
      if (btn) { btn.disabled = false; btn.textContent = '🔄 刷新'; }
      isRefreshing = false;
      location.reload();
    }, 250);
    return;
  }

  try {
    const bust = Date.now();
    const [htmlRes, dataRes, userRes, dbItems] = await Promise.all([
      fetch(`./?v=${bust}`, { cache: 'no-store' }).catch(() => null),
      fetch(`./data.js?v=${bust}`, { cache: 'no-store' }),
      fetch(`./user_looks.json?v=${bust}`, { cache: 'no-store' }).catch(() => null),
      dbGetAllLooks()
    ]);

    // If index.html deployed a newer frontend bundle version, do a full page upgrade
    if (htmlRes && htmlRes.ok) {
      const htmlText = await htmlRes.text();
      const verMatch = htmlText.match(/__APP_VER__\s*=\s*['"]([^'"]+)['"]/);
      if (verMatch && window.__APP_VER__ && verMatch[1] !== window.__APP_VER__) {
        const u = new URL(window.location.href);
        u.searchParams.set('v', bust);
        window.location.replace(u.toString());
        return;
      }
    }

    if (!dataRes.ok) throw new Error(`HTTP ${dataRes.status}`);
    const jsText = await dataRes.text();
    const sandbox = {};
    (new Function('window', jsText))(sandbox);
    if (sandbox.DOLL_WORKBENCH_DATA) {
      window.DOLL_WORKBENCH_DATA = sandbox.DOLL_WORKBENCH_DATA;
      D = sandbox.DOLL_WORKBENCH_DATA;
      catMap = Object.fromEntries((D.categories || []).map(c => [c.id, c]));
    }

    if (userRes && userRes.ok) {
      const arr = await userRes.json().catch(() => null);
      if (Array.isArray(arr)) cloudUserLooks = arr;
    }
    if (Array.isArray(dbItems)) {
      localDbLooks = dbItems;
    }

    invalidateLooksCache();
    portalsRendered = false;
    updateHeaderAndTicker();
    renderCatChips();
    tabDirty.looks = true;
    tabDirty.news = true;
    tabDirty.wiki = true;
    tabDirty.radar = true;
    renderActiveTabIfNeeded();

    showToast(`✅ 已同步最新云端数据（${(D.meta && D.meta.lastUpdated) || '刚刚'}）`);
  } catch (e) {
    showToast('🔄 正在强制重载最新页面...');
    const u = new URL(window.location.href);
    u.searchParams.set('v', Date.now());
    window.location.replace(u.toString());
    return;
  } finally {
    isRefreshing = false;
    if (btn) {
      btn.disabled = false;
      btn.textContent = '🔄 刷新';
    }
  }
}
window.hardRefresh = hardRefresh;

function getEffectiveVisibility(item) {
  return visOverrides[item.id] || item.visibility || 'public';
}

function invalidateLooksCache() {
  cachedAllLooks = null;
}

function getAllLooks() {
  if (cachedAllLooks) return cachedAllLooks;
  const map = new Map();
  // Prefer cloud URL entries over massive local Base64 strings when synced
  for (const x of [...cloudUserLooks, ...localDbLooks, ...(D.lookbooks || [])]) {
    if (!map.has(x.id)) map.set(x.id, x);
  }
  cachedAllLooks = Array.from(map.values());
  return cachedAllLooks;
}

// Fast cached text index: NEVER stringifies massive Base64 image data!
function buildSearchIndex(obj) {
  if (typeof obj._searchText === 'string') return obj._searchText;
  const parts = [
    obj.title,
    obj.categoryId,
    (catMap[obj.categoryId] || {}).name,
    obj.sizeLabel,
    obj.style,
    obj.breakdown,
    obj.fabricTips,
    obj.xhsQuery,
    obj.insQuery,
    obj.sourcePlatform,
    obj.sourceCredit,
    obj.date,
    obj.summary,
    obj.outfitAngle,
    obj.groupName,
    Array.isArray(obj.tags) ? obj.tags.join(' ') : '',
    Array.isArray(obj.bullets) ? obj.bullets.join(' ') : ''
  ];
  const text = parts.filter(Boolean).join(' ').toLowerCase();
  Object.defineProperty(obj, '_searchText', {
    value: text,
    enumerable: false,
    configurable: true,
    writable: true
  });
  return text;
}

function matchesSearch(obj) {
  if (!searchQuery) return true;
  return buildSearchIndex(obj).includes(searchQuery);
}
/* ---------------- Lazy Tab Rendering & Navigation ---------------- */
function renderActiveTabIfNeeded() {
  if (activeTab === 'looks' && tabDirty.looks) {
    renderLooks();
  } else if (activeTab === 'news' && tabDirty.news) {
    renderNews();
  } else if (activeTab === 'wiki' && tabDirty.wiki) {
    renderWikiChips();
    renderWiki();
  } else if (activeTab === 'radar' && tabDirty.radar) {
    renderRadar();
  }
}

function invalidateFilteredTabs() {
  tabDirty.looks = true;
  tabDirty.news = true;
  tabDirty.wiki = true;
  renderActiveTabIfNeeded();
}

function switchTab(tab) {
  activeTab = tab;
  document.querySelectorAll('.tab-btn, .mnav-btn').forEach(b => b.classList.toggle('active', b.dataset.tab === tab));
  ['looks', 'news', 'wiki', 'radar'].forEach(t => {
    document.getElementById('tab-' + t).classList.toggle('hidden', t !== tab);
  });
  renderActiveTabIfNeeded();
  window.scrollTo(0, 0);
}

function resetAll() {
  activeCat = 'all';
  favOnly = false;
  searchQuery = '';
  document.getElementById('searchInput').value = '';
  document.getElementById('favOnlyBtn').classList.remove('btn-primary');
  renderCatChips();
  tabDirty.looks = true;
  tabDirty.news = true;
  tabDirty.wiki = true;
  switchTab('looks');
  showToast('已重置到全部娃种');
}

function toggleAudienceMode() {
  audienceMode = !audienceMode;
  const btn = document.getElementById('audienceBtn');
  btn.classList.toggle('on', audienceMode);
  btn.textContent = audienceMode ? '👁️ 受众预览：开（仅公开）' : '👁️ 受众预览：关';
  renderLooks();
  showToast(audienceMode ? '已切到受众视角：仅展示可公开内容' : '已切回自用全览视角');
}

function toggleFavOnly() {
  favOnly = !favOnly;
  const btn = document.getElementById('favOnlyBtn');
  btn.classList.toggle('btn-primary', favOnly);
  tabDirty.looks = true;
  switchTab('looks');
}

// O(1) in-place DOM update so tapping ❤️ never rebuilds or flickers the entire photo wall
function toggleFav(id, ev) {
  if (ev) ev.stopPropagation();
  const nextFav = !favs[id];
  if (nextFav) favs[id] = true; else delete favs[id];
  safeSetStorage(localStorage, FAV_KEY, JSON.stringify(favs));

  if (favOnly) {
    renderLooks();
    return;
  }
  const btn = ev && ev.currentTarget;
  if (btn) {
    btn.classList.toggle('on', nextFav);
    btn.textContent = nextFav ? '❤️' : '🤍';
  }
}

function toggleItemVisibility(id) {
  const item = getAllLooks().find(x => x.id === id);
  if (!item) return;
  const cur = getEffectiveVisibility(item);
  const next = cur === 'public' ? 'private' : 'public';
  visOverrides[id] = next;
  safeSetStorage(localStorage, VIS_OVERRIDE_KEY, JSON.stringify(visOverrides));
  renderLooks();
  openLookDetail(id);
  showToast(next === 'public' ? '已设为「可公开」：将来对外站可见' : '已设为「仅自用」：受众预览将自动隐藏');
}

function jumpSearch(keyword) {
  searchQuery = keyword.toLowerCase();
  document.getElementById('searchInput').value = keyword;
  invalidateFilteredTabs();
  showToast(`已筛选「${keyword}」`);
}

/* ---------------- Render: Lookbook Photo Wall ---------------- */
function updateHeaderAndTicker() {
  document.getElementById('metaSub').textContent = `最近更新：${D.meta.lastUpdated} ｜ 小红书/Ins/X 图片灵感墙`;
  const b = (D.dailyBriefings && D.dailyBriefings[currentBriefingIdx]) || (D.dailyBriefings && D.dailyBriefings[0]);
  if (b) {
    document.getElementById('tickerHeadline').textContent = `${b.date}｜${b.headline}`;
  }
}

function renderCatChips() {
  const all = [{ id: 'all', name: '全品类', color: '#2c2420' }, ...(D.categories || [])];
  document.getElementById('catChips').innerHTML = all.map(c => `
    <button class="chip ${activeCat === c.id ? 'active' : ''}" onclick="selectCat('${c.id}')">
      ${c.id !== 'all' ? `<span class="chip-dot" style="background:${c.color}"></span>` : ''}
      ${esc(c.short || c.name)}
    </button>
  `).join('');
}

function selectCat(id) {
  activeCat = id;
  renderCatChips();
  renderLooks();
}

function buildLookCardHtml(item, index) {
  const cat = catMap[item.categoryId] || { short: '娃衣', color: '#d96b52' };
  const vis = getEffectiveVisibility(item);
  const isFav = !!favs[item.id];
  const swatches = (item.palette || []).slice(0, 5).map(hex => `<span class="swatch" style="background:${esc(hex)}" title="${esc(hex)}"></span>`).join('');
  // Top 4 above-the-fold cards fetch immediately with high priority; rest lazy-load cleanly
  const imgLoadAttr = index < 4
    ? 'fetchpriority="high" decoding="async"'
    : 'loading="lazy" decoding="async"';
  // Avoid running regex esc() on massive local data:image/... URLs
  const safeImgSrc = (item.image && item.image.startsWith('data:image/')) ? item.image : esc(item.image);

  return `
    <article class="look-card" onclick="openLookDetail('${esc(item.id)}')">
      <div class="look-img-wrap">
        <img src="${safeImgSrc}" alt="${esc(item.title)}" width="600" height="800" ${imgLoadAttr} />
        <div class="look-badges">
          <span class="cat-pill" style="background:${cat.color}">${esc(cat.short)}</span>
          <button class="fav-btn ${isFav ? 'on' : ''}" onclick="toggleFav('${esc(item.id)}', event)" title="收藏">${isFav ? '❤️' : '🤍'}</button>
        </div>
      </div>
      <div class="look-body">
        <div class="palette-row">${swatches}<span class="vis-tag ${vis === 'public' ? 'pub' : ''}">${vis === 'public' ? '可公开' : '仅自用'}</span></div>
        <div class="look-title">${esc(item.title)}</div>
        <div class="look-meta">
          <span class="style-chip">${esc(item.style || '穿搭')}</span>
          <span>${esc(item.sizeLabel || item.date || '')}</span>
        </div>
      </div>
    </article>
  `;
}

function appendNextLookBatch() {
  if (renderedLookCount >= filteredLooksList.length) return;
  const grid = document.getElementById('lookGrid');
  const slice = filteredLooksList.slice(renderedLookCount, renderedLookCount + LOOK_PAGE_SIZE);
  const html = slice.map((item, idx) => buildLookCardHtml(item, renderedLookCount + idx)).join('');
  if (renderedLookCount === 0) {
    grid.innerHTML = html;
  } else {
    grid.insertAdjacentHTML('beforeend', html);
  }
  renderedLookCount += slice.length;

  const sentinel = document.getElementById('lookMoreTrigger');
  if (sentinel) {
    const hasMore = renderedLookCount < filteredLooksList.length;
    sentinel.classList.toggle('hidden', !hasMore);
    sentinel.textContent = hasMore ? `继续下滑加载更多（${renderedLookCount}/${filteredLooksList.length}）` : '';
  }
}

function ensureLookObserver() {
  if (lookObserver || !('IntersectionObserver' in window)) return;
  const sentinel = document.getElementById('lookMoreTrigger');
  if (!sentinel) return;
  lookObserver = new IntersectionObserver(entries => {
    if (entries.some(e => e.isIntersecting)) {
      appendNextLookBatch();
    }
  }, { rootMargin: '320px 0px' });
  lookObserver.observe(sentinel);
}

function renderLooks() {
  tabDirty.looks = false;
  filteredLooksList = getAllLooks().filter(item => {
    if (activeCat !== 'all' && item.categoryId !== activeCat) return false;
    if (favOnly && !favs[item.id]) return false;
    if (audienceMode && getEffectiveVisibility(item) !== 'public') return false;
    return matchesSearch(item);
  });

  document.getElementById('lookCountLabel').textContent = `共 ${filteredLooksList.length} 套妆造灵感`;

  const grid = document.getElementById('lookGrid');
  const sentinel = document.getElementById('lookMoreTrigger');

  if (!filteredLooksList.length) {
    renderedLookCount = 0;
    if (sentinel) sentinel.classList.add('hidden');
    grid.innerHTML = `
      <div class="empty-state">
        <p style="font-size:15px;font-weight:700;color:var(--text);margin-bottom:6px;">当前筛选下还没有妆造图</p>
        <p style="font-size:12.5px;margin-bottom:14px;">去小红书 / Ins / X 逛到喜欢的图，点底部 ➕ 3 秒收进来吧</p>
        <button class="btn btn-primary" onclick="openAddLookModal()">➕ 立刻存一张美图</button>
        <button class="btn" style="margin-left:6px;" onclick="resetAll()">显示全部</button>
      </div>
    `;
    return;
  }

  renderedLookCount = 0;
  appendNextLookBatch();
  ensureLookObserver();
}

function openLookDetail(id) {
  const item = getAllLooks().find(x => x.id === id);
  if (!item) return;
  const cat = catMap[item.categoryId] || { name: '娃衣', color: '#d96b52' };
  const vis = getEffectiveVisibility(item);
  const isLocal = localDbLooks.some(x => x.id === id);
  const safeImgSrc = (item.image && item.image.startsWith('data:image/')) ? item.image : esc(item.image);

  const paletteHtml = (item.palette || []).map(hex => `
    <button class="palette-chip" onclick="copyText('${esc(hex)}', '✅ 色值 ${esc(hex)} 已复制')">
      <i style="background:${esc(hex)}"></i>${esc(hex)}
    </button>
  `).join('');

  openModal(`
    <div class="modal-head">
      <div>
        <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;margin-bottom:5px;">
          <span class="cat-pill" style="background:${cat.color}">${esc(cat.name)}</span>
          ${item.sizeLabel ? `<span class="style-chip">${esc(item.sizeLabel)}</span>` : ''}
          ${item.style ? `<span class="style-chip">${esc(item.style)}</span>` : ''}
        </div>
        <h3>${esc(item.title)}</h3>
      </div>
      <button class="close-btn" onclick="closeModal()">✕</button>
    </div>

    <img class="detail-hero-img" src="${safeImgSrc}" alt="${esc(item.title)}" decoding="async" />

    ${paletteHtml ? `
      <div>
        <div style="font-size:12px;font-weight:700;color:var(--muted);margin-bottom:6px;">🎨 妆造主色卡（点击复制色值）</div>
        <div class="palette-big">${paletteHtml}</div>
      </div>` : ''}

    ${item.breakdown ? `<div class="angle-box"><strong>👗 妆造单品拆解：</strong>${esc(item.breakdown)}</div>` : ''}
    ${item.fabricTips ? `<div class="card" style="margin:0;padding:11px 13px;background:var(--surface-2);box-shadow:none;"><strong style="font-size:12px;color:var(--text);">🧵 面辅料与避坑要点</strong><p style="font-size:13px;">${esc(item.fabricTips)}</p></div>` : ''}

    <div style="font-size:12px;color:var(--muted);display:flex;justify-content:space-between;flex-wrap:wrap;gap:6px;">
      <span>来源：${esc(item.sourcePlatform || '自存')}${item.sourceCredit ? ' · ' + esc(item.sourceCredit) : ''}</span>
      <span>日期：${esc(item.date || '')}</span>
    </div>

    <div style="display:flex;gap:8px;flex-wrap:wrap;justify-content:space-between;align-items:center;padding-top:8px;border-top:1px solid var(--border-soft);">
      <div style="display:flex;gap:6px;flex-wrap:wrap;">
        <button class="btn btn-xs ${vis === 'public' ? 'btn-sage on' : ''}" onclick="toggleItemVisibility('${esc(item.id)}')">
          ${vis === 'public' ? '🌐 当前：可公开' : '🔒 当前：仅自用'}
        </button>
        ${item.sourceUrl ? `<a class="btn btn-xs" href="${esc(item.sourceUrl)}" target="_blank" rel="noopener">🔗 打开原帖</a>` : ''}
        ${isLocal ? `<button class="btn btn-xs btn-danger" onclick="deleteLocalLook('${esc(item.id)}')">🗑️ 删除本机图</button>` : ''}
      </div>
      <div style="display:flex;gap:6px;flex-wrap:wrap;">
        ${item.xhsQuery ? `<button class="btn btn-xs btn-primary" onclick="copyText('${esc(item.xhsQuery)}', '✅ 已复制！打开小红书粘贴即可搜同款')">📕 复制去小红书搜</button>` : ''}
        ${item.insQuery ? `<button class="btn btn-xs" onclick="copyText('${esc(item.insQuery)}', '✅ 已复制 Ins / X 英文搜词')">📸 复制英文搜词</button>` : ''}
      </div>
    </div>
  `);
}

async function deleteLocalLook(id) {
  await dbDeleteLook(id);
  localDbLooks = await dbGetAllLooks();
  invalidateLooksCache();
  closeModal();
  renderLooks();
  showToast('已从本机图库删除');
}

/* ---------------- Render: News & Portals ---------------- */
let dateSelectInitialized = false;

function initDateSelect() {
  const sel = document.getElementById('dateSelect');
  sel.innerHTML = (D.dailyBriefings || []).map((b, i) => `<option value="${i}" ${i === currentBriefingIdx ? 'selected' : ''}>日报：${b.date}</option>`).join('');
  if (!dateSelectInitialized) {
    dateSelectInitialized = true;
    sel.addEventListener('change', e => {
      currentBriefingIdx = Number(e.target.value);
      updateHeaderAndTicker();
      renderNews();
    });
  }
}

function openNewsImageModal(newsId) {
  const b = D.dailyBriefings[currentBriefingIdx] || D.dailyBriefings[0];
  const n = (b.hotNews || []).find(x => x.id === newsId);
  if (!n) return;
  const cat = catMap[n.categoryId] || { name: '全品类', color: '#d96b52' };
  openModal(`
    <div class="modal-head">
      <div>
        <span class="cat-pill" style="background:${cat.color};margin-bottom:6px;display:inline-block;">${esc(cat.name)}</span>
        <h3>${esc(n.title)}</h3>
      </div>
      <button class="close-btn" onclick="closeModal()">✕</button>
    </div>
    ${n.image ? `<img class="detail-hero-img" src="${esc(n.image)}" alt="${esc(n.title)}" decoding="async" />` : ''}
    ${n.imageCaption ? `<div style="font-size:12px;color:var(--muted);text-align:center;">${esc(n.imageCaption)}</div>` : ''}
    <p style="font-size:13.5px;color:var(--text-2);">${esc(n.summary)}</p>
    <div class="angle-box"><strong>✨ 妆造 & 趋势看点：</strong>${esc(n.outfitAngle)}</div>
    <div style="display:flex;gap:8px;justify-content:flex-end;flex-wrap:wrap;">
      <button class="btn" onclick="closeModal()">关闭</button>
      ${n.xhsQuery ? `<button class="btn btn-primary" onclick="copyText('${esc(n.xhsQuery)}', '✅ 已复制小红书搜词：${esc(n.xhsQuery)}')">📕 复制去小红书看实拍</button>` : ''}
    </div>
  `);
}

let portalsRendered = false;

function renderNews() {
  tabDirty.news = false;
  initDateSelect();
  const b = D.dailyBriefings[currentBriefingIdx] || D.dailyBriefings[0];
  if (!b) return;
  document.getElementById('tickerHeadline').textContent = `${b.date}｜${b.headline}`;

  const news = (b.hotNews || []).filter(matchesSearch);
  document.getElementById('newsList').innerHTML = news.length ? news.map(n => {
    const cat = catMap[n.categoryId] || { name: '全品类', color: '#d96b52' };
    const bodyHtml = `
      <div class="news-body">
        <div class="card-top">
          <div style="display:flex;align-items:center;gap:7px;">
            <span class="cat-pill" style="background:${cat.color}">${esc(cat.name)}</span>
            <span style="font-size:12px;color:var(--gold);letter-spacing:1px;">${'🔥'.repeat(Math.min(3, Math.ceil((n.heat || 4) / 2)))}</span>
          </div>
          <span class="section-hint">${esc(n.sourceNote || '')}</span>
        </div>
        <h3>${esc(n.title)}</h3>
        <p>${esc(n.summary)}</p>
        <div class="angle-box"><strong>✨ 妆造 & 趋势看点：</strong>${esc(n.outfitAngle)}</div>
        <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px;margin-top:2px;">
          <div class="tags">${(n.tags || []).map(t => `<span class="tag" onclick="jumpSearch('${esc(t)}')">#${esc(t)}</span>`).join('')}</div>
          ${n.xhsQuery ? `<button class="btn btn-xs btn-soft" onclick="copyText('${esc(n.xhsQuery)}', '✅ 已复制小红书搜词：${esc(n.xhsQuery)}')">📕 复制去小红书看图</button>` : ''}
        </div>
      </div>
    `;
    return `
      <article class="card">
        ${n.image ? `
          <div class="news-card-inner">
            <div class="news-thumb-wrap" onclick="openNewsImageModal('${esc(n.id)}')" title="点击查看大图与详情">
              <img src="${esc(n.image)}" alt="${esc(n.title)}" loading="lazy" decoding="async" />
              <span class="news-thumb-hint">🔍 看大图</span>
            </div>
            ${bodyHtml}
          </div>
        ` : bodyHtml}
      </article>
    `;
  }).join('') : `<div class="empty-state">当前搜索下暂无资讯匹配</div>`;

  document.getElementById('nodesList').innerHTML = (b.upcomingNodes || []).map(nd => {
    const cat = catMap[nd.categoryId] || { short: '全品类', color: '#d96b52' };
    return `
      <div class="node-item">
        <div style="display:flex;justify-content:space-between;align-items:center;">
          <span class="node-date">${esc(nd.date)}</span>
          <span class="style-chip" style="color:${cat.color}">${esc(cat.short)}</span>
        </div>
        <strong style="font-size:13.5px;">${esc(nd.title)}</strong>
        <span style="font-size:12.5px;color:var(--text-2);">${esc(nd.tip)}</span>
      </div>
    `;
  }).join('');

  if (!portalsRendered) {
    portalsRendered = true;
    document.getElementById('portalGrid').innerHTML = (D.portals || []).map(p => `
      <div class="portal-card">
        <div class="portal-head">
          <span class="portal-badge" style="background:${p.badgeColor}">${esc(p.platform)}</span>
        </div>
        <p style="font-size:12.5px;color:var(--muted);">${esc(p.desc)}</p>
        <div class="portal-links">
          ${p.items.map(it => `
            <a class="portal-pill" href="${esc(it.url)}" target="_blank" rel="noopener" onclick="copyText('${esc(it.copy)}', '✅ 已顺手复制搜词：${esc(it.copy)}')">
              ${esc(it.label)} ↗
            </a>
          `).join('')}
        </div>
      </div>
    `).join('');
  }
}

/* ---------------- Render: Knowledge Base ---------------- */
function renderWikiChips() {
  const groups = [
    { id: 'all', name: '全部百科' },
    { id: 'sizing', name: '📏 尺码与混穿' },
    { id: 'fabric', name: '🧵 面辅料辞典' },
    { id: 'care', name: '🧼 防染色与黑话' },
    { id: 'makeup', name: '💄 妆面与配饰' }
  ];
  document.getElementById('wikiChips').innerHTML = groups.map(g => `
    <button class="chip ${activeWikiGroup === g.id ? 'active' : ''}" onclick="activeWikiGroup='${g.id}';renderWikiChips();renderWiki();">${g.name}</button>
  `).join('');
}

function renderWiki() {
  tabDirty.wiki = false;
  const list = (D.knowledgeBase || []).filter(k => {
    if (activeWikiGroup !== 'all' && k.group !== activeWikiGroup) return false;
    return matchesSearch(k);
  });
  document.getElementById('wikiGrid').innerHTML = list.length ? list.map(k => `
    <article class="card" style="margin-bottom:0;">
      <div class="card-top">
        <span class="style-chip" style="background:var(--accent-soft);color:var(--accent);">${esc(k.groupName)}</span>
        <span class="section-hint">🌐 可公开百科</span>
      </div>
      <h3>${esc(k.title)}</h3>
      <p>${esc(k.summary)}</p>
      <ul class="wiki-list">
        ${(k.bullets || []).map(b => `<li>• ${esc(b)}</li>`).join('')}
      </ul>
    </article>
  `).join('') : `<div class="empty-state">暂无匹配的百科词条</div>`;
}
/* ---------------- Render: Radar & Cloud Sync Settings ---------------- */
function renderRadar() {
  tabDirty.radar = false;
  const w = D.watchlist;
  const connected = !!(ghCfg.repo && ghCfg.token);
  document.getElementById('radarContainer').innerHTML = `
    <div class="card" style="border-color:rgba(217,107,82,0.35);">
      <div class="card-top">
        <h3>☁️ GitHub 云端图库直传配置（iPhone 传图上云开关）</h3>
        <span class="style-chip" style="background:${connected ? '#edf5f1' : '#fff5eb'};color:${connected ? 'var(--sage)' : 'var(--gold)'};">
          ${connected ? '✅ 已配置云端直传' : '⏳ 当前仅存本机'}
        </span>
      </div>
      <p style="font-size:13px;">填好你自己的 GitHub 仓库与 Token 后，在 iPhone 点底部 ➕ 选小红书/Ins/X 美图，会自动压缩并直传进你仓库的 <code>assets/user/</code> + 更新 <code>user_looks.json</code>，电脑关机、换设备全同步！（Token 仅保存在当前手机浏览器本地，绝不写入公开源码）</p>
      <div class="form-grid">
        <div class="field">
          <label>GitHub 仓库（格式：用户名/仓库名）</label>
          <input type="text" id="cfgRepo" value="${esc(ghCfg.repo || '')}" placeholder="例如：disaevr/doll-workbench" />
        </div>
        <div class="field">
          <label>分支名（通常为 main）</label>
          <input type="text" id="cfgBranch" value="${esc(ghCfg.branch || 'main')}" placeholder="main" />
        </div>
      </div>
      <div class="field">
        <label>GitHub Fine-grained Token（仅需该仓库 Contents 读写权限）</label>
        <input type="password" id="cfgToken" value="${esc(ghCfg.token || '')}" placeholder="github_pat_..." />
      </div>
      <div style="display:flex;gap:8px;flex-wrap:wrap;">
        <button class="btn btn-primary" onclick="saveGithubCfg()">💾 保存云端配置</button>
        <button class="btn" onclick="testGithubCfg()">🔌 测试连接</button>
        <button class="btn btn-soft" onclick="openShortcutGuide()">📱 查看 iPhone 快捷指令教程</button>
      </div>
    </div>

    <div class="card">
      <h3>⚡ 一键调整每日 08:00 云端巡航雷达</h3>
      <p style="font-size:12.5px;color:var(--muted);">输入想新增或取消关注的娃社、IP、风格或博主方向，一键复制发给 Antigravity，次日 08:00 云端巡航自动生效。</p>
      <div style="display:flex;gap:8px;flex-wrap:wrap;">
        <input type="text" id="watchInput" style="flex:1;min-width:200px;" placeholder="例如：Crybaby 搪胶、森林系蕾丝、广州娃展..." />
        <button class="btn btn-primary" onclick="copyWatchCmd('add')">➕ 生成新增指令</button>
        <button class="btn" onclick="copyWatchCmd('remove')">➖ 生成移除指令</button>
      </div>
    </div>

    <div class="card">
      <h3>🏷️ 当前巡航娃种与重点品牌</h3>
      <div class="tags">${w.brands.map(x => `<span class="tag" onclick="jumpSearch('${esc(x.split(' ')[0])}')">${esc(x)}</span>`).join('')}</div>
      <h3 style="margin-top:8px;">✨ 重点盯防妆造风格</h3>
      <div class="tags">${w.styles.map(x => `<span class="tag" onclick="jumpSearch('${esc(x)}')">#${esc(x)}</span>`).join('')}</div>
      <h3 style="margin-top:8px;">🛡️ 未来面向受众的版权隔离铁律</h3>
      <p style="font-size:13px;color:var(--accent);">${esc(w.rule)}</p>
    </div>

    <div class="card">
      <h3>📦 本地数据管理</h3>
      <p style="font-size:12.5px;color:var(--muted);">随时导出你当前手机本地收集的美图记录备份（JSON）。</p>
      <div style="display:flex;gap:8px;flex-wrap:wrap;">
        <button class="btn" onclick="exportLocalBackup()">⬇️ 导出本机收集备份</button>
        <button class="btn" onclick="openCloudModal()">☁️ 查看云端运行入口</button>
      </div>
    </div>
  `;
}

function saveGithubCfg() {
  ghCfg = {
    repo: (document.getElementById('cfgRepo').value || '').trim(),
    branch: (document.getElementById('cfgBranch').value || 'main').trim() || 'main',
    token: (document.getElementById('cfgToken').value || '').trim()
  };
  safeSetStorage(localStorage, GH_CFG_KEY, JSON.stringify(ghCfg));
  renderRadar();
  showToast('✅ GitHub 云端配置已保存到本机');
}

async function testGithubCfg() {
  saveGithubCfg();
  if (!ghCfg.repo || !ghCfg.token) { showToast('请先填写仓库名和 Token'); return; }
  try {
    const info = await ghFetchJson(`https://api.github.com/repos/${ghCfg.repo}`);
    showToast(`✅ 连接成功！仓库：${info.full_name}`);
  } catch (e) {
    showToast(`❌ 连接失败：${e.message}`);
  }
}

function copyWatchCmd(mode) {
  const val = (document.getElementById('watchInput').value || '').trim();
  if (!val) { showToast('请先输入想调整的关键词'); return; }
  const repoHint = ghCfg.repo ? ` GitHub 仓库 ${ghCfg.repo} 里的` : '娃衣工作台里的';
  const verb = mode === 'add' ? '新增重点关注' : '移除关注';
  copyText(`请帮我更新${repoHint} watchlist.json：${verb}「${val}」，让明天早上 08:00 的云端娃衣巡航生效。`, '✅ 配置修改指令已复制！');
}

function exportLocalBackup() {
  const blob = new Blob([JSON.stringify(localDbLooks, null, 2)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `doll_workbench_local_backup_${new Date().toISOString().slice(0, 10)}.json`;
  a.click();
  showToast('✅ 已导出本机备份文件');
}

/* ---------------- Add Photo Modal (Core iPhone Flow) ---------------- */
function openAddLookModal() {
  draftImageDataUrl = '';
  draftPalette = ['#d96b52', '#f5efe6', '#8c7d72', '#4f7f6b'];
  const hasCloud = !!(ghCfg.repo && ghCfg.token);

  openModal(`
    <div class="modal-head">
      <h3>➕ 存一张小红书 / Ins / X 美图</h3>
      <button class="close-btn" onclick="closeModal()">✕</button>
    </div>

    <label class="upload-drop" id="uploadDropArea">
      <input type="file" id="lookFileInput" accept="image/*" style="display:none;" onchange="handleLookFile(event)" />
      <div id="uploadPreviewArea">
        <div style="font-size:28px;margin-bottom:6px;">🖼️</div>
        <div style="font-size:14px;font-weight:700;color:var(--text);">点此从 iPhone 相册选图 / 拍照</div>
        <div style="font-size:12px;color:var(--muted);margin-top:3px;">自动压缩到 ~60-90KB 高清图，并自动提取 5 色杂志色卡</div>
      </div>
    </label>

    <div id="draftPaletteWrap" class="hidden">
      <div style="font-size:12px;font-weight:700;color:var(--muted);margin-bottom:5px;">🎨 已自动提取主配色</div>
      <div class="palette-big" id="draftPaletteRow"></div>
    </div>

    <div class="field">
      <label>标题（不填则按娃种+风格自动命名）</label>
      <input type="text" id="addTitle" placeholder="例如：小红书神仙 20cm 奶白毛绒小熊斗篷" />
    </div>

    <div class="form-grid">
      <div class="field">
        <label>娃种分类</label>
        <select id="addCat">
          ${D.categories.map(c => `<option value="${c.id}">${esc(c.name)}（${esc(c.sizes)}）</option>`).join('')}
        </select>
      </div>
      <div class="field">
        <label>来源平台</label>
        <select id="addPlatform">
          <option value="小红书">📕 小红书</option>
          <option value="Instagram">📸 Instagram</option>
          <option value="X (Twitter)">𝕏 X (Twitter)</option>
          <option value="BOOTH">🛍️ BOOTH</option>
          <option value="Pinterest">📌 Pinterest</option>
          <option value="原创自拍">✨ 原创自拍</option>
        </select>
      </div>
    </div>

    <div class="form-grid">
      <div class="field">
        <label>具体尺码（选填）</label>
        <input type="text" id="addSize" placeholder="如：20cm胖胖体 / 17cm / 4分" />
      </div>
      <div class="field">
        <label>风格标签</label>
        <input type="text" id="addStyle" placeholder="如：新中式 / 森系 / 老钱风 / 甜酷" value="日常穿搭" />
      </div>
    </div>

    <div class="field">
      <label>妆造亮点 / 拆解笔记（选填）</label>
      <textarea id="addNote" rows="2" placeholder="记一下喜欢的面料、配色、发饰或妆面细节..."></textarea>
    </div>

    <div class="form-grid">
      <div class="field">
        <label>原帖链接 / 博主名（防忘出处）</label>
        <input type="text" id="addSource" placeholder="粘贴小红书/Ins/X 链接或博主ID" />
      </div>
      <div class="field">
        <label>可见性（版权保护）</label>
        <select id="addVis">
          <option value="private" selected>🔒 仅自用（推荐：收自社交平台）</option>
          <option value="public">🌐 可公开（原创/授权/趋势图）</option>
        </select>
      </div>
    </div>

    <div style="display:flex;gap:8px;justify-content:flex-end;flex-wrap:wrap;margin-top:4px;">
      <button class="btn" onclick="closeModal()">取消</button>
      <button class="btn ${hasCloud ? '' : 'btn-primary'}" id="btnSaveLocal" onclick="submitNewLook(false)">📱 存到本机</button>
      ${hasCloud ? `<button class="btn btn-primary" id="btnSaveCloud" onclick="submitNewLook(true)">☁️ 存并同步云端 GitHub</button>` : `<button class="btn btn-soft" onclick="closeModal();switchTab('radar');">⚙️ 配好 GitHub 开启云同步</button>`}
    </div>
  `);
}

async function handleLookFile(ev) {
  const file = ev.target.files && ev.target.files[0];
  if (!file) return;
  showToast('正在压缩并提取主色卡...');
  try {
    const res = await processImageFile(file);
    draftImageDataUrl = res.dataUrl;
    draftPalette = res.palette;
    document.getElementById('uploadPreviewArea').innerHTML = `
      <img class="upload-preview" src="${res.dataUrl}" alt="preview" />
      <div style="font-size:12px;color:var(--sage);font-weight:700;">✅ 已优化为 ${res.width}×${res.height}（点击可重选图片）</div>
    `;
    document.getElementById('draftPaletteWrap').classList.remove('hidden');
    document.getElementById('draftPaletteRow').innerHTML = draftPalette.map(hex => `
      <span class="palette-chip"><i style="background:${hex}"></i>${hex}</span>
    `).join('');
  } catch (e) {
    showToast('图片读取失败，请换一张重试');
  }
}

async function submitNewLook(syncCloud) {
  if (!draftImageDataUrl) {
    showToast('请先从相册选择一张妆造图片');
    return;
  }
  const catId = document.getElementById('addCat').value;
  const catName = (catMap[catId] || {}).short || '娃衣';
  const style = (document.getElementById('addStyle').value || '').trim() || '灵感穿搭';
  const title = (document.getElementById('addTitle').value || '').trim() || `${catName} · ${style} 灵感收录`;
  const sizeLabel = (document.getElementById('addSize').value || '').trim() || (catMap[catId] || {}).sizes || '';
  const platform = document.getElementById('addPlatform').value;
  const note = (document.getElementById('addNote').value || '').trim();
  const rawSource = (document.getElementById('addSource').value || '').trim();
  const visibility = document.getElementById('addVis').value;
  const today = new Date().toISOString().slice(0, 10);
  const id = `usr-${Date.now()}`;

  const item = {
    id,
    title,
    categoryId: catId,
    sizeLabel,
    style,
    image: draftImageDataUrl,
    palette: draftPalette,
    breakdown: note || '从社交平台随手收藏的高颜值妆造参考。',
    fabricTips: '',
    xhsQuery: `${catName} ${style} 娃衣`,
    sourcePlatform: platform,
    sourceCredit: rawSource.startsWith('http') ? '' : rawSource,
    sourceUrl: rawSource.startsWith('http') ? rawSource : '',
    date: today,
    createdAt: Date.now(),
    visibility
  };

  await dbPutLook(item);
  localDbLooks = await dbGetAllLooks();
  invalidateLooksCache();

  if (syncCloud) {
    const btn = document.getElementById('btnSaveCloud');
    if (btn) { btn.disabled = true; btn.textContent = '⏳ 正在上传到 GitHub...'; }
    try {
      const cloudItem = await uploadLookToGitHub(item, draftImageDataUrl);
      // Replace local Base64 copy with lightweight cloud URL entry once uploaded
      await dbPutLook(cloudItem);
      localDbLooks = await dbGetAllLooks();
      cloudUserLooks.unshift(cloudItem);
      invalidateLooksCache();
      closeModal();
      tabDirty.looks = true;
      switchTab('looks');
      showToast('✅ 已同步到 GitHub 云端！约 30 秒后所有设备可见');
    } catch (e) {
      if (btn) { btn.disabled = false; btn.textContent = '☁️ 重试同步云端'; }
      renderLooks();
      showToast(`⚠️ 已存本机，但云端上传失败：${e.message}`);
    }
  } else {
    closeModal();
    tabDirty.looks = true;
    switchTab('looks');
    showToast('✅ 美图已存入本机妆造墙！');
  }
}

/* ---------------- Modals: Cloud & iPhone Shortcuts Guide ---------------- */
function openCloudModal() {
  const repoUrl = ghCfg.repo ? `https://github.com/${ghCfg.repo}` : 'https://github.com/new';
  openModal(`
    <div class="modal-head">
      <h3>☁️ 纯云端自动巡航状态</h3>
      <button class="close-btn" onclick="closeModal()">✕</button>
    </div>
    <div class="angle-box">
      <strong>工作方式（与足球工作台同款）：</strong><br/>
      每天 <strong>08:00（北京时间）</strong> 由 Antigravity 云端 Sidecar 自动运行，电脑关机也会联网巡航全品类娃圈热点、娃展与百科词条，更新 <code>data.js</code> 推送到 GitHub Pages。
    </div>
    <div style="font-size:13px;color:var(--text-2);">
      最近更新时间：<strong>${esc(D.meta.lastUpdated)}</strong><br/>
      云端同步图库：<strong>${ghCfg.repo ? esc(ghCfg.repo) : '未绑定（去「⚙️ 雷达」绑定仓库）'}</strong>
    </div>
    <div style="display:flex;flex-direction:column;gap:8px;">
      <a class="btn btn-primary" href="${esc(D.meta.cloudPanelUrl)}" target="_blank" rel="noopener">🚀 打开 Antigravity 云端控制台（可点 Run Now）</a>
      <a class="btn" href="${esc(repoUrl)}" target="_blank" rel="noopener">📂 ${ghCfg.repo ? '打开你的 GitHub 仓库' : '新建 GitHub 仓库托管本工作台'}</a>
      <button class="btn" onclick="hardRefresh()">🔄 强制刷新最新云端数据</button>
    </div>
  `);
}

function openShortcutGuide() {
  const addUrl = window.location.origin && window.location.origin !== 'null'
    ? `${window.location.origin}${window.location.pathname}#add`
    : 'https://你的用户名.github.io/doll-workbench/#add';
  openModal(`
    <div class="modal-head">
      <h3>📱 iPhone 3 秒收小红书 / Ins / X 美图攻略</h3>
      <button class="close-btn" onclick="closeModal()">✕</button>
    </div>
    <div class="angle-box">
      <strong>最快用法（3 步配一次，永久秒用）：</strong>
    </div>
    <ul class="wiki-list" style="margin-top:0;">
      <li><strong>第 1 步（添加到桌面）：</strong>用 iPhone Safari 打开本工作台的 GitHub Pages 网址 → 点底部「分享」→「添加到主屏幕」，获得原生感全屏 App 图标。</li>
      <li><strong>第 2 步（开启云同步）：</strong>在底部「⚙️ 雷达」里填入你的 GitHub 仓库名与 Fine-grained Token（只需填一次），之后点底部红色 ➕ 选图即可直传云端。</li>
      <li><strong>第 3 步（配 iOS 快捷指令一键呼出）：</strong>打开 iPhone「快捷指令」App → 新建快捷指令命名为 <code>存娃衣美图</code> → 添加操作「打开 URL」填入下面直达地址 → 可选绑定「设置 → 辅助功能 → 轻点背面两下」。刷小红书/Ins/X 保存图片后，轻点手机背面两下直接弹出传图页！</li>
    </ul>
    <div style="display:flex;gap:8px;align-items:center;">
      <input type="text" readonly value="${esc(addUrl)}" style="flex:1;font-size:12px;" />
      <button class="btn btn-primary btn-xs" onclick="copyText('${esc(addUrl)}', '✅ 快捷指令直达 URL 已复制！')">📋 复制地址</button>
    </div>
    <p style="font-size:12px;color:var(--muted);">💡 进阶全自动上传快捷指令（不打开网页直接后台 PUT 图片到 GitHub）详见项目文件夹内的 <code>CLOUD_SETUP_GUIDE.md</code>。</p>
  `);
}

/* ---------------- Modal Helpers ---------------- */
function openModal(html) {
  document.getElementById('modalSheet').innerHTML = '<div class="modal-grab"></div>' + html;
  document.getElementById('modalMask').classList.remove('hidden');
  document.body.style.overflow = 'hidden';
}
function closeModal() {
  document.getElementById('modalMask').classList.add('hidden');
  document.body.style.overflow = '';
  if (window.location.hash === '#add') {
    history.replaceState(null, '', window.location.pathname + window.location.search);
  }
}

/* ---------------- Background Stale-While-Revalidate Data Check ---------------- */
function getBeijingDateHour() {
  const bj = new Date(Date.now() + 8 * 3600 * 1000);
  const dateStr = bj.toISOString().slice(0, 10);
  const hour = bj.getUTCHours();
  const min = bj.getUTCMinutes();
  return { dateStr, afterMorningRun: hour > 8 || (hour === 8 && min >= 5) };
}

async function checkFreshCloudDataInBackground() {
  if (!location.protocol.startsWith('http')) return;
  const { dateStr, afterMorningRun } = getBeijingDateHour();
  const curUpdated = (D.meta && D.meta.lastUpdated) || '';
  // If cached data.js is already today's update (or today's 08:05 run hasn't happened yet), skip extra network fetch!
  if (curUpdated.startsWith(dateStr) || !afterMorningRun) return;
  // Throttle background check to once per 15 minutes per session
  const lastCheck = Number(safeGetStorage(sessionStorage, DATA_CHECK_KEY, '0') || 0);
  if (Date.now() - lastCheck < 15 * 60 * 1000) return;
  safeSetStorage(sessionStorage, DATA_CHECK_KEY, String(Date.now()));

  try {
    const res = await fetch(`./data.js?t=${Math.floor(Date.now() / 600000)}`, { cache: 'no-store' });
    if (!res.ok) return;
    const jsText = await res.text();
    const sandbox = {};
    (new Function('window', jsText))(sandbox);
    const nextD = sandbox.DOLL_WORKBENCH_DATA;
    if (nextD && nextD.meta && nextD.meta.lastUpdated !== curUpdated) {
      window.DOLL_WORKBENCH_DATA = nextD;
      D = nextD;
      catMap = Object.fromEntries((D.categories || []).map(c => [c.id, c]));
      invalidateLooksCache();
      portalsRendered = false;
      updateHeaderAndTicker();
      renderCatChips();
      tabDirty.looks = true;
      tabDirty.news = true;
      tabDirty.wiki = true;
      tabDirty.radar = true;
      renderActiveTabIfNeeded();
      showToast('✨ 已自动同步今日最新巡航数据');
    }
  } catch (e) {}
}

/* ---------------- Non-Blocking Instant Init ---------------- */
function init() {
  // 1. Synchronous 0ms First Paint: render visible Lookbook Wall immediately!
  updateHeaderAndTicker();
  renderCatChips();
  renderLooks();

  // 2. Debounced + IME-safe search input listener
  const searchEl = document.getElementById('searchInput');
  let isComposing = false;
  let searchTimer = null;
  const triggerSearch = () => {
    const next = searchEl.value.trim().toLowerCase();
    if (next === searchQuery) return;
    searchQuery = next;
    invalidateFilteredTabs();
  };
  searchEl.addEventListener('compositionstart', () => { isComposing = true; });
  searchEl.addEventListener('compositionend', () => {
    isComposing = false;
    clearTimeout(searchTimer);
    searchTimer = setTimeout(triggerSearch, 80);
  });
  searchEl.addEventListener('input', () => {
    if (isComposing) return;
    clearTimeout(searchTimer);
    searchTimer = setTimeout(triggerSearch, 160);
  });

  const refreshBtnEl = document.getElementById('refreshBtn');
  if (refreshBtnEl) {
    refreshBtnEl.addEventListener('click', e => {
      e.preventDefault();
      hardRefresh();
    });
  }

  document.querySelectorAll('.tab-btn').forEach(btn => {
    btn.addEventListener('click', () => switchTab(btn.dataset.tab));
  });

  window.addEventListener('hashchange', () => {
    if (window.location.hash === '#add') openAddLookModal();
  });
  if (window.location.hash === '#add') {
    openAddLookModal();
  }

  // 3. Background async load of IndexedDB + user_looks.json (only re-renders if non-empty!)
  Promise.all([
    dbGetAllLooks(),
    location.protocol.startsWith('http')
      ? fetch('./user_looks.json').then(r => (r.ok ? r.json() : [])).catch(() => [])
      : Promise.resolve([])
  ]).then(([dbItems, cloudItems]) => {
    let changed = false;
    if (Array.isArray(dbItems) && dbItems.length > 0) {
      localDbLooks = dbItems;
      changed = true;
    }
    if (Array.isArray(cloudItems) && cloudItems.length > 0) {
      cloudUserLooks = cloudItems;
      changed = true;
    }
    if (changed) {
      invalidateLooksCache();
      tabDirty.looks = true;
      if (activeTab === 'looks') renderLooks();
    }
  });

  // 4. Idle check for daily 08:00 data update if cached data.js is from yesterday
  setTimeout(checkFreshCloudDataInBackground, 1200);
}

init();
