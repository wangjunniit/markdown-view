/* ============================================================
   Markdown 预览 — 前端应用逻辑
   ============================================================ */
(() => {
  'use strict';

  // ---------------------------------------------------------- helpers
  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));
  const icon = (name) =>
    `<svg class="ico" aria-hidden="true"><use href="#i-${name}"></use></svg>`;
  const esc = (value) =>
    String(value == null ? '' : value).replace(/[&<>"']/g, (c) => ({
      '&': '&amp;',
      '<': '&lt;',
      '>': '&gt;',
      '"': '&quot;',
      "'": '&#39;',
    }[c]));
  const clamp = (value, min, max) => Math.min(max, Math.max(min, value));
  const debounce = (fn, wait) => {
    let timer = 0;
    return (...args) => {
      clearTimeout(timer);
      timer = setTimeout(() => fn(...args), wait);
    };
  };
  const baseName = (path) => {
    const parts = String(path).split(/[\\/]/).filter(Boolean);
    return parts.length ? parts[parts.length - 1] : path;
  };
  const formatSize = (bytes) => {
    if (!Number.isFinite(bytes)) return '';
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  };
  const formatDate = (seconds) => {
    if (!seconds) return '';
    const date = new Date(seconds * 1000);
    const pad = (n) => String(n).padStart(2, '0');
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
  };
  const describeError = (err) => {
    if (!err) return String(err);
    if (typeof err === 'string') return err;
    return err.stack || err.message || String(err);
  };
  // 调试日志：写入 %TEMP%\markdown-view.log（Rust 端 "log" 命令）。
  // 不注册 pending，因此不需要 Rust 返回结果。
  function postLog(message) {
    try {
      if (!window.ipc || typeof window.ipc.postMessage !== 'function') return;
      const text = String(message == null ? '' : message).slice(0, 4000);
      window.ipc.postMessage(
        JSON.stringify({ id: 0, cmd: 'log', args: { message: text } })
      );
    } catch {
      /* ignore */
    }
  }

  // ---------------------------------------------------------- elements
  const app = $('#app');
  const sidebar = $('#sidebar');
  const resizer = $('#resizer');
  const fileTree = $('#fileTree');
  const filterInput = $('#filter');
  const clearFilterBtn = $('#btnClearFilter');
  const rootInfo = $('#rootInfo');
  const rootName = $('#rootName');
  const rootPath = $('#rootPath');
  const fileCount = $('#fileCount');
  const content = $('#content');
  const sourceView = $('#sourceView');
  const scroll = $('#scroll');
  const docKicker = $('#docKicker');
  const docTitleBar = $('#docTitleBar');
  const btnBack = $('#btnBack');
  const btnForward = $('#btnForward');
  const statusPath = $('#statusPath');
  const statusWords = $('#statusWords');
  const statusDiagrams = $('#statusDiagrams');
  const statusEncoding = $('#statusEncoding');
  const outlineList = $('#outlineList');
  const outlineCount = $('#outlineCount');
  const outlinePercent = $('#outlinePercent');
  const outlineProgressBar = $('#outlineProgressBar');
  const lightbox = $('#lightbox');
  const lbStage = $('#lbStage');
  const lbContent = $('#lbContent');
  const lbTitle = $('#lbTitle');
  const lbZoomValue = $('#lbZoomValue');
  const lbClose = $('#lbClose');
  const findbar = $('#findbar');
  const findInput = $('#findInput');
  const findCount = $('#findCount');
  const docBanner = $('#docBanner');
  const bannerText = $('#bannerText');
  const bannerReload = $('#bannerReload');
  const bannerClose = $('#bannerClose');
  const modeSwitch = $('#modeSwitch');
  const editbar = $('#editbar');
  const editHint = $('#editHint');
  const tableTools = $('#tableTools');
  const ttPos = $('#ttPos');
  const dlg = $('#dlg');
  const dlgTitle = $('#dlgTitle');
  const dlgBody = $('#dlgBody');
  const tabbar = $('#tabbar');
  const tabStrip = $('#tabStrip');
  const tabMenu = $('#tabMenu');
  const rootPicker = $('#rootPicker');
  const rootMenu = $('#rootMenu');

  // ---------------------------------------------------------- state
  const state = {
    root: null,
    tree: [],
    total: 0,
    currentPath: null,
    /** 打开的标签页：{ path, name, pinned, scroll }，pinned 的排在前面展示 */
    tabs: [],
    doc: null,
    filter: '',
    expanded: new Set(),
    recent: [],
    /** 历史打开过的目录（含打开单文件时的所在目录），最近在前 */
    roots: [],
    /** preview | edit | source —— sourceMode 与 mode === 'source' 保持同步 */
    mode: 'preview',
    sourceMode: false,
    dirty: false,
    saving: false,
    saveTimer: 0,
    lastSavedAt: 0,
    editSnapshot: null,
    /** 本次编辑是否真的动过内容（用序列化文本比较会把「格式化差异」也当成修改） */
    editTouched: false,
    savedRaw: '',
    frontMatter: '',
    /** 编辑期记录的「顶层块 → 原文行范围」快照：保存时按块回写，见 patchedMarkdown */
    editBlocks: null,
    /** 上一次按块拼接的结果（文本 + 各块在结果里的新行号），保存成功后据此刷新快照 */
    lastCompose: null,
    theme: 'light',
    themeEpoch: 0,
    docSeq: 0,
    toc: [],
    /** 大纲列表的内容签名，未变化时跳过重建（编辑态每 420ms 会重算一次） */
    tocSignature: '',
    /** 与 toc 一一对应的标题元素，滚动时直接用，避免每帧重新查 DOM */
    tocEls: [],
    /** 标题相对内容顶部的偏移（惰性计算，布局变化时置空） */
    tocTops: null,
    tocActive: null,
    /** 大纲按钮的 id → 元素索引（避免每次高亮切换都遍历整个列表） */
    tocItems: null,
    outline: true,
    diagramQueue: [],
    diagramRunning: false,
    diagramSeq: 0,
    diagramCount: 0,
    diagramErrors: 0,
    /** 文档里的图表总数（含还没渲染的），状态栏用「已渲染/总数」表示进度 */
    diagramTotal: 0,
    /** 当前文档是不是「超长文档」（节点数过门槛：跳过分块布局 / 入场动画） */
    heavyDoc: false,
    /** 顶层块的实测高度，供 content-visibility 当占位高度（宽度变化后作废） */
    docHeights: null,
    /** mermaid 是否已按需加载并初始化（3.5 MB，文档里没有图表就不加载） */
    mermaidReady: false,
  };

  const store = {
    get(key, fallback) {
      try {
        const raw = localStorage.getItem(key);
        return raw === null ? fallback : JSON.parse(raw);
      } catch {
        return fallback;
      }
    },
    set(key, value) {
      try {
        localStorage.setItem(key, JSON.stringify(value));
      } catch {
        /* ignore */
      }
    },
    remove(key) {
      try {
        localStorage.removeItem(key);
      } catch {
        /* ignore */
      }
    },
  };

  // ---------------------------------------------------------- toast
  function toast(message, type = 'info') {
    const wrap = $('#toastWrap');
    const node = document.createElement('div');
    node.className = `toast ${type === 'error' ? 'error' : ''}`;
    node.innerHTML = `${icon(type === 'error' ? 'x' : 'check')}<span>${esc(message)}</span>`;
    wrap.appendChild(node);
    setTimeout(() => {
      node.classList.add('out');
      setTimeout(() => node.remove(), 200);
    }, type === 'error' ? 3600 : 2000);
  }

  async function copyText(text) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      try {
        const area = document.createElement('textarea');
        area.value = text;
        area.style.position = 'fixed';
        area.style.opacity = '0';
        document.body.appendChild(area);
        area.select();
        document.execCommand('copy');
        area.remove();
        return true;
      } catch {
        return false;
      }
    }
  }

  // ---------------------------------------------------------- IPC
  let ipcSeq = 0;
  const pending = new Map();

  function call(cmd, args = {}, options = {}) {
    return new Promise((resolve, reject) => {
      if (!window.ipc || typeof window.ipc.postMessage !== 'function') {
        reject(new Error('需要在桌面应用中运行'));
        return;
      }
      const id = ++ipcSeq;
      const timeout = options.timeout === 0 ? 0 : options.timeout || 120000;
      const timer = timeout
        ? setTimeout(() => {
            pending.delete(id);
            reject(new Error('操作超时'));
          }, timeout)
        : null;
      pending.set(id, { resolve, reject, timer });
      try {
        window.ipc.postMessage(JSON.stringify({ id, cmd, args }));
      } catch (err) {
        if (timer) clearTimeout(timer);
        pending.delete(id);
        reject(err);
      }
    });
  }

  window.__ipcResolve = function __ipcResolve(id, payload) {
    const entry = pending.get(id);
    if (!entry) return;
    pending.delete(id);
    if (entry.timer) clearTimeout(entry.timer);
    if (payload && payload.ok) entry.resolve(payload.data);
    else entry.reject(new Error((payload && payload.error) || '操作失败'));
  };

  // ---------------------------------------------------------- theme
  function applyTheme(persist) {
    document.documentElement.dataset.theme = state.theme;
    const light = $('#hljs-light');
    const dark = $('#hljs-dark');
    if (light) light.disabled = state.theme === 'dark';
    if (dark) dark.disabled = state.theme !== 'dark';
    const label = $('#btnTheme .btn-label');
    if (label) label.textContent = state.theme === 'dark' ? '浅色模式' : '深色模式';
    if (persist) store.set('mv.theme', state.theme);
    // 缓存里的图表 SVG 是旧主题的配色，整批作废（切回去时重渲染一次即可）
    dropAllCachedDocs();
    invalidateOutlineTops();
    initMermaid();
    rerenderDiagrams();
  }

  function toggleTheme() {
    state.theme = state.theme === 'dark' ? 'light' : 'dark';
    applyTheme(true);
  }

  // ---------------------------------------------------------- mermaid
  function initMermaid() {
    if (!window.mermaid) return false;
    const dark = state.theme === 'dark';    const fontFamily = '"Segoe UI", "Microsoft YaHei UI", "PingFang SC", sans-serif';
    window.mermaid.initialize({
      startOnLoad: false,
      securityLevel: 'loose',
      theme: 'base',
      darkMode: dark,
      fontFamily,
      suppressErrorRendering: true,
      themeVariables: dark
        ? {
            darkMode: true,
            background: '#12151a',
            primaryColor: '#1e2a3d',
            primaryTextColor: '#e6e9ee',
            primaryBorderColor: '#3d5a86',
            secondaryColor: '#1a2029',
            secondaryTextColor: '#dfe5ee',
            tertiaryColor: '#151a22',
            tertiaryTextColor: '#dfe5ee',
            lineColor: '#8b9ab0',
            textColor: '#e6e9ee',
            mainBkg: '#1b2330',
            nodeBorder: '#3d5a86',
            clusterBkg: '#171c24',
            clusterBorder: '#2c3542',
            edgeLabelBackground: '#12151a',
            noteBkgColor: '#2b2617',
            noteTextColor: '#f0e2b8',
            noteBorderColor: '#6b5c33',
            actorBkg: '#1e2a3d',
            actorBorder: '#3d5a86',
            actorTextColor: '#e6e9ee',
            signalColor: '#9fb0c7',
            signalTextColor: '#e6e9ee',
            labelBoxBkgColor: '#1e2a3d',
            labelBoxBorderColor: '#3d5a86',
            labelTextColor: '#e6e9ee',
            loopTextColor: '#c6d0de',
            activationBkgColor: '#243044',
            activationBorderColor: '#4a6a99',
            sequenceNumberColor: '#0f1115',
            fontFamily,
            fontSize: '14px',
          }
        : {
            background: '#ffffff',
            primaryColor: '#eef4ff',
            primaryTextColor: '#1f2328',
            primaryBorderColor: '#9dbcf5',
            secondaryColor: '#f3f5f9',
            secondaryTextColor: '#1f2328',
            tertiaryColor: '#fbfbfd',
            tertiaryTextColor: '#1f2328',
            lineColor: '#7a8ba5',
            textColor: '#1f2328',
            mainBkg: '#f2f6ff',
            nodeBorder: '#9dbcf5',
            clusterBkg: '#fafbfd',
            clusterBorder: '#d8dee7',
            edgeLabelBackground: '#ffffff',
            noteBkgColor: '#fff8e6',
            noteTextColor: '#5c4b1f',
            noteBorderColor: '#e6cf9a',
            actorBkg: '#eef4ff',
            actorBorder: '#9dbcf5',
            actorTextColor: '#1f2328',
            signalColor: '#4a5a72',
            signalTextColor: '#1f2328',
            labelBoxBkgColor: '#eef4ff',
            labelBoxBorderColor: '#9dbcf5',
            labelTextColor: '#1f2328',
            loopTextColor: '#3d4b5f',
            activationBkgColor: '#dce9ff',
            activationBorderColor: '#6f97dc',
            fontFamily,
            fontSize: '14px',
          },
      flowchart: { useMaxWidth: true, htmlLabels: true, curve: 'basis', padding: 12 },
      sequence: { useMaxWidth: true, wrap: true, mirrorActors: false },
      gantt: { useMaxWidth: true },
      journey: { useMaxWidth: true },
      class: { useMaxWidth: true },
      state: { useMaxWidth: true },
      er: { useMaxWidth: true },
      pie: { useMaxWidth: true },
      mindmap: { useMaxWidth: true },
      timeline: { useMaxWidth: true },
      quadrantChart: { useMaxWidth: true },
      gitGraph: { useMaxWidth: true },
    });
    state.mermaidReady = true;
    return true;
  }

  function loadingMarkup(text) {
    return `<div class="diagram-loading"><span class="spinner"></span><span>${esc(text || '正在渲染图表…')}</span></div>`;
  }

  function isMermaidBlock(code) {
    if (!code) return false;
    if (code.classList.contains('language-mermaid') || code.classList.contains('lang-mermaid')) {
      return true;
    }
    const pre = code.closest('pre');
    return !!pre && (pre.getAttribute('lang') === 'mermaid' || pre.dataset.lang === 'mermaid');
  }

  function prepareDiagram(pre, code) {
    const source = code.textContent.replace(/\n$/, '');
    const card = document.createElement('div');
    card.className = 'diagram';
    card.dataset.source = source;
    card.dataset.epoch = String(state.themeEpoch);
    // 卡片替换掉了原来的 <pre>，源码位置要跟着搬过来，否则保存时这块找不到原文
    const sourcepos = pre.getAttribute('data-sourcepos');
    if (sourcepos) card.setAttribute('data-sourcepos', sourcepos);
    card.innerHTML = `
      <div class="diagram-tag">Mermaid</div>
      <div class="diagram-inner">${loadingMarkup()}</div>
      <div class="diagram-tools">
        <button class="diag-btn" data-diag="zoom" title="点击放大查看">${icon('expand')}点击放大</button>
        <button class="diag-btn" data-diag="copy" title="复制 Mermaid 源码">${icon('copy')}复制源码</button>
      </div>`;
    pre.replaceWith(card);
    state.diagramTotal += 1;
    watchDiagram(card);
  }

  /**
   * 图表懒渲染：mermaid 单张要 150ms 左右，几十张图的文档一次性全渲染会白烧好几秒，
   * 而且全在主线程上。这里只在卡片进入视口前后（上下各一屏多）才排队渲染。
   */
  let diagramObserver = null;
  function diagramObserverFor() {
    if (diagramObserver) return diagramObserver;
    if (typeof IntersectionObserver !== 'function') return null;
    diagramObserver = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          const card = entry.target;
          // 一张卡只需要触发一次，进队列后就不用再观察了
          diagramObserver.unobserve(card);
          if (!card.isConnected || card.dataset.ready === '1') continue;
          queueDiagram(card);
        }
      },
      { root: scroll, rootMargin: '1500px 0px', threshold: 0 }
    );
    return diagramObserver;
  }

  function watchDiagram(card) {
    if (!card || !card.isConnected) return;
    const observer = diagramObserverFor();
    if (!observer) {
      // 老内核兜底：没有 IntersectionObserver 就照旧全量渲染
      queueDiagram(card);
      return;
    }
    observer.observe(card);
  }

  /** 预览里点还没渲染的图表时，立刻插队渲染，别让用户对着转圈点。 */
  function renderDiagramNow(card) {
    if (!card || card.dataset.ready === '1') return;
    if (diagramObserver) diagramObserver.unobserve(card);
    queueDiagram(card);
  }

  function queueDiagram(card) {
    if (!card || !card.isConnected) return;
    if (state.diagramQueue.includes(card)) return;
    card.dataset.epoch = String(state.themeEpoch);
    state.diagramQueue.push(card);
    void drainDiagramQueue();
  }

  /**
   * mermaid.min.js 有 3.5 MB，占启动时全部 JS 的九成。
   * 绝大多数文档没有图表，所以只在真的遇到 ```mermaid 时才按需拉取。
   */
  let mermaidLoading = null;
  function ensureMermaid() {
    if (window.mermaid) {
      if (!state.mermaidReady) initMermaid();
      return Promise.resolve(true);
    }
    if (mermaidLoading) return mermaidLoading;
    mermaidLoading = new Promise((resolve) => {
      const script = document.createElement('script');
      script.src = '/assets/mermaid.min.js';
      script.defer = true;
      script.onload = () => {
        const ok = initMermaid();
        if (!ok) postLog('[boot] mermaid 已加载但初始化失败');
        resolve(ok);
      };
      script.onerror = () => {
        postLog('[boot] mermaid 运行时加载失败');
        resolve(false);
      };
      document.head.appendChild(script);
    });
    return mermaidLoading;
  }

  async function drainDiagramQueue() {
    if (state.diagramRunning) return;
    state.diagramRunning = true;
    try {
      if (!window.mermaid) await ensureMermaid();
      while (state.diagramQueue.length) {
        const card = state.diagramQueue.shift();
        if (!card || !card.isConnected) continue;
        await renderDiagram(card);
      }
    } finally {
      state.diagramRunning = false;
      updateDiagramStatus();
    }
  }

  async function renderDiagram(card) {
    const source = card.dataset.source || '';
    const epoch = card.dataset.epoch;
    const inner = card.querySelector('.diagram-inner');
    if (!inner) return;

    if (!window.mermaid) {
      showDiagramError(card, 'Mermaid 运行时未加载，无法渲染图表。', source);
      return;
    }

    try {
      const id = `mmd-${++state.diagramSeq}`;
      const result = await window.mermaid.render(id, source);
      if (!card.isConnected || card.dataset.epoch !== epoch) return;
      const svg = result && result.svg ? result.svg : '';
      if (!svg) throw new Error('渲染结果为空');
      inner.innerHTML = svg;
      const svgEl = inner.querySelector('svg');
      if (svgEl) {
        // 保留 mermaid 自带的 max-width（图表较窄时不会被拉伸放大）。
        svgEl.removeAttribute('height');
      }
      card.dataset.ready = '1';
      state.diagramCount += 1;
      updateDiagramStatus();
      // 图表从占位符换成 SVG 会改变高度 → 大纲偏移缓存失效，块占位高度也要跟着更新
      syncBlockContainment(card);
      scheduleOutlineResync();
    } catch (err) {
      if (!card.isConnected) return;
      const message = (err && (err.message || err.str)) || String(err);
      postLog(`[mermaid] 渲染失败：${message}\n--- source ---\n${source.slice(0, 1200)}`);
      showDiagramError(card, message, source);
    }
  }

  function showDiagramError(card, message, source) {
    state.diagramErrors += 1;
    const box = document.createElement('div');
    box.className = 'diagram-error';
    box.innerHTML = `
      <div class="diagram-error-head">${icon('x')}<span>Mermaid 渲染失败</span></div>
      <div class="diagram-error-msg">${esc(message)}</div>
      <pre><code class="language-text"></code></pre>`;
    box.querySelector('code').textContent = source;
    card.replaceWith(box);
    updateDiagramStatus();
    scheduleOutlineResync();
  }

  async function rerenderDiagrams() {
    state.themeEpoch += 1;
    state.diagramCount = 0;
    state.diagramErrors = 0;
    state.diagramQueue.length = 0;
    if (!state.doc || state.sourceMode) return;
    const cards = $$('.diagram[data-source]', content);
    if (!cards.length) return;
    for (const card of cards) {
      card.dataset.ready = '';
      card.dataset.epoch = String(state.themeEpoch);
      const inner = card.querySelector('.diagram-inner');
      if (inner) inner.innerHTML = loadingMarkup();
      // 主题切换也走懒渲染：可见的会立刻被观察到，离屏的等滚到再画
      watchDiagram(card);
    }
  }

  /** 把还没渲染的图表全部排进队列（打印 / 导出 PDF 前调用）。 */
  async function renderAllDiagrams() {
    if (!state.doc) return 0;
    const cards = $$('.diagram', content).filter((card) => card.dataset.ready !== '1');
    if (!cards.length) return 0;
    if (diagramObserver) {
      for (const card of cards) diagramObserver.unobserve(card);
    }
    for (const card of cards) {
      card.dataset.epoch = String(state.themeEpoch);
      if (!state.diagramQueue.includes(card)) state.diagramQueue.push(card);
    }
    void drainDiagramQueue();
    return cards.length;
  }

  async function waitForDiagrams(timeoutMs = 30000) {
    const start = performance.now();
    while (performance.now() - start < timeoutMs) {
      if (!state.diagramRunning && !state.diagramQueue.length) return true;
      await new Promise((resolve) => setTimeout(resolve, 60));
    }
    return false;
  }

  function countPendingDiagrams() {
    return Math.max(0, state.diagramTotal - state.diagramCount - state.diagramErrors);
  }

  /**
   * 打印 / 导出 PDF。图表是懒渲染的，离屏的那些还没画，
   * 直接打印会打出一堆转圈占位，所以先把它们补渲染完再交给系统打印。
   */
  async function printDoc() {
    if (!state.doc) {
      window.print();
      return;
    }
    // 分片挂载还没补齐的话，直接打印会缺掉后半篇
    if (pendingMount) await pendingMount;
    const pending = countPendingDiagrams();
    // 代码高亮是懒的，打印前必须补齐，否则打在纸上的是没上色的源码
    renderAllCode();
    if (pending > 0) {
      const previousStatus = statusWords.textContent;
      setBusy(true, `正在准备 ${pending} 个图表…`);
      try {
        await renderAllDiagrams();
        await waitForDiagrams();
      } finally {
        setBusy(false);
        statusWords.textContent = previousStatus;
      }
    }
    window.print();
  }

  function updateDiagramStatus() {
    if (!state.doc) {
      statusDiagrams.textContent = '';
      return;
    }
    const ready = state.diagramCount;
    const failed = state.diagramErrors;
    const total = state.diagramTotal;
    if (!total) {
      statusDiagrams.textContent = '';
      return;
    }
    const pending = countPendingDiagrams();
    const parts = [];
    parts.push(pending > 0 ? `${ready}/${total} 个图表` : `${ready} 个图表`);
    if (failed) parts.push(`${failed} 个失败`);
    statusDiagrams.textContent = parts.join(' · ');
  }

  // ---------------------------------------------------------- welcome
  function recentMarkup() {
    if (!state.recent.length) {
      return `<div class="recent-empty">还没有打开过文件，最近的记录会显示在这里。</div>`;
    }
    return state.recent
      .map(
        (item) => `
        <button class="recent-item" data-recent="${esc(item.path)}" title="${esc(item.path)}">
          ${icon(item.type === 'folder' ? 'folder' : 'file')}
          <span class="r-main">
            <span class="r-name">${esc(item.name)}</span>
            <span class="r-path">${esc(item.path)}</span>
          </span>
        </button>`
      )
      .join('');
  }

  function renderWelcome(note) {
    mountToken += 1; // 取消进行中的分片挂载
    state.doc = null;
    state.currentPath = null;
    state.mode = 'preview';
    state.sourceMode = false;
    state.dirty = false;
    state.editSnapshot = null;
    state.frontMatter = '';
    state.diagramQueue.length = 0;
    state.diagramCount = 0;
    state.diagramErrors = 0;
    state.diagramTotal = 0;
    if (diagramObserver) diagramObserver.disconnect();
    if (codeObserver) codeObserver.disconnect();
    codeQueue.length = 0;
    content.hidden = false;
    sourceView.hidden = true;
    content.classList.add('is-welcome');
    paintMode();
    statusWords.textContent = '';
    statusDiagrams.textContent = '';
    statusEncoding.textContent = '';
    docKicker.textContent = state.root ? state.root : '未打开文件';
    docTitleBar.textContent = state.root ? baseName(state.root) : 'Markdown 预览';
    statusPath.textContent = state.root || '';
    statusPath.title = state.root || '';

    content.innerHTML = `
      <div class="welcome">
        <div class="welcome-hero">
          <div class="welcome-logo">${icon('markdown')}</div>
          <div>
            <h1>Markdown 预览</h1>
            <p class="sub">轻量、快速的本地 Markdown 阅读器${note ? ` · ${esc(note)}` : ''}</p>
          </div>
        </div>
        <div class="welcome-actions">
          <button class="primary-btn" data-act="open-file">${icon('file')}打开文件</button>
          <button class="secondary-btn" data-act="open-folder">${icon('folder')}打开文件夹</button>
        </div>
        <div class="welcome-grid">
          <div class="card">
            <h2 class="card-title">最近打开</h2>
            <div class="recent-list">${recentMarkup()}</div>
          </div>
          <div class="card">
            <h2 class="card-title">能力</h2>
            <div class="feature-list">
              <div class="feature">
                <span class="dot">${icon('expand')}</span>
                <div><b>Mermaid 图表</b><span>点击图表放大，按住左键拖动平移，滚轮缩放</span></div>
              </div>
              <div class="feature">
                <span class="dot">${icon('folder')}</span>
                <div><b>文件夹浏览</b><span>左侧列出目录内所有 Markdown 文件，点击即读</span></div>
              </div>
              <div class="feature">
                <span class="dot">${icon('list')}</span>
                <div><b>右侧大纲</b><span>自动提取标题，滚动高亮，点击跳转，底部显示阅读进度</span></div>
              </div>
              <div class="feature">
                <span class="dot">${icon('code')}</span>
                <div><b>富文本编辑</b><span>顶部切换「编辑」，像 Word 一样改内容，自动保存回 Markdown</span></div>
              </div>
              <div class="feature">
                <span class="dot">${icon('code')}</span>
                <div><b>代码高亮</b><span>GFM 表格、任务列表、脚注与常见语言高亮</span></div>
              </div>
            </div>
          </div>
        </div>
        <div class="kbd-row">
          <span><kbd>Ctrl</kbd><kbd>O</kbd> 打开文件</span>
          <span><kbd>Ctrl</kbd><kbd>Shift</kbd><kbd>O</kbd> 打开文件夹</span>
          <span><kbd>Ctrl</kbd><kbd>E</kbd> 编辑 / 预览</span>
          <span><kbd>Ctrl</kbd><kbd>S</kbd> 保存</span>
          <span><kbd>Ctrl</kbd><kbd>F</kbd> 查找</span>
          <span><kbd>Ctrl</kbd><kbd>Shift</kbd><kbd>E</kbd> 源码</span>
        </div>
      </div>`;
    cancelScrollAnim();
    scroll.scrollTo({ top: 0, behavior: 'instant' });
    updateDiagramStatus();
    buildOutline();
    hideBanner();
    if (findState.open) findClose();
  }

  // ---------------------------------------------------------- file tree
  function updateRootInfo() {
    if (state.root) {
      rootInfo.hidden = false;
      rootName.textContent = baseName(state.root);
      rootPath.textContent = state.root;
      rootPath.title = state.root;
      fileCount.textContent = scanState.running
        ? `扫描中 ${scanState.files}${scanState.truncated ? '+' : ''}…`
        : state.total
          ? `${state.total} 个 md`
          : '';
    } else {
      rootInfo.hidden = true;
      rootName.textContent = '';
      rootPath.textContent = '';
      fileCount.textContent = '';
    }
  }

  function filterTree(nodes, query) {
    const q = query.toLowerCase();
    const out = [];
    for (const node of nodes) {
      if (node.type === 'dir') {
        const children = filterTree(node.children || [], query);
        if (children.length) out.push({ ...node, children });
      } else if (node.name.toLowerCase().includes(q) || node.path.toLowerCase().includes(q)) {
        out.push(node);
      }
    }
    return out;
  }

  /** 当前这棵树按路径建索引，展开折叠目录时不用再递归找节点。 */
  let treeIndex = new Map();

  function indexTree(nodes, map) {
    for (const node of nodes) {
      map.set(node.path, node);
      if (node.type === 'dir' && node.children) indexTree(node.children, map);
    }
    return map;
  }

  /** 把某个文件所在的各级父目录标记为展开，保证它一定被构建出来。 */
  function markAncestorsExpanded(nodes, target, chain = []) {
    for (const node of nodes) {
      if (node.type === 'dir') {
        const next = chain.concat(node.path);
        if (markAncestorsExpanded(node.children || [], target, next)) {
          for (const p of next) state.expanded.add(p);
          return true;
        }
      } else if (node.path === target) {
        for (const p of chain) state.expanded.add(p);
        return true;
      }
    }
    return false;
  }

  /** 折叠时省掉了子节点，展开那一刻再补建（只补一次）。 */
  function materializeGroup(group) {
    const children = group.querySelector(':scope > .tree-children');
    if (!children || children.dataset.lazy !== '1') return;
    const node = treeIndex.get(group.dataset.path);
    if (!node) return;
    delete children.dataset.lazy;
    children.appendChild(buildNodes(node.children || []));
  }

  function buildNodes(nodes) {
    const frag = document.createDocumentFragment();
    for (const node of nodes) {
      if (node.type === 'dir') {
        const open = state.filter || state.expanded.has(node.path);
        const group = document.createElement('div');
        group.className = `tree-group${open ? ' open' : ''}`;
        group.dataset.path = node.path;

        const button = document.createElement('button');
        button.className = 'tree-folder';
        button.title = node.path;
        button.innerHTML = `
          <svg class="ico chev" aria-hidden="true"><use href="#i-chevron"></use></svg>
          <svg class="ico folder-ico" aria-hidden="true"><use href="#i-folder"></use></svg>
          <span class="name">${esc(node.name)}</span>
          <span class="fcount">${node.count || ''}</span>`;
        group.appendChild(button);

        const children = document.createElement('div');
        children.className = 'tree-children';
        // 折叠的目录先不建子节点：几千个文件的仓库，全建出来要几百毫秒，
        // 而默认能看到的只有顶层。展开时由 materializeGroup 补上，之后 DOM 与旧实现一致。
        if (open) {
          children.appendChild(buildNodes(node.children || []));
        } else {
          children.dataset.lazy = '1';
        }
        group.appendChild(children);
        frag.appendChild(group);
      } else {
        const button = document.createElement('button');
        button.className = `tree-file${node.path === state.currentPath ? ' active' : ''}`;
        button.dataset.path = node.path;
        button.title = node.path;
        button.innerHTML = `
          <svg class="ico file-ico" aria-hidden="true"><use href="#i-file"></use></svg>
          <span class="name">${esc(node.name)}</span>
          <span class="badge">${formatSize(node.size)}</span>`;
        frag.appendChild(button);
      }
    }
    return frag;
  }

  function renderTree() {
    fileTree.innerHTML = '';
    if (!state.root) {
      fileTree.innerHTML = `
        <div class="tree-empty">
          ${icon('folder')}
          <div>尚未打开文件夹</div>
          <div style="margin-top:2px;opacity:.75">打开后这里会列出所有 Markdown 文件</div>
          <button class="secondary-btn" data-act="open-folder" style="margin-top:14px;height:32px;font-size:12px">选择文件夹</button>
        </div>`;
      updateRootInfo();
      return;
    }

    let nodes = state.tree;
    if (state.filter) nodes = filterTree(nodes, state.filter);
    treeIndex = indexTree(nodes, new Map());
    // 当前文档所在的各级目录先算作展开，否则它自己那条目压根不会被建出来
    if (state.currentPath && nodes.length) markAncestorsExpanded(nodes, state.currentPath);
    if (!nodes.length) {
      fileTree.innerHTML = `<div class="filter-empty">${
        state.filter ? '没有匹配的文件' : scanState.running ? '正在扫描目录…' : '这个文件夹中没有 Markdown 文件'
      }</div>`;
    } else {
      fileTree.appendChild(buildNodes(nodes));
    }
    const active = $('.tree-file.active', fileTree);
    if (active) {
      expandAncestors(active, true);
      active.scrollIntoView({ block: 'nearest' });
    }
    updateRootInfo();
  }

  function expandAncestors(node, save = true) {
    let group = node.closest('.tree-group');
    while (group) {
      group.classList.add('open');
      if (save && group.dataset.path) {
        state.expanded.add(group.dataset.path);
      }
      group = group.parentElement ? group.parentElement.closest('.tree-group') : null;
    }
    if (save) persistExpanded();
  }

  function persistExpanded() {
    const list = Array.from(state.expanded).slice(-500);
    store.set('mv.expanded', list);
  }

  function markActiveInTree(path) {
    $$('.tree-file.active', fileTree).forEach((el) => el.classList.remove('active'));
    if (!path) return;
    let button = $$('.tree-file', fileTree).find((el) => el.dataset.path === path);
    if (!button && state.root) {
      // 目标在还没展开（因而没建出来）的目录里：重建一次树，
      // renderTree 会按 currentPath 把那一支提前展开
      renderTree();
      button = $$('.tree-file', fileTree).find((el) => el.dataset.path === path);
    }
    if (!button) return;
    button.classList.add('active');
    state.expanded = new Set(state.expanded);
    let group = button.closest('.tree-group');
    while (group) {
      group.classList.add('open');
      if (group.dataset.path) state.expanded.add(group.dataset.path);
      group = group.parentElement ? group.parentElement.closest('.tree-group') : null;
    }
    persistExpanded();
    button.scrollIntoView({ block: 'nearest' });
  }

  // ---------------------------------------------------------- recent
  function addRecent(entry) {
    const path = entry.path;
    if (!path) return;
    state.recent = state.recent.filter((item) => item.path !== path);
    state.recent.unshift({
      path,
      name: entry.name || baseName(path),
      type: entry.type || 'file',
      at: Date.now(),
    });
    state.recent = state.recent.slice(0, 8);
    store.set('mv.recent', state.recent);
    if (!state.doc) {
      // 欢迎页上的最近列表实时更新
      const list = $('.recent-list', content);
      if (list) list.innerHTML = recentMarkup();
    }
  }

  function removeRecent(path) {
    state.recent = state.recent.filter((item) => item.path !== path);
    store.set('mv.recent', state.recent);
    const list = $('.recent-list', content);
    if (list) list.innerHTML = recentMarkup();
  }

  async function openRecent(path) {
    if (!(await leaveEditIfNeeded())) return;
    setBusy(true, '正在打开…');
    try {
      const res = await call('openPath', { path }, { timeout: 0 });
      if (res) applyWorkspace(res);
    } catch (err) {
      toast(err.message, 'error');
      removeRecent(path);
      removeRoot(path);
    } finally {
      setBusy(false);
    }
  }

  // ---------------------------------------------------------- 历史目录
  // 打开过的目录（文件夹 / 单文件的所在目录）记进 mv.roots，侧栏顶部可点开下拉快速切换。
  const MAX_ROOTS = 12;

  function pushRoot(path) {
    if (!path) return;
    state.roots = state.roots.filter((root) => root !== path);
    state.roots.unshift(path);
    state.roots = state.roots.slice(0, MAX_ROOTS);
    store.set('mv.roots', state.roots);
  }

  function removeRoot(path) {
    if (!state.roots.includes(path)) return;
    state.roots = state.roots.filter((root) => root !== path);
    store.set('mv.roots', state.roots);
  }

  function showRootMenu() {
    if (!state.roots.length) return;
    const frag = document.createDocumentFragment();
    for (const path of state.roots) {
      const item = document.createElement('button');
      item.className = `ctx-item dir-item${path === state.root ? ' current' : ''}`;
      item.dataset.dir = path;
      item.setAttribute('role', 'menuitem');
      item.title = path;
      item.innerHTML = `
        ${icon(path === state.root ? 'folder-open' : 'folder')}
        <span class="d-main">
          <span class="d-name">${esc(baseName(path))}</span>
          <span class="d-path">${esc(path)}</span>
        </span>`;
      frag.appendChild(item);
    }
    const sep = document.createElement('span');
    sep.className = 'ctx-sep';
    frag.appendChild(sep);
    const pick = document.createElement('button');
    pick.className = 'ctx-item dir-item dir-pick';
    pick.dataset.act = 'pick-folder';
    pick.setAttribute('role', 'menuitem');
    pick.innerHTML = `
      ${icon('folder-open')}
      <span class="d-main"><span class="d-name">打开文件夹…</span></span>`;
    frag.appendChild(pick);
    rootMenu.replaceChildren(frag);

    // 宽度贴合侧栏上的目录区，出现在它正下方
    const rect = rootInfo.getBoundingClientRect();
    rootMenu.style.width = `${rect.width}px`;
    rootMenu.style.left = `${clamp(rect.left, 4, Math.max(4, window.innerWidth - rect.width - 8))}px`;
    rootMenu.hidden = false;
    rootInfo.classList.add('menu-open');
    const menuRect = rootMenu.getBoundingClientRect();
    rootMenu.style.top = `${clamp(
      rect.bottom + 4,
      4,
      Math.max(4, window.innerHeight - menuRect.height - 8)
    )}px`;
  }

  function hideRootMenu() {
    if (!rootMenu.hidden) rootMenu.hidden = true;
    rootInfo.classList.remove('menu-open');
  }

  // ---------------------------------------------------------- 标签页
  // 每个标签只记 { path, name, pinned, scroll }：文档内容不缓存，切回来时重新读盘
  // （读盘 + 渲染都在 Rust 后台线程，顺带保证看到的是最新内容）。
  // 固定（pinned）的标签排在前面，「关闭其他」不会动它们。
  const TAB_BAR_HEIGHT = 36;
  const FIND_BASE_OFFSET = 62;

  /** 标签路径的比较键：Rust 侧统一返回反斜杠路径，但旧数据 / 手改数据可能是正斜杠，
   *  直接字符串比较会造出两个指向同一个文件的标签。 */
  function tabPathKey(path) {
    return String(path || '').replace(/\\/g, '/');
  }

  function tabOf(path) {
    if (!path) return null;
    const key = tabPathKey(path);
    return state.tabs.find((tab) => tabPathKey(tab.path) === key) || null;
  }

  /** 展示顺序：固定的在前，其余按打开顺序 */
  function tabOrder() {
    const pinned = state.tabs.filter((tab) => tab.pinned);
    const loose = state.tabs.filter((tab) => !tab.pinned);
    return pinned.concat(loose);
  }

  function persistTabs() {
    store.set(
      'mv.tabs',
      state.tabs.map((tab) => ({ path: tab.path, name: tab.name, pinned: !!tab.pinned }))
    );
    store.set('mv.activeTab', state.currentPath || '');
  }

  function upsertTab(path, name) {
    if (!path) return null;
    let tab = tabOf(path);
    if (!tab) {
      tab = { path, name: name || baseName(path), pinned: false, scroll: 0 };
      state.tabs.push(tab);
    } else if (name && tab.name !== name) {
      tab.name = name;
    }
    return tab;
  }

  /** 查找栏是绝对定位的，标签栏出现后要整体下移 */
  function syncFindbarOffset() {
    const offset = FIND_BASE_OFFSET + (state.tabs.length ? TAB_BAR_HEIGHT : 0);
    app.style.setProperty('--mv-top-offset', `${offset}px`);
  }

  function renderTabs() {
    tabbar.hidden = !state.tabs.length;
    syncFindbarOffset();
    if (!state.tabs.length) {
      tabStrip.replaceChildren();
      return;
    }
    const frag = document.createDocumentFragment();
    for (const tab of tabOrder()) {
      const active = tabPathKey(tab.path) === tabPathKey(state.currentPath);
      const el = document.createElement('div');
      el.className = `tab${active ? ' active' : ''}${tab.pinned ? ' pinned' : ''}`;
      el.dataset.path = tab.path;
      el.title = tab.path;
      el.setAttribute('role', 'tab');
      el.setAttribute('aria-selected', active ? 'true' : 'false');
      el.innerHTML = `
        <svg class="ico tab-pin" aria-hidden="true"><use href="#i-pin"></use></svg>
        <span class="tab-name">${esc(tab.name)}</span>
        <button class="tab-close" data-tclose="1" title="关闭标签页 (Ctrl+W)" aria-label="关闭标签页">${icon('x')}</button>`;
      frag.appendChild(el);
    }
    tabStrip.replaceChildren(frag);
    const active = $('.tab.active', tabStrip);
    if (active) active.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }

  /** 记住当前文档的滚动位置，切回来时恢复（同一篇文档来回切换不该跳回顶部） */
  function rememberScroll() {
    const tab = tabOf(state.currentPath);
    if (!tab) return;
    tab.scroll = scroll.scrollTop;
    // 只记像素不够：切回来时要重新渲染，图表和图片会把页面重新撑高
    tab.head = snapshotHead();
  }

  async function activateTab(path) {
    if (!path || path === state.currentPath) return;
    const tab = tabOf(path);
    rememberScroll();
    await openDoc(path, {
      scrollTop: tab ? tab.scroll : 0,
      head: tab ? tab.head || undefined : undefined,
    });
  }

  function cycleTab(step) {
    const list = tabOrder();
    if (list.length < 2) return;
    const index = list.findIndex((tab) => tab.path === state.currentPath);
    const next = list[(index + step + list.length) % list.length];
    if (next) void activateTab(next.path);
  }

  // ---------------------------------------------------------- 前进 / 后退
  // 一次「导航」= 打开某篇文档（可带锚点），或跳到当前文档里的某个锚点。
  // 滚动位置随滚动更新，后退时尽量回到离开的位置；条目带锚点时优先按锚点定位，
  // 这样图片 / 图表懒渲染导致的高度变化不会让位置漂掉。
  const NAV_LIMIT = 80;
  const nav = { items: [], index: -1, busy: false };

  function navCurrent() {
    return nav.index >= 0 ? nav.items[nav.index] : null;
  }

  function navSync() {
    if (btnBack) btnBack.disabled = nav.index <= 0;
    if (btnForward) {
      btnForward.disabled = nav.index < 0 || nav.index >= nav.items.length - 1;
    }
  }

  /** 记录一次导航。正在前进 / 后退时不记录，否则会把历史越滚越长。 */
  function navPush(entry) {
    if (nav.busy || !entry || !entry.path) return;
    const anchor = decodeAnchor(entry.anchor);
    const last = navCurrent();
    const samePath = last && tabPathKey(last.path) === tabPathKey(entry.path);
    if (samePath && (last.anchor || '') === anchor) {
      // 同一篇的同一个位置（重新载入、重复点同一个标题）只更新滚动位置
      if (Number.isFinite(entry.scroll)) last.scroll = entry.scroll;
      if (entry.head) last.head = entry.head;
      navSync();
      return;
    }
    nav.items = nav.items.slice(0, nav.index + 1);
    nav.items.push({
      path: entry.path,
      anchor,
      // 锚点跳转落定后的像素位置：用来判断用户后来有没有自己滚走
      anchorTop: null,
      scroll: Number.isFinite(entry.scroll) ? entry.scroll : 0,
      // 「顶部标题 + 偏移」：懒渲染把页面撑高后，靠它把位置重新对准（见 settleToHead）
      head: entry.head || null,
    });
    if (nav.items.length > NAV_LIMIT) nav.items.splice(0, nav.items.length - NAV_LIMIT);
    nav.index = nav.items.length - 1;
    navSync();
  }

  function decodeAnchor(raw) {
    const text = String(raw || '');
    try {
      return decodeURIComponent(text);
    } catch {
      return text;
    }
  }

  /** 锚点跳转动画结束：记住落点，之后据此判断用户是否已经滚离这个锚点 */
  function navAnchorSettled(anchor) {
    const entry = navCurrent();
    if (!entry || !entry.anchor || entry.anchor !== decodeAnchor(anchor)) return;
    entry.anchorTop = scroll.scrollTop;
    entry.scroll = scroll.scrollTop;
  }

  /**
   * 滚动时同步当前条目的位置。
   *
   * 带锚点的条目不能一直按锚点恢复：用户跳到标题后往往继续往下读，
   * 这时候再按锚点后退就会跳回标题处（看起来就是「位置不对」）。
   * 所以只有「还停在锚点附近」时才保留锚点，滚开了就退回像素位置。
   */
  function navNoteScroll() {
    // 还原位置时我们自己在改 scrollTop，那不是「用户滚走了」
    if (settle) return;
    const entry = navCurrent();
    if (!entry || nav.busy || !state.currentPath) return;
    if (tabPathKey(entry.path) !== tabPathKey(state.currentPath)) return;
    const y = scroll.scrollTop;
    if (entry.anchor) {
      // 锚点跳转动画途中不算「用户自己滚走了」
      if (scrollAnim.running) return;
      if (entry.anchorTop == null) {
        // 动画被用户打断，锚点没落定，直接作废
        entry.anchor = '';
      } else if (Math.abs(y - entry.anchorTop) > 24) {
        entry.anchor = '';
      }
      if (entry.anchor) return;
    }
    entry.scroll = y;
    // 顺手记下「顶部是哪条标题」：纯像素位置在页面被图表撑高后会失效
    entry.head = snapshotHead();
  }

  async function navGo(delta) {
    if (nav.busy) return;
    const target = nav.index + delta;
    if (target < 0 || target >= nav.items.length) return;
    const entry = nav.items[target];
    const sameDoc =
      state.currentPath && tabPathKey(entry.path) === tabPathKey(state.currentPath);

    // 目标文档已经被删除 / 移走：从历史里剔掉这一条，别把当前正文换成错误页
    if (!sameDoc) {
      const info = await call('statDoc', { path: entry.path }).catch(() => null);
      if (!info || !info.exists) {
        nav.items.splice(target, 1);
        if (target < nav.index) nav.index -= 1;
        navSync();
        toast(`文件已不存在：${entry.path}`, 'error');
        return;
      }
    }

    const from = nav.index;
    nav.busy = true;
    nav.index = target;
    navSync();
    try {
      if (sameDoc) {
        if (entry.anchor) {
          scrollToAnchor(entry.anchor);
          return;
        }
        if (!settleToHead(entry.head, settleRestDone)) scroll.scrollTop = entry.scroll || 0;
        return;
      }
      const ok = await openDoc(entry.path, {
        anchor: entry.anchor || undefined,
        scrollTop: entry.scroll || 0,
        head: entry.head || undefined,
        fromHistory: true,
      });
      if (!ok) nav.index = from;
    } finally {
      nav.busy = false;
      navSync();
    }
  }

  // ---------------------------------------------------------- 位置还原
  // 打开文档是「先塞 DOM、再把 scrollTop 写进去」，而这时 Mermaid 还只是占位符、
  // 图片也还没解码，页面比最终矮一大截（实测 9066 vs 11738）。等懒渲染把高度撑回来，
  // 同一个像素值已经落在别的段落上了 —— 用户看到的就是「后退位置不对」。
  // 所以位置改记「视口顶上方是哪条标题 + 相对它的偏移」，并在布局继续变化的
  // 这段时间里反复对准，直到高度稳定、或用户自己动手接管滚动。
  let settle = null;

  /** 当前位置的稳定描述：判定线上方最后一条标题 + 它到滚动位置的像素差。 */
  function snapshotHead() {
    if (!state.tocEls.length) return null;
    const tops = outlineTops();
    if (!tops || !tops.length) return null;
    // 与大纲高亮同一条判定线，保证「高亮的这一节」就是记录的这一节
    const line = scroll.scrollTop + 84;
    let lo = 0;
    let hi = tops.length - 1;
    let index = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (tops[mid] <= line) {
        index = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    const item = index >= 0 ? state.toc[index] : null;
    if (!item) return null;
    return { id: item.id, delta: Math.round(scroll.scrollTop - tops[index]) };
  }

  /** 按「标题 + 偏移」写一次 scrollTop；标题不在当前文档里就返回 false。 */
  function applyHeadOffset(head) {
    const el = head && head.id ? document.getElementById(head.id) : null;
    if (!el) return false;
    // 与 outlineTops 同一套换算：元素相对「内容顶」的偏移 = 对齐它所需的 scrollTop
    const base = scroll.getBoundingClientRect().top - scroll.scrollTop;
    const top = el.getBoundingClientRect().top - base;
    const max = Math.max(0, scroll.scrollHeight - scroll.clientHeight);
    const target = clamp(top + (Number(head.delta) || 0), 0, max);
    if (Math.abs(target - scroll.scrollTop) >= 1) {
      scroll.scrollTo({ top: target, behavior: 'instant' });
    }
    return true;
  }

  function endSettle(runDone) {
    const record = settle;
    if (!record) return;
    settle = null;
    if (record.observer) record.observer.disconnect();
    clearTimeout(record.timer);
    window.removeEventListener('wheel', settleInterrupt, true);
    window.removeEventListener('touchstart', settleInterrupt, true);
    window.removeEventListener('mousedown', settleInterrupt, true);
    window.removeEventListener('keydown', settleInterrupt, true);
    if (runDone && record.onDone) record.onDone();
  }

  /** 用户一动滚轮 / 选区 / 键盘，立刻把滚动控制权交还，别把人拽回去。 */
  function settleInterrupt() {
    endSettle(true);
  }

  /**
   * 按「标题 + 偏移」定位，并在一段时间内跟着布局变化重新对准。
   * 返回 false 表示这条记录在当前文档里用不了，调用方应退回像素位置。
   */
  function settleToHead(head, onDone) {
    endSettle(false);
    if (!head || !head.id || !document.getElementById(head.id)) return false;
    const record = { head, onDone, observer: null, timer: 0, elapsed: 0, quiet: 0, height: -1 };
    settle = record;
    applyHeadOffset(head);

    if (typeof ResizeObserver === 'function' && content) {
      record.observer = new ResizeObserver(() => applyHeadOffset(head));
      record.observer.observe(content);
    }

    // 轮询兜底：ResizeObserver 只在尺寸变化时报，位置还可能被别的因素挪动；
    // 高度连续 10 次（约 800ms）没变就认为已经稳定。
    const tick = () => {
      if (settle !== record) return;
      record.elapsed += 80;
      const height = scroll.scrollHeight;
      if (height === record.height) {
        record.quiet += 1;
      } else {
        record.quiet = 0;
        record.height = height;
      }
      applyHeadOffset(head);
      if (record.quiet >= 10 || record.elapsed > 4000) {
        endSettle(true);
        return;
      }
      record.timer = setTimeout(tick, 80);
    };
    record.timer = setTimeout(tick, 80);

    window.addEventListener('wheel', settleInterrupt, true);
    window.addEventListener('touchstart', settleInterrupt, true);
    window.addEventListener('mousedown', settleInterrupt, true);
    window.addEventListener('keydown', settleInterrupt, true);
    return true;
  }

  /** 校正结束：把落定后的位置写回当前历史条目，下一次后退才有准确目标。 */
  function settleRestDone() {
    const entry = navCurrent();
    if (!entry || !state.currentPath) return;
    if (tabPathKey(entry.path) !== tabPathKey(state.currentPath)) return;
    if (entry.anchor) {
      navAnchorSettled(entry.anchor);
      return;
    }
    entry.scroll = scroll.scrollTop;
    // 缓存可能是布局变化前的，重新量一遍再记
    invalidateOutlineTops();
    const head = snapshotHead();
    if (head) entry.head = head;
  }

  async function closeTab(path) {
    const key = tabPathKey(path);
    const index = state.tabs.findIndex((tab) => tabPathKey(tab.path) === key);
    if (index < 0) return;
    if (state.mode === 'edit' && path === state.currentPath) {
      const done = await finishEdit({ keepScroll: false });
      if (!done) {
        toast('修改还没保存成功，已取消关闭标签页', 'error');
        return;
      }
    }
    state.tabs.splice(index, 1);
    // 标签关掉了就把它那份已渲染 DOM 一起释放（几十 MB 的节点不该跟着标签一起留）
    dropCachedDoc(path);

    if (path !== state.currentPath) {
      renderTabs();
      persistTabs();
      return;
    }
    // 关掉的是当前标签：切到紧邻的那个（优先右侧），没有就回到欢迎页
    const next = state.tabs[Math.min(index, state.tabs.length - 1)];
    if (next) {
      // 不传位置，让 openDoc 用这个标签自己记着的位置
      await openDoc(next.path);
      return;
    }
    state.doc = null;
    state.currentPath = null;
    store.remove('mv.lastPath');
    renderTabs();
    persistTabs();
    renderWelcome(state.root ? emptyFolderNote() : null);
    document.title = 'Markdown 预览';
  }

  async function closeOtherTabs(path) {
    const key = tabPathKey(path);
    const closable = state.tabs.filter(
      (tab) => tabPathKey(tab.path) !== key && !tab.pinned
    );
    if (!closable.length) {
      toast('没有可关闭的其他标签页');
      return;
    }
    if (state.mode === 'edit' && state.currentPath && tabPathKey(state.currentPath) !== key) {
      const done = await finishEdit({ keepScroll: false });
      if (!done) {
        toast('修改还没保存成功，已取消操作', 'error');
        return;
      }
    }
    for (const tab of closable) dropCachedDoc(tab.path);
    state.tabs = state.tabs.filter((tab) => tabPathKey(tab.path) === key || tab.pinned);
    renderTabs();
    persistTabs();
    if (state.currentPath !== path) {
      const tab = tabOf(path);
      await openDoc(path, {
        scrollTop: tab ? tab.scroll : 0,
        head: tab ? tab.head || undefined : undefined,
      });
    }
    toast(`已关闭 ${closable.length} 个标签页`);
  }

  function setTabPinned(path, pinned) {
    const tab = tabOf(path);
    if (!tab || tab.pinned === !!pinned) return;
    tab.pinned = !!pinned;
    renderTabs();
    persistTabs();
    toast(pinned ? '已固定标签页' : '已取消固定');
  }

  function showTabMenu(path, x, y) {
    const tab = tabOf(path);
    if (!tab) return;
    tabMenu.dataset.path = path;
    const pinItem = $('.ctx-item[data-tact="pin"]', tabMenu);
    const unpinItem = $('.ctx-item[data-tact="unpin"]', tabMenu);
    const othersItem = $('.ctx-item[data-tact="close-others"]', tabMenu);
    if (pinItem) pinItem.hidden = tab.pinned;
    if (unpinItem) unpinItem.hidden = !tab.pinned;
    if (othersItem) {
      othersItem.classList.toggle(
        'disabled',
        !state.tabs.some((item) => item.path !== path && !item.pinned)
      );
    }
    tabMenu.hidden = false;
    // 先显示才能量到尺寸，再夹进窗口内
    const rect = tabMenu.getBoundingClientRect();
    tabMenu.style.left = `${clamp(x, 4, Math.max(4, window.innerWidth - rect.width - 8))}px`;
    tabMenu.style.top = `${clamp(y, 4, Math.max(4, window.innerHeight - rect.height - 8))}px`;
  }

  function hideTabMenu() {
    if (!tabMenu.hidden) tabMenu.hidden = true;
  }

  // ---------------------------------------------------------- 流式目录扫描
  // Rust 在后台线程扫目录（深度上限 20 层），攒够一批就推 window.__mvScanChunk(id, entries)，
  // 扫完推 window.__mvScanDone(id, {total, truncated})。条目按「父目录先于子项」的顺序到达，
  // 这里逐条挂进 state.tree；批次号不对（用户已经打开了别的目录）的数据直接丢弃。
  const scanState = {
    id: 0,
    running: false,
    nodes: new Map(), // 目录 path -> 节点
    parentOf: new Map(), // 目录 path -> 父目录 path
    files: 0,
    truncated: false,
    renderTimer: 0,
  };

  window.__mvScanChunk = (id, entries) => {
    try {
      receiveScanChunk(id, entries);
    } catch (err) {
      postLog(`[scan] 处理扫描批次失败：${describeError(err)}`);
    }
  };
  window.__mvScanDone = (id, info) => {
    try {
      receiveScanDone(id, info || {});
    } catch (err) {
      postLog(`[scan] 处理扫描完成事件失败：${describeError(err)}`);
    }
  };

  function resetScan(id) {
    scanState.id = id || 0;
    scanState.running = !!id;
    scanState.nodes = new Map();
    scanState.parentOf = new Map();
    scanState.files = 0;
    scanState.truncated = false;
    clearTimeout(scanState.renderTimer);
    scanState.renderTimer = 0;
  }

  function receiveScanChunk(id, entries) {
    if (!id || id !== scanState.id || !Array.isArray(entries)) return;
    let changed = false;
    for (const entry of entries) {
      if (!entry || !entry.path) continue;
      const list = entry.parent ? dirChildrenOf(entry.parent) : state.tree;
      if (!list) continue;
      if (entry.type === 'dir') {
        if (scanState.nodes.has(entry.path)) continue;
        const node = {
          type: 'dir',
          name: entry.name || '',
          path: entry.path,
          children: [],
          count: 0,
          size: null,
          mtime: entry.mtime || null,
        };
        scanState.nodes.set(entry.path, node);
        scanState.parentOf.set(entry.path, entry.parent || '');
        list.push(node);
        changed = true;
      } else {
        list.push({
          type: 'file',
          name: entry.name || '',
          path: entry.path,
          children: null,
          count: null,
          size: entry.size || null,
          mtime: entry.mtime || null,
        });
        scanState.files += 1;
        bubbleScanCount(entry.parent || '');
        changed = true;
      }
    }
    if (changed) scheduleScanPaint();
  }

  function dirChildrenOf(parentPath) {
    const node = scanState.nodes.get(parentPath);
    return node ? node.children : null;
  }

  /** 每收到一个文件，把它所有祖先目录的计数都 +1（Rust 端流式时算不出子树总数）。 */
  function bubbleScanCount(parentPath) {
    let at = parentPath;
    while (at) {
      const node = scanState.nodes.get(at);
      if (!node) break;
      node.count = (node.count || 0) + 1;
      at = scanState.parentOf.get(at) || '';
    }
  }

  /** 扫描期间不必每批都重画整棵树：节流到 ~500ms 一次，扫描结束再终画。 */
  function scheduleScanPaint() {
    if (scanState.renderTimer) return;
    scanState.renderTimer = setTimeout(() => {
      scanState.renderTimer = 0;
      renderTree();
      updateRootInfo();
    }, 500);
  }

  function receiveScanDone(id, info) {
    if (!id || id !== scanState.id) return;
    scanState.running = false;
    scanState.truncated = !!info.truncated;
    state.total = info.total || scanState.files || 0;
    clearTimeout(scanState.renderTimer);
    scanState.renderTimer = 0;
    pruneEmptyDirs(state.tree);
    renderTree();
    updateRootInfo();
    if (scanState.truncated) toast('文件太多，目录树已截断（上限 5000 个文件）');
    // 扫描结束只补一句提示：打开目录不再自动挑文档，等用户在树里点
    if (!state.doc && state.mode === 'preview' && !state.filter) {
      renderWelcome(emptyFolderNote());
    }
  }

  /** 没有打开文档时的提示语（随扫描结果变化） */
  function emptyFolderNote() {
    if (scanState.running || state.total) return '从左侧文件树中选择一个文档开始阅读';
    return '当前文件夹中没有 Markdown 文件';
  }

  /** 扫完才知道哪些目录是空的（同步扫描是在算完 count 之后才决定要不要它）。 */
  function pruneEmptyDirs(nodes) {
    for (let i = nodes.length - 1; i >= 0; i -= 1) {
      const node = nodes[i];
      if (node.type !== 'dir') continue;
      pruneEmptyDirs(node.children || []);
      if (!node.children.length) nodes.splice(i, 1);
    }
  }

  // ---------------------------------------------------------- workspace
  function applyWorkspace(res) {
    if (!res) return;
    postLog(
      `[workspace] root=${res.root || '-'} doc=${res.doc ? res.doc.path : '-'} total=${res.total || 0}`
    );
    state.root = res.root;
    state.tree = res.tree || [];
    state.total = res.total || 0;
    resetScan(res.scanId);
    if (res.root) pushRoot(res.root);
    store.set('mv.lastRoot', res.root);
    if (res.doc) {
      // 换文档前把当前这篇的 DOM 收进缓存（同一篇则不必）；目标是新读的，旧缓存作废
      stashCurrentDoc(res.doc.path);
      dropCachedDoc(res.doc.path);
      state.doc = res.doc;
      state.currentPath = res.doc.path;
      store.set('mv.lastPath', res.doc.path);
    }

    state.filter = '';
    filterInput.value = '';
    clearFilterBtn.hidden = true;

    renderTree();
    updateRootInfo();

    if (res.doc) {
      upsertTab(res.doc.path, res.doc.name);
      renderTabs();
      persistTabs();
      state.docSeq += 1;
      renderDoc(res.doc);
      addRecent({ path: res.doc.path, name: res.doc.name, type: 'file' });
      // 打开文件 / 切换目录 / 恢复会话都走这里，记一次导航（同篇同锚点会自动去重）
      navPush({ path: res.doc.path });
    } else if (state.doc) {
      // 打开目录只换工作区：已经打开的文档 / 标签保持不动，不额外建标签
      addRecent({ path: res.root, name: baseName(res.root), type: 'folder' });
    } else {
      // 本来就没有文档：提示从树里选一个（扫描还在跑时先不说「没有文件」）
      renderWelcome(emptyFolderNote());
      addRecent({ path: res.root, name: baseName(res.root), type: 'folder' });
    }
  }

  async function openFileDialog() {
    if (state.busy) return;
    if (!(await leaveEditIfNeeded())) return;
    setBusy(true, '等待选择文件…');
    try {
      const res = await call('openFileDialog', {}, { timeout: 0 });
      if (res) applyWorkspace(res);
    } catch (err) {
      toast(err.message, 'error');
    } finally {
      setBusy(false);
    }
  }

  async function openFolderDialog() {
    if (state.busy) return;
    if (!(await leaveEditIfNeeded())) return;
    setBusy(true, '等待选择文件夹…');
    try {
      const res = await call('openFolderDialog', {}, { timeout: 0 });
      if (res) applyWorkspace(res);
    } catch (err) {
      toast(err.message, 'error');
    } finally {
      setBusy(false);
    }
  }

  async function refreshWorkspace() {
    if (!state.root) return;
    if (!(await leaveEditIfNeeded())) return;
    setBusy(true, '正在刷新…');
    try {
      const res = await call(
        'restore',
        { root: state.root, path: state.currentPath },
        { timeout: 0 }
      );
      if (res) applyWorkspace(res);
      toast('已刷新目录');
    } catch (err) {
      toast(err.message, 'error');
    } finally {
      setBusy(false);
    }
  }

  function setBusy(busy, label) {
    state.busy = busy;
    if (busy) {
      statusWords.textContent = label || '载入中…';
    }
    document.body.classList.toggle('is-busy', !!busy);
  }

  // ---------------------------------------------------------- doc
  async function openDoc(path, options = {}) {
    if (!path) return false;
    if (state.mode === 'edit') {
      const done = await finishEdit({ keepScroll: false });
      if (!done) {
        toast('修改还没保存成功，已取消切换文档', 'error');
        return false;
      }
    }
    // 切走之前先记下当前标签的滚动位置（点的就是当前这篇也要记：得知道「上次读到哪」）
    if (state.currentPath) rememberScroll();
    // 从文件树 / 最近文件点进来，也按「切标签」算：这篇已经开着就回到上次读到的地方。
    // 调用方显式给了位置 / 锚点 / 保持不动时，以调用方为准。
    const reuse = tabOf(path);
    if (
      reuse &&
      !options.fromHistory &&
      !options.anchor &&
      !options.keepScroll &&
      !Number.isFinite(options.scrollTop) &&
      !options.head
    ) {
      options = { ...options, scrollTop: reuse.scroll || 0, head: reuse.head || undefined };
    }
    const hadTab = !!tabOf(path);
    upsertTab(path, options.name);
    const requestId = ++state.docSeq;

    // 缓存命中（这篇的 DOM 还留着）：先探一眼文件有没有被外部改过。
    // 没改就把渲染好的 DOM 直接挂回去 —— 不读盘、不重新渲染、不重新解析 HTML。
    const cached = takeCachedDoc(path);
    if (cached) {
      const info = await call('statDoc', { path }, { timeout: 6000 }).catch(() => null);
      if (requestId !== state.docSeq) return false;
      const fresh =
        !info || !info.exists || sameStamp(info, cached.stamp) || !cached.stamp.size;
      if (fresh) {
        stashCurrentDoc(path);
        activateDocMeta(cached.doc);
        attachCachedDoc(cached, options);
        afterOpenDoc(cached.doc, options);
        return true;
      }
      postLog(`[cache] stale ${path}（mtime/size 变了，重新读盘）`);
    }

    setBusy(true, '正在载入文档…');
    try {
      const doc = await call('readDoc', { path }, { timeout: 0 });
      if (requestId !== state.docSeq) return false;
      stashCurrentDoc(path);
      activateDocMeta(doc);
      renderDoc(doc, options);
      afterOpenDoc(doc, options);
      return true;
    } catch (err) {
      if (requestId === state.docSeq) {
        postLog(`[doc] 读取失败 ${path}：${describeError(err)}`);
        toast(err.message, 'error');
        showDocError(err.message);
        // 读不出来（文件被删 / 没权限）就别留一个打不开的空标签
        if (!hadTab) {
          state.tabs = state.tabs.filter((tab) => tab.path !== path);
          renderTabs();
          persistTabs();
        }
      }
      return false;
    } finally {
      if (requestId === state.docSeq) setBusy(false);
    }
  }

  /** 打开文档时的标签栏 / 标题状态（缓存命中与重新渲染共用）。 */
  function activateDocMeta(doc) {
    state.doc = doc;
    state.currentPath = doc.path;
    store.set('mv.lastPath', doc.path);
    upsertTab(doc.path, doc.name);
    renderTabs();
    persistTabs();
  }

  /** 文档真正可见之后的收尾：树高亮、最近文件、历史记录。 */
  function afterOpenDoc(doc, options) {
    markActiveInTree(doc.path);
    addRecent({ path: doc.path, name: doc.name, type: 'file' });
    // 打开新文档（含点标签切过去）算一次导航；后退 / 前进本身不算
    if (!options.fromHistory) {
      navPush({
        path: doc.path,
        anchor: options.anchor || '',
        scroll: Number.isFinite(options.scrollTop) ? options.scrollTop : undefined,
        head: options.head || null,
      });
    }
  }

  // ---------------------------------------------------------- 已渲染 DOM 缓存
  /*
   * 原先「切标签 / 点文件树」一律走 读盘 → comrak 渲染 → innerHTML 解析 → 全篇布局。
   * 300 KB 级开发文档实测：HTML 解析 5 ms、布局 90 ms、重绘 30 ms，再加上读盘与 IPC，
   * 一次切换 200 ms 上下 —— 2000 行的文档点起来就是「等一下才出来」。
   *
   * 但切走的那一刻，这篇的 DOM 其实已经是最终形态了：代码块高亮过、图表画完了、
   * 图片加载过了。把它从 #content 上摘下来存着，切回来再原样挂回去（实测 10~16 ms），
   * 省掉的就是渲染 + 解析 + 布局这一大块。
   *
   * 正确性靠两道闸：
   * - 切过去之前先 statDoc 比 mtime/size，文件被改过就作废旧 DOM、重新读盘渲染；
   * - 主题切换（图表 SVG 要换色）、关闭标签、编辑保存后重新渲染，都直接丢掉对应缓存。
   *
   * 代价是内存：一篇 300 KB 文档约 5000 个节点（几十 MB 级别的 DOM 也就几 MB）。
   * 所以只留最近 DOC_CACHE_LIMIT 篇，超出按「最久没用」淘汰。
   */
  const DOC_CACHE_LIMIT = 4;
  /** 缓存节点总数上限：一篇 300 KB 文档约 5000 个节点，留 4 篇也就 2 万上下。 */
  const DOC_CACHE_NODES = 26000;
  const docCache = new Map(); // pathKey → entry

  /** 文件签名是否与缓存时一致（statDoc 的 mtime 是毫秒）。 */
  function sameStamp(info, stamp) {
    if (!stamp || !stamp.size) return true;
    return Number(info.mtime) === Number(stamp.mtime) && Number(info.size) === Number(stamp.size);
  }

  /**
   * 把当前这篇的已渲染 DOM 从 #content 上摘下来存进缓存。
   * `excludePath` 是马上要显示的那一篇：同一篇要重新渲染时不必先存再丢。
   */
  function stashCurrentDoc(excludePath) {
    if (!state.doc || !state.currentPath) return;
    // 分片还没补齐就切走：这份 DOM 是半篇，缓存它等于把残缺存进去
    if (pendingMount) return;
    if (state.mode === 'edit') return; // 编辑态 DOM 已经被改过，存下来也是错的
    if (excludePath && tabPathKey(excludePath) === tabPathKey(state.currentPath)) return;
    if (content.classList.contains('is-welcome')) return;
    // 只存元素：块之间的空白文本节点对视口没有影响，混进来还会让「块 ↔ 实测高度」错位
    const blocks = Array.from(content.children);
    if (!blocks.length) return;

    const key = tabPathKey(state.currentPath);
    // 摘之前先记位置：清空正文会让 scrollTop 归零，之后就算不出来了
    const head = snapshotHead();
    const entry = {
      path: state.currentPath,
      // html 已经变成 DOM 了，留着只是白占几百 KB
      doc: { ...state.doc, html: '' },
      nodes: blocks,
      // 总节点数（判断重不重）：切回来时用来决定要不要走分块布局
      nodeCount: content.getElementsByTagName('*').length,
      toc: state.toc,
      tocEls: state.tocEls,
      tocSignature: state.tocSignature,
      diagram: {
        total: state.diagramTotal,
        count: state.diagramCount,
        errors: state.diagramErrors,
      },
      stamp: { mtime: state.doc.mtime_ms || 0, size: state.doc.bytes || 0 },
      // 分块布局的占位高度：切回来时直接套上，省掉 100ms 的整篇布局
      heights: state.docHeights || null,
      head,
    };
    content.replaceChildren(); // 节点此后只挂在 entry.nodes 上
    docCache.delete(key);
    docCache.set(key, entry);
    // 淘汰：篇数超了、或者节点总量太大（几篇超长文档叠在一起会吃掉上百 MB）
    while (docCache.size) {
      let nodes = 0;
      for (const item of docCache.values()) nodes += item.nodes.length;
      if (docCache.size <= DOC_CACHE_LIMIT && nodes <= DOC_CACHE_NODES) break;
      const oldest = docCache.keys().next().value;
      docCache.delete(oldest);
    }
    postLog(`[cache] stash ${state.currentPath} nodes=${entry.nodes.length} size=${docCache.size}`);
  }

  function takeCachedDoc(path) {
    const key = tabPathKey(path);
    const entry = docCache.get(key);
    if (!entry) return null;
    docCache.delete(key); // 取出来即交给当前页，切走时会重新 stash
    return entry;
  }

  function dropCachedDoc(path) {
    if (path) docCache.delete(tabPathKey(path));
  }

  /** 主题换了：缓存里的图表 SVG 还是旧配色，整批作废（下次切换重渲染）。 */
  function dropAllCachedDocs() {
    if (docCache.size) postLog(`[cache] clear all (${docCache.size})`);
    docCache.clear();
  }

  /**
   * 把缓存下来的整篇 DOM 挂回 #content。
   * 不解析 HTML、不重跑 hljs、不重画已经画好的图表，只补上「因为换文档而要重置的东西」。
   */
  function attachCachedDoc(entry, options = {}) {
    mountToken += 1; // 取消可能还在进行中的分片挂载
    // 换 DOM 之前先记下旧位置的「标题 + 偏移」（与 renderDoc 一致）
    const priorHead =
      options.keepScroll && !options.head && !options.anchor ? snapshotHead() : null;
    const keepScroll = options.keepScroll
      ? scroll.scrollTop
      : Number.isFinite(options.scrollTop)
        ? options.scrollTop
        : 0;

    state.sourceText = entry.doc.raw || '';
    state.sourceRendered = false;
    sourceView.replaceChildren();
    state.mode = 'preview';
    state.sourceMode = false;
    state.dirty = false;
    state.savedRaw = entry.doc.raw || '';
    state.frontMatter = extractFrontMatter(entry.doc.raw || '');
    state.editSnapshot = null;
    state.editTouched = false;
    state.editBlocks = null;
    state.lastCompose = null;
    clearTimeout(state.saveTimer);
    paintMode();

    // 大纲的数据是跟着这份 DOM 一起存下来的：元素还在这批节点里，直接用
    state.toc = entry.toc;
    state.tocEls = entry.tocEls;
    // 列表 DOM 上还是上一篇的内容，签名清空以强制按这份 toc 重建（几十个按钮，很便宜）
    state.tocSignature = '';
    state.tocTops = null;
    state.tocActive = null;
    state.tocItems = null;
    invalidateOutlineMetrics();
    if (outlineCount) outlineCount.textContent = state.toc.length ? String(state.toc.length) : '';

    state.diagramQueue.length = 0;
    state.diagramTotal = entry.diagram.total;
    state.diagramCount = entry.diagram.count;
    state.diagramErrors = entry.diagram.errors;

    content.classList.remove('is-welcome');
    content.hidden = false;
    sourceView.hidden = true;
    // 先把分块布局的样式写在还处于游离状态的节点上，再插入 —— 插入后那一次布局就只算首屏
    state.heavyDoc = (entry.nodeCount || 0) > HEAVY_NODES;
    if (state.heavyDoc && entry.heights) applyBlockContainment(entry.nodes, entry.heights);
    content.replaceChildren(...entry.nodes);
    state.docHeights = entry.heights || null;
    content.classList.toggle('is-heavy', state.heavyDoc);
    paintDocMeta(entry.doc);
    markDocWeight();
    paintOutlineList();
    hideBanner();
    syncFindWithContent();
    // 还没画的图表 / 还没上色的代码块重新交给观察器
    watchPendingDiagrams();
    watchPendingCode();
    updateDiagramStatus();

    cancelScrollAnim();
    endSettle(false);
    const wanted = options.anchor ? null : options.head || priorHead || entry.head;
    const head = wanted && applyHeadOffset(wanted) ? wanted : null;
    if (!head) {
      if (keepScroll) {
        scroll.scrollTo({ top: keepScroll, behavior: 'instant' });
      } else {
        scroll.scrollTo({ top: 0, behavior: 'instant' });
      }
    }

    if (options.anchor) {
      requestAnimationFrame(() => scrollToAnchor(options.anchor));
    } else if (head) {
      settleToHead(head, settleRestDone);
    }
    scheduleOutlineSync();
    updateTableTools();
    postLog(`[cache] attach ${entry.doc.path} nodes=${entry.nodes.length}`);
  }

  /** 把挂回正文后还没渲染的图表重新排上队。 */
  function watchPendingDiagrams() {
    for (const card of $$('.diagram[data-source]', content)) {
      if (card.dataset.ready === '1') continue;
      const inner = card.querySelector('.diagram-inner');
      // 上次没画完就被切走了：占位内容可能还停在「加载中」，重新给一次
      if (inner && !inner.querySelector('svg') && !inner.querySelector('.diagram-loading')) {
        inner.innerHTML = loadingMarkup();
      }
      watchDiagram(card);
    }
  }

  /** 把挂回正文后还没上色的代码块重新交给观察器。 */
  function watchPendingCode() {
    for (const pre of $$('pre', content)) {
      if (pre.dataset.hl === '1') continue;
      watchHighlight(pre);
    }
  }

  /**
   * 给超长文档打一个 is-heavy 标记：整篇内容几十万像素高，
   * 入场动画（transform）和加载态的整篇半透明（opacity）都会把它整块光栅化，
   * 切一次文档实测多花 20~40ms —— 正是「点了要等一下」的体感来源之一。
   */
  function markDocWeight() {
    state.heavyDoc = content.getElementsByTagName('*').length > HEAVY_NODES;
    content.classList.toggle('is-heavy', state.heavyDoc);
    return state.heavyDoc;
  }

  // ---------------------------------------------------------- 超长文档分块布局
  /*
   * 300 KB / 2000 行的文档有 5000 多个节点、十几万像素高，Chrome 把它排一遍要 90~120ms。
   * 这段时间是「切标签要等一下」的最后一块大头（读盘和 HTML 解析已经被缓存与懒加载解决）。
   *
   * content-visibility: auto 能把离屏的顶层块直接跳过布局，但它会用 contain-intrinsic-size
   * 的估算值代替真实高度 —— 直接写 60px 的话整篇文档高度会从 106,000px 塌成 37,000px，
   * 滚动位置和大纲全部作废。
   *
   * 所以占位高度不用估算，用实测值：第一次渲染完（那一帧本来就要布局）把每个顶层块量一遍
   * （实测 0.6ms / 444 块），之后所有块都带着自己的真实高度进入「跳过布局」状态。
   * 结果是总高度、标题位置都不变（实测差 0.1~0.6%，来自外边距合并规则），而切文档的布局
   * 从 120ms 掉到 10ms 以内。
   *
   * 宽度变了高度就不再成立 → 一次性作废（回到普通布局），窗口尺寸变化本来就少见。
   */
  const HEAVY_NODES = 2500;

  /** 顶层块的实测高度（调用时布局必须已经有效，否则会反过来触发一次重排）。 */
  function measureBlockHeights() {
    const kids = content.children;
    const out = new Array(kids.length);
    for (let i = 0; i < kids.length; i += 1) {
      out[i] = Math.round(kids[i].getBoundingClientRect().height);
    }
    return out;
  }

  /** 给一批顶层块打开 content-visibility，占位高度用实测值。 */
  function applyBlockContainment(elements, heights) {
    if (!heights) return;
    const count = Math.min(elements.length, heights.length);
    for (let i = 0; i < count; i += 1) {
      const height = heights[i];
      if (!height) continue;
      const el = elements[i];
      el.style.contentVisibility = 'auto';
      el.style.containIntrinsicSize = `auto ${height}px`;
    }
  }

  function clearBlockContainment() {
    for (const el of content.children) {
      if (!el.style.contentVisibility && !el.style.containIntrinsicSize) continue;
      el.style.contentVisibility = '';
      el.style.containIntrinsicSize = '';
    }
  }

  /** 宽度变了：实测高度不再成立，当前页回到普通布局，缓存里的占位高度也一起作废。 */
  function discardBlockHeights() {
    clearBlockContainment();
    state.docHeights = null;
    for (const entry of docCache.values()) entry.heights = null;
  }

  /** 渲染完的下一帧量高度并打开分块布局（这一帧浏览器本来就要布局，量了不亏）。 */
  function scheduleBlockContainment() {
    if (!state.heavyDoc) {
      state.docHeights = null;
      return;
    }
    requestAnimationFrame(() => {
      if (!state.heavyDoc) return;
      state.docHeights = measureBlockHeights();
      applyBlockContainment(content.children, state.docHeights);
    });
  }

  /** 图表 / 图片把某个块撑高了：只更新那一个块的占位高度，别整篇重算。 */
  function syncBlockContainment(el) {
    if (!el || !state.heavyDoc) return;
    let block = el;
    while (block && block.parentElement !== content) block = block.parentElement;
    if (!block || block.parentElement !== content) return;
    if (block.style.contentVisibility !== 'auto') return;
    const height = Math.round(block.getBoundingClientRect().height);
    block.style.containIntrinsicSize = `auto ${height}px`;
    // 缓存里的那份高度也跟着更正，否则下次挂回来还是旧值
    const index = Array.prototype.indexOf.call(content.children, block);
    if (index >= 0 && state.docHeights && state.docHeights.length > index) {
      state.docHeights[index] = height;
    }
  }

  /** 顶栏 / 状态栏的文档信息（缓存命中与重新渲染共用）。 */
  function paintDocMeta(doc) {
    docKicker.textContent = doc.dir;
    docKicker.title = doc.dir;
    docTitleBar.textContent = doc.name;
    docTitleBar.title = doc.path;
    statusPath.textContent = doc.path;
    statusPath.title = doc.path;
    statusWords.textContent = `${doc.words.toLocaleString('zh-CN')} 字 · ${doc.lines.toLocaleString('zh-CN')} 行`;
    statusEncoding.textContent = `${doc.encoding} · ${formatSize(doc.bytes)} · ${formatDate(doc.mtime)}`;
    document.title = `${doc.title} — Markdown 预览`;
    postLog(
      `[doc] render ${doc.path} bytes=${doc.bytes} encoding=${doc.encoding} html=${(doc.html || '').length}`
    );
  }

  const SPLIT_LIMIT = 400 * 1024; // HTML 超过这个长度才分片
  const SPLIT_FIRST = 24; // 先挂起来的顶层块数（够铺满首屏）
  const SPLIT_BATCH = 400; // 之后每帧补齐的块数
  let mountToken = 0;
  let pendingMount = null; // 分片还没补齐时，打印前要等它

  /**
   * 把渲染结果放进正文。超大文档先只挂首屏，其余分帧补齐。
   *
   * 一次性挂 14 万节点时，浏览器要先把整篇布局一遍（实测 200ms 以上）才有第一帧；
   * 拆成几次 append 后，每帧只排新增的那一段，首屏能早几百毫秒出来。
   * 补齐结束后 DOM 与一次性挂载完全一致，大纲 / 查找 / 滚动 / 打印都不受影响。
   *
   * 返回 null 表示没分片（已经同步挂好）；否则返回一个 Promise，resolve 时表示补完。
   */
  function mountDocHtml(html, onProgress) {
    const token = ++mountToken;
    if (html.length <= SPLIT_LIMIT) {
      content.innerHTML = html;
      return null;
    }
    const tpl = document.createElement('template');
    tpl.innerHTML = html;
    // 只取元素：块之间的空白文本节点对布局没影响，混进来还会让装饰函数拿到非元素
    const nodes = Array.from(tpl.content.children);
    const first = nodes.slice(0, SPLIT_FIRST);
    content.replaceChildren(...first);
    // 首屏这批要立刻能点 / 能高亮，先装饰
    if (onProgress) onProgress(first);
    let i = SPLIT_FIRST;
    const rest = [];
    const promise = new Promise((resolve) => {
      const step = () => {
        if (token !== mountToken) {
          resolve(false);
          return;
        }
        const end = Math.min(i + SPLIT_BATCH, nodes.length);
        const batch = nodes.slice(i, end);
        i = end;
        content.append(...batch);
        // 补的这批先只挂上去：每批都跑一遍装饰会反复触发 IntersectionObserver 的布局，
        // 首屏省下的时间又还回去了。等补完一次性装饰。
        for (const el of batch) rest.push(el);
        if (i < nodes.length) {
          requestAnimationFrame(step);
          return;
        }
        if (onProgress && rest.length) onProgress(rest);
        resolve(true);
      };
      requestAnimationFrame(step);
    });
    pendingMount = promise;
    promise.then(() => {
      if (pendingMount === promise) pendingMount = null;
    });
    return promise;
  }

  function renderDoc(doc, options = {}) {
    // 换 DOM 之前先记下旧位置的「标题 + 偏移」：编辑保存后同一篇会重渲染，
    // 图表要重新懒渲染，纯像素位置同样会漂（只认显式要求「保持位置」的场景）。
    const priorHead =
      options.keepScroll && !options.head && !options.anchor ? snapshotHead() : null;
    const keepScroll = options.keepScroll
      ? scroll.scrollTop
      : Number.isFinite(options.scrollTop)
        ? options.scrollTop
        : 0;

    state.doc = doc;
    content.classList.remove('is-welcome');
    content.hidden = false;
    sourceView.hidden = true;
    // 上百万字符的文档把原文塞进 DOM 也要十几毫秒，而源码视图平时是隐藏的 —— 用到再填
    state.sourceText = doc.raw || '';
    state.sourceRendered = false;
    sourceView.replaceChildren();
    state.mode = 'preview';
    state.sourceMode = false;
    state.dirty = false;
    state.savedRaw = doc.raw || '';
    state.frontMatter = extractFrontMatter(doc.raw || '');
    state.editSnapshot = null;
    state.editTouched = false;
    clearTimeout(state.saveTimer);
    paintMode();

    state.diagramQueue.length = 0;
    state.diagramCount = 0;
    state.diagramErrors = 0;
    state.diagramTotal = 0;
    if (diagramObserver) diagramObserver.disconnect();
    if (codeObserver) codeObserver.disconnect();
    codeQueue.length = 0;
    state.themeEpoch += 1;

    // 分片期间先清掉上一篇的大纲数据，免得滚动高亮拿着旧标题算
    state.toc = [];
    state.tocEls = [];
    state.tocTops = null;
    state.tocActive = null;

    // 超大文档只挂首屏，其余分帧补齐；补齐后 DOM 与一次性挂载完全一致
    const streaming = mountDocHtml(doc.html || '', (batch) => enhanceContent(batch));
    paintDocMeta(doc);
    // 分片时首屏那批已经在 mountDocHtml 里装饰过，别再跑一遍（会重复加复制按钮）
    if (!streaming) enhanceContent();
    hideBanner();

    const afterMount = () => {
      markDocWeight();
      buildOutline();
      syncFindWithContent();

      cancelScrollAnim();
      endSettle(false);
      // 有「标题 + 偏移」就先按它定位：此刻页面还是矮的，裸像素落到哪儿全看运气
      const wanted = options.anchor ? null : options.head || priorHead;
      const head = wanted && applyHeadOffset(wanted) ? wanted : null;
      if (!head) {
        if (keepScroll) {
          scroll.scrollTo({ top: keepScroll, behavior: 'instant' });
        } else {
          scroll.scrollTo({ top: 0, behavior: 'instant' });
        }
      }

      if (options.anchor) {
        requestAnimationFrame(() => scrollToAnchor(options.anchor));
      } else if (head) {
        // 图表 / 图片把高度撑回来的过程中一直跟着对准
        settleToHead(head, settleRestDone);
      }
      updateDiagramStatus();
      scheduleBlockContainment();
    };

    if (!streaming) {
      afterMount();
    } else {
      // 首屏先立起来；补齐后再建大纲 / 定位 —— 中途高度还在长，量了也不准
      streaming.then((done) => {
        if (done && state.doc === doc) afterMount();
      });
    }
  }

  function showDocError(message) {
    mountToken += 1; // 取消进行中的分片挂载
    state.doc = null;
    state.mode = 'preview';
    state.sourceMode = false;
    state.editSnapshot = null;
    state.frontMatter = '';
    paintMode();
    content.classList.remove('is-welcome');
    content.hidden = false;
    content.innerHTML = `<div class="empty-doc">${icon('x')}<div>${esc(
      message
    )}</div></div>`;
    docTitleBar.textContent = '载入失败';
    statusWords.textContent = '';
    statusDiagrams.textContent = '';
    statusEncoding.textContent = '';
    buildOutline();
  }

  /**
   * 给正文补上交互（代码块按钮、图表占位、图片灯箱、外链图标）。
   * `scopes` 用于分片挂载时只装饰刚插入的那一批，不传就是整篇。
   */
  function enhanceContent(scopes) {
    const roots = scopes && scopes.length ? scopes : [content];
    for (const root of roots) {
      if (!root || !root.querySelectorAll) continue;
      // 顶层块本身可能就是 <pre> / <img>，querySelectorAll 不含自身，补一次
      const pick = (sel) => {
        const list = Array.from(root.querySelectorAll(sel));
        if (root.nodeType === 1 && root.matches(sel)) list.unshift(root);
        return list;
      };

      // 代码块 & Mermaid
      for (const pre of pick('pre')) {
        const code = pre.querySelector('code');
        if (!code) continue;
        if (isMermaidBlock(code)) {
          prepareDiagram(pre, code);
          continue;
        }
        decorateCodeBlock(pre, code);
      }

      // 图片：点击放大 + 加载失败提示
      for (const img of pick('img')) {
        img.loading = 'lazy';
        // 图片撑开高度会改变标题偏移，缓存要失效；但图片常常是滚动中陆续加载的，
        // 每张都立刻重算会反复触发整篇布局，所以合并到一次延迟刷新。
        img.addEventListener('load', () => {
          scheduleOutlineResync();
          syncBlockContainment(img);
        }, { once: true });
        img.addEventListener('click', (event) => {
          event.preventDefault();
          openImageLightbox(img.currentSrc || img.src, img.alt);
        });
        img.addEventListener('error', () => {
          if (!img.isConnected) return;
          const note = document.createElement('div');
          note.className = 'img-broken';
          note.textContent = `图片无法加载：${img.getAttribute('src') || ''}`;
          img.replaceWith(note);
        });
      }

      // 任务列表只读（预览不应回写文件，避免让人误以为可以保存勾选状态）
      for (const box of pick('.task-list-item input[type="checkbox"]')) {
        box.disabled = true;
        box.title = '预览模式下不可修改';
      }

      // 外链图标
      for (const link of pick('a[href]')) {
        const href = link.getAttribute('href') || '';
        if (/^https?:/i.test(href) && !link.querySelector('svg')) {
          link.classList.add('external');
          link.title = href;
        }
      }
    }
  }

  /**
   * 代码高亮也走懒加载：hljs 单块 2~4ms，几十块的文档全同步跑要几十毫秒，
   * 而这些毫秒正好压在首屏出来之前。和 mermaid 一样，只高亮快进视口的块。
   */
  let codeObserver = null;
  const codeQueue = [];
  let codeDraining = false;

  function codeObserverFor() {
    if (codeObserver) return codeObserver;
    if (typeof IntersectionObserver !== 'function') return null;
    codeObserver = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          const pre = entry.target;
          codeObserver.unobserve(pre);
          queueHighlight(pre);
        }
      },
      { root: scroll, rootMargin: '1500px 0px', threshold: 0 }
    );
    return codeObserver;
  }

  function watchHighlight(pre) {
    if (!pre || !pre.isConnected) return;
    const observer = codeObserverFor();
    if (!observer) {
      // 老内核兜底：没有 IntersectionObserver 就照旧同步高亮
      queueHighlight(pre);
      return;
    }
    observer.observe(pre);
  }

  function queueHighlight(pre) {
    if (!pre || !pre.isConnected || pre.dataset.hl === '1') return;
    if (codeQueue.includes(pre)) return;
    codeQueue.push(pre);
    void drainHighlightQueue();
  }

  async function drainHighlightQueue() {
    if (codeDraining) return;
    codeDraining = true;
    try {
      while (codeQueue.length) {
        // 一次两块：可见的头两块当场完成，其余让出主线程，
        // 免得一屏代码把首帧占满
        for (let i = 0; i < 2 && codeQueue.length; i += 1) {
          highlightPre(codeQueue.shift());
        }
        if (codeQueue.length) await new Promise((r) => setTimeout(r, 0));
      }
    } finally {
      codeDraining = false;
    }
  }

  function highlightPre(pre) {
    if (!pre || !pre.isConnected || pre.dataset.hl === '1') return;
    const code = pre.querySelector('code');
    if (!code) {
      pre.dataset.hl = '1';
      return;
    }
    pre.dataset.hl = '1';
    const langClass = Array.from(code.classList).find((n) => n.startsWith('language-'));
    const lang = langClass ? langClass.slice('language-'.length) : '';
    if (!window.hljs || !lang) return;
    try {
      window.hljs.highlightElement(code);
    } catch {
      /* 语言包缺失时忽略 */
    }
  }

  /** 把还没高亮的代码块一次性补齐（打印 / 导出 PDF 前调用）。 */
  function renderAllCode() {
    if (!state.doc) return 0;
    const pending = $$('pre', content).filter((pre) => pre.dataset.hl !== '1');
    if (!pending.length) return 0;
    if (codeObserver) {
      for (const pre of pending) codeObserver.unobserve(pre);
    }
    codeQueue.length = 0;
    for (const pre of pending) {
      const code = pre.querySelector('code');
      if (!code) {
        pre.dataset.hl = '1';
        continue;
      }
      const langClass = Array.from(code.classList).find((n) => n.startsWith('language-'));
      const lang = langClass ? langClass.slice('language-'.length) : '';
      pre.dataset.hl = '1';
      if (!window.hljs || !lang) continue;
      try {
        window.hljs.highlightElement(code);
      } catch {
        /* 忽略 */
      }
    }
    return pending.length;
  }

  function decorateCodeBlock(pre, code) {
    const langClass = Array.from(code.classList).find((name) =>
      name.startsWith('language-')
    );
    const lang = langClass ? langClass.slice('language-'.length) : '';

    if (lang) {
      pre.classList.add('has-lang');
      const tag = document.createElement('span');
      tag.className = 'code-lang';
      tag.textContent = lang;
      pre.appendChild(tag);
    }

    const button = document.createElement('button');
    button.className = 'code-copy';
    button.type = 'button';
    button.title = '复制代码';
    button.innerHTML = icon('copy');
    button.addEventListener('click', async (event) => {
      event.preventDefault();
      event.stopPropagation();
      const ok = await copyText(code.textContent || '');
      if (ok) {
        button.innerHTML = icon('check');
        toast('代码已复制');
        setTimeout(() => {
          if (button.isConnected) button.innerHTML = icon('copy');
        }, 1400);
      } else {
        toast('复制失败', 'error');
      }
    });
    pre.appendChild(button);

    // 语法高亮交给 IntersectionObserver，滚到近处再做
    watchHighlight(pre);
  }

  // ---------------------------------------------------------- 编辑模式
  // 编辑态直接把渲染结果当富文本编辑（contenteditable），保存时由
  // assets/editor.js 反向序列化成 GFM，再经 writeDoc 写回原文件（保留编码）。

  function editCtx() {
    return { dir: (state.doc && state.doc.dir) || '' };
  }

  /**
   * comrak 解析 front matter 后不会渲染进 HTML，所以这段内容必须单独保存，
   * 保存时再拼回文件开头，否则一编辑就会把 YAML 头丢掉。
   */
  function extractFrontMatter(raw) {
    const match = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(\r?\n|$)/.exec(String(raw || ''));
    if (!match) return '';
    return match[0].replace(/\r\n/g, '\n').replace(/[ \t]*\n?$/, '');
  }

  /**
   * 全文按需拉取。readDoc 只回渲染结果，原文在真的要看源码 / 进编辑时才取：
   * 1 MB 的文档这样少过一次 1 MB 字符串的 IPC 与 JSON.parse，内存也少留一份。
   */
  let rawLoading = null;
  async function ensureRaw() {
    if (!state.doc) return false;
    if (state.doc.rawLoaded) return true;
    const path = state.doc.path;
    if (rawLoading && rawLoading.path === path) return rawLoading.promise;
    const promise = (async () => {
      try {
        const text = await call('readRaw', { path }, { timeout: 0 });
        if (!state.doc || state.doc.path !== path) return false;
        state.doc.raw = typeof text === 'string' ? text : '';
        state.doc.rawLoaded = true;
        state.sourceText = state.doc.raw;
        return true;
      } catch (err) {
        toast(`读取原文失败：${err && err.message ? err.message : err}`, 'error');
        return false;
      } finally {
        rawLoading = null;
      }
    })();
    rawLoading = { path, promise };
    return promise;
  }

  function currentMarkdown() {
    if (!window.MVEditor) return state.doc ? state.doc.raw || '' : '';
    const patched = patchedMarkdown();
    if (patched != null) return patched;
    state.lastCompose = null;
    const body = window.MVEditor.toMarkdown(content, editCtx());
    const frontMatter = state.frontMatter || '';
    return frontMatter ? `${frontMatter}\n\n${body.replace(/^\n+/, '')}` : body;
  }

  // ---------------------------------------------------------- 按块回写

  /*
   * 整篇反向序列化（DOM → GFM）本身就会做规范化：脚注定义被挪到文末、`<details>` 里的裸段落
   * 被包成 `<p>`、裸 URL 变成 `[url](url)`。于是「只改了一个字」，diff 里也会冒出一堆无关变动。
   *
   * 这里利用 comrak 输出的 `data-sourcepos`（顶层块的起止行号）把原文按块切开：
   * 没动过的块逐字节搬原文，只有动过的块才重新序列化。任何一步对不上（找不到位置、顺序被打乱、
   * 脚注被改）就返回 null，调用方退回整篇序列化 —— 最坏情况等于老行为，不会更糟。
   */

  const VOID_TAGS = new Set([
    'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input',
    'link', 'meta', 'source', 'track', 'wbr',
  ]);

  /** `1:1-3:8` → { start: 1, end: 3 }（只取行号，列号用不上）。 */
  function sourceRangeOf(el) {
    const raw = el.getAttribute && el.getAttribute('data-sourcepos');
    if (!raw) return null;
    const match = /^(\d+):\d+-(\d+):\d+$/.exec(raw.trim());
    if (!match) return null;
    const start = Number(match[1]);
    const end = Math.max(start, Number(match[2]));
    return { start, end };
  }

  /**
   * 顶层裸 HTML 块的兜底定位：comrak 不会往用户写的原始 HTML 里插属性，
   * 所以只能按标签名从上一个块之后往回找，并用同名标签的配对深度确定结束行。
   */
  function findRawHtmlRange(lines, from, tag) {
    const openRe = new RegExp(`^\\s{0,3}<${tag}(\\s|>|/)`, 'i');
    const openReAll = new RegExp(`<${tag}(?=[\\s/>])`, 'gi');
    const selfCloseRe = new RegExp(`<${tag}[^>]*?/>`, 'gi');
    const closeReAll = new RegExp(`</${tag}\\s*>`, 'gi');
    for (let i = from; i < lines.length; i += 1) {
      openReAll.lastIndex = 0;
      if (!openRe.test(lines[i])) continue;
      if (VOID_TAGS.has(tag)) return { start: i + 1, end: i + 1 };
      let depth = 0;
      for (let j = i; j < lines.length; j += 1) {
        const line = lines[j];
        openReAll.lastIndex = 0;
        selfCloseRe.lastIndex = 0;
        closeReAll.lastIndex = 0;
        const opens = (line.match(openReAll) || []).length;
        const selfClosed = (line.match(selfCloseRe) || []).length;
        const closes = (line.match(closeReAll) || []).length;
        depth += opens - selfClosed - closes;
        if (depth <= 0) return { start: i + 1, end: j + 1 };
      }
      return null; // 开了头没闭合，位置不可信
    }
    return null;
  }

  /** 去掉标签和空白后的文本，用来核对「这段原文确实就是这个块」。 */
  function plainText(input) {
    return String(input || '')
      .replace(/<[^>]*>/g, '')
      .replace(/&[a-z#0-9]+;/gi, '')
      .replace(/\s+/g, '');
  }

  function rawSliceMatches(lines, range, el) {
    const want = plainText(el.textContent);
    if (!want) return true; // 空块（如 <img>）没法比文本
    const slice = plainText(lines.slice(range.start - 1, range.end).join('\n'));
    return slice.includes(want);
  }

  /**
   * 块指纹：用来判断「这个块动过没有」。
   *
   * 两处不能只看 outerHTML：
   * - 图表的 `.diagram-inner` 里是异步渲染的 SVG，换主题、懒加载补渲染都会让它变，但那不是用户编辑；
   * - 任务列表的勾选状态在 `input.checked` 这个 property 上，outerHTML 里永远是渲染时那个属性值，
   *   用户点勾选后 HTML 一个字都不会变 —— 得把实时状态拼进指纹，否则勾选会被当成「没动过」丢掉。
   */
  function blockSignature(el) {
    let html;
    if (el.classList && el.classList.contains('diagram')) {
      const clone = el.cloneNode(true);
      const inner = clone.querySelector('.diagram-inner');
      if (inner) inner.replaceChildren();
      html = clone.outerHTML;
    } else {
      html = el.outerHTML;
    }
    const boxes = el.querySelectorAll('input[type="checkbox"]');
    if (!boxes.length) return html;
    let flags = '';
    for (const box of boxes) flags += box.checked ? '1' : '0';
    return `${html}|${flags}`;
  }

  function serializeBlock(el) {
    try {
      const text = window.MVEditor.block(el, editCtx());
      if (text == null) return '';
      return String(text).replace(/[ \t]+$/gm, '').replace(/\n+$/, '');
    } catch {
      return null; // 序列化炸了就别用这条路了
    }
  }

  /**
   * 脚注段是个特例：comrak 把散落在原文各处的 `[^x]: …` 定义收集起来，统一渲染到文末，
   * 所以它的 data-sourcepos 指向的是**原文中间**那几行。它不能按 DOM 顺序占坑，
   * 只能「只要没被改过就不管」—— 定义的原文会作为块间间隙被原样带出去。
   */
  function isFootnoteSection(el) {
    if (!el || el.nodeType !== 1) return false;
    return el.hasAttribute('data-footnotes') || (el.classList && el.classList.contains('footnotes'));
  }

  /** 进入编辑时记一份「块 → 原文行范围」，保存时据此判断哪些块没动过。 */
  function snapshotSourceBlocks() {
    const raw = (state.doc && state.doc.raw) || '';
    if (!window.MVEditor || !raw) return null;
    const lines = raw.split('\n');
    const blocks = [];
    let cursor = 0;
    for (const el of Array.from(content.children)) {
      if (isFootnoteSection(el)) {
        blocks.push({ el, kind: 'footnotes', sig: blockSignature(el) });
        continue;
      }
      let range = sourceRangeOf(el);
      if (!range) {
        const tag = (el.tagName || '').toLowerCase();
        range = tag ? findRawHtmlRange(lines, cursor, tag) : null;
        if (!range) return null;
        // 兜底定位只靠标签名，可能撞上前面脚注定义里同名标签 —— 用文本内容再核一遍
        if (!rawSliceMatches(lines, range, el)) return null;
      }
      if (range.start <= cursor) return null; // 重叠或逆序：不猜
      if (range.start > lines.length) return null;
      blocks.push({ el, start: range.start, end: range.end, sig: blockSignature(el) });
      cursor = range.end;
    }
    if (!blocks.some((block) => block.kind !== 'footnotes')) return null;
    return { raw, blocks };
  }

  /**
   * 按块拼接出新的 Markdown。返回 null 表示「这条路走不通，请整篇序列化」。
   *
   * 拼接规则：
   * - 块之间的原始文本（含脚注定义、front matter、空行）原样输出；
   * - 没动过的块搬原文，动过的块单独序列化；
   * - 用户新插入的块排在它前面那段「间隙」之后（间隙里可能有脚注定义这类看不见的内容）。
   */
  function patchedMarkdown() {
    const snapshot = state.editBlocks;
    const raw = (state.doc && state.doc.raw) || '';
    if (!snapshot || !snapshot.blocks.length || !raw) return null;
    if (snapshot.raw !== raw) return null; // 范围是对着旧文本算的，不能用

    const lines = raw.split('\n');
    const total = lines.length;
    const byEl = new Map(snapshot.blocks.map((block) => [block.el, block]));
    const gone = snapshot.blocks.filter((block) => !block.el.isConnected || block.el.parentElement !== content);
    // 脚注段被删掉时，定义原文还留在间隙里，等于删不干净 —— 这种情况整篇回退
    if (gone.some((block) => block.kind === 'footnotes')) return null;
    const dead = gone.filter((block) => block.kind !== 'footnotes').sort((a, b) => a.start - b.start);
    const out = [];
    const nextBlocks = [];
    const pending = [];
    let cursor = 0; // 已经消费到的源行（0 基下标）
    let failed = false;

    const push = (list) => {
      for (const line of list) out.push(line);
    };

    // 原样输出 [from, to) 这段源行，顺手把「已删除块」占的行挖掉
    const pushGap = (from, to) => {
      let at = from;
      for (const block of dead) {
        const start = block.start - 1;
        const end = block.end;
        if (end <= at || start >= to) continue;
        if (start > at) push(lines.slice(at, Math.min(start, to)));
        at = Math.max(at, end);
      }
      if (at < to) push(lines.slice(at, to));
    };

    const flushNew = () => {
      while (pending.length) {
        const el = pending.shift();
        const text = serializeBlock(el);
        if (text == null) {
          failed = true;
          return;
        }
        if (!text) continue;
        if (out.length && out[out.length - 1] !== '') out.push('');
        const start = out.length + 1;
        push(text.split('\n'));
        nextBlocks.push({ el, start, end: out.length, sig: blockSignature(el) });
        out.push(''); // 与后面的块隔一个空行
      }
    };

    for (const el of Array.from(content.children)) {
      const known = byEl.get(el);
      if (!known) {
        if (isFootnoteSection(el)) return null; // 快照里没有它却出现了脚注段：不猜
        pending.push(el);
        continue;
      }
      if (known.kind === 'footnotes') {
        // 位置指向原文中间，不占 DOM 槽位；没改过就交给「间隙」原样输出
        if (blockSignature(el) !== known.sig) return null;
        nextBlocks.push({ el, kind: 'footnotes', sig: blockSignature(el) });
        continue;
      }
      if (known.start - 1 < cursor) return null; // DOM 顺序和原文对不上
      pushGap(cursor, known.start - 1);
      flushNew();
      if (failed) return null;

      const same = blockSignature(el) === known.sig;
      let text;
      if (same) {
        text = lines.slice(known.start - 1, known.end).join('\n');
      } else {
        text = serializeBlock(el);
        if (text == null) return null;
      }
      const start = out.length + 1;
      push(text.split('\n'));
      nextBlocks.push({ el, start, end: out.length, sig: blockSignature(el) });
      cursor = known.end;
    }

    pushGap(cursor, total);
    flushNew();
    if (failed) return null;

    const text = out.join('\n');
    state.lastCompose = { text, blocks: nextBlocks };
    return text;
  }

  /**
   * 源码视图必须落在 `<pre>` 里：`.source-view` 本身没有 `white-space: pre-wrap`
   * （那条规则挂在 `.source-view pre` 上），把原文直接写进外层 div 会被折叠成一坨。
   * 原文可能有上百万字符，塞进 DOM 要十几毫秒，而源码视图平时是隐藏的 —— 用到再填。
   */
  function paintSourceView() {
    if (state.sourceRendered) return;
    state.sourceRendered = true;
    const pre = document.createElement('pre');
    pre.textContent = state.sourceText || '';
    sourceView.replaceChildren(pre);
  }

  function paintMode() {
    const mode = state.mode;
    const editing = mode === 'edit';
    const source = mode === 'source';
    // 离开编辑态后块快照就作废了（行号是对着某一份原文算的，不跟着渲染结果走）
    if (!editing) {
      state.editBlocks = null;
      state.lastCompose = null;
    }
    app.classList.toggle('editing', editing);
    app.classList.toggle('source-mode', source);
    editbar.hidden = !editing;
    content.hidden = source;
    sourceView.hidden = !source;
    content.contentEditable = editing ? 'true' : 'false';
    content.spellcheck = editing;
    if (source) paintSourceView();
    for (const btn of $$('.mode-btn', modeSwitch)) {
      const active = btn.dataset.mode === mode;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-pressed', String(active));
    }
    if (editing) updateEditHint();
    invalidateOutlineTops();
    updateTableTools();
  }

  function updateEditHint(kind) {
    if (!editHint) return;
    editHint.classList.remove('error');
    if (kind === 'error') {
      editHint.textContent = '保存失败';
      editHint.classList.add('error');
      return;
    }
    if (state.saving) {
      editHint.textContent = '保存中…';
      return;
    }
    if (state.dirty) {
      editHint.textContent = '未保存…';
      return;
    }
    if (state.lastSavedAt) {
      const time = new Date(state.lastSavedAt).toLocaleTimeString('zh-CN', { hour12: false });
      editHint.textContent = `已保存 ${time}`;
      return;
    }
    editHint.textContent = '自动保存';
  }

  function updateDirty(dirty) {
    state.dirty = !!dirty;
    app.classList.toggle('is-dirty', state.dirty);
    if (state.doc) {
      docTitleBar.textContent = state.dirty ? `• ${state.doc.name}` : state.doc.name;
      document.title = `${state.dirty ? '• ' : ''}${state.doc.title} — Markdown 预览`;
    }
    updateEditHint();
  }

  function paintEditStats() {
    if (state.mode !== 'edit' || !window.MVEditor) return;
    const stats = window.MVEditor.textStats(content);
    statusWords.textContent = `${stats.chars.toLocaleString('zh-CN')} 字 · 编辑中`;
  }

  /** 光标在表格里时，浮出行列操作条（增删行列 / 删表）。 */
  function updateTableTools(options = {}) {
    if (state.mode !== 'edit' || !window.MVEditor || !dlg.hidden) {
      tableTools.hidden = true;
      return;
    }
    // 滚动时只重新定位，不重查选区：选区块不会因为滚动而变化，
    // 而 tableContext + getBoundingClientRect 会强制同步布局。
    if (options.scrollOnly) {
      if (tableTools.hidden) return;
      placeTableTools(tableTools._table);
      return;
    }
    const ctx = window.MVEditor.tableContext(content);
    if (!ctx) {
      tableTools.hidden = true;
      return;
    }
    tableTools.hidden = false;
    if (ttPos) ttPos.textContent = `第 ${ctx.rowIndex + 1} 行 · 第 ${ctx.colIndex + 1} 列`;
    placeTableTools(ctx.table);
  }

  function placeTableTools(table) {
    if (!table || !table.isConnected) {
      tableTools.hidden = true;
      return;
    }
    tableTools._table = table;
    const rect = table.getBoundingClientRect();
    const barW = tableTools.offsetWidth || 330;
    const barH = tableTools.offsetHeight || 32;
    let top = rect.top - barH - 6;
    if (top < 64) {
      const below = rect.bottom + 6;
      top = below + barH < window.innerHeight - 8 ? below : rect.top + 6;
    }
    const left = clamp(rect.left, 8, Math.max(8, window.innerWidth - barW - 8));
    tableTools.style.top = `${Math.round(top)}px`;
    tableTools.style.left = `${Math.round(left)}px`;
  }

  function addDiagramEditButtons() {
    for (const card of $$('.diagram', content)) {
      const tools = card.querySelector('.diagram-tools');
      if (!tools || tools.querySelector('[data-diag="edit"]')) continue;
      const edit = document.createElement('button');
      edit.className = 'diag-btn';
      edit.type = 'button';
      edit.dataset.diag = 'edit';
      edit.textContent = '编辑源码';
      tools.prepend(edit);

      const remove = document.createElement('button');
      remove.className = 'diag-btn';
      remove.type = 'button';
      remove.dataset.diag = 'remove';
      remove.textContent = '删除';
      tools.prepend(remove);
    }
  }

  async function removeDiagram(card) {
    if (!card) return;
    const res = await openDialog({
      title: '删除图表',
      okText: '删除',
      fields: [{ type: 'hint', label: '这段 Mermaid 源码会从文档中移除（回到预览前仍可用「还原」找回）。' }],
    });
    if (!res) return;
    card.remove();
    markEdited();
    toast('已删除图表');
  }

  function startEdit() {
    if (!state.doc || state.mode === 'edit') return false;
    // 预览里是懒高亮的，进编辑前补齐，免得一半代码有颜色一半没有
    renderAllCode();
    // 原文是按需拉的，front matter 得在这里重新抠一次（预览阶段还没有全文）
    state.frontMatter = extractFrontMatter(state.doc.raw || '');
    // 编辑要按真实布局走：占位高度会跟着输入变化，留着反而碍事。先摘掉再拍快照，
    // 否则「还原」会把带占位高度的 HTML 塞回来。
    clearBlockContainment();
    state.docHeights = null;
    state.editSnapshot = { raw: state.doc.raw || '', html: content.innerHTML };
    state.savedRaw = state.doc.raw || '';
    state.editTouched = false;
    state.mode = 'edit';
    state.sourceMode = false;
    paintMode();
    hideBanner();
    if (window.MVEditor) window.MVEditor.prepareForEdit(content, editCtx());
    addDiagramEditButtons();
    // DOM 定稿后再记块位置（图表卡片、代码块的「洗数据」都会换节点）
    state.editBlocks = snapshotSourceBlocks();
    state.lastCompose = null;
    updateDirty(false);
    paintEditStats();
    content.focus({ preventScroll: true });
    postLog(`[edit] enter ${state.doc.path}`);
    return true;
  }

  async function saveDoc(markdown, options = {}) {
    if (!state.doc) return false;
    if (markdown === state.savedRaw) {
      if (!state.saving) {
        state.dirty = false;
        updateEditHint();
      }
      return true;
    }
    if (state.saving) {
      state.pendingSave = markdown;
      return true;
    }

    state.saving = true;
    updateEditHint();
    let ok = false;
    try {
      const res = await call(
        'writeDoc',
        {
          path: state.doc.path,
          content: markdown,
          encoding: state.doc.encoding || 'UTF-8',
          bom: !!state.doc.bom,
        },
        { timeout: 20000 }
      );
      ok = true;
      state.savedRaw = markdown;
      state.doc.raw = markdown;
      // 源码视图用的缓存同步失效，下次切过去重新填
      state.sourceText = markdown;
      state.sourceRendered = false;
      if (res) {
        state.doc.mtime_ms = res.mtime_ms || 0;
        state.doc.mtime = res.mtime || 0;
        state.doc.bytes = res.bytes || state.doc.bytes;
        if (res.encoding && res.encoding !== state.doc.encoding) {
          state.doc.encoding = res.encoding;
          state.doc.bom = false;
        }
      }
      state.lastSavedAt = Date.now();
      if (!state.pendingSave) state.dirty = false;
      statusEncoding.textContent = `${state.doc.encoding} · ${formatSize(
        state.doc.bytes
      )} · ${formatDate(state.doc.mtime)}`;
      updateEditHint();
      postLog(`[edit] saved ${state.doc.path} bytes=${state.doc.bytes}`);
      // 快照的行号是照着「拼出来的这份文本」算的，只有文本对得上才敢换基线
      const composed = state.lastCompose;
      if (composed && composed.text === markdown) {
        state.editBlocks = { raw: markdown, blocks: composed.blocks };
      }
      if (!options.silent) toast('已保存');
    } catch (err) {
      postLog(`[edit] 保存失败：${describeError(err)}`);
      updateEditHint('error');
      toast(`保存失败：${err.message}`, 'error');
    } finally {
      state.saving = false;
      // 「保存中…」得收回去。手动保存（`Ctrl+S` / 点保存）之后没有后续调用会再刷新提示，
      // 少了这一句状态栏会一直停在「保存中…」。
      if (ok) updateEditHint();
    }

    const pending = state.pendingSave;
    state.pendingSave = null;
    if (ok && pending && pending !== state.savedRaw) return saveDoc(pending, options);
    return ok;
  }

  function scheduleAutosave() {
    clearTimeout(state.saveTimer);
    state.saveTimer = setTimeout(() => {
      void autoSaveNow();
    }, 900);
  }

  async function autoSaveNow() {
    if (state.mode !== 'edit' || !state.doc || !window.MVEditor) return;
    const markdown = currentMarkdown();
    await saveDoc(markdown, { silent: true });
    updateDirty(state.dirty);
  }

  async function saveNow() {
    if (state.mode !== 'edit') return true;
    clearTimeout(state.saveTimer);
    if (!window.MVEditor) return false;
    const markdown = currentMarkdown();
    return saveDoc(markdown, { silent: false });
  }

  function markEdited() {
    state.editTouched = true;
    updateDirty(true);
    scheduleAutosave();
    refreshOutlineLater();
    refreshFindLater();
    refreshStatsLater();
  }

  // 编辑时的高频操作（打字）不能每帧重算大纲 / 查找 / 字数
  const refreshOutlineLater = debounce(() => {
    if (state.mode === 'edit') buildOutline();
  }, 420);
  const refreshFindLater = debounce(() => {
    if (state.mode !== 'edit' || !findState.open) return;
    const query = findInput.value.trim();
    if (query) runFind(query, { scroll: false, keepIndex: true });
  }, 320);
  const refreshStatsLater = debounce(() => paintEditStats(), 200);

  /** 退出编辑：序列化 → 有变化就保存 → 用磁盘内容重新渲染（拿回 id / 高亮 / 图表）。 */
  async function finishEdit(options = {}) {
    if (state.mode !== 'edit') return true;
    clearTimeout(state.saveTimer);
    // 就地编辑的源码先落地（dataset.source 已是实时的，这里负责收掉输入框并重渲染）
    if (inlineDiagram) commitInlineSource();
    const snapshot = state.editSnapshot || { raw: state.doc ? state.doc.raw || '' : '', html: '' };
    const markdown = window.MVEditor
      ? currentMarkdown()
      : snapshot.raw;
    const changed = state.editTouched && markdown !== snapshot.raw;

    if (changed) {
      const ok = await saveDoc(markdown, { silent: true });
      if (!ok) return false; // 保存失败就留在编辑模式，别把内容弄丢
    }

    state.mode = 'preview';
    state.sourceMode = false;
    state.dirty = false;
    paintMode();
    updateDirty(false);
    hideBanner();

    if (changed) {
      await reloadDoc({ keepScroll: options.keepScroll !== false });
    } else if (snapshot.html) {
      // 没改过：直接还原进入编辑前的那份 DOM，省一次渲染
      content.innerHTML = snapshot.html;
      enhanceContent();
      buildOutline();
      syncFindWithContent();
      markDocWeight();
      scheduleBlockContainment();
    } else {
      await reloadDoc({ keepScroll: options.keepScroll !== false });
    }
    postLog('[edit] exit');
    return true;
  }

  async function reloadDoc(options = {}) {
    const path = state.currentPath || (state.doc && state.doc.path);
    if (!path) return;
    try {
      const doc = await call('readDoc', { path }, { timeout: 0 });
      renderDoc(doc, { keepScroll: options.keepScroll !== false });
      markActiveInTree(doc.path);
    } catch (err) {
      postLog(`[edit] 重新载入失败：${describeError(err)}`);
      toast(`重新载入失败：${err.message}`, 'error');
    }
  }

  async function setMode(next, options = {}) {
    if (!state.doc) {
      toast('先打开一个 Markdown 文件');
      return false;
    }
    if (state.mode === next) return true;

    if (state.mode === 'edit') {
      const done = await finishEdit({ keepScroll: options.keepScroll !== false });
      if (!done) return false;
      if (next === 'preview') return true;
    }

    if (next === 'edit') {
      if (!(await ensureRaw())) return false;
      startEdit();
      return true;
    }

    if (next === 'source') {
      if (!(await ensureRaw())) return false;
      state.mode = 'source';
      state.sourceMode = true;
      // 刚编辑过的话 doc.raw 才是最新的
      state.sourceText = state.doc.raw || '';
      state.sourceRendered = false;
      paintMode();
      cancelScrollAnim();
      scroll.scrollTo({ top: 0, behavior: 'instant' });
      clearFindHighlights();
      buildOutline();
      return true;
    }

    state.mode = 'preview';
    state.sourceMode = false;
    paintMode();
    const stale = $$('.diagram[data-source]', content).some(
      (card) => card.dataset.epoch !== String(state.themeEpoch)
    );
    if (stale) rerenderDiagrams();
    syncFindWithContent();
    buildOutline();
    return true;
  }

  /** 打开别的文件 / 刷新目录前先落盘，避免编辑内容被直接丢弃。 */
  async function leaveEditIfNeeded() {
    if (state.mode !== 'edit') return true;
    const done = await finishEdit({ keepScroll: false });
    if (!done) toast('修改还没保存成功，已取消操作', 'error');
    return done;
  }

  // ---------------------------------------------------------- 通用对话框
  let dialogResolve = null;

  function openDialog(options = {}) {
    return new Promise((resolve) => {
      if (dialogResolve) {
        const previous = dialogResolve;
        dialogResolve = null;
        previous(null);
      }
      const fields = options.fields || [];
      dlgTitle.textContent = options.title || '输入';
      dlgBody.innerHTML = fields
        .map((field) => {
          if (field.type === 'hint') {
            return `<div class="dlg-hint">${esc(field.label || '')}</div>`;
          }
          const label = `<span class="dlg-label">${esc(field.label || '')}</span>`;
          if (field.type === 'textarea') {
            return `<label class="dlg-field">${label}<textarea class="dlg-input dlg-area" data-key="${esc(
              field.key
            )}" rows="${field.rows || 8}" placeholder="${esc(field.placeholder || '')}" spellcheck="false">${esc(
              field.value || ''
            )}</textarea></label>`;
          }
          return `<label class="dlg-field">${label}<input class="dlg-input" type="text" data-key="${esc(
            field.key
          )}" value="${esc(field.value || '')}" placeholder="${esc(
            field.placeholder || ''
          )}" spellcheck="false" autocomplete="off" /></label>`;
        })
        .join('');
      $('#dlgOk').textContent = options.okText || '确定';
      dialogResolve = resolve;
      dlg.hidden = false;
      const first = dlgBody.querySelector('.dlg-input');
      if (first) {
        first.focus();
        // 单行输入全选便于覆盖；多行（Mermaid 源码）只落光标，避免误删
        if (first.tagName === 'TEXTAREA') {
          try {
            first.setSelectionRange(0, 0);
          } catch {
            /* ignore */
          }
        } else if (first.select) {
          first.select();
        }
      }
    });
  }

  function submitDialog() {
    if (!dialogResolve) return;
    const out = {};
    for (const input of $$('[data-key]', dlgBody)) out[input.dataset.key] = input.value;
    const resolve = dialogResolve;
    dialogResolve = null;
    dlg.hidden = true;
    updateTableTools();
    resolve(out);
  }

  function cancelDialog() {
    if (!dialogResolve) return;
    const resolve = dialogResolve;
    dialogResolve = null;
    dlg.hidden = true;
    updateTableTools();
    resolve(null);
  }

  // ---------------------------------------------------------- 编辑命令分发

  /** 打开对话框前记住光标位置，确定后要放回去（否则 execCommand 无处可插）。 */
  function captureEditorSelection() {
    const selection = window.getSelection();
    if (!selection || !selection.rangeCount) return null;
    const range = selection.getRangeAt(0);
    if (!content.contains(range.commonAncestorContainer)) return null;
    return range.cloneRange();
  }

  function restoreEditorSelection(range) {
    if (!range || !content.contains(range.commonAncestorContainer)) return;
    const selection = window.getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
    content.focus({ preventScroll: true });
  }

  // ---------------------------------------------------- 图表源码：就地编辑
  /**
   * 点「编辑源码」不再弹对话框，而是把卡片里的图表换成源码输入框就地改。
   * 输入过程中就把内容同步回 card.dataset.source —— 序列化（Ctrl+S / 自动保存 /
   * 退出编辑）只认这个字段，这样即使没点「完成」也不会把改动丢了。
   */
  let inlineDiagram = null;

  function autoGrowSource(ta) {
    // 先复位再读 scrollHeight，否则内容变少时高度收不回去
    ta.style.height = 'auto';
    const max = Math.round(window.innerHeight * 0.6);
    ta.style.height = `${Math.min(Math.max(ta.scrollHeight, 140), max)}px`;
  }

  function closeInlineSource() {
    const editing = inlineDiagram;
    if (!editing) return null;
    inlineDiagram = null;
    editing.card.classList.remove('editing-source');
    const box = editing.card.querySelector('.diagram-source');
    if (box) box.remove();
    return editing;
  }

  /** 提交：源码有改动就重新渲染，空/没改则原样保留。 */
  function commitInlineSource() {
    const editing = closeInlineSource();
    if (!editing) return false;
    const { card, textarea, original } = editing;
    const source = (textarea.value || '').trim();
    if (!source) {
      card.dataset.source = original;
      toast('源码不能为空，已保留原图表', 'error');
      resyncDirty(editing);
      return false;
    }
    if (source === original) {
      resyncDirty(editing);
      return false;
    }
    card.dataset.source = source;
    card.dataset.ready = '';
    card.dataset.epoch = String(state.themeEpoch);
    const inner = card.querySelector('.diagram-inner');
    if (inner) inner.innerHTML = loadingMarkup();
    queueDiagram(card);
    markEdited();
    return true;
  }

  function cancelInlineSource() {
    const editing = closeInlineSource();
    if (!editing) return false;
    editing.card.dataset.source = editing.original;
    resyncDirty(editing);
    return true;
  }

  /**
   * 取消/空提交后把「脏」标记收回去：输入过程中就调过 `markEdited()`（为了切文档、手动保存不丢内容），
   * 但取消意味着这次编辑没发生 —— 一次 `Esc` 不该让自动保存把文件按序列化结果重写一遍。
   *
   * 判据是「整篇 DOM 是否逐字节还原成打开编辑器那一刻」，而不是比对 Markdown：
   * 序列化回 GFM 会做一次规范化（脚注定义挪到文末、`<details>` 里的裸段落包成 `<p>`、裸 URL 变成链接），
   * 拿序列化结果跟原文比永远不相等，那样这个函数等于没生效。
   * 只有确认全篇没动过才撤回脏标记；用户在别处也改过就维持脏状态（宁可多存一次，不能漏存）。
   */
  function resyncDirty(editing) {
    if (state.mode !== 'edit') return;
    if (content.innerHTML !== editing.hostHtml) return;
    state.editTouched = editing.wasTouched;
    clearTimeout(state.saveTimer);
    updateDirty(editing.wasDirty);
  }

  function editDiagramSource(card) {
    if (!card) return;
    if (inlineDiagram) {
      if (inlineDiagram.card === card) {
        inlineDiagram.textarea.focus();
        return;
      }
      commitInlineSource();
    }
    const original = card.dataset.source || '';
    if (!original) {
      toast('这张图表没有可编辑的源码', 'error');
      return;
    }

    const box = document.createElement('div');
    box.className = 'diagram-source';
    box.innerHTML = `
      <div class="diagram-source-bar">
        <span class="diagram-source-label">Mermaid 源码</span>
        <span class="diagram-source-tip">Ctrl+Enter 完成 · Esc 取消</span>
        <button class="diag-btn" type="button" data-src="cancel">取消</button>
        <button class="diag-btn is-primary" type="button" data-src="done">完成</button>
      </div>`;
    const ta = document.createElement('textarea');
    ta.className = 'diagram-source-input';
    ta.spellcheck = false;
    ta.value = original;
    ta.setAttribute('aria-label', 'Mermaid 源码');
    box.appendChild(ta);

    // 取消时用来判断「整篇是不是还原了」，必须在动 DOM（加 class / 插输入框）之前取
    const baseline = { hostHtml: content.innerHTML, wasDirty: state.dirty, wasTouched: state.editTouched };
    card.classList.add('editing-source');
    card.appendChild(box);
    inlineDiagram = { card, textarea: ta, original, ...baseline };

    // content 上的「粘贴只取纯文本」处理器会 execCommand 插一行，别让它接管这里
    ta.addEventListener('paste', (event) => event.stopPropagation());
    ta.addEventListener('input', () => {
      card.dataset.source = ta.value;
      autoGrowSource(ta);
      markEdited();
    });
    ta.addEventListener('keydown', (event) => {
      // 一口气截住：全局快捷键（Ctrl+B 加粗、Ctrl+K 插链接、Tab 缩进…）会干扰这里输入
      event.stopPropagation();
      if (event.key === 'Escape') {
        event.preventDefault();
        cancelInlineSource();
        return;
      }
      if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
        event.preventDefault();
        commitInlineSource();
        return;
      }
      if ((event.ctrlKey || event.metaKey) && (event.key === 's' || event.key === 'S')) {
        event.preventDefault();
        void saveNow();
        return;
      }
      if (event.key === 'Tab') {
        // 缩进比切焦点有用（Mermaid 靠缩进表达层级）
        event.preventDefault();
        const { selectionStart: start, selectionEnd: end, value } = ta;
        ta.value = `${value.slice(0, start)}  ${value.slice(end)}`;
        ta.selectionStart = start + 2;
        ta.selectionEnd = start + 2;
        card.dataset.source = ta.value;
      }
    });
    box.addEventListener('click', (event) => {
      const btn = event.target.closest('[data-src]');
      if (!btn) return;
      event.preventDefault();
      if (btn.dataset.src === 'done') commitInlineSource();
      else cancelInlineSource();
    });

    autoGrowSource(ta);
    ta.focus({ preventScroll: true });
    // 光标放末尾：微调时不用先挪光标，想整体替换直接 Ctrl+A
    ta.setSelectionRange(ta.value.length, ta.value.length);
  }

  async function insertMermaidDialog() {
    const template = 'flowchart LR\n  A[开始] --> B{判断}\n  B -- 是 --> C[结束]\n  B -- 否 --> A';
    const saved = captureEditorSelection();
    const res = await openDialog({
      title: '插入 Mermaid 图表',
      okText: '插入',
      fields: [
        { key: 'source', type: 'textarea', label: 'Mermaid 源码', value: template, rows: 10 },
      ],
    });
    if (!res) return;
    const source = (res.source || '').trim();
    if (!source) {
      toast('源码不能为空', 'error');
      return;
    }
    restoreEditorSelection(saved);
    window.MVEditor.command('mermaid', content, editCtx(), { source });
    markEdited();
  }

  async function insertLinkDialog() {
    const selection = window.getSelection();
    const selected = selection ? selection.toString().trim() : '';
    const saved = captureEditorSelection();
    const res = await openDialog({
      title: '插入链接',
      okText: '插入',
      fields: [
        { key: 'url', label: '链接地址', value: 'https://', placeholder: 'https://… 或 #标题' },
        { key: 'label', label: '显示文字', value: selected, placeholder: '留空则使用地址' },
      ],
    });
    if (!res) return;
    const url = (res.url || '').trim();
    if (!url) return;
    restoreEditorSelection(saved);
    window.MVEditor.command('link', content, editCtx(), {
      url,
      label: (res.label || '').trim() || url,
    });
    markEdited();
  }

  async function insertImageDialog() {
    const saved = captureEditorSelection();
    const res = await openDialog({
      title: '插入图片',
      okText: '插入',
      fields: [
        {
          key: 'src',
          label: '图片路径',
          value: '',
          placeholder: '相对路径（img/a.png）或绝对路径',
        },
        { key: 'alt', label: '替代文字', value: '' },
      ],
    });
    if (!res) return;
    const src = (res.src || '').trim();
    if (!src) return;
    restoreEditorSelection(saved);
    window.MVEditor.command('image', content, editCtx(), { src, alt: (res.alt || '').trim() });
    markEdited();
  }

  async function revertEdit() {
    const snapshot = state.editSnapshot;
    if (!snapshot) return;
    const res = await openDialog({
      title: '还原修改',
      okText: '还原',
      fields: [
        {
          type: 'hint',
          label: '将丢弃本次编辑的全部修改，恢复成进入编辑模式时的内容并写回文件。',
        },
      ],
    });
    if (!res) return;
    clearTimeout(state.saveTimer);
    // 注意不要把 savedRaw 先改成 snapshot.raw，否则 saveDoc 会认为「无需写入」
    const ok = await saveDoc(snapshot.raw, { silent: true });
    if (!ok) return;
    await reloadDoc({ keepScroll: true });
    startEdit();
    toast('已还原到进入编辑前的内容');
  }

  function runEditCommand(cmd) {
    if (state.mode !== 'edit' || !window.MVEditor) return;
    switch (cmd) {
      case 'save':
        void saveNow();
        return;
      case 'revert':
        void revertEdit();
        return;
      case 'mermaid':
        void insertMermaidDialog();
        return;
      case 'link':
        void insertLinkDialog();
        return;
      case 'image':
        void insertImageDialog();
        return;
      default:
        break;
    }
    if (window.MVEditor.command(cmd, content, editCtx(), {})) markEdited();
  }

  // ---------------------------------------------------------- 平滑滚动
  // 不用浏览器原生 smooth（距离越远越慢，长文档要滚一两秒），
  // 改为固定时长缓动：无论跳多远都在 ~300ms 内到位。
  const scrollAnim = { token: 0, running: false };

  function cancelScrollAnim() {
    scrollAnim.token += 1;
    scrollAnim.running = false;
  }

  function smoothScrollTo(top, options = {}) {
    const max = Math.max(0, scroll.scrollHeight - scroll.clientHeight);
    const target = clamp(top, 0, max);
    const start = scroll.scrollTop;
    const distance = target - start;
    const token = ++scrollAnim.token;

    if (Math.abs(distance) < 2) {
      scroll.scrollTop = target;
      scrollAnim.running = false;
      if (options.onDone) options.onDone();
      return;
    }

    const duration =
      options.duration || clamp(Math.abs(distance) * 0.35, 140, 320);
    const startAt = performance.now();
    scrollAnim.running = true;

    const step = (now) => {
      if (token !== scrollAnim.token) return;
      const progress = Math.min(1, (now - startAt) / duration);
      const eased = 1 - Math.pow(1 - progress, 3);
      scroll.scrollTop = start + distance * eased;
      if (progress < 1) {
        requestAnimationFrame(step);
      } else {
        scroll.scrollTop = target;
        scrollAnim.running = false;
        if (options.onDone) options.onDone();
      }
    };
    requestAnimationFrame(step);
  }

  // ---------------------------------------------------------- links
  function scrollToAnchor(raw) {
    let id = raw || '';
    try {
      id = decodeURIComponent(id);
    } catch {
      /* ignore */
    }
    const target =
      document.getElementById(id) ||
      document.getElementById(raw) ||
      document.querySelector(`[name="${id.replace(/"/g, '\\"')}"]`);
    if (!target) {
      toast('未找到对应的标题');
      return;
    }
    const box = scroll.getBoundingClientRect();
    const rect = target.getBoundingClientRect();
    const top = scroll.scrollTop + (rect.top - box.top) - 12;
    smoothScrollTo(top, {
      onDone: () => {
        // 动画结束后再校正一次高亮，避免长距离跳转落到相邻标题上
        if (!state.sourceMode) updateActiveHeading();
        navAnchorSettled(id);
        // 图表 / 图片接着把页面撑高时，锚点会漂走 —— 重新钉回原位
        settleToHead({ id, delta: -12 }, () => navAnchorSettled(id));
      },
    });
    if (target.closest('#content')) flashHeading(target);
  }

  function flashHeading(node) {
    node.classList.add('flash');
    setTimeout(() => node.classList.remove('flash'), 900);
  }

  function handleLinkClick(event) {
    const link = event.target.closest('a');
    if (!link) return false;
    const href = link.getAttribute('href') || '';
    if (!href) return false;

    if (href.startsWith('#')) {
      event.preventDefault();
      scrollToAnchor(href.slice(1));
      // 文档内锚点也是一次导航：后退能回到点之前的位置
      navPush({ path: state.currentPath, anchor: href.slice(1) });
      return true;
    }
    if (href.startsWith('mdview://open')) {
      event.preventDefault();
      try {
        const url = new URL(href);
        const path = url.searchParams.get('p');
        const anchor = url.searchParams.get('h');
        if (path) openDoc(path, { anchor });
      } catch {
        toast('链接解析失败', 'error');
      }
      return true;
    }
    if (href.startsWith('/files?')) {
      event.preventDefault();
      try {
        const url = new URL(href, location.href);
        const path = url.searchParams.get('p');
        if (path) {
          call('openExternalPath', { path }).catch((err) => toast(err.message, 'error'));
        }
      } catch {
        /* ignore */
      }
      return true;
    }
    if (/^(https?:|mailto:|tel:)/i.test(href) || href.startsWith('//')) {
      event.preventDefault();
      const url = href.startsWith('//') ? `https:${href}` : href;
      call('openExternal', { url }).catch((err) => toast(err.message, 'error'));
      return true;
    }
    if (/^(data:|blob:|about:)/i.test(href)) return false;

    // 走到这里的只能是本地路径（相对或绝对）：渲染时没能把它改写成内部路由，
    // 多半是目标文件已经不存在。这种链接绝不能交给 WebView 自己导航 ——
    // 整页会被替换成 404，应用界面（包括标签页）全没了，也没有返回入口。
    event.preventDefault();
    const base = (state.doc && state.doc.dir) || state.root || '';
    call('resolveLink', { href, base })
      .then((res) => {
        if (!res || !res.path) {
          toast(`找不到链接目标：${href}`, 'error');
          return;
        }
        if (res.kind === 'doc') {
          openDoc(res.path, { anchor: res.anchor || undefined });
          return;
        }
        if (res.kind === 'missing') {
          toast(`找不到文件：${res.path}`, 'error');
          return;
        }
        call('openExternalPath', { path: res.path }).catch((err) =>
          toast(err.message, 'error')
        );
      })
      .catch((err) => toast(err.message, 'error'));
    return true;
  }

  // ---------------------------------------------------------- 文档内查找
  // 使用 CSS Custom Highlight API（不修改 DOM，避免破坏图表 / 事件绑定）。
  const FIND_SUPPORTED =
    typeof CSS !== 'undefined' && !!CSS.highlights && typeof window.Highlight === 'function';
  const findState = { open: false, query: '', ranges: [], index: -1 };

  function findOpen() {
    if (!state.doc) {
      toast('先打开一个 Markdown 文件');
      return;
    }
    // 源码视图下没有渲染 DOM 可搜，先回预览；编辑态可以直接搜（高亮不碰 DOM）
    if (state.mode === 'source') void setMode('preview');
    findState.open = true;
    findbar.hidden = false;
    findInput.focus();
    findInput.select();
    if (findInput.value.trim()) runFind(findInput.value);
  }

  function findClose(clear = true) {
    findState.open = false;
    findbar.hidden = true;
    if (clear) {
      findState.query = '';
      findState.ranges = [];
      findState.index = -1;
      clearFindHighlights();
    }
    findInput.blur();
  }

  function clearFindHighlights() {
    if (!FIND_SUPPORTED) return;
    CSS.highlights.delete('find-match');
    CSS.highlights.delete('find-current');
  }

  function collectFindRanges(query) {
    const ranges = [];
    const needle = query.toLowerCase();
    if (!needle) return ranges;
    const walker = document.createTreeWalker(content, NodeFilter.SHOW_TEXT, {
      acceptNode(node) {
        const value = node.nodeValue;
        if (!value || !value.trim() || value.length < needle.length) {
          return NodeFilter.FILTER_REJECT;
        }
        const parent = node.parentElement;
        if (!parent) return NodeFilter.FILTER_REJECT;
        if (parent.closest('script, style, noscript')) return NodeFilter.FILTER_REJECT;
        return NodeFilter.FILTER_ACCEPT;
      },
    });
    while (ranges.length < 3000 && walker.nextNode()) {
      const node = walker.currentNode;
      const lower = node.nodeValue.toLowerCase();
      let at = lower.indexOf(needle);
      while (at !== -1 && ranges.length < 3000) {
        const range = document.createRange();
        range.setStart(node, at);
        range.setEnd(node, at + needle.length);
        ranges.push(range);
        at = lower.indexOf(needle, at + needle.length);
      }
    }
    return ranges;
  }

  function paintFind() {
    if (!FIND_SUPPORTED) return;
    if (!findState.ranges.length) {
      clearFindHighlights();
      return;
    }
    CSS.highlights.set('find-match', new Highlight(...findState.ranges));
    const current = findState.ranges[findState.index];
    if (current) CSS.highlights.set('find-current', new Highlight(current));
    else CSS.highlights.delete('find-current');
  }

  function updateFindCount() {
    const total = findState.ranges.length;
    if (!total) {
      findCount.textContent = findState.query ? '无匹配' : '0 / 0';
      findCount.classList.toggle('none', !!findState.query);
      return;
    }
    findCount.classList.remove('none');
    findCount.textContent = `${findState.index + 1} / ${total}`;
  }

  function scrollToFind(index) {
    const range = findState.ranges[index];
    if (!range) return;
    const rect = range.getBoundingClientRect();
    const box = scroll.getBoundingClientRect();
    if (!rect.width && !rect.height) return;
    const top = scroll.scrollTop + (rect.top - box.top) - box.height * 0.42;
    smoothScrollTo(top);
  }

  function runFind(query, options = {}) {
    const previous = findState.index;
    findState.query = query;
    findState.ranges = collectFindRanges(query);
    if (options.keepIndex && previous >= 0 && previous < findState.ranges.length) {
      findState.index = previous;
    } else {
      findState.index = findState.ranges.length ? 0 : -1;
    }
    paintFind();
    updateFindCount();
    if (findState.index >= 0 && options.scroll !== false) scrollToFind(findState.index);
  }

  function findStep(direction) {
    const total = findState.ranges.length;
    if (!total) {
      if (findState.query && !FIND_SUPPORTED) {
        // 极旧内核兜底：退回浏览器内置查找
        window.find(findState.query, false, direction < 0, true);
      }
      return;
    }
    findState.index = (findState.index + direction + total) % total;
    paintFind();
    updateFindCount();
    scrollToFind(findState.index);
  }

  const runFindDebounced = debounce(() => {
    const query = findInput.value.trim();
    if (!query) {
      findState.query = '';
      findState.ranges = [];
      findState.index = -1;
      clearFindHighlights();
      updateFindCount();
      return;
    }
    runFind(query);
  }, 140);

  /** 文档重新渲染后，旧的 Range 已失效，需要重新收集。 */
  function syncFindWithContent() {
    if (!findState.open) {
      findState.ranges = [];
      findState.index = -1;
      clearFindHighlights();
      return;
    }
    const query = findInput.value.trim();
    if (!query) {
      findState.ranges = [];
      findState.index = -1;
      clearFindHighlights();
      updateFindCount();
      return;
    }
    runFind(query);
  }

  // ---------------------------------------------------------- 文件变更提示
  const bannerState = { kind: null, signature: '', dismissed: '' };

  function showBanner(kind, signature) {
    if (bannerState.kind === kind) return;
    bannerState.kind = kind;
    bannerState.signature = signature || '';
    bannerText.textContent =
      kind === 'missing' ? '这个文件已被移动或删除' : '文件已在外部被修改，当前显示的不是最新内容';
    bannerReload.hidden = kind === 'missing';
    docBanner.hidden = false;
  }

  /** dismiss=true 表示用户主动忽略：记住这次的文件签名，不要每次轮询都再弹。 */
  function hideBanner(dismiss = false) {
    if (dismiss) bannerState.dismissed = bannerState.signature;
    else bannerState.dismissed = '';
    bannerState.kind = null;
    bannerState.signature = '';
    docBanner.hidden = true;
  }

  async function checkDocChanged() {
    if (!state.doc || bannerState.kind || document.hidden || state.busy) return;
    // 编辑中不检查外部修改：自己保存会不断改 mtime，弹提示只会打扰
    if (state.mode === 'edit') return;
    const path = state.doc.path;
    const stamp = state.doc.mtime_ms || 0;
    try {
      const info = await call('statDoc', { path }, { timeout: 6000 });
      if (!info || !state.doc || state.doc.path !== path) return;
      if (!info.exists) {
        if (bannerState.dismissed !== 'missing') showBanner('missing', 'missing');
        return;
      }
      const signature = `${info.mtime}:${info.size}`;
      if (signature === bannerState.dismissed) return;
      if (info.mtime !== stamp || info.size !== state.doc.bytes) {
        showBanner('modified', signature);
      }
    } catch {
      /* 轮询失败静默忽略 */
    }
  }

  function startDocWatcher() {
    setInterval(checkDocChanged, 3000);
    window.addEventListener('focus', () => setTimeout(checkDocChanged, 400));
    // 切走窗口时顺手落盘，减少「关掉程序丢了最后几个字」的概率
    window.addEventListener('blur', () => {
      if (state.mode === 'edit' && state.dirty) void autoSaveNow();
    });
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden) checkDocChanged();
    });
  }

  // ---------------------------------------------------------- lightbox
  /**
   * 放大视图的缩放不用 CSS transform，而是把内容真正画成目标尺寸。
   *
   * 之前是 `translate3d(...) scale(n)`，理论上矢量会重新栅格化，但这条路径依赖浏览器
   * 在合成层缩放后主动重画：老内核、软件渲染、或者图层太大触发栅格上限时，浏览器会
   * 直接拿低分辨率的位图放大 —— 于是「明明是矢量的图，放大了却发糊」。
   * 现在只有平移交给 transform（纯位移不需要重画），缩放改内容元素的 CSS 宽高，
   * 浏览器必须按新尺寸重新排布并重绘，任何缩放比例下都是原生分辨率。
   */
  const lb = {
    open: false,
    scale: 1,
    tx: 0,
    ty: 0,
    fit: 1,
    // 内容本体在 100% 下的 CSS 尺寸（svg 取 viewBox，图片取 naturalWidth）
    baseW: 1,
    baseH: 1,
    // 外框留白 / 边框：svg 有一圈 18px 内边距，跟着缩放一起放大才保持比例
    frame: 0,
    borderW: 0,
    dragging: false,
    moved: false,
    downTarget: null,
    startX: 0,
    startY: 0,
    originX: 0,
    originY: 0,
    closeTimer: 0,
    mode: 'svg',
    lastDragEnd: 0,
    returnFocus: null,
  };

  const LB_MIN_SCALE = 0.05;
  const LB_MAX_SCALE = 24;
  // 图表外框的内边距（100% 时），运行时按缩放放大，避免放大后框线贴着图
  const LB_FRAME = 18;

  /** 当前缩放下的外框尺寸（含留白与边框）。纯算术，不读 DOM，可在滚动里每帧调用。 */
  function contentSize(scale = lb.scale) {
    return {
      w: (lb.baseW + lb.frame * 2) * scale + lb.borderW,
      h: (lb.baseH + lb.frame * 2) * scale + lb.borderW,
    };
  }

  /** 把内容元素真正画成当前缩放对应的尺寸 —— 矢量的清晰度就靠这一步。 */
  function applySize() {
    const el = lbContent.firstElementChild;
    if (!el) return;
    const round = (v) => `${Math.round(v * 100) / 100}px`;
    el.style.width = round(Math.max(1, lb.baseW * lb.scale));
    el.style.height = round(Math.max(1, lb.baseH * lb.scale));
    if (lb.frame) el.style.padding = round(lb.frame * lb.scale);
  }

  /** 平移边界：内容小于视口时居中（无平移空间），大于视口时保留少量余量。 */
  function clampPan() {
    const stageW = lbStage.clientWidth || window.innerWidth;
    const stageH = lbStage.clientHeight || window.innerHeight;
    const { w: width, h: height } = contentSize();
    const slack = 56;
    lb.tx =
      width <= stageW
        ? (stageW - width) / 2
        : clamp(lb.tx, stageW - width - slack, slack);
    lb.ty =
      height <= stageH
        ? (stageH - height) / 2
        : clamp(lb.ty, stageH - height - slack, slack);
  }

  /** 取整到设备像素：亚像素位移会让整块内容被双线性重采样，文字看着发虚。 */
  function snap(v) {
    const dpr = window.devicePixelRatio || 1;
    return Math.round(v * dpr) / dpr;
  }

  function setTransform() {
    clampPan();
    lbContent.style.transform = `translate3d(${snap(lb.tx)}px, ${snap(lb.ty)}px, 0)`;
  }

  function applyTransform() {
    applySize();
    setTransform();
    lbZoomValue.textContent = `${Math.round(lb.scale * 100)}%`;
  }

  function fitToWindow() {
    const stageW = lbStage.clientWidth || window.innerWidth;
    const stageH = lbStage.clientHeight || window.innerHeight;
    const padX = 96;
    const padY = 120;
    const base = contentSize(1);
    const fit = clamp(
      Math.min((stageW - padX) / base.w, (stageH - padY) / base.h),
      0.05,
      2
    );
    lb.fit = fit;
    lb.scale = fit;
    lb.tx = (stageW - base.w * fit) / 2;
    lb.ty = (stageH - base.h * fit) / 2 + 8;
    applyTransform();
  }

  /**
   * 打开时的初始视图：
   * 缩到很小反而看不清，所以只要 100% 时还能看到一半以上的画面，就按 100%（小图最多放大到 160%）；
   * 只有超大图表才退化为「适应窗口」。
   */
  function initialView() {
    const stageW = lbStage.clientWidth || window.innerWidth;
    const stageH = lbStage.clientHeight || window.innerHeight;
    const padX = 96;
    const padY = 120;
    const base = contentSize(1);
    const fit = clamp(
      Math.min((stageW - padX) / base.w, (stageH - padY) / base.h),
      0.05,
      2
    );
    const coverage =
      Math.min(1, (stageW - padX) / base.w) *
      Math.min(1, (stageH - padY) / base.h);
    // 位图不放大（会糊），矢量图和 SVG 允许适当放大
    const maxScale = lb.mode === 'img' ? 1 : 1.6;
    lb.fit = fit;
    lb.scale = coverage >= 0.55 ? Math.min(Math.max(fit, 1), maxScale) : fit;
    lb.tx = (stageW - base.w * lb.scale) / 2;
    lb.ty = (stageH - base.h * lb.scale) / 2;
    applyTransform();
  }

  function zoomAt(cx, cy, factor) {
    const next = clamp(lb.scale * factor, LB_MIN_SCALE, LB_MAX_SCALE);
    if (Math.abs(next - lb.scale) < 0.0001) return;
    const ratio = next / lb.scale;
    lb.tx = cx - (cx - lb.tx) * ratio;
    lb.ty = cy - (cy - lb.ty) * ratio;
    lb.scale = next;
    applyTransform();
  }

  function panBy(dx, dy) {
    lb.tx += dx;
    lb.ty += dy;
    applyTransform();
  }

  function zoomCenter(factor) {
    zoomAt(lbStage.clientWidth / 2, lbStage.clientHeight / 2, factor);
  }

  function resetZoom() {
    zoomAt(lbStage.clientWidth / 2, lbStage.clientHeight / 2, 1 / lb.scale);
  }

  function showLightbox(title) {
    clearTimeout(lb.closeTimer);
    lb.returnFocus = document.activeElement;
    lbTitle.textContent = title || 'Mermaid 图表';
    lightbox.classList.remove('closing');
    lightbox.hidden = false;
    lb.open = true;
    lbContent.style.opacity = '0';
    try {
      lightbox.focus({ preventScroll: true });
    } catch {
      /* ignore */
    }
    // 尺寸/位置都是算出来的，不用等布局，直接给首帧
    initialView();
    requestAnimationFrame(() => {
      lbContent.style.opacity = '';
    });
  }

  function closeLightbox() {
    if (!lb.open) return;
    lb.open = false;
    lightbox.classList.add('closing');
    lb.closeTimer = setTimeout(() => {
      lightbox.hidden = true;
      lightbox.classList.remove('closing');
      lbContent.innerHTML = '';
      lbContent.style.transform = '';
      lbContent.style.opacity = '';
    }, 150);
    const target = lb.returnFocus;
    lb.returnFocus = null;
    if (target && typeof target.focus === 'function') {
      try {
        target.focus({ preventScroll: true });
      } catch {
        /* ignore */
      }
    }
  }

  function openDiagramLightbox(card) {
    const svg = card.querySelector('.diagram-inner svg');
    if (!svg) {
      if (card.dataset.ready !== '1') toast('图表还在渲染，请稍候再试');
      else toast('这张图表没有可放大的内容', 'error');
      return;
    }
    const clone = svg.cloneNode(true);
    let width = 0;
    let height = 0;
    if (svg.viewBox && svg.viewBox.baseVal) {
      width = svg.viewBox.baseVal.width;
      height = svg.viewBox.baseVal.height;
    }
    if (!width || !height) {
      const rect = svg.getBoundingClientRect();
      width = rect.width || 900;
      height = rect.height || 600;
    }
    // 用 viewBox 的精确尺寸当基准：四舍五入会让长宽比有千分之一的畸变，
    // 缩放后文字会被拉伸一点点
    clone.setAttribute('width', String(width));
    clone.setAttribute('height', String(height));
    clone.style.maxWidth = 'none';
    clone.style.maxHeight = 'none';

    lb.mode = 'svg';
    lb.baseW = width;
    lb.baseH = height;
    lb.frame = LB_FRAME;
    lb.borderW = 2;
    lbContent.innerHTML = '';
    lbContent.appendChild(clone);
    showLightbox('Mermaid 图表 · 滚轮缩放 / 拖动平移');
  }

  /**
   * 图片是不是矢量。文档里的图片都走 `/files?p=…` 这类地址，
   * 直接对整串 URL 判后缀会把 `?p=xxx.svg` 也判成位图，所以要先把真实路径取出来。
   */
  function imageKind(src) {
    let path = String(src || '');
    try {
      const url = new URL(path, location.href);
      path = url.searchParams.get('p') || url.searchParams.get('path') || path;
    } catch {
      /* 不是合法 URL 就按原串判断 */
    }
    return /\.svg$/i.test(path.split('?')[0]) ? 'svg' : 'img';
  }

  async function openImageLightbox(src, alt) {
    if (!src) return;
    const image = new Image();
    image.src = src;
    if (!image.complete) {
      await new Promise((resolve) => {
        image.onload = resolve;
        image.onerror = resolve;
      });
    }
    if (!image.naturalWidth) {
      toast('图片加载失败', 'error');
      return;
    }
    const width = Math.min(image.naturalWidth, 4096);
    // 位图不放大；SVG 是矢量，可以按屏幕分辨率放大
    lb.mode = imageKind(src);
    lb.baseW = width;
    lb.baseH = Math.max(1, Math.round((image.naturalHeight || width) * (width / image.naturalWidth)));
    lb.frame = 0;
    lb.borderW = 0;
    lbContent.innerHTML = '';
    lbContent.appendChild(image);
    showLightbox(alt ? `图片 · ${alt}` : '图片');
  }

  // 缩放按钮
  $('#lbZoomIn').addEventListener('click', () => zoomCenter(1.25));
  $('#lbZoomOut').addEventListener('click', () => zoomCenter(0.8));
  $('#lbFit').addEventListener('click', () => fitToWindow());
  lbZoomValue.addEventListener('click', () => resetZoom());
  lbClose.addEventListener('click', closeLightbox);

  // 滚轮缩放：合并同一帧内的多次事件，避免高频写样式
  let wheelFactor = 1;
  let wheelPoint = null;
  let wheelRaf = 0;

  lbStage.addEventListener('wheel', (event) => {
    if (!lb.open) return;
    event.preventDefault();
    const rect = lbStage.getBoundingClientRect();
    wheelPoint = { x: event.clientX - rect.left, y: event.clientY - rect.top };
    const delta = event.deltaMode === 1 ? event.deltaY * 16 : event.deltaY;
    // Ctrl/⌘ + 滚轮（触摸板捏合）放大步长更大
    const speed = event.ctrlKey ? 0.006 : 0.0018;
    wheelFactor *= clamp(Math.exp(-delta * speed), 0.35, 2.8);
    if (!wheelRaf) {
      wheelRaf = requestAnimationFrame(() => {
        wheelRaf = 0;
        const factor = wheelFactor;
        wheelFactor = 1;
        if (wheelPoint) zoomAt(wheelPoint.x, wheelPoint.y, factor);
      });
    }
  }, { passive: false });

  lbStage.addEventListener('pointerdown', (event) => {
    if (!lb.open || event.button !== 0) return;
    lb.dragging = true;
    lb.moved = false;
    lb.downTarget = event.target;
    lb.startX = event.clientX;
    lb.startY = event.clientY;
    lb.originX = lb.tx;
    lb.originY = lb.ty;
    lbStage.classList.add('dragging');
    try {
      lbStage.setPointerCapture(event.pointerId);
    } catch {
      /* ignore */
    }
  });

  lbStage.addEventListener('pointermove', (event) => {
    if (!lb.dragging) return;
    const dx = event.clientX - lb.startX;
    const dy = event.clientY - lb.startY;
    if (Math.abs(dx) + Math.abs(dy) > 3) lb.moved = true;
    lb.tx = lb.originX + dx;
    lb.ty = lb.originY + dy;
    setTransform();
  });

  function endDrag(event) {
    if (!lb.dragging) return;
    lb.dragging = false;
    lb.lastDragEnd = performance.now();
    lbStage.classList.remove('dragging');
    try {
      lbStage.releasePointerCapture(event.pointerId);
    } catch {
      /* ignore */
    }
    const clickedBackdrop =
      !lb.moved && (lb.downTarget === lbStage || lb.downTarget === lightbox);
    if (clickedBackdrop) closeLightbox();
  }

  lbStage.addEventListener('pointerup', endDrag);
  lbStage.addEventListener('pointercancel', (event) => {
    lb.dragging = false;
    lbStage.classList.remove('dragging');
    try {
      lbStage.releasePointerCapture(event.pointerId);
    } catch {
      /* ignore */
    }
  });

  lbStage.addEventListener('dblclick', (event) => {
    if (!lb.open) return;
    // 刚结束拖动时不要误触双击缩放
    if (performance.now() - lb.lastDragEnd < 320) return;
    if (!event.target.closest('.lb-content')) return;
    const rect = lbStage.getBoundingClientRect();
    const cx = event.clientX - rect.left;
    const cy = event.clientY - rect.top;
    if (lb.scale <= lb.fit * 1.02) {
      zoomAt(cx, cy, Math.min(lb.fit * 2.4, 4) / lb.scale);
    } else {
      fitToWindow();
    }
  });

  // ---------------------------------------------------------- outline
  /** 从正文提取标题，生成右侧大纲。 */
  function buildOutline() {
    state.toc = [];
    state.tocEls = [];
    state.tocTops = null;
    state.tocActive = null;
    if (!outlineList) return;

    if (!state.doc || state.sourceMode) {
      outlineCount.textContent = '';
      state.tocSignature = '';
      state.tocItems = null;
      invalidateOutlineMetrics();
      outlineList.innerHTML = `<div class="outline-empty">${
        state.sourceMode ? '源码模式下不显示大纲' : '打开文档后在这里显示大纲'
      }</div>`;
      return;
    }

    const headings = $$('h1, h2, h3, h4, h5, h6', content);
    headings.forEach((heading, index) => {
      if (!heading.id) heading.id = `section-${index + 1}`;
      state.toc.push({
        id: heading.id,
        text: heading.textContent.trim(),
        level: Number(heading.tagName.slice(1)),
      });
      state.tocEls.push(heading);
    });

    outlineCount.textContent = state.toc.length ? String(state.toc.length) : '';
    if (!state.toc.length) {
      state.tocSignature = '';
      state.tocItems = null;
      invalidateOutlineMetrics();
      outlineList.innerHTML = `<div class="outline-empty">文档中还没有标题<br />用 <code>#</code> 添加标题后会自动出现在这里</div>`;
      return;
    }

    paintOutlineList();
    // 不要在这里同步测距：刚换完 DOM，读 rect 会强制整篇布局（大文档能卡住几百毫秒）。
    // 放到下一帧，浏览器本来就要布局，此时再量不吃亏。
    scheduleOutlineSync();
  }

  /** 按 state.toc 渲染大纲条目（标题没变就跳过，编辑态每 420ms 会重跑一次）。 */
  function paintOutlineList() {
    if (!outlineList || !state.toc.length) return;
    // 标题层级可能从 h2 开始，按实际出现的最小层级做一次缩进归一化
    const minLevel = state.toc.reduce((min, item) => Math.min(min, item.level), 6);
    const signature = state.toc.map((item) => `${item.level}:${item.id}:${item.text}`).join('\n');
    if (signature === state.tocSignature) return;
    state.tocSignature = signature;
    outlineList.innerHTML = state.toc
      .map((item) => {
        const level = clamp(item.level - minLevel + 1, 1, 6);
        return `<button class="outline-item" data-level="${level}" data-id="${esc(
          item.id
        )}" title="${esc(item.text)}">${esc(item.text || '（无标题）')}</button>`;
      })
      .join('');
    state.tocActive = null;
    state.tocItems = null;
    invalidateOutlineMetrics();
  }

  /** 布局变化（换文档 / 缩放 / 图片撑开高度）后，偏移量需要重算。 */
  function invalidateOutlineTops() {
    state.tocTops = null;
  }

  let outlineResyncTimer = 0;
  function scheduleOutlineResync() {
    clearTimeout(outlineResyncTimer);
    outlineResyncTimer = setTimeout(() => {
      invalidateOutlineTops();
      // 图表 / 图片改完布局，历史条目里记的「标题 + 偏移」也跟着更正
      navRefreshHead();
      scheduleOutlineSync();
    }, 250);
  }

  /** 布局变化后重算当前历史条目的位置描述（静止时不会再有 scroll 事件来更新它）。 */
  function navRefreshHead() {
    const entry = navCurrent();
    if (!entry || !state.currentPath) return;
    if (entry.anchor || settle) return;
    if (tabPathKey(entry.path) !== tabPathKey(state.currentPath)) return;
    entry.head = snapshotHead();
  }

  /**
   * 标题相对「内容顶」的偏移。一次算好缓存起来，滚动时只做二分查找。
   * 旧实现每帧对所有标题 getBoundingClientRect()，142k 节点的文档实测 p50 616ms/帧。
   */
  function outlineTops() {
    if (state.tocTops) return state.tocTops;
    const base = scroll.getBoundingClientRect().top - scroll.scrollTop;
    const tops = new Array(state.tocEls.length);
    for (let i = 0; i < state.tocEls.length; i += 1) {
      tops[i] = state.tocEls[i].getBoundingClientRect().top - base;
    }
    state.tocTops = tops;
    return tops;
  }

  let outlineSyncRaf = 0;
  function scheduleOutlineSync() {
    if (outlineSyncRaf) return;
    outlineSyncRaf = requestAnimationFrame(() => {
      outlineSyncRaf = 0;
      updateActiveHeading();
    });
  }

  function applyOutline(visible, persist) {
    state.outline = !!visible;
    app.classList.toggle('outline-hidden', !state.outline);
    const button = $('#btnToc');
    if (button) {
      button.classList.toggle('active', state.outline);
      button.setAttribute('aria-pressed', String(state.outline));
    }
    if (persist) store.set('mv.outline', state.outline);
    if (state.outline) {
      invalidateOutlineTops();
      invalidateOutlineMetrics();
      scheduleOutlineSync();
      updateReadingProgress();
    }
  }

  function toggleOutline() {
    applyOutline(!state.outline, true);
  }

  function updateActiveHeading() {
    if (!state.outline) return;
    if (!state.tocEls.length) {
      updateReadingProgress();
      return;
    }

    const tops = outlineTops();
    const count = tops.length;
    const line = scroll.scrollTop + 84;

    // 偏移量单调递增 → 二分找最后一个「已越过判定线」的标题
    let lo = 0;
    let hi = count - 1;
    let index = 0;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (tops[mid] <= line) {
        index = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    // 已经滚到最底部时，高亮最后一个标题
    if (scroll.scrollTop + scroll.clientHeight >= scroll.scrollHeight - 4) {
      index = count - 1;
    }

    const id = state.toc[index] ? state.toc[index].id : null;
    if (id && id !== state.tocActive) {
      // 只改动「上一个」和「当前」两个条目：旧实现每次高亮切换都遍历上千个按钮
      // 逐个 toggle class，滚动时等于每几帧就来一次全量大范围样式重算。
      const items = outlineItems();
      const prev = state.tocActive ? items.get(state.tocActive) : null;
      if (prev) prev.classList.remove('active');
      const next = items.get(id);
      if (next) {
        next.classList.add('active');
        keepItemVisible(index);
      }
      state.tocActive = id;
    }
    updateReadingProgress();
  }

  /** id → 大纲按钮 的索引，随列表重建一起更新。 */
  function outlineItems() {
    if (state.tocItems) return state.tocItems;
    const map = new Map();
    if (outlineList) {
      for (const el of outlineList.children) {
        if (el.dataset && el.dataset.id) map.set(el.dataset.id, el);
      }
    }
    state.tocItems = map;
    return map;
  }

  /**
   * 大纲面板里每个条目的 top / height，量一次缓存起来。
   *
   * 这里绝对不能读 DOM：高亮切换会先改 class，紧接着读 offsetTop 就会逼浏览器
   * 立刻同步布局。14 万节点的文档一次布局 150ms+，滚动时每切一次标题就卡一下
   * （实测单次 160ms）。改成纯算术后滚动回归到单帧耗时。
   */
  let outlineMetrics = null;
  function getOutlineMetrics() {
    if (outlineMetrics) return outlineMetrics;
    const list = outlineList;
    if (!list) return null;
    const tops = [];
    const heights = [];
    for (const el of list.children) {
      tops.push(el.offsetTop);
      heights.push(el.offsetHeight);
    }
    outlineMetrics = { tops, heights, height: list.clientHeight };
    return outlineMetrics;
  }

  function invalidateOutlineMetrics() {
    outlineMetrics = null;
  }

  /** 让第 index 个条目在面板内可见，不滚动正文、也不读布局。 */
  function keepItemVisible(index) {
    const list = outlineList;
    const metrics = getOutlineMetrics();
    if (!list || !metrics) return;
    const itemTop = metrics.tops[index];
    const itemHeight = metrics.heights[index];
    if (itemTop === undefined || !metrics.height) return;
    const viewTop = list.scrollTop;
    const viewBottom = viewTop + metrics.height;
    if (itemTop < viewTop + 4) list.scrollTop = Math.max(0, itemTop - 8);
    else if (itemTop + itemHeight > viewBottom - 4) {
      list.scrollTop = itemTop + itemHeight - metrics.height + 8;
    }
  }

  let lastProgressPercent = -1;
  function updateReadingProgress() {
    if (!outlinePercent || !outlineProgressBar) return;
    const max = scroll.scrollHeight - scroll.clientHeight;
    const ratio = max > 0 ? clamp(scroll.scrollTop / max, 0, 1) : 0;
    const percent = Math.round(ratio * 100);
    // 只有百分比真的变了才写 DOM / 样式，滚动时能省掉大量无意义的样式重算
    if (percent === lastProgressPercent) return;
    lastProgressPercent = percent;
    outlinePercent.textContent = `${percent}%`;
    outlineProgressBar.style.width = `${percent}%`;
  }

  // ---------------------------------------------------------- source mode
  function toggleSource() {
    if (!state.doc) return;
    void setMode(state.mode === 'source' ? 'preview' : 'source');
  }

  // ---------------------------------------------------------- sidebar
  function applySidebarWidth(width) {
    const value = clamp(Number(width) || 292, 220, 560);
    document.documentElement.style.setProperty('--sidebar-w', `${value}px`);
  }

  function setupResizer() {
    let dragging = false;
    let startX = 0;
    let startWidth = 0;
    resizer.addEventListener('pointerdown', (event) => {
      dragging = true;
      startX = event.clientX;
      startWidth = sidebar.getBoundingClientRect().width;
      resizer.classList.add('dragging');
      document.body.style.cursor = 'col-resize';
      resizer.setPointerCapture(event.pointerId);
    });
    resizer.addEventListener('pointermove', (event) => {
      if (!dragging) return;
      const width = clamp(startWidth + (event.clientX - startX), 220, 560);
      applySidebarWidth(width);
    });
    const stop = (event) => {
      if (!dragging) return;
      dragging = false;
      resizer.classList.remove('dragging');
      document.body.style.cursor = '';
      try {
        resizer.releasePointerCapture(event.pointerId);
      } catch {
        /* ignore */
      }
      const width = Math.round(sidebar.getBoundingClientRect().width);
      store.set('mv.sidebarWidth', width);
      applySidebarWidth(width);
    };
    resizer.addEventListener('pointerup', stop);
    resizer.addEventListener('pointercancel', stop);
    resizer.addEventListener('dblclick', () => {
      applySidebarWidth(292);
      store.set('mv.sidebarWidth', 292);
    });
  }

  function toggleSidebar() {
    const collapsed = app.classList.toggle('sidebar-collapsed');
    store.set('mv.collapsed', collapsed);
    if (!collapsed) {
      updateActiveHeading();
      updateReadingProgress();
    }
  }

  // ---------------------------------------------------------- event wiring
  function setupEvents() {
    // 顶部工具栏
    $('#btnOpenFile').addEventListener('click', openFileDialog);
    $('#btnOpenFolder').addEventListener('click', openFolderDialog);
    $('#btnToggleSidebar').addEventListener('click', toggleSidebar);
    $('#btnTheme').addEventListener('click', toggleTheme);
    $('#btnReload').addEventListener('click', () => {
      if (state.mode === 'edit') {
        // 编辑中「重新载入」= 保存（而不是丢掉未保存内容）
        void saveNow();
        return;
      }
      if (state.currentPath) {
        openDoc(state.currentPath, { keepScroll: true });
      } else if (state.root) {
        refreshWorkspace();
      }
    });
    modeSwitch.addEventListener('click', (event) => {
      const btn = event.target.closest('.mode-btn');
      if (!btn) return;
      if (!state.doc) {
        toast('先打开一个 Markdown 文件');
        return;
      }
      void setMode(btn.dataset.mode);
    });
    editbar.addEventListener('click', (event) => {
      const btn = event.target.closest('[data-cmd]');
      if (!btn) return;
      event.preventDefault();
      runEditCommand(btn.dataset.cmd);
    });
    // 防止点工具栏按钮时编辑器失焦、选区丢失
    editbar.addEventListener('mousedown', (event) => {
      if (event.target.closest('[data-cmd]')) event.preventDefault();
    });

    // 表格浮动工具条：mousedown 必须阻止默认行为，否则点按钮会先丢失单元格选区
    tableTools.addEventListener('mousedown', (event) => event.preventDefault());
    tableTools.addEventListener('click', (event) => {
      const btn = event.target.closest('[data-tcmd]');
      if (!btn || !window.MVEditor) return;
      event.preventDefault();
      const ok = window.MVEditor.tableCommand(content, btn.dataset.tcmd);
      if (ok) markEdited();
      updateTableTools();
    });
    // 选区变化（点进 / 点出表格、方向键移动）时重新定位
    let tableTick = false;
    document.addEventListener('selectionchange', () => {
      if (tableTick) return;
      tableTick = true;
      requestAnimationFrame(() => {
        tableTick = false;
        updateTableTools();
      });
    });
    $('#btnFind').addEventListener('click', () => (findState.open ? findClose() : findOpen()));
    btnBack.addEventListener('click', () => void navGo(-1));
    btnForward.addEventListener('click', () => void navGo(1));
    navSync();
    $('#btnToc').addEventListener('click', toggleOutline);
    $('#btnOutlineClose').addEventListener('click', () => applyOutline(false, true));
    $('#btnRefreshTree').addEventListener('click', refreshWorkspace);
    $('#btnReveal') && $('#btnReveal').addEventListener('click', () => {
      if (state.currentPath) call('reveal', { path: state.currentPath }).catch(() => {});
    });

    // 历史目录：点目录区弹出下拉，选目录即切换（刷新按钮独立，不触发下拉）
    rootPicker.addEventListener('click', () => {
      if (rootMenu.hidden) showRootMenu();
      else hideRootMenu();
    });
    rootMenu.addEventListener('click', (event) => {
      const item = event.target.closest('.ctx-item');
      if (!item) return;
      hideRootMenu();
      if (item.dataset.act === 'pick-folder') {
        void openFolderDialog();
        return;
      }
      const dir = item.dataset.dir;
      if (dir && dir !== state.root) void openRecent(dir);
    });

    // 标签页：点击切换 / × 关闭 / 中键关闭 / 右键菜单 / 滚轮横向滚动
    tabStrip.addEventListener('click', (event) => {
      const tabEl = event.target.closest('.tab');
      if (!tabEl || !tabEl.dataset.path) return;
      if (event.target.closest('[data-tclose]')) {
        void closeTab(tabEl.dataset.path);
        return;
      }
      void activateTab(tabEl.dataset.path);
    });
    tabStrip.addEventListener('auxclick', (event) => {
      if (event.button !== 1) return;
      const tabEl = event.target.closest('.tab');
      if (!tabEl || !tabEl.dataset.path) return;
      event.preventDefault();
      void closeTab(tabEl.dataset.path);
    });
    tabStrip.addEventListener('contextmenu', (event) => {
      const tabEl = event.target.closest('.tab');
      if (!tabEl || !tabEl.dataset.path) return;
      event.preventDefault();
      showTabMenu(tabEl.dataset.path, event.clientX, event.clientY);
    });
    tabStrip.addEventListener(
      'wheel',
      (event) => {
        if (!event.deltaY || tabStrip.scrollWidth <= tabStrip.clientWidth) return;
        event.preventDefault();
        tabStrip.scrollLeft += event.deltaY;
      },
      { passive: false }
    );

    // 标签页右键菜单
    tabMenu.addEventListener('click', (event) => {
      const item = event.target.closest('.ctx-item');
      if (!item || item.classList.contains('disabled')) return;
      const path = tabMenu.dataset.path;
      hideTabMenu();
      if (!path) return;
      const act = item.dataset.tact;
      if (act === 'pin') setTabPinned(path, true);
      else if (act === 'unpin') setTabPinned(path, false);
      else if (act === 'close-others') void closeOtherTabs(path);
      else if (act === 'copy-path') {
        copyText(path).then((ok) =>
          toast(ok ? '路径已复制' : '复制失败', ok ? 'info' : 'error')
        );
      }
    });
    // 点别处 / 滚动 / 失焦都收起菜单（用 click 而不是 mousedown，否则菜单项的 click 不会触发）
    document.addEventListener('click', (event) => {
      if (!tabMenu.hidden && !event.target.closest('#tabMenu')) hideTabMenu();
      if (
        !rootMenu.hidden &&
        !event.target.closest('#rootMenu') &&
        !event.target.closest('#rootInfo')
      ) {
        hideRootMenu();
      }
    });
    document.addEventListener('scroll', () => {
      hideTabMenu();
      hideRootMenu();
    }, true);
    window.addEventListener('blur', () => {
      hideTabMenu();
      hideRootMenu();
    });

    // 文件树
    fileTree.addEventListener('click', (event) => {
      const action = event.target.closest('[data-act]');
      if (action) {
        const act = action.dataset.act;
        if (act === 'open-folder') openFolderDialog();
        if (act === 'open-file') openFileDialog();
        return;
      }
      const file = event.target.closest('.tree-file');
      if (file && file.dataset.path) {
        openDoc(file.dataset.path);
        return;
      }
      const folder = event.target.closest('.tree-folder');
      if (folder) {
        const group = folder.closest('.tree-group');
        if (!group) return;
        group.classList.toggle('open');
        if (group.classList.contains('open')) {
          materializeGroup(group);
          state.expanded.add(group.dataset.path);
        } else {
          state.expanded.delete(group.dataset.path);
        }
        persistExpanded();
      }
    });

    // 欢迎页 & 正文内的点击
    content.addEventListener('click', (event) => {
      // 编辑态：只响应图表工具条，链接需要 Ctrl+点击才跳转（避免误触）
      if (state.mode === 'edit') {
        const tool = event.target.closest('[data-diag]');
        const card = event.target.closest('.diagram');
        if (tool && card) {
          event.preventDefault();
          const kind = tool.dataset.diag;
          if (kind === 'edit') editDiagramSource(card);
          else if (kind === 'remove') void removeDiagram(card);
          else if (kind === 'zoom' && card.dataset.ready === '1') openDiagramLightbox(card);
          else if (kind === 'copy') {
            copyText(card.dataset.source || '').then((ok) =>
              toast(ok ? 'Mermaid 源码已复制' : '复制失败', ok ? 'info' : 'error')
            );
          }
          return;
        }
        if (event.ctrlKey || event.metaKey) handleLinkClick(event);
        return;
      }

      const action = event.target.closest('[data-act]');
      if (action) {
        if (action.dataset.act === 'open-file') openFileDialog();
        if (action.dataset.act === 'open-folder') openFolderDialog();
        return;
      }
      const recent = event.target.closest('[data-recent]');
      if (recent) {
        openRecent(recent.dataset.recent);
        return;
      }
      if (handleLinkClick(event)) return;

      const diagram = event.target.closest('.diagram');
      if (diagram) {
        const tool = event.target.closest('[data-diag]');
        if (tool) {
          if (tool.dataset.diag === 'copy') {
            copyText(diagram.dataset.source || '').then((ok) =>
              toast(ok ? 'Mermaid 源码已复制' : '复制失败', ok ? 'info' : 'error')
            );
          } else if (tool.dataset.diag === 'zoom') {
            if (diagram.dataset.ready === '1') openDiagramLightbox(diagram);
            else {
              renderDiagramNow(diagram);
              toast('正在渲染图表…', 'info');
            }
          }
          return;
        }
        if (diagram.dataset.ready === '1') {
          openDiagramLightbox(diagram);
        } else {
          // 懒渲染：这张还没画（离屏），点它就插队先渲染
          renderDiagramNow(diagram);
          toast('正在渲染图表…', 'info');
        }
        return;
      }
    });

    // 中键点链接：WebView2 默认会「在新窗口打开」= 又一次整页导航，必须一起拦掉
    content.addEventListener('auxclick', (event) => {
      if (event.button !== 1 || !event.target.closest('a')) return;
      handleLinkClick(event);
    });

    // 编辑态：双击图表卡片也能直接改源码（预览态的双击是放大，两不冲突）
    content.addEventListener('dblclick', (event) => {
      if (state.mode !== 'edit') return;
      if (event.target.closest('.diagram-source')) return;
      const card = event.target.closest('.diagram');
      if (!card) return;
      event.preventDefault();
      editDiagramSource(card);
    });

    // 编辑态：输入 → 标记脏 + 自动保存；粘贴一律取纯文本，避免带进奇怪的样式
    content.addEventListener('input', () => {
      if (state.mode !== 'edit') return;
      markEdited();
      updateTableTools();
    });
    content.addEventListener('paste', (event) => {
      if (state.mode !== 'edit') return;
      event.preventDefault();
      const text = (event.clipboardData || window.clipboardData).getData('text/plain');
      if (text) document.execCommand('insertText', false, text);
    });
    content.addEventListener('keydown', (event) => {
      if (state.mode !== 'edit') return;
      if (event.key === 'Tab') {
        event.preventDefault();
        if (window.MVEditor) window.MVEditor.handleTab(content, event);
        updateTableTools();
      }
    });
    // 点击任务列表复选框后也要触发保存（change 不是 input）
    content.addEventListener('change', (event) => {
      if (state.mode !== 'edit') return;
      if (event.target.closest('input[type="checkbox"]')) markEdited();
    });

    // 筛选
    filterInput.addEventListener('input', () => {
      state.filter = filterInput.value.trim();
      clearFilterBtn.hidden = !state.filter;
      renderTree();
    });
    clearFilterBtn.addEventListener('click', () => {
      filterInput.value = '';
      state.filter = '';
      clearFilterBtn.hidden = true;
      renderTree();
      filterInput.focus();
    });
    filterInput.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') {
        filterInput.value = '';
        state.filter = '';
        clearFilterBtn.hidden = true;
        renderTree();
        filterInput.blur();
      }
    });

    // 大纲点选
    outlineList.addEventListener('click', (event) => {
      const item = event.target.closest('.outline-item');
      if (!item || !item.dataset.id) return;
      const items = outlineItems();
      const prev = state.tocActive ? items.get(state.tocActive) : null;
      if (prev && prev !== item) prev.classList.remove('active');
      item.classList.add('active');
      state.tocActive = item.dataset.id;
      const index = state.toc.findIndex((entry) => entry.id === item.dataset.id);
      if (index >= 0) keepItemVisible(index);
      scrollToAnchor(item.dataset.id);
      navPush({ path: state.currentPath, anchor: item.dataset.id });
      // 窄窗口下大纲是浮层，点击后自动收起，避免挡住正文
      if (window.matchMedia('(max-width: 1180px)').matches) applyOutline(false, false);
    });

    // 文档内查找
    findInput.addEventListener('input', runFindDebounced);
    findInput.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        event.preventDefault();
        findStep(event.shiftKey ? -1 : 1);
      } else if (event.key === 'Escape') {
        event.preventDefault();
        findClose();
      }
    });
    $('#findPrev').addEventListener('click', () => findStep(-1));
    $('#findNext').addEventListener('click', () => findStep(1));
    $('#findClose').addEventListener('click', () => findClose());

    // 外部修改提示
    bannerReload.addEventListener('click', () => {
      const path = state.doc && state.doc.path;
      hideBanner();
      if (path) openDoc(path, { keepScroll: true });
    });
    bannerClose.addEventListener('click', () => hideBanner(true));

    // 通用对话框（链接 / 图片 / Mermaid 源码 / 还原确认）
    $('#dlgOk').addEventListener('click', submitDialog);
    $('#dlgCancel').addEventListener('click', cancelDialog);
    $('#dlgClose').addEventListener('click', cancelDialog);
    $('#dlgMask').addEventListener('click', cancelDialog);
    dlg.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        cancelDialog();
        return;
      }
      if (event.key === 'Enter') {
        const target = event.target;
        const multiline = target && target.tagName === 'TEXTAREA';
        if (!multiline || event.ctrlKey || event.metaKey) {
          event.preventDefault();
          submitDialog();
        }
      }
    });

    // 窄窗口下大纲是浮层：点击面板外收起
    document.addEventListener('pointerdown', (event) => {
      if (!state.outline) return;
      if (!window.matchMedia('(max-width: 1180px)').matches) return;
      if (event.target.closest('#outline') || event.target.closest('#btnToc')) return;
      applyOutline(false, false);
    });

    // 滚动同步
    let ticking = false;
    scroll.addEventListener('scroll', () => {
      if (ticking) return;
      ticking = true;
      requestAnimationFrame(() => {
        ticking = false;
        navNoteScroll();
        // 跳转动画进行中不切换高亮，避免大纲条目在滚动途中来回闪
        if (scrollAnim.running) {
          updateReadingProgress();
          return;
        }
        if (!state.sourceMode) updateActiveHeading();
        else updateReadingProgress();
        updateTableTools({ scrollOnly: true });
      });
    });

    // 用户主动滚动时立刻接管，取消正在进行的跳转动画
    const stopAnim = () => cancelScrollAnim();
    scroll.addEventListener('wheel', stopAnim, { passive: true });
    scroll.addEventListener('pointerdown', stopAnim);
    scroll.addEventListener('touchstart', stopAnim, { passive: true });

    // 窗口尺寸变化时重算大纲（浮层/停靠切换后进度条宽度会变）
    let resizeTimer = 0;
    window.addEventListener('resize', () => {
      clearTimeout(resizeTimer);
      resizeTimer = setTimeout(() => {
        invalidateOutlineTops();
        invalidateOutlineMetrics();
        // 宽度变了：分块布局的占位高度全靠它，作废重来（宁可这一下慢，也别错位）
        discardBlockHeights();
        updateActiveHeading();
        updateReadingProgress();
        updateTableTools();
        // 放大视图是按舞台尺寸核算居中的，窗口变了要重算
        if (lb.open) applyTransform();
      }, 160);
    });

    // 快捷键
    window.addEventListener('keydown', (event) => {
      if (lb.open) {
        if (event.key === 'Escape') {
          event.preventDefault();
          closeLightbox();
        } else if (event.key === '0') {
          event.preventDefault();
          fitToWindow();
        } else if (event.key === '1') {
          event.preventDefault();
          resetZoom();
        } else if (event.key === '+' || event.key === '=') {
          event.preventDefault();
          zoomCenter(1.25);
        } else if (event.key === '-') {
          event.preventDefault();
          zoomCenter(0.8);
        } else if (event.key === '_') {
          event.preventDefault();
          zoomCenter(0.8);
        } else if (event.key.startsWith('Arrow')) {
          event.preventDefault();
          const step = event.shiftKey ? 240 : 64;
          if (event.key === 'ArrowLeft') panBy(step, 0);
          else if (event.key === 'ArrowRight') panBy(-step, 0);
          else if (event.key === 'ArrowUp') panBy(0, step);
          else if (event.key === 'ArrowDown') panBy(0, -step);
        }
        return;
      }

      const mod = event.ctrlKey || event.metaKey;
      const key = event.key.toLowerCase();
      const editing = state.mode === 'edit';

      // 对话框打开时按键交给对话框自己处理
      if (!dlg.hidden) return;

      // 前进 / 后退：Alt+← / Alt+→（浏览器习惯，与标签切换的 Ctrl+Tab 分开）
      if (event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey &&
          (event.key === 'ArrowLeft' || event.key === 'ArrowRight')) {
        event.preventDefault();
        void navGo(event.key === 'ArrowLeft' ? -1 : 1);
        return;
      }

      if (event.key === 'Escape') {
        if (!tabMenu.hidden) hideTabMenu();
        else if (!rootMenu.hidden) hideRootMenu();
        else if (findState.open) findClose();
        return;
      }
      // 标签页：Ctrl+W 关闭、Ctrl+Tab / Ctrl+Shift+Tab 轮换、Ctrl+1..9 直达
      if (mod && key === 'w') {
        event.preventDefault();
        if (state.currentPath) void closeTab(state.currentPath);
        return;
      }
      if (mod && key === 'tab') {
        event.preventDefault();
        cycleTab(event.shiftKey ? -1 : 1);
        return;
      }
      if (mod && !event.shiftKey && key >= '1' && key <= '9') {
        const list = tabOrder();
        const target = list[Number(key) - 1];
        if (target) {
          event.preventDefault();
          void activateTab(target.path);
          return;
        }
      }
      if (mod && key === 's') {
        event.preventDefault();
        if (editing) void saveNow();
        return;
      }
      if (editing && mod && !event.shiftKey && (key === 'b' || key === 'i')) {
        event.preventDefault();
        runEditCommand(key === 'b' ? 'bold' : 'italic');
        return;
      }
      if (event.key === 'F12') {
        event.preventDefault();
        call('devtools').catch(() => {});
        return;
      }
      if (mod && !event.shiftKey && key === 'o') {
        event.preventDefault();
        openFileDialog();
        return;
      }
      if (mod && event.shiftKey && key === 'o') {
        event.preventDefault();
        openFolderDialog();
        return;
      }
      if (mod && key === 'b' && !editing) {
        event.preventDefault();
        toggleSidebar();
        return;
      }
      if (mod && key === 'k') {
        event.preventDefault();
        if (app.classList.contains('sidebar-collapsed')) toggleSidebar();
        filterInput.focus();
        filterInput.select();
        return;
      }
      if (mod && key === 'r') {
        event.preventDefault();
        if (editing) {
          void saveNow();
          return;
        }
        if (state.currentPath) openDoc(state.currentPath, { keepScroll: true });
        else if (state.root) refreshWorkspace();
        return;
      }
      if (mod && event.shiftKey && key === 'e') {
        event.preventDefault();
        toggleSource();
        return;
      }
      if (mod && key === 'e') {
        event.preventDefault();
        void setMode(editing ? 'preview' : 'edit');
        return;
      }
      if (mod && key === 'f') {
        event.preventDefault();
        findOpen();
        return;
      }
      if (event.key === 'F3') {
        event.preventDefault();
        if (!findState.open) findOpen();
        findStep(event.shiftKey ? -1 : 1);
        return;
      }
      if (mod && key === 'p') {
        event.preventDefault();
        void printDoc();
        return;
      }
      if (mod && event.shiftKey && key === 'l') {
        event.preventDefault();
        toggleTheme();
      }
    });

    // 侧栏宽度
    setupResizer();

    // 窗口拖入文件
    window.__onDrop = (paths) => {
      if (!Array.isArray(paths) || !paths.length) return;
      const target = paths[0];
      openRecent(target);
      if (paths.length > 1) toast(`已打开第一个路径（共 ${paths.length} 个）`);
    };
  }

  // ---------------------------------------------------------- boot
  function boot() {
    postLog(`[boot] ready=${document.readyState} ua=${navigator.userAgent}`);
    state.theme = store.get('mv.theme', 'light') === 'dark' ? 'dark' : 'light';
    applyTheme(false);
    applySidebarWidth(store.get('mv.sidebarWidth', 292));
    applyOutline(store.get('mv.outline', window.innerWidth > 1180), false);
    if (store.get('mv.collapsed', false)) app.classList.add('sidebar-collapsed');
    state.recent = Array.isArray(store.get('mv.recent', [])) ? store.get('mv.recent', []) : [];
    const expanded = store.get('mv.expanded', []);
    if (Array.isArray(expanded)) state.expanded = new Set(expanded);
    const roots = store.get('mv.roots', []);
    if (Array.isArray(roots)) {
      state.roots = roots.filter((path) => typeof path === 'string' && path).slice(0, MAX_ROOTS);
    }
    // 标签页只恢复「有哪些 + 固定状态」，文档内容等切过去时再读盘。
    // 顺手按路径去重（分隔符写法不同也算同一个文件），重复项里任一被固定就保留固定。
    const savedTabs = store.get('mv.tabs', []);
    if (Array.isArray(savedTabs)) {
      const byKey = new Map();
      for (const tab of savedTabs) {
        if (!tab || typeof tab.path !== 'string' || !tab.path) continue;
        const entry = {
          path: tab.path,
          name: tab.name || baseName(tab.path),
          pinned: !!tab.pinned,
          scroll: 0,
        };
        const key = tabPathKey(entry.path);
        const existing = byKey.get(key);
        if (existing) {
          if (entry.pinned) existing.pinned = true;
          continue;
        }
        byKey.set(key, entry);
      }
      state.tabs = Array.from(byKey.values());
    }
    renderTabs();

    if (window.MVEditor) {
      window.MVEditor.init({
        toast,
        onDiagramInserted: (card) => {
          // 用户主动插入的图表就在光标处，直接渲染，不走懒渲染
          state.diagramTotal += 1;
          queueDiagram(card);
          markEdited();
        },
      });
    } else {
      postLog('[boot] editor.js 未加载，编辑功能不可用');
    }

    setupEvents();
    renderWelcome();
    renderTree();
    startDocWatcher();
    // mermaid 不再随启动加载：遇到 ```mermaid 块时由 ensureMermaid() 按需拉取。
    // 字体就绪后标题高度可能变化，让大纲偏移缓存失效一次。
    if (document.fonts && document.fonts.ready) {
      document.fonts.ready
        .then(() => {
          invalidateOutlineTops();
          invalidateOutlineMetrics();
        })
        .catch(() => {});
    }

    // 命令行传入的路径（markdown-view.exe <文件或文件夹>）优先打开。
    const startupPath =
      typeof window.__STARTUP_PATH === 'string' ? window.__STARTUP_PATH : null;
    if (startupPath) {
      postLog(`[boot] startup path: ${startupPath}`);
      setBusy(true, '正在打开…');
      call('openPath', { path: startupPath }, { timeout: 0 })
        .then((res) => {
          if (res) applyWorkspace(res);
        })
        .catch((err) => {
          postLog(`[boot] 打开启动路径失败：${describeError(err)}`);
          toast(err.message, 'error');
        })
        .finally(() => setBusy(false));
      return;
    }

    const lastRoot = store.get('mv.lastRoot', null);
    // 上次停在哪一页就从哪一页恢复（mv.activeTab 与 mv.lastPath 保持一致，前者为准）
    const lastPath = store.get('mv.activeTab', null) || store.get('mv.lastPath', null);
    if (!lastRoot && !lastPath) return;

    setBusy(true, '正在恢复上次打开的内容…');
    call('restore', { root: lastRoot, path: lastPath }, { timeout: 0 })
      .then((res) => {
        if (res) applyWorkspace(res);
      })
      .catch((err) => {
        postLog(`[boot] 恢复上次内容失败：${describeError(err)}`);
        console.warn('[restore]', err);
      })
      .finally(() => setBusy(false));
  }

  window.addEventListener('error', (event) => {
    postLog(
      `[error] ${event.message} @ ${event.filename || ''}:${event.lineno || 0}:${event.colno || 0}`
    );
  });
  window.addEventListener('unhandledrejection', (event) => {
    postLog(`[unhandledrejection] ${describeError(event.reason)}`);
  });

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot, { once: true });
  } else {
    boot();
  }
})();
