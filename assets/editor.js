/* ============================================================
   Markdown 编辑器内核
   ------------------------------------------------------------
   两件事：
   1) 序列化：把「渲染后的 DOM」反向还原成 GFM 文本（保存用）；
   2) 富文本编辑：编辑态 DOM 准备 + 格式化命令（工具栏用）。

   之所以不用「输入 Markdown 源码再生预览」的方案，是因为这里要的是
   所见即所得：用户在预览样式下直接改字，保存时再落回 Markdown。
   因此渲染时被改写过的东西都要还原：
     - 图片 / 链接：/files?p=... 与 mdview://open?p=... → 相对路径
     - Mermaid：<div class="diagram" data-source> → ```mermaid 围栏
     - 代码块：hljs 高亮 span → 纯文本
   ============================================================ */
(() => {
  'use strict';

  const BLOCK_TAGS = new Set([
    'address', 'article', 'aside', 'blockquote', 'details', 'div', 'dl', 'dd', 'dt',
    'fieldset', 'figcaption', 'figure', 'footer', 'form', 'h1', 'h2', 'h3', 'h4',
    'h5', 'h6', 'header', 'hr', 'li', 'main', 'nav', 'ol', 'p', 'pre', 'section',
    'summary', 'table', 'tbody', 'td', 'tfoot', 'th', 'thead', 'tr', 'ul',
  ]);
  const SKIP_TAGS = new Set(['script', 'style', 'noscript', 'template', 'link', 'meta']);
  const SKIP_CLASSES = [
    'code-copy', 'code-lang', 'diagram-tools', 'diagram-tag', 'diagram-loading', 'img-broken',
  ];
  /** 这些块里的内容原样保留为 HTML（Markdown 无法表达，或保留原来的写法更安全）。 */
  const RAW_BLOCK_TAGS = new Set(['details', 'figure', 'video', 'audio', 'iframe', 'picture']);

  let hooks = {
    dialog: null,
    toast: () => {},
    onDiagramInserted: null,
  };

  // ---------------------------------------------------------- 工具

  const isEl = (node) => node && node.nodeType === 1;
  const tagOf = (node) => (isEl(node) ? node.tagName.toLowerCase() : '');
  const classList = (el) => Array.from(el.classList || []);

  function decodePct(value) {
    try {
      return decodeURIComponent(value);
    } catch {
      return value;
    }
  }

  function toPosix(path) {
    return String(path || '').replace(/\\/g, '/');
  }

  /** 文件系统绝对路径 → 相对当前文档目录的 Markdown 路径。 */
  function relUrl(absPath, dir) {
    const target = toPosix(absPath);
    const base = toPosix(dir || '');
    const a = target.split('/').filter(Boolean);
    const b = base.split('/').filter(Boolean);
    if (!b.length) return encodeUrlPath(target);
    if (a[0] && b[0] && a[0].toLowerCase() !== b[0].toLowerCase()) {
      return encodeUrlPath(target); // 不同盘符 / 根，只能写绝对路径
    }
    let i = 0;
    while (i < a.length && i < b.length && a[i].toLowerCase() === b[i].toLowerCase()) i += 1;
    const parts = [];
    for (let k = i; k < b.length; k += 1) parts.push('..');
    for (let k = i; k < a.length; k += 1) parts.push(a[k]);
    return encodeUrlPath(parts.join('/') || a[a.length - 1] || '');
  }

  function encodeUrlPath(path) {
    return String(path).replace(/ /g, '%20').replace(/\(/g, '%28').replace(/\)/g, '%29');
  }

  /** 把用户输入的图片路径（相对 / 绝对）解析成 <img src> 需要的 /files 地址。 */
  function imageSrcFor(input, dir) {
    const raw = String(input || '').trim();
    if (!raw) return '';
    if (/^(https?:|data:|blob:)/i.test(raw)) return raw;
    if (raw.startsWith('/files?')) return raw;
    let abs = raw;
    if (!/^[a-z]:[\\/]/i.test(raw) && !raw.startsWith('/') && !raw.startsWith('\\\\')) {
      abs = toPosix(dir).replace(/\/$/, '') + '/' + toPosix(raw);
    }
    return '/files?p=' + encodeURIComponent(toPosix(abs));
  }

  function longestRun(text, ch) {
    let max = 0;
    let run = 0;
    for (const c of text) {
      if (c === ch) {
        run += 1;
        if (run > max) max = run;
      } else run = 0;
    }
    return max;
  }

  // ---------------------------------------------------------- 行内文本转义

  /** 文本节点 → Markdown 文本，只在可能被解析成语法的地方加反斜杠。 */
  function escapeText(text) {
    if (!text) return '';
    let out = text.replace(/\\/g, '\\\\');
    out = out.replace(/`/g, '\\`');
    out = out.replace(/\[/g, '\\[').replace(/\]/g, '\\]');
    out = out.replace(/<(?=[a-zA-Z/!?])/g, '\\<');
    out = out.replace(/~~/g, '\\~\\~');

    const emphasis = (marker) => (match, offset, whole) => {
      const prev = whole[offset - 1] || '';
      const next = whole[offset + 1] || '';
      const canOpen = (!prev || /[\s([{“‘"'（【]/.test(prev)) && !!next && !/\s/.test(next);
      const canClose =
        (!next || /[\s)\]}.!?,;:，。！？；：、”’"'）】]/.test(next)) && !!prev && !/\s/.test(prev);
      return canOpen || canClose ? `\\${marker}` : marker;
    };
    out = out.replace(/\*/g, emphasis('*'));
    out = out.replace(/_/g, emphasis('_'));
    return out;
  }

  /** 段落首行不能以块级语法开头，否则重新解析时会变味。 */
  function guardLineStart(markdown) {
    return String(markdown || '').replace(
      /^(\s*)(#{1,6}|>|[-+*]|\d+[.)])(\s+)/,
      (match, space, marker, rest) => `${space}\\${marker}${rest}`
    );
  }

  function inlineCode(text) {
    const flat = String(text || '').replace(/\n/g, ' ');
    const ticks = '`'.repeat(longestRun(flat, '`') + 1);
    const pad = /^[` ]|[` ]$/.test(flat) ? ' ' : '';
    return `${ticks}${pad}${flat}${pad}${ticks}`;
  }

  function fenced(text, lang) {
    const body = String(text == null ? '' : text).replace(/\n+$/, '');
    const fence = '`'.repeat(Math.max(3, longestRun(body, '`') + 1));
    const head = fence + (lang || '');
    return `${head}\n${body}\n${fence}`;
  }

  // ---------------------------------------------------------- 行内序列化

  function inlineChildren(el, ctx) {
    let out = '';
    for (const child of Array.from(el.childNodes)) out += inlineNode(child, ctx);
    return out;
  }

  function linkTarget(href, ctx) {
    const raw = String(href || '');
    if (raw.startsWith('mdview://open')) {
      try {
        const url = new URL(raw);
        const path = url.searchParams.get('p');
        const anchor = url.searchParams.get('h');
        if (path) return relUrl(path, ctx.dir) + (anchor ? `#${anchor}` : '');
      } catch {
        /* ignore */
      }
      return '';
    }
    if (raw.startsWith('/files?')) {
      try {
        const url = new URL(raw, location.href);
        const path = url.searchParams.get('p');
        if (path) return relUrl(path, ctx.dir);
      } catch {
        /* ignore */
      }
    }
    return encodeUrlPath(raw);
  }

  function inlineNode(node, ctx) {
    if (node.nodeType === 3) return escapeText(node.nodeValue);
    if (!isEl(node)) return '';
    const el = node;
    const tag = tagOf(el);

    if (SKIP_TAGS.has(tag)) return '';
    if (SKIP_CLASSES.some((name) => el.classList.contains(name))) return '';

    switch (tag) {
      case 'br':
        return '  \n';
      case 'strong':
      case 'b': {
        const inner = inlineChildren(el, ctx);
        return inner.trim() ? `**${inner}**` : inner;
      }
      case 'em':
      case 'i': {
        const inner = inlineChildren(el, ctx);
        return inner.trim() ? `*${inner}*` : inner;
      }
      case 'del':
      case 's':
      case 'strike': {
        const inner = inlineChildren(el, ctx);
        return inner.trim() ? `~~${inner}~~` : inner;
      }
      case 'code':
        return inlineCode(el.textContent || '');
      case 'a': {
        if (el.classList.contains('footnote-backref') || el.dataset.footnoteBackref != null) {
          return '';
        }
        // comrak 给每个标题加的锚点链接（空文本），不属于正文
        if (el.classList.contains('anchor')) return '';
        const href = el.getAttribute('href') || '';
        const text = inlineChildren(el, ctx);
        if (!href) return text;
        if (/^#fn/.test(href) && el.closest('.footnote-ref')) {
          return `[^${footnoteLabel(href)}]`;
        }
        const target = linkTarget(href, ctx);
        if (!target) return text;
        let title = el.getAttribute('title');
        if (title && (title === href || title === target || title === text)) title = null;
        return `[${text || target}](${target}${title ? ` "${String(title).replace(/"/g, '\\"')}"` : ''})`;
      }
      case 'img': {
        const src = imageTarget(el.getAttribute('src') || '', ctx);
        const alt = String(el.getAttribute('alt') || '').replace(/]/g, '\\]');
        const title = el.getAttribute('title');
        return `![${alt}](${src}${title ? ` "${String(title).replace(/"/g, '\\"')}"` : ''})`;
      }
      case 'sup': {
        if (el.classList.contains('footnote-ref')) {
          const a = el.querySelector('a');
          const href = a ? a.getAttribute('href') || '' : '';
          if (/^#fn/.test(href)) return `[^${footnoteLabel(href)}]`;
        }
        const inner = inlineChildren(el, ctx);
        return inner ? `^${inner}^` : '';
      }
      case 'sub': {
        const inner = inlineChildren(el, ctx);
        return inner ? `~${inner}~` : '';
      }
      case 'mark': {
        const inner = inlineChildren(el, ctx);
        return inner ? `==${inner}==` : '';
      }
      case 'input':
        return '';
      case 'span':
        if (classList(el).some((name) => name.startsWith('hljs-'))) {
          return escapeText(el.textContent || '');
        }
        return inlineChildren(el, ctx);
      case 'kbd':
        return `<kbd>${el.innerHTML}</kbd>`;
      case 'u':
        return `<u>${inlineChildren(el, ctx)}</u>`;
      case 'p':
      case 'div':
      case 'li':
      case 'dd':
      case 'dt':
      case 'figcaption':
      case 'summary': {
        // 单元格 / 列表项里出现的块，压平为行内
        return inlineChildren(el, ctx);
      }
      default:
        if (BLOCK_TAGS.has(tag)) return inlineChildren(el, ctx);
        return rawHtml(el);
    }
  }

  function imageTarget(rawSrc, ctx) {
    const src = String(rawSrc || '');
    if (src.startsWith('/files?')) {
      try {
        const url = new URL(src, location.href);
        const path = url.searchParams.get('p');
        if (path) return relUrl(path, ctx.dir);
      } catch {
        /* ignore */
      }
    }
    return encodeUrlPath(src);
  }

  // ---------------------------------------------------------- 块序列化

  function blocksOf(el, ctx) {
    const out = [];
    for (const child of Array.from(el.childNodes)) {
      const md = blockOf(child, ctx);
      if (md != null && md.trim() !== '') out.push(md);
    }
    return out;
  }

  /**
   * 原样输出 HTML 前先摘掉渲染期的辅助属性：`data-sourcepos` 是 comrak 给编辑器做定位用的，
   * 不属于用户原文，跟着写回文件就把内容弄脏了。
   */
  const RENDER_ONLY_ATTRS = new Set(['data-sourcepos']);

  function rawHtml(el) {
    const clone = el.cloneNode(true);
    if (clone.removeAttribute) clone.removeAttribute('data-sourcepos');
    for (const node of Array.from(clone.querySelectorAll('[data-sourcepos]'))) {
      node.removeAttribute('data-sourcepos');
    }
    return clone.outerHTML;
  }

  function blockOf(node, ctx) {
    if (node.nodeType === 3) {
      const text = node.nodeValue;
      if (!text || !text.trim()) return null;
      return guardLineStart(escapeText(text.trim()));
    }
    if (!isEl(node)) return null;

    const el = node;
    const tag = tagOf(el);
    if (SKIP_TAGS.has(tag)) return null;
    if (SKIP_CLASSES.some((name) => el.classList.contains(name))) return null;
    if (el.dataset && el.dataset.mvSkip === '1') return null;
    if (/^h[1-6]$/.test(tag)) {
      const level = Number(tag.slice(1));
      const text = inlineChildren(el, ctx).trim();
      return text ? `${'#'.repeat(level)} ${text}` : null;
    }

    switch (tag) {
      case 'p': {
        const md = inlineChildren(el, ctx);
        return md.trim() ? guardLineStart(md.trim()) : null;
      }
      case 'ul':
      case 'ol':
        return listToMarkdown(el, ctx);
      case 'blockquote':
        return quoteToMarkdown(el, ctx);
      case 'pre':
        return preToMarkdown(el, ctx);
      case 'table':
        return tableToMarkdown(el, ctx);
      case 'hr':
        return '---';
      case 'dl':
        return descriptionListToMarkdown(el, ctx);
      case 'img':
        return inlineNode(el, ctx);
      case 'input':
        return null;
      default:
        break;
    }

    // Mermaid 卡片（含渲染失败的框）
    if (el.classList.contains('diagram') || el.classList.contains('diagram-error')) {
      return fenced(el.dataset.source || '', 'mermaid');
    }
    if (el.hasAttribute('data-footnotes') || el.classList.contains('footnotes')) {
      return footnotesToMarkdown(el, ctx);
    }
    if (el.classList.contains('markdown-alert')) {
      return alertToMarkdown(el, ctx);
    }
    if (RAW_BLOCK_TAGS.has(tag)) return rawHtml(el);
    if (tag === 'section' && el.hasAttribute('data-footnotes')) {
      return footnotesToMarkdown(el, ctx);
    }

    const inner = blocksOf(el, ctx);
    if (!inner.length) return null;
    // 带 class/style 的裸容器（用户手写的 <div align="center"> 之类）原样保留。
    // 判断时忽略渲染期属性，否则「有没有属性」这件事会被 data-sourcepos 顶掉，行为跟以前不一致。
    const meaningful = Array.from(el.attributes).filter((attr) => !RENDER_ONLY_ATTRS.has(attr.name));
    if (meaningful.length > 0 && !el.classList.contains('markdown-body')) {
      return rawHtml(el);
    }
    return inner.join('\n\n');
  }

  function listToMarkdown(list, ctx) {
    const ordered = tagOf(list) === 'ol';
    const start = Number(list.getAttribute('start') || 1) || 1;
    const lines = [];
    let index = 0;

    for (const li of Array.from(list.children)) {
      if (tagOf(li) !== 'li') continue;
      const marker = ordered ? `${start + index}. ` : '- ';
      index += 1;
      const { first, rest } = listItemParts(li, ctx);
      const indent = ' '.repeat(marker.length);
      if (!first && !rest.length) {
        lines.push(marker.trimEnd());
        continue;
      }
      const firstLines = (first || '').split('\n');
      lines.push(marker + firstLines[0]);
      for (let i = 1; i < firstLines.length; i += 1) {
        lines.push(firstLines[i] ? indent + firstLines[i] : '');
      }
      for (const block of rest) {
        const blockLines = block.split('\n');
        lines.push('');
        for (const line of blockLines) lines.push(line ? indent + line : '');
      }
    }
    return lines.join('\n');
  }

  function listItemParts(li, ctx) {
    const box = li.querySelector('input[type="checkbox"]');
    // 只看 property：`checked` 属性是渲染时留下的初值，用户取消勾选后属性还在，
    // 用 `box.checked || box.hasAttribute('checked')` 判断会让「取消勾选」永远存不下来。
    const prefix = box ? (box.checked ? '[x] ' : '[ ] ') : '';
    const blocks = [];
    let inline = '';

    const flush = () => {
      const text = inline.trim();
      if (text) blocks.push(guardLineStart(text));
      inline = '';
    };

    for (const child of Array.from(li.childNodes)) {
      if (isEl(child) && tagOf(child) === 'input') continue;
      const tag = tagOf(child);
      const isBlock =
        isEl(child) &&
        (BLOCK_TAGS.has(tag) ||
          child.classList.contains('diagram') ||
          child.classList.contains('markdown-alert') ||
          child.hasAttribute('data-footnotes'));
      if (isBlock) {
        flush();
        const md = blockOf(child, ctx);
        if (md != null && md.trim() !== '') blocks.push(md);
      } else {
        // 行内节点要连成一行，否则 `code` 之类会被拆成独立段落
        inline += inlineNode(child, ctx);
      }
    }
    flush();

    if (!blocks.length) return { first: prefix.trim(), rest: [] };
    const first = prefix + blocks[0];
    return { first, rest: blocks.slice(1) };
  }

  function quoteToMarkdown(el, ctx) {
    const inner = blocksOf(el, ctx);
    if (!inner.length) return null;
    return inner
      .join('\n\n')
      .split('\n')
      .map((line) => (line ? `> ${line}` : '>'))
      .join('\n');
  }

  function alertToMarkdown(el, ctx) {
    const kind =
      (classList(el).find((name) => name.startsWith('markdown-alert-')) || '').replace(
        'markdown-alert-',
        ''
      ) || 'note';
    const body = [];
    for (const child of Array.from(el.children)) {
      if (child.classList.contains('markdown-alert-title')) continue;
      const md = blockOf(child, ctx);
      if (md != null && md.trim() !== '') body.push(md);
    }
    const lines = [`> [!${kind.toUpperCase()}]`];
    for (const block of body) {
      for (const line of block.split('\n')) lines.push(line ? `> ${line}` : '>');
    }
    return lines.join('\n');
  }

  function preToMarkdown(el, ctx) {
    if (el.classList.contains('diagram')) return fenced(el.dataset.source || '', 'mermaid');
    const code = el.querySelector('code');
    const lang =
      (code && Array.from(code.classList).find((name) => name.startsWith('language-'))) ||
      (code && code.dataset.lang && `language-${code.dataset.lang}`) ||
      (el.getAttribute('lang') ? `language-${el.getAttribute('lang')}` : '') ||
      '';
    const text = (code ? code.textContent : el.textContent) || '';
    return fenced(text, lang.replace(/^language-/, ''));
  }

  function alignmentOf(cell) {
    const align = (cell.getAttribute('align') || '').toLowerCase();
    if (align === 'left' || align === 'center' || align === 'right') return align;
    const style = (cell.getAttribute('style') || '').toLowerCase();
    const match = /text-align\s*:\s*(left|center|right)/.exec(style);
    return match ? match[1] : '';
  }

  function tableToMarkdown(table, ctx) {
    const rows = Array.from(table.rows || []);
    if (!rows.length) return null;
    const cells = rows.map((row) =>
      Array.from(row.cells).map((cell) => {
        let text = inlineChildren(cell, ctx).trim();
        text = text.replace(/\n+/g, '<br>').replace(/\|/g, '\\|');
        return text;
      })
    );
    const width = cells.reduce((max, row) => Math.max(max, row.length), 0);
    if (!width) return null;
    const align = Array.from(rows[0].cells).map(alignmentOf);
    const line = (row) => {
      const padded = [];
      for (let i = 0; i < width; i += 1) padded.push(row[i] || ' ');
      return `| ${padded.join(' | ')} |`;
    };
    const separator = [];
    for (let i = 0; i < width; i += 1) {
      const a = align[i] || '';
      separator.push(a === 'center' ? ':---:' : a === 'right' ? '---:' : a === 'left' ? ':---' : '---');
    }
    const out = [line(cells[0]), `| ${separator.join(' | ')} |`];
    for (const row of cells.slice(1)) out.push(line(row));
    return out.join('\n');
  }

  function descriptionListToMarkdown(el, ctx) {
    const lines = [];
    for (const child of Array.from(el.children)) {
      const tag = tagOf(child);
      if (tag === 'dt') {
        lines.push(inlineChildren(child, ctx).trim());
      } else if (tag === 'dd') {
        const text = blocksOf(child, ctx).join('\n\n') || inlineChildren(child, ctx).trim();
        for (const line of text.split('\n')) lines.push(line ? `: ${line}` : ':');
      }
    }
    return lines.length ? lines.join('\n') : null;
  }

  function footnoteLabel(href) {
    return String(href || '')
      .replace(/^#/, '')
      .replace(/^fn-?/, '');
  }

  function footnotesToMarkdown(el, ctx) {
    const lines = [];
    for (const li of Array.from(el.querySelectorAll('li'))) {
      const id = li.getAttribute('id') || '';
      const label = footnoteLabel(id ? `#${id}` : '');
      if (!label) continue;
      const clone = li.cloneNode(true);
      for (const junk of Array.from(clone.querySelectorAll('.footnote-backref, a[href^="#fnref"]'))) {
        junk.remove();
      }
      const text = blocksOf(clone, ctx).join('\n\n').trim();
      if (!text) continue;
      const body = text
        .split('\n')
        .map((line, index) => (index === 0 ? line : line ? `    ${line}` : ''))
        .join('\n');
      lines.push(`[^${label}]: ${body}`);
    }
    return lines.length ? lines.join('\n') : null;
  }

  /** 顶层入口：整个文档 DOM → Markdown 文本。 */
  function toMarkdown(root, ctx) {
    const blocks = blocksOf(root, ctx).filter((block) => block != null && block.trim() !== '');
    const text = blocks.join('\n\n').replace(/[ \t]+$/gm, '');
    return text ? `${text}\n` : '';
  }

  // ---------------------------------------------------------- 编辑态准备

  /**
   * 进入编辑模式前把渲染产物「洗」成可编辑形态：
   * 去掉高亮 span / 复制按钮，图表卡片设为不可编辑（源码留在 dataset）。
   */
  function prepareForEdit(root, ctx) {
    for (const pre of Array.from(root.querySelectorAll('pre'))) {
      const code = pre.querySelector('code');
      if (code) {
        const lang = Array.from(code.classList)
          .find((name) => name.startsWith('language-'));
        if (lang) code.dataset.lang = lang.slice('language-'.length);
        code.textContent = (code.textContent || '').replace(/\n$/, '');
      }
      for (const junk of Array.from(pre.querySelectorAll('.code-copy, .code-lang'))) junk.remove();
      pre.classList.remove('has-lang');
    }

    for (const card of Array.from(root.querySelectorAll('.diagram'))) {
      card.setAttribute('contenteditable', 'false');
      card.dataset.mvSkip = '0';
    }
    for (const box of Array.from(root.querySelectorAll('.diagram-error'))) {
      box.setAttribute('contenteditable', 'false');
    }
    for (const box of Array.from(root.querySelectorAll('.task-list-item input[type="checkbox"]'))) {
      box.disabled = false;
      box.title = '点击切换完成状态';
    }
    for (const img of Array.from(root.querySelectorAll('img'))) {
      img.dataset.mvSkip = '0';
    }
    // 空段落给个可落脚的占位（纯视觉，不影响序列化）
    void ctx;
  }

  // ---------------------------------------------------------- 编辑命令

  function activeElementIn(root) {
    const selection = window.getSelection();
    if (!selection || !selection.rangeCount) return null;
    const node = selection.anchorNode;
    if (!node) return null;
    const el = node.nodeType === 1 ? node : node.parentElement;
    if (!el || !root.contains(el)) return null;
    return el;
  }

  function exec(command, value) {
    try {
      return document.execCommand(command, false, value);
    } catch {
      return false;
    }
  }

  function selectionRange(root) {
    const selection = window.getSelection();
    if (!selection || !selection.rangeCount) return null;
    const range = selection.getRangeAt(0);
    if (!root.contains(range.commonAncestorContainer)) return null;
    return range;
  }

  function selectElement(el) {
    const selection = window.getSelection();
    const range = document.createRange();
    range.selectNodeContents(el);
    selection.removeAllRanges();
    selection.addRange(range);
  }

  /** 对话框会把焦点抢走，插入前把焦点和光标放回正文。 */
  function restoreCaret(root) {
    if (!root.contains(document.activeElement)) root.focus({ preventScroll: true });
    if (selectionRange(root)) return;
    const range = document.createRange();
    range.selectNodeContents(root);
    range.collapse(false);
    const selection = window.getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
  }

  function placeholderInline(el) {
    el.textContent = '代码';
    selectElement(el);
  }

  /** 包裹 / 取消包裹行内标签（行内代码）。 */
  function toggleInlineWrap(root, tagName) {
    const range = selectionRange(root);
    const selection = window.getSelection();
    if (!range || !selection) return false;

    const anchor = range.startContainer;
    const anchorEl = anchor.nodeType === 1 ? anchor : anchor.parentElement;
    const existing = anchorEl && anchorEl.closest(tagName);

    if (existing && root.contains(existing)) {
      const parent = existing.parentNode;
      while (existing.firstChild) parent.insertBefore(existing.firstChild, existing);
      parent.removeChild(existing);
      parent.normalize();
      return true;
    }

    if (range.collapsed) {
      const el = document.createElement(tagName);
      range.insertNode(el);
      placeholderInline(el);
      return true;
    }

    const fragment = range.extractContents();
    const el = document.createElement(tagName);
    el.appendChild(fragment);
    range.insertNode(el);
    selectElement(el);
    return true;
  }

  function blockNameOf(el) {
    if (!el) return '';
    const block = el.closest('h1, h2, h3, h4, h5, h6, p, pre, blockquote, li, td, th');
    return block ? tagOf(block) : '';
  }

  /** 光标在脚注定义区里时，先把插入点移到脚注之后，避免新内容被吸进脚注。 */
  function escapeFootnoteSection(root) {
    const el = activeElementIn(root);
    const section = el && el.closest('section[data-footnotes], .footnotes');
    if (!section || !root.contains(section)) return false;
    let host = section.nextElementSibling;
    if (!host || ['UL', 'OL', 'TABLE', 'PRE'].includes(host.tagName)) {
      host = document.createElement('p');
      host.innerHTML = '<br>';
      if (section.nextElementSibling) section.nextElementSibling.before(host);
      else section.after(host);
    }
    const range = document.createRange();
    range.selectNodeContents(host);
    range.collapse(false);
    const selection = window.getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
    return true;
  }

  function toggleCodeBlock(root) {
    restoreCaret(root);
    const el = activeElementIn(root);
    if (el && el.closest('pre')) {
      exec('formatBlock', 'p');
      return true;
    }
    escapeFootnoteSection(root);
    const range = selectionRange(root);
    if (!range) return false;
    const text = range.collapsed ? '' : range.toString();
    // 先把选区所在块转成段落，避免 <h2> 里套 <pre>
    exec('formatBlock', 'p');
    const html = `<pre><code class="language-text">${escapeHtml(text || '')}</code></pre><p><br></p>`;
    exec('insertHTML', html);
    const pre = Array.from(root.querySelectorAll('pre')).pop();
    if (pre) {
      const code = pre.querySelector('code');
      if (code) selectElement(code);
    }
    return true;
  }

  function escapeHtml(text) {
    return String(text).replace(/[&<>"']/g, (c) => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
    }[c]));
  }

  function insertTable(root, rows = 2, cols = 3) {
    restoreCaret(root);
    escapeFootnoteSection(root);
    const head = [];
    for (let i = 0; i < cols; i += 1) head.push(`<th>列 ${i + 1}</th>`);
    const body = [];
    for (let r = 0; r < rows; r += 1) {
      const cells = [];
      for (let c = 0; c < cols; c += 1) cells.push('<td><br></td>');
      body.push(`<tr>${cells.join('')}</tr>`);
    }
    const html = `<table><thead><tr>${head.join('')}</tr></thead><tbody>${body.join('')}</tbody></table><p><br></p>`;
    exec('insertHTML', html);
    const table = Array.from(root.querySelectorAll('table')).pop();
    if (table) {
      const first = table.querySelector('th, td');
      if (first) selectElement(first);
    }
    return true;
  }

  function insertHorizontalRule(root) {
    restoreCaret(root);
    exec('insertHorizontalRule');
    return true;
  }

  function insertImage(root, ctx, input, alt) {
    restoreCaret(root);
    const src = imageSrcFor(input, ctx.dir);
    if (!src) return false;
    const html = `<img src="${escapeHtml(src)}" alt="${escapeHtml(alt || '')}"><p><br></p>`;
    exec('insertHTML', html);
    return true;
  }

  function insertLink(root, ctx, url, label) {
    restoreCaret(root);
    const href = /^(https?:|mailto:|#|mdview:)/i.test(url) ? url : url;
    const range = selectionRange(root);
    const text = range ? range.toString() : '';
    const label2 = (label || text || url).replace(/[<>]/g, '');
    const html = `<a href="${escapeHtml(href)}">${escapeHtml(label2)}</a>`;
    exec('insertHTML', html);
    return true;
  }

  function insertDiagram(root, source) {
    restoreCaret(root);
    escapeFootnoteSection(root);
    const card = document.createElement('div');
    card.className = 'diagram';
    card.dataset.source = source;
    card.setAttribute('contenteditable', 'false');
    card.innerHTML = `<div class="diagram-tag">Mermaid</div><div class="diagram-inner"><div class="diagram-loading"><span class="spinner"></span><span>正在渲染图表…</span></div></div><div class="diagram-tools"><button class="diag-btn" data-diag="edit" type="button">编辑源码</button></div>`;
    const range = selectionRange(root);
    if (range) {
      range.deleteContents();
      range.insertNode(card);
      // 卡片后补一个空段落，方便继续输入
      const p = document.createElement('p');
      p.innerHTML = '<br>';
      card.after(p);
      const selection = window.getSelection();
      const r2 = document.createRange();
      r2.setStart(p, 0);
      r2.collapse(true);
      selection.removeAllRanges();
      selection.addRange(r2);
    } else {
      root.appendChild(card);
    }
    if (hooks.onDiagramInserted) hooks.onDiagramInserted(card);
    return card;
  }

  /** 当前光标是否在表格单元格内。 */
  function tableCellOf(root) {
    const el = activeElementIn(root);
    if (!el) return null;
    const cell = el.closest('td, th');
    return cell && root.contains(cell) ? cell : null;
  }

  function moveToCell(cell) {
    if (!cell) return;
    const range = document.createRange();
    range.selectNodeContents(cell);
    range.collapse(true);
    const selection = window.getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
  }

  /** Tab / Shift+Tab 在表格里跳格；最后一格 Tab 自动补一行。 */
  function tabInTable(root, backwards) {
    const cell = tableCellOf(root);
    if (!cell) return false;
    const table = cell.closest('table');
    const cells = Array.from(table.querySelectorAll('td, th'));
    const index = cells.indexOf(cell);
    if (index === -1) return false;
    const next = cells[index + (backwards ? -1 : 1)];
    if (next) {
      moveToCell(next);
      return true;
    }
    if (backwards) return true;
    // 到末尾：补一行（用 td，别把表头的 th 复制下来）
    const row = cell.closest('tr');
    const tr = document.createElement('tr');
    for (let i = 0; i < row.cells.length; i += 1) tr.appendChild(makeCell('td'));
    const body = table.tBodies[table.tBodies.length - 1];
    if (body) body.appendChild(tr);
    else table.appendChild(tr);
    moveToCell(tr.cells[0]);
    return true;
  }

  // ---------------------------------------------------------- 表格行列操作

  function makeCell(tagName) {
    const cell = document.createElement(tagName);
    cell.innerHTML = '<br>';
    return cell;
  }

  /** 光标所在表格的上下文（没有就返回 null）。 */
  function tableContext(root) {
    const cell = tableCellOf(root);
    if (!cell) return null;
    const table = cell.closest('table');
    if (!table || !root.contains(table)) return null;
    const row = cell.closest('tr');
    const rows = Array.from(table.rows);
    return {
      table,
      cell,
      row,
      rowIndex: rows.indexOf(row),
      colIndex: Array.from(row.cells).indexOf(cell),
      rowCount: rows.length,
      colCount: rows.reduce((max, r) => Math.max(max, r.cells.length), 0),
      inHeader: cell.tagName === 'TH' || !!cell.closest('thead'),
    };
  }

  /** 增删行列。op: row-above / row-below / col-left / col-right / row-delete / col-delete / table-delete */
  function tableCommand(root, op) {
    const ctx = tableContext(root);
    if (!ctx) return false;
    const { table, row, colIndex } = ctx;
    const colCount = ctx.colCount;

    switch (op) {
      case 'row-above':
      case 'row-below': {
        const tr = document.createElement('tr');
        for (let i = 0; i < colCount; i += 1) tr.appendChild(makeCell('td'));
        if (op === 'row-above') row.before(tr);
        else row.after(tr);
        moveToCell(tr.cells[Math.min(colIndex, tr.cells.length - 1)]);
        return true;
      }
      case 'col-left':
      case 'col-right': {
        const at = op === 'col-left' ? colIndex : colIndex + 1;
        for (const r of Array.from(table.rows)) {
          const headerCell =
            r.parentElement && r.parentElement.tagName === 'THEAD'
              ? true
              : !!r.cells[0] && r.cells[0].tagName === 'TH';
          const cell = makeCell(headerCell ? 'th' : 'td');
          const ref = r.cells[at] || null;
          if (ref) ref.before(cell);
          else r.appendChild(cell);
        }
        const target = row.cells[Math.min(at, row.cells.length - 1)];
        moveToCell(target);
        return true;
      }
      case 'row-delete': {
        if (table.rows.length <= 1) {
          table.remove();
          return true;
        }
        const fallback = row.nextElementSibling || row.previousElementSibling;
        row.remove();
        if (fallback) moveToCell(fallback.cells[Math.min(colIndex, fallback.cells.length - 1)]);
        return true;
      }
      case 'col-delete': {
        if (colCount <= 1) {
          table.remove();
          return true;
        }
        for (const r of Array.from(table.rows)) {
          const cell = r.cells[colIndex];
          if (cell) cell.remove();
        }
        const target = table.rows[Math.min(ctx.rowIndex, table.rows.length - 1)];
        if (target) moveToCell(target.cells[Math.min(colIndex, target.cells.length - 1)]);
        return true;
      }
      case 'table-delete':
        table.remove();
        return true;
      default:
        return false;
    }
  }

  function command(name, root, ctx, extra = {}) {
    switch (name) {
      case 'bold':
        return exec('bold');
      case 'italic':
        return exec('italic');
      case 'strike':
        return exec('strikeThrough');
      case 'inline-code':
        return toggleInlineWrap(root, 'code');
      case 'h1':
        return exec('formatBlock', 'h1');
      case 'h2':
        return exec('formatBlock', 'h2');
      case 'h3':
        return exec('formatBlock', 'h3');
      case 'paragraph':
        return exec('formatBlock', 'p');
      case 'ul':
        return exec('insertUnorderedList');
      case 'ol':
        return exec('insertOrderedList');
      case 'task': {
        restoreCaret(root);
        const html =
          '<ul class="contains-task-list"><li class="task-list-item"><input type="checkbox" /> 待办事项</li></ul><p><br></p>';
        exec('insertHTML', html);
        for (const box of Array.from(root.querySelectorAll('input[type="checkbox"]'))) {
          box.disabled = false;
          box.title = '点击切换完成状态';
        }
        return true;
      }
      case 'quote':
        return exec('formatBlock', 'blockquote');
      case 'code-block':
        return toggleCodeBlock(root);
      case 'hr':
        return insertHorizontalRule(root);
      case 'table':
        return insertTable(root, extra.rows, extra.cols);
      case 'image':
        return insertImage(root, ctx, extra.src, extra.alt);
      case 'link':
        return insertLink(root, ctx, extra.url, extra.label);
      case 'mermaid':
        return !!insertDiagram(root, extra.source);
      default:
        return false;
    }
  }

  // ---------------------------------------------------------- 其它

  function init(options) {
    hooks = { ...hooks, ...(options || {}) };
  }

  /** 编辑态下按 Tab 跳表格 / 普通 Tab 缩进两格空格。 */
  function handleTab(root, event) {
    const backwards = event.shiftKey;
    if (tabInTable(root, backwards)) return true;
    if (backwards) return false;
    exec('insertText', '    ');
    return true;
  }

  /**
   * 字数统计。旧实现用 innerText：它会强制同步布局，140k 节点的文档要 70ms+，
   * 而这段代码在打字停顿 200ms 后就会跑一次，体感就是「打完字卡一下」。
   * textContent 不做布局，实测 9ms；空白字符手动跳过，图表里的 SVG 文本不计入。
   */
  function textStats(root) {
    const raw = root.textContent || '';
    let chars = 0;
    for (let i = 0; i < raw.length; i += 1) {
      const code = raw.charCodeAt(i);
      if (code <= 32) continue;
      // 与 `\s` 一致地排除全角空格、不换行空格、U+2000–200F 等
      if (code === 0xa0 || code === 0x3000 || (code >= 0x2000 && code <= 0x200f)) continue;
      chars += 1;
    }
    // 图表卡片里是渲染后的 SVG（标签文字会重复计一次），扣掉
    for (const card of root.querySelectorAll('.diagram')) {
      const text = card.textContent || '';
      for (let i = 0; i < text.length; i += 1) {
        if (text.charCodeAt(i) > 32) chars -= 1;
      }
    }
    return { chars: Math.max(0, chars) };
  }

  window.MVEditor = {
    init,
    toMarkdown,
    /** 只序列化一个块级元素：保存时按块回写用（见 app.js 的 patchedMarkdown）。 */
    block: (el, ctx) => blockOf(el, ctx),
    prepareForEdit,
    command,
    handleTab,
    textStats,
    relUrl,
    imageSrcFor,
    blockNameOf,
    selectionRange,
    tableCellOf,
    tableContext,
    tableCommand,
  };
})();
