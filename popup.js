(() => {
  'use strict';

  const KEY = 'catatanState_v1';
  const MAX_PANES = 4;
  const qs = new URLSearchParams(location.search);
  const isTab = qs.has('tab');
  const isPip = qs.has('pip');
  document.body.classList.add(isTab ? 'tabmode' : 'popup');
  if (isPip) document.body.classList.add('pip');

  const $ = (s, r = document) => r.querySelector(s);
  const $$ = (s, r = document) => Array.from(r.querySelectorAll(s));
  const uid = () => Math.random().toString(36).slice(2, 10);
  const newPane = () => ({ html: '' });
  const mk = (name) => ({ id: uid(), name, panes: [newPane()] });
  const store = chrome.storage.local;
  const exec = (c, v) => document.execCommand(c, false, v);

  let state = null;
  let paneEls = [];
  let rendering = false;
  let saveTimer = null;
  let menuEl = null;
  let armed = null;
  let armTimer = null;

  const cur = () => state.folders.find((f) => f.id === state.active);
  const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const plain = (html) => new DOMParser().parseFromString(html || '', 'text/html').body.textContent || '';

  /* ================= sanitizer (whitelist) ================= */
  const SKIP = new Set(['SCRIPT', 'STYLE', 'HEAD', 'TITLE', 'META', 'LINK', 'NOSCRIPT', 'IFRAME', 'OBJECT', 'EMBED', 'SVG', 'TEMPLATE']);
  const KEEP = new Set(['B', 'I', 'U', 'S', 'UL', 'OL', 'LI', 'A', 'CODE', 'PRE', 'BR', 'TABLE', 'THEAD', 'TBODY', 'TR', 'TD', 'TH', 'DIV', 'SPAN', 'FONT']);
  const ALIAS = {
    STRONG: 'B', EM: 'I', STRIKE: 'S', DEL: 'S', P: 'DIV', BLOCKQUOTE: 'DIV', TFOOT: 'TBODY', CAPTION: 'DIV',
    H1: 'DIV', H2: 'DIV', H3: 'DIV', H4: 'DIV', H5: 'DIV', H6: 'DIV',
    SECTION: 'DIV', ARTICLE: 'DIV', HEADER: 'DIV', FOOTER: 'DIV',
  };
  const SAFE = /^[#a-z0-9(),.%\s-]+$/i;
  const STYLE_PROPS = ['color', 'background-color', 'font-weight', 'font-style'];

  function filterStyle(n) {
    const parts = [];
    for (const p of STYLE_PROPS) {
      const v = n.style && n.style.getPropertyValue(p);
      if (v && SAFE.test(v)) parts.push(`${p}:${v}`);
    }
    return parts.join(';');
  }

  function clean(src, dest, keepStyle) {
    for (const n of Array.from(src.childNodes)) {
      if (n.nodeType === 3) { dest.appendChild(document.createTextNode(n.nodeValue)); continue; }
      if (n.nodeType !== 1) continue;
      let tag = n.tagName.toUpperCase();
      if (SKIP.has(tag)) continue;
      tag = ALIAS[tag] || tag;
      if (!KEEP.has(tag)) { clean(n, dest, keepStyle); continue; }
      if (tag === 'SPAN' || tag === 'FONT') {
        let style = '';
        if (keepStyle) {
          style = tag === 'SPAN' ? filterStyle(n) : '';
          const c = tag === 'FONT' ? n.getAttribute('color') : null;
          if (c && SAFE.test(c)) style = `color:${c}`;
        }
        if (!style) { clean(n, dest, keepStyle); continue; }
        const sp = document.createElement('span');
        sp.setAttribute('style', style);
        clean(n, sp, keepStyle);
        dest.appendChild(sp);
        continue;
      }
      const el = document.createElement(tag.toLowerCase());
      if (keepStyle) {
        const st = filterStyle(n);
        if (st) el.setAttribute('style', st);
      }
      if (tag === 'A') {
        const h = n.getAttribute('href') || '';
        if (!/^(https?:\/\/|mailto:)/i.test(h)) { clean(n, dest, keepStyle); continue; }
        el.setAttribute('href', h);
        el.setAttribute('target', '_blank');
        el.setAttribute('rel', 'noopener noreferrer');
      }
      clean(n, el, keepStyle);
      dest.appendChild(el);
    }
  }

  function sanitize(html, keepStyle) {
    const doc = new DOMParser().parseFromString(html || '', 'text/html');
    const out = document.createElement('div');
    clean(doc.body, out, keepStyle);
    return out.innerHTML;
  }

  /* ================= auto-link ================= */
  const URL_RE = /https?:\/\/[^\s<>"']+/g;
  const trimUrl = (u) => u.replace(/[.,;:!?)\]}]+$/, '');

  function linkifyTextNode(node, trailing) {
    const text = node.nodeValue;
    URL_RE.lastIndex = 0;
    const ms = [];
    let m;
    while ((m = URL_RE.exec(text))) {
      const url = trimUrl(m[0]);
      if (url.length > 8) ms.push({ s: m.index, e: m.index + url.length, url });
    }
    if (!ms.length) return false;

    const sel = getSelection();
    const caret = sel.rangeCount && sel.isCollapsed && sel.anchorNode === node ? sel.anchorOffset : -1;
    const frag = document.createDocumentFragment();
    let last = 0, cn = null, co = 0;
    const addText = (str, start) => {
      if (!str) return;
      const t = document.createTextNode(str);
      frag.appendChild(t);
      if (!cn && caret >= start && caret <= start + str.length) { cn = t; co = caret - start; }
    };
    ms.forEach(({ s, e, url }) => {
      addText(text.slice(last, s), last);
      const a = document.createElement('a');
      a.setAttribute('href', url);
      a.setAttribute('target', '_blank');
      a.setAttribute('rel', 'noopener noreferrer');
      a.textContent = url;
      frag.appendChild(a);
      if (!cn && caret > s && caret < e) { cn = a.firstChild; co = caret - s; }
      last = e;
    });
    addText(text.slice(last), last);
    if (trailing && caret === text.length && last === text.length) {
      const t = document.createTextNode(' ');
      frag.appendChild(t);
      cn = t; co = 1;
    }
    node.replaceWith(frag);
    if (cn) sel.collapse(cn, co);
    return true;
  }

  function linkifyAll(root, trailing) {
    const w = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    const nodes = [];
    while (w.nextNode()) {
      const n = w.currentNode;
      if (!n.parentElement.closest('a, pre') && /https?:\/\//.test(n.nodeValue)) nodes.push(n);
    }
    let changed = false;
    nodes.forEach((n) => { if (linkifyTextNode(n, trailing)) changed = true; });
    return changed;
  }

  const anchorOf = (node, root) => {
    let n = node;
    if (n && n.nodeType === 3) n = n.parentElement;
    const a = n && n.closest ? n.closest('a') : null;
    return a && root.contains(a) ? a : null;
  };

  /* ================= storage ================= */
  function legacyToHtml(p) {
    const text = p.text || '';
    if (!text) return '';
    const lines = text.split('\n');
    if (p.num) {
      const items = lines.filter((l) => l.trim());
      return items.length ? '<ol>' + items.map((l) => `<li>${esc(l)}</li>`).join('') + '</ol>' : '';
    }
    return lines.map((l) => `<div>${l ? esc(l) : '<br>'}</div>`).join('');
  }

  function migrate(f) {
    if (!Array.isArray(f.panes)) {
      const hasRight = (f.right || '').trim().length > 0;
      f.panes = [{ text: f.left || '', num: !!f.numL }];
      if (hasRight) f.panes.push({ text: f.right, num: f.numR !== false });
      delete f.left; delete f.right; delete f.numL; delete f.numR;
    }
    f.panes = f.panes.map((p) => ({ html: typeof p.html === 'string' ? p.html : legacyToHtml(p) }));
    if (!f.panes.length) f.panes = [newPane()];
    return f;
  }

  async function load() {
    const r = await store.get(KEY);
    const s = r[KEY];
    if (s && Array.isArray(s.folders) && s.folders.length) {
      state = s;
      state.folders.forEach(migrate);
    } else {
      const a = mk('Folder 1');
      const b = mk('Folder 2');
      state = { folders: [a, b], active: a.id };
    }
    if (!state.folders.some((f) => f.id === state.active)) state.active = state.folders[0].id;
  }
  function save() {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => store.set({ [KEY]: state }), 150);
  }
  function saveNow() {
    clearTimeout(saveTimer);
    store.set({ [KEY]: state });
  }
  // tulis isi semua editor yang tampil ke state (dipanggil sebelum pindah/ubah struktur)
  function flush() {
    const f = cur();
    paneEls.forEach((p, i) => {
      if (f.panes[i] && p.ed.isConnected) f.panes[i].html = p.ed.innerHTML;
    });
  }

  /* ================= toolbar ================= */
  const ICON_UL = '<svg width="14" height="14" viewBox="0 0 14 14"><g fill="currentColor"><circle cx="2" cy="3.5" r="1.2"/><circle cx="2" cy="7" r="1.2"/><circle cx="2" cy="10.5" r="1.2"/></g><g stroke="currentColor" stroke-width="1.5" stroke-linecap="round"><line x1="5.5" y1="3.5" x2="12.5" y2="3.5"/><line x1="5.5" y1="7" x2="12.5" y2="7"/><line x1="5.5" y1="10.5" x2="12.5" y2="10.5"/></g></svg>';
  const ICON_LINK = '<svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"><path d="M6 8a2.5 2.5 0 0 0 3.5 0l2-2a2.5 2.5 0 0 0-3.5-3.5l-.8.8"/><path d="M8 6a2.5 2.5 0 0 0-3.5 0l-2 2a2.5 2.5 0 0 0 3.5 3.5l.8-.8"/></svg>';
  const ICON_SPLIT = '<svg width="14" height="14" viewBox="0 0 14 14" aria-hidden="true"><rect x="1" y="2" width="12" height="10" rx="1.5" fill="none" stroke="currentColor" stroke-width="1.5"/><line x1="7" y1="2" x2="7" y2="12" stroke="currentColor" stroke-width="1.5"/></svg>';

  const FMT = [
    ['bold', 'Tebal (Ctrl+B)', '<b>B</b>'],
    ['italic', 'Miring (Ctrl+I)', '<i>I</i>'],
    ['underline', 'Garis bawah (Ctrl+U)', '<u>U</u>'],
    ['strike', 'Coret', '<s>S</s>'],
    ['ul', 'Daftar poin', ICON_UL],
    ['ol', 'Daftar bernomor', '<span style="font-size:12px;font-weight:700">1.</span>'],
    ['link', 'Link (Ctrl+K)', ICON_LINK],
    ['code', 'Kode inline', '<span style="font-size:11px;font-weight:700">&lt;/&gt;</span>'],
    ['codeblock', 'Blok kode (atau ketik ``` lalu Enter)', '<span style="font-size:11px;font-weight:700">{ }</span>'],
    ['table', 'Sisipkan tabel (Jam | Kegiatan). Tab = sel berikutnya / baris baru', '<span style="font-size:12px;font-weight:700">&#9638;</span>'],
    ['coladd', 'Tambah kolom di kanan', '<span style="font-size:11px;font-weight:700">+&#9707;</span>'],
    ['coldel', 'Hapus kolom ini', '<span style="font-size:11px;font-weight:700">&minus;&#9707;</span>'],
    ['rowadd', 'Tambah baris di bawah (jam otomatis)', '<span style="font-size:11px;font-weight:700">+&#8801;</span>'],
    ['rowdel', 'Hapus baris ini (baris terakhir = hapus tabel)', '<span style="font-size:11px;font-weight:700">&minus;&#8801;</span>'],
    ['clear', 'Hapus format', '<span>T<sub>x</sub></span>'],
    ['color', 'Warna teks', '<span class="ico-a" style="border-bottom:3px solid #d32f2f">A</span>'],
    ['hilite', 'Stabilo', '<span class="ico-a" style="background:#fff59d">A</span>'],
  ];
  const TEXT_COLORS = ['#2f2f3a', '#d32f2f', '#e65100', '#2e7d32', '#1565c0', '#6a1b9a', '#757575'];
  const HI_COLORS = ['#fff59d', '#ffcc80', '#a5d6a7', '#90caf9', '#ce93d8', '#ef9a9a', 'transparent'];

  function toggleCode(p) {
    const sel = getSelection();
    if (!sel.rangeCount) return;
    let n = sel.anchorNode;
    if (n && n.nodeType === 3) n = n.parentElement;
    const code = n && n.closest ? n.closest('code') : null;
    if (code && p.ed.contains(code)) {
      const r = document.createRange();
      r.selectNode(code);
      sel.removeAllRanges();
      sel.addRange(r);
      exec('insertText', code.textContent);
    } else {
      const t = sel.toString();
      if (!t) { toast('Blok teks dulu untuk dijadikan kode'); return; }
      exec('insertHTML', `<code>${esc(t)}</code>`);
    }
  }

  const inPre = (ed) => {
    const sel = getSelection();
    let n = sel.rangeCount ? sel.anchorNode : null;
    if (n && n.nodeType === 3) n = n.parentElement;
    const pre = n && n.closest ? n.closest('pre') : null;
    return pre && ed.contains(pre) ? pre : null;
  };

  function toggleCodeBlock(p) {
    const sel = getSelection();
    if (!sel.rangeCount) return;
    const pre = inPre(p.ed);
    if (pre) {
      const lines = pre.textContent.replace(/\n$/, '').split('\n');
      const frag = document.createDocumentFragment();
      lines.forEach((l) => {
        const d = document.createElement('div');
        if (l) d.textContent = l; else d.appendChild(document.createElement('br'));
        frag.appendChild(d);
      });
      pre.replaceWith(frag);
    } else {
      const t = sel.toString();
      exec('insertHTML', `<pre><code>${t ? esc(t) : '<br>'}</code></pre><div><br></div>`);
    }
    p.ed.dispatchEvent(new Event('input'));
  }

  // Enter di dalam blok kode = baris baru; Enter di baris kosong paling bawah = keluar blok.
  // Ketik ``` (atau ```js) lalu Enter = buat blok kode.
  function handleCodeEnter(p, e) {
    const ed = p.ed;
    const sel = getSelection();
    if (!sel.rangeCount || !sel.isCollapsed) return false;
    const pre = inPre(ed);
    if (pre) {
      e.preventDefault();
      const r = sel.getRangeAt(0);
      const tail = document.createRange();
      tail.selectNodeContents(pre);
      tail.setStart(r.endContainer, r.endOffset);
      const head = document.createRange();
      head.selectNodeContents(pre);
      head.setEnd(r.endContainer, r.endOffset);
      const after = tail.toString();
      const atEnd = after === '' || after === '\n';
      if (atEnd && /(^|\n)$/.test(head.toString())) {
        // baris kosong di paling bawah: keluar dari blok kode
        const t = pre.textContent.replace(/\n+$/, '');
        const code = pre.querySelector('code') || pre;
        code.textContent = t;
        const d = document.createElement('div');
        d.appendChild(document.createElement('br'));
        pre.after(d);
        sel.collapse(d, 0);
      } else if (atEnd) {
        exec('insertText', '\n\n');
        sel.modify('move', 'backward', 'character');
      } else {
        exec('insertText', '\n');
      }
      ed.dispatchEvent(new Event('input'));
      return true;
    }
    let n = sel.anchorNode;
    while (n && n.parentNode !== ed) n = n.parentNode;
    if (n && n.nodeType === 1 && n.tagName === 'DIV' && /^```[\w+#-]*$/.test(n.textContent.trim())) {
      e.preventDefault();
      const el = document.createElement('pre');
      const c = document.createElement('code');
      c.appendChild(document.createElement('br'));
      el.appendChild(c);
      n.replaceWith(el);
      sel.collapse(c, 0);
      ed.dispatchEvent(new Event('input'));
      return true;
    }
    return false;
  }

  /* ---- tabel ---- */
  const nowHM = () => new Date().toTimeString().slice(0, 5);
  const cellOf = (ed) => {
    const sel = getSelection();
    let n = sel.rangeCount ? sel.anchorNode : null;
    if (n && n.nodeType === 3) n = n.parentElement;
    const c = n && n.closest ? n.closest('td,th') : null;
    return c && ed.contains(c) ? c : null;
  };
  const caretIn = (el, atEnd) => {
    const r = document.createRange();
    r.selectNodeContents(el);
    r.collapse(!atEnd);
    const s = getSelection();
    s.removeAllRanges();
    s.addRange(r);
  };
  const isTimeTable = (table) => {
    const h = table.rows[0] && table.rows[0].cells[0];
    return !!h && /jam|waktu|time|pukul/i.test(h.textContent);
  };
  function newRow(cols, time) {
    const tr = document.createElement('tr');
    for (let k = 0; k < cols; k++) {
      const td = document.createElement('td');
      if (k === 0 && time) td.textContent = nowHM(); else td.appendChild(document.createElement('br'));
      tr.appendChild(td);
    }
    return tr;
  }
  const TABLE_PRESETS = [
    { label: 'Jam | Kegiatan', heads: ['Jam', 'Kegiatan'] },
    { label: '2 kolom', heads: ['Kolom 1', 'Kolom 2'] },
    { label: '3 kolom', heads: ['Kolom 1', 'Kolom 2', 'Kolom 3'] },
    { label: '4 kolom', heads: ['Kolom 1', 'Kolom 2', 'Kolom 3', 'Kolom 4'] },
  ];
  function showTablePicker(p, btn) {
    const pal = p.pal;
    if (!pal.hidden && pal.dataset.kind === 'table') { pal.hidden = true; return; }
    p.linkbar.hidden = true;
    pal.innerHTML = '';
    pal.dataset.kind = 'table';
    TABLE_PRESETS.forEach((pr) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'opt';
      b.textContent = pr.label;
      b.addEventListener('mousedown', (e) => e.preventDefault());
      b.addEventListener('click', () => { pal.hidden = true; insertTable(p, pr.heads); });
      pal.appendChild(b);
    });
    pal.hidden = false;
    const max = p.wrap.clientWidth - pal.offsetWidth;
    pal.style.left = Math.max(0, Math.min(btn.offsetLeft, max)) + 'px';
  }
  function insertTable(p, heads) {
    p.ed.focus();
    if (cellOf(p.ed)) { toast('Sudah di dalam tabel'); return; }
    const time = /jam|waktu/i.test(heads[0]);
    const row = '<tr>' + heads.map(() => '<td><br></td>').join('') + '</tr>';
    exec('insertHTML', '<table data-new="1"><tbody><tr>' + heads.map((h) => `<th>${esc(h)}</th>`).join('') + '</tr>' + row + '</tbody></table><div><br></div>');
    const t = p.ed.querySelector('table[data-new]');
    if (!t) return;
    t.removeAttribute('data-new');
    const r = t.rows[1];
    if (time) r.cells[0].textContent = nowHM();
    caretIn(r.cells[Math.min(1, r.cells.length - 1)], false);
    p.ed.dispatchEvent(new Event('input'));
  }
  function addCol(p) {
    const c = cellOf(p.ed);
    if (!c) { toast('Taruh kursor di dalam tabel dulu'); return; }
    const i = c.cellIndex;
    const table = c.closest('table');
    const n = table.rows[0].cells.length + 1;
    Array.from(table.rows).forEach((tr, ri) => {
      const cell = document.createElement(ri === 0 ? 'th' : 'td');
      if (ri === 0) cell.textContent = 'Kolom ' + n; else cell.appendChild(document.createElement('br'));
      tr.cells[Math.min(i, tr.cells.length - 1)].after(cell);
    });
    caretIn(c.parentElement.cells[i + 1], false);
    p.ed.dispatchEvent(new Event('input'));
  }
  function delCol(p) {
    const c = cellOf(p.ed);
    if (!c) { toast('Taruh kursor di dalam tabel dulu'); return; }
    const table = c.closest('table');
    const i = c.cellIndex;
    if (table.rows[0].cells.length <= 1) { delRow(p, true); return; }
    const row = c.parentElement;
    Array.from(table.rows).forEach((tr) => { if (tr.cells[i]) tr.cells[i].remove(); });
    caretIn(row.cells[Math.min(i, row.cells.length - 1)], false);
    p.ed.dispatchEvent(new Event('input'));
  }
  function addRow(p) {
    const c = cellOf(p.ed);
    if (!c) { toast('Taruh kursor di dalam tabel dulu'); return null; }
    const tr = c.parentElement;
    const nr = newRow(tr.cells.length, isTimeTable(tr.closest('table')));
    tr.after(nr);
    caretIn(nr.cells[Math.min(1, nr.cells.length - 1)], false);
    p.ed.dispatchEvent(new Event('input'));
    return nr;
  }
  function delRow(p, whole) {
    const c = cellOf(p.ed);
    if (!c) { toast('Taruh kursor di dalam tabel dulu'); return; }
    const tr = c.parentElement;
    const table = tr.closest('table');
    if (whole || table.rows.length <= 1) {
      const d = document.createElement('div');
      d.appendChild(document.createElement('br'));
      table.replaceWith(d);
      caretIn(d, false);
    } else {
      const next = tr.nextElementSibling || tr.previousElementSibling;
      tr.remove();
      caretIn(next.cells[Math.min(c.cellIndex, next.cells.length - 1)], false);
    }
    p.ed.dispatchEvent(new Event('input'));
  }
  function handleTableTab(p, e) {
    const c = cellOf(p.ed);
    if (!c) return false;
    e.preventDefault();
    const cells = Array.from(c.closest('table').querySelectorAll('td,th'));
    const i = cells.indexOf(c) + (e.shiftKey ? -1 : 1);
    if (i < 0) return true;
    if (i >= cells.length) { addRow(p); return true; }
    caretIn(cells[i], true);
    return true;
  }

  function togglePalette(p, kind, btn) {
    const pal = p.pal;
    if (!pal.hidden && pal.dataset.kind === kind) { pal.hidden = true; return; }
    p.linkbar.hidden = true;
    pal.innerHTML = '';
    pal.dataset.kind = kind;
    (kind === 'color' ? TEXT_COLORS : HI_COLORS).forEach((c) => {
      const s = document.createElement('button');
      s.type = 'button';
      s.className = 'sw' + (c === 'transparent' ? ' none' : '');
      if (c !== 'transparent') s.style.background = c;
      s.title = c === 'transparent' ? 'Tanpa stabilo' : c;
      s.addEventListener('mousedown', (e) => e.preventDefault());
      s.addEventListener('click', () => {
        exec('styleWithCSS', true);
        exec(kind === 'color' ? 'foreColor' : 'hiliteColor', c);
        pal.hidden = true;
        updateActive();
      });
      pal.appendChild(s);
    });
    pal.hidden = false;
    const max = p.wrap.clientWidth - pal.offsetWidth;
    pal.style.left = Math.max(0, Math.min(btn.offsetLeft, max)) + 'px';
  }

  function openLinkBar(p) {
    const sel = getSelection();
    if (!sel.rangeCount || !p.ed.contains(sel.anchorNode)) p.ed.focus();
    p.saved = sel.rangeCount ? sel.getRangeAt(0).cloneRange() : null;
    const a = anchorOf(sel.anchorNode, p.ed);
    p.linkInput.value = a ? a.getAttribute('href') || '' : '';
    p.pal.hidden = true;
    p.linkbar.hidden = false;
    p.linkInput.focus();
    p.linkInput.select();
  }

  function closeLinkBar(p, refocus) {
    p.linkbar.hidden = true;
    if (refocus) p.ed.focus();
  }

  function applyLink(p, remove) {
    let v = remove ? '' : p.linkInput.value.trim();
    closeLinkBar(p, true);
    const sel = getSelection();
    if (p.saved) { sel.removeAllRanges(); sel.addRange(p.saved); }
    const a = anchorOf(sel.anchorNode, p.ed);
    if (!v) {
      if (a) {
        const r = document.createRange();
        r.selectNodeContents(a);
        sel.removeAllRanges();
        sel.addRange(r);
        exec('unlink');
      }
    } else {
      if (!/^(https?:\/\/|mailto:)/i.test(v)) v = 'https://' + v;
      if (a && sel.isCollapsed) a.setAttribute('href', v);
      else if (sel.isCollapsed) exec('insertHTML', `<a href="${esc(v)}" target="_blank" rel="noopener noreferrer">${esc(v)}</a>&nbsp;`);
      else exec('createLink', v);
    }
    p.ed.dispatchEvent(new Event('input'));
    updateActive();
  }

  function runFmt(p, f, btn) {
    p.ed.focus();
    switch (f) {
      case 'bold': case 'italic': case 'underline':
        exec('styleWithCSS', false); exec(f); break;
      case 'strike': exec('styleWithCSS', false); exec('strikeThrough'); break;
      case 'ul': exec('insertUnorderedList'); break;
      case 'ol': exec('insertOrderedList'); break;
      case 'link': openLinkBar(p); break;
      case 'code': toggleCode(p); break;
      case 'codeblock': toggleCodeBlock(p); break;
      case 'table': showTablePicker(p, btn); break;
      case 'coladd': addCol(p); break;
      case 'coldel': delCol(p); break;
      case 'rowadd': addRow(p); break;
      case 'rowdel': delRow(p); break;
      case 'clear': exec('styleWithCSS', false); exec('removeFormat'); break;
      case 'color': case 'hilite': togglePalette(p, f, btn); break;
    }
    updateActive();
  }

  function updateActive() {
    const ed = document.activeElement;
    if (!ed || !ed.classList || !ed.classList.contains('editor')) return;
    const p = paneEls.find((x) => x.ed === ed);
    if (!p) return;
    const q = (c) => { try { return document.queryCommandState(c); } catch (_) { return false; } };
    const sel = getSelection();
    const on = (f, v) => { if (p.btns[f]) p.btns[f].classList.toggle('on', !!v); };
    let n = sel.anchorNode;
    if (n && n.nodeType === 3) n = n.parentElement;
    on('bold', q('bold')); on('italic', q('italic')); on('underline', q('underline'));
    on('strike', q('strikeThrough')); on('ul', q('insertUnorderedList')); on('ol', q('insertOrderedList'));
    on('link', anchorOf(sel.anchorNode, ed));
    on('code', n && n.closest && n.closest('code') && !n.closest('pre') && ed.contains(n));
    on('codeblock', inPre(ed));
    on('table', cellOf(ed));
  }

  /* ================= pane ================= */
  function buildPane(i) {
    const el = document.createElement('section');
    el.className = 'pane';
    el.innerHTML =
      '<div class="tools">' +
      '<button class="copy" title="Salin semua">Salin</button>' +
      `<button class="split" title="Split: tambah panel di kanan">${ICON_SPLIT}</button>` +
      '<button class="close" title="Tutup panel ini">&#10005;</button>' +
      '</div>' +
      '<div class="scroller"><div class="editor" contenteditable="true" spellcheck="false" data-placeholder="Tulis catatan di sini..."></div></div>' +
      '<div class="fmtwrap">' +
      '<div class="linkbar" hidden><input type="text" spellcheck="false" placeholder="Tempel URL lalu Enter">' +
      '<button type="button" class="ok">OK</button><button type="button" class="unl" title="Hapus link">&#10005;</button></div>' +
      '<div class="pal" hidden></div>' +
      '<div class="fmt">' +
      FMT.map(([f, t, h]) => `<button type="button" data-f="${f}" title="${t}">${h}</button>`).join('') +
      '</div></div>';

    const p = {
      el,
      ed: $('.editor', el),
      wrap: $('.fmtwrap', el),
      pal: $('.pal', el),
      linkbar: $('.linkbar', el),
      linkInput: $('.linkbar input', el),
      btns: {},
      saved: null,
    };
    $$('.fmt [data-f]', el).forEach((b) => { p.btns[b.dataset.f] = b; });
    const ed = p.ed;

    // klik area kosong panel -> fokus editor
    $('.scroller', el).addEventListener('mousedown', (e) => {
      if (e.target.classList.contains('scroller')) {
        e.preventDefault();
        ed.focus();
        const r = document.createRange();
        r.selectNodeContents(ed);
        r.collapse(false);
        const s = getSelection();
        s.removeAllRanges();
        s.addRange(r);
      }
    });

    // toolbar: jangan ambil fokus dari editor
    p.wrap.addEventListener('mousedown', (e) => { if (e.target.tagName !== 'INPUT') e.preventDefault(); });
    p.wrap.addEventListener('click', (e) => {
      const b = e.target.closest('[data-f]');
      if (b) runFmt(p, b.dataset.f, b);
    });
    $('.ok', el).addEventListener('click', () => applyLink(p, false));
    $('.unl', el).addEventListener('click', () => applyLink(p, true));
    p.linkInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); applyLink(p, false); }
      else if (e.key === 'Escape') { e.preventDefault(); closeLinkBar(p, true); }
    });

    // tombol "Salin" di pojok kanan atas blok kode
    ed.addEventListener('mousedown', (e) => {
      const pre = e.target.closest ? e.target.closest('pre') : null;
      if (!pre || !ed.contains(pre)) return;
      const r = pre.getBoundingClientRect();
      if (e.clientX > r.right - 60 && e.clientX < r.right - 4 && e.clientY > r.top + 4 && e.clientY < r.top + 26) {
        e.preventDefault();
        navigator.clipboard.writeText(pre.textContent.replace(/\n$/, ''))
          .then(() => toast('Kode disalin ✓'), () => toast('Gagal menyalin'));
      }
    });

    // link bisa diklik walau lagi mode edit
    ed.addEventListener('click', (e) => {
      const a = e.target.closest ? e.target.closest('a') : null;
      if (!a || !ed.contains(a) || !getSelection().isCollapsed) return;
      e.preventDefault();
      const href = a.getAttribute('href');
      if (href) chrome.tabs.create({ url: href });
    });

    ed.addEventListener('input', (e) => {
      if (!ed.textContent && !ed.querySelector('li') && ed.innerHTML) ed.innerHTML = '';
      if (e.inputType === 'insertText' && e.data && /\s/.test(e.data)) {
        const n = getSelection().anchorNode;
        if (n && n.nodeType === 3 && ed.contains(n) && !n.parentElement.closest('a, pre')) linkifyTextNode(n, false);
      } else if (e.inputType === 'insertParagraph') {
        linkifyAll(ed, false);
      }
      const d = cur().panes[i];
      if (d) { d.html = ed.innerHTML; save(); }
    });

    ed.addEventListener('blur', () => {
      if (rendering) return;
      linkifyAll(ed, false);
      const d = cur().panes[i];
      if (d && paneEls[i] && paneEls[i].ed === ed) { d.html = ed.innerHTML; save(); }
    });

    ed.addEventListener('keydown', (e) => {
      const mod = e.ctrlKey || e.metaKey;
      if (e.key === 'Enter' && !mod && handleCodeEnter(p, e)) return;
      if (e.key === 'Tab' && !mod && !e.altKey && handleTableTab(p, e)) return;
      if (mod && !e.shiftKey && e.key.toLowerCase() === 'k') { e.preventDefault(); openLinkBar(p); }
      else if (mod && e.shiftKey && e.key.toLowerCase() === 'x') { e.preventDefault(); runFmt(p, 'strike'); }
    });

    ed.addEventListener('paste', (e) => {
      e.preventDefault();
      const cd = e.clipboardData;
      const html = cd.getData('text/html');
      const text = cd.getData('text/plain');
      const clean_ = html ? sanitize(html, false) : '';
      if (clean_ && plain(clean_).trim()) {
        exec('insertHTML', clean_);
      } else if (text.includes('\n')) {
        exec('insertHTML', text.split(/\r?\n/).map((l) => `<div>${l ? esc(l) : '<br>'}</div>`).join(''));
      } else {
        exec('insertText', text);
      }
      linkifyAll(ed, true);
      const d = cur().panes[i];
      if (d) { d.html = ed.innerHTML; save(); }
    });

    ed.addEventListener('drop', (e) => e.preventDefault());

    $('.copy', el).addEventListener('click', async () => {
      try { await navigator.clipboard.writeText(ed.innerText); toast('Disalin ✓'); } catch (_) { toast('Gagal menyalin'); }
    });
    $('.split', el).addEventListener('click', () => splitAt(i));
    $('.close', el).addEventListener('click', () => closePane(i));
    return p;
  }

  function renderPanes() {
    const body = $('#body');
    const panes = cur().panes;
    rendering = true;
    body.innerHTML = '';
    paneEls = panes.map((_, i) => {
      const p = buildPane(i);
      body.appendChild(p.el);
      return p;
    });
    panes.forEach((d, i) => {
      const ed = paneEls[i].ed;
      ed.innerHTML = sanitize(d.html, true);
      linkifyAll(ed, false);
      d.html = ed.innerHTML;
    });
    rendering = false;
    body.style.setProperty('--n', panes.length);
    body.classList.toggle('single', panes.length === 1);
    body.classList.toggle('max', panes.length >= MAX_PANES);
    $('#splitAll').disabled = panes.length >= MAX_PANES;
  }

  document.addEventListener('selectionchange', updateActive);
  document.addEventListener('mousedown', (e) => {
    // tutup palet warna kalau klik di luar
    if (!e.target.closest('.pal') && !e.target.closest('[data-f="color"]') && !e.target.closest('[data-f="hilite"]') && !e.target.closest('[data-f="table"]')) {
      paneEls.forEach((p) => { p.pal.hidden = true; });
    }
  });

  /* ================= tabs ================= */
  function renderTabs() {
    closeMenu();
    const list = $('#tabs');
    list.innerHTML = '';
    state.folders.forEach((f) => {
      const t = document.createElement('div');
      t.className = 'tab' + (f.id === state.active ? ' active' : '');
      const name = document.createElement('span');
      name.className = 'name';
      name.textContent = f.name;
      t.appendChild(name);
      t.addEventListener('click', () => switchTo(f.id));
      t.addEventListener('dblclick', () => rename(f.id));
      if (f.id === state.active) {
        const g = document.createElement('button');
        g.className = 'gear';
        g.title = 'Pengaturan folder';
        g.textContent = '⚙';
        g.addEventListener('click', (e) => { e.stopPropagation(); toggleMenu(g); });
        t.appendChild(g);
      }
      list.appendChild(t);
    });
    const act = $('.tab.active', list);
    if (act) act.scrollIntoView({ inline: 'nearest', block: 'nearest' });
  }

  function renderAll() {
    renderTabs();
    renderPanes();
  }

  /* ================= split / tutup panel ================= */
  function splitAt(i) {
    flush();
    const panes = cur().panes;
    if (panes.length >= MAX_PANES) { toast(`Maksimal ${MAX_PANES} panel`); return; }
    panes.splice(i + 1, 0, newPane());
    saveNow();
    renderPanes();
    paneEls[i + 1].ed.focus();
  }

  function closePane(i) {
    flush();
    const f = cur();
    if (f.panes.length <= 1) return;
    const key = `pane:${f.id}:${i}`;
    if (plain(f.panes[i].html).trim() && armed !== key) {
      armed = key;
      clearTimeout(armTimer);
      armTimer = setTimeout(() => { armed = null; }, 3500);
      toast('Panel ini ada isinya. Klik ✕ sekali lagi untuk menutup');
      return;
    }
    armed = null;
    f.panes.splice(i, 1);
    saveNow();
    renderPanes();
  }

  /* ================= folders ================= */
  function switchTo(id) {
    if (id === state.active) return;
    flush();
    state.active = id;
    saveNow();
    renderAll();
  }

  function addFolder() {
    flush();
    const f = mk('Folder ' + (state.folders.length + 1));
    state.folders.push(f);
    state.active = f.id;
    saveNow();
    renderAll();
    rename(f.id);
  }

  function move(dir) {
    const i = state.folders.findIndex((f) => f.id === state.active);
    const j = i + dir;
    if (j < 0 || j >= state.folders.length) return;
    [state.folders[i], state.folders[j]] = [state.folders[j], state.folders[i]];
    saveNow();
    renderTabs();
  }

  function doDelete() {
    const i = state.folders.findIndex((f) => f.id === state.active);
    state.folders.splice(i, 1);
    state.active = state.folders[Math.min(i, state.folders.length - 1)].id;
    armed = null;
    saveNow();
    renderAll();
  }

  // return true kalau terhapus; onArm() dipanggil saat perlu klik konfirmasi
  function tryDelete(onArm) {
    flush();
    if (state.folders.length <= 1) { toast('Minimal harus ada 1 folder'); return false; }
    const f = cur();
    const hasContent = f.panes.some((p) => plain(p.html).trim());
    if (hasContent && armed !== f.id) {
      armed = f.id;
      clearTimeout(armTimer);
      armTimer = setTimeout(() => { armed = null; }, 3500);
      onArm(f);
      return false;
    }
    doDelete();
    return true;
  }

  function rename(id) {
    flush();
    const idx = state.folders.findIndex((f) => f.id === id);
    const t = $$('.tab')[idx];
    if (!t) return;
    const nameEl = $('.name', t);
    const input = document.createElement('input');
    input.className = 'rename';
    input.maxLength = 40;
    input.value = state.folders[idx].name;
    nameEl.replaceWith(input);
    input.focus();
    input.select();
    let done = false;
    const finish = (ok) => {
      if (done) return;
      done = true;
      if (ok) {
        const v = input.value.trim();
        if (v) state.folders[idx].name = v;
        saveNow();
      }
      renderTabs();
    };
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') finish(true);
      else if (e.key === 'Escape') finish(false);
    });
    input.addEventListener('blur', () => finish(true));
    input.addEventListener('click', (e) => e.stopPropagation());
  }

  /* ================= menu gear ================= */
  function closeMenu() {
    if (menuEl) { menuEl.remove(); menuEl = null; }
  }

  function toggleMenu(anchor) {
    if (menuEl) { closeMenu(); return; }
    const m = document.createElement('div');
    m.className = 'menu';
    const mkItem = (label, cls, fn) => {
      const b = document.createElement('button');
      b.textContent = label;
      if (cls) b.className = cls;
      b.addEventListener('click', (e) => { e.stopPropagation(); fn(b); });
      m.appendChild(b);
    };
    mkItem('Ubah nama', '', () => { closeMenu(); rename(state.active); });
    mkItem('Geser ke kiri', '', () => { closeMenu(); move(-1); });
    mkItem('Geser ke kanan', '', () => { closeMenu(); move(1); });
    mkItem('Hapus folder', 'danger', (b) => {
      const done = tryDelete(() => { b.textContent = 'Yakin? Klik lagi'; b.classList.add('armed'); });
      if (done) closeMenu();
    });
    const r = anchor.getBoundingClientRect();
    m.style.left = Math.max(4, Math.min(r.left, window.innerWidth - 176)) + 'px';
    m.style.top = r.bottom + 6 + 'px';
    document.body.appendChild(m);
    menuEl = m;
  }
  document.addEventListener('click', closeMenu);

  /* ================= toast ================= */
  let toastTimer = null;
  function toast(msg) {
    const t = $('#toast');
    t.textContent = msg;
    t.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => t.classList.remove('show'), 2400);
  }

  /* ================= selalu di atas (always on top) ================= */
  // Popup extension otomatis tertutup saat fokus pindah, jadi dipakai jendela terpisah +
  // Document Picture-in-Picture (jendela mengambang yang selalu di atas semua aplikasi).
  async function pinOnTop() {
    flush();
    saveNow();
    if (!isTab) {
      chrome.windows.create({ url: chrome.runtime.getURL('popup.html?tab=1&win=1'), type: 'popup', width: 430, height: 580 });
      return;
    }
    if (!('documentPictureInPicture' in window)) { toast('Browser belum mendukung Picture-in-Picture'); return; }
    try {
      const pw = await documentPictureInPicture.requestWindow({ width: 420, height: 560 });
      pw.document.body.style.cssText = 'margin:0;background:#1e2f9e';
      const fr = pw.document.createElement('iframe');
      fr.src = chrome.runtime.getURL('popup.html?tab=1&pip=1');
      fr.allow = 'clipboard-write';
      fr.style.cssText = 'border:0;width:100vw;height:100vh;display:block';
      pw.document.body.appendChild(fr);
      if (qs.has('win')) chrome.windows.getCurrent((w) => chrome.windows.update(w.id, { state: 'minimized' }));
    } catch (err) {
      toast('Gagal membuka jendela mengambang');
    }
  }

  /* ================= init ================= */
  async function init() {
    await load();
    renderAll();

    $('#add').addEventListener('click', addFolder);
    $('#del').addEventListener('click', () =>
      tryDelete((f) => toast(`Klik "-" sekali lagi untuk menghapus "${f.name}"`)));
    $('#splitAll').addEventListener('click', () => splitAt(cur().panes.length - 1));
    $('#pin').addEventListener('click', pinOnTop);
    $('#openTab').addEventListener('click', () => {
      flush();
      saveNow();
      chrome.tabs.create({ url: chrome.runtime.getURL('popup.html?tab=1') });
    });

    window.addEventListener('pagehide', () => { flush(); saveNow(); });

    // sinkron kalau ada instance lain (popup + tab) yang mengubah data
    chrome.storage.onChanged.addListener((ch, area) => {
      if (area !== 'local' || !ch[KEY] || !ch[KEY].newValue) return;
      if (JSON.stringify(ch[KEY].newValue) === JSON.stringify(state)) return;
      const ae = document.activeElement;
      if (ae && (ae.classList.contains('editor') || ae.tagName === 'INPUT')) return;
      state = ch[KEY].newValue;
      state.folders.forEach(migrate);
      if (!state.folders.some((f) => f.id === state.active)) state.active = state.folders[0].id;
      renderAll();
    });
  }
  init();
})();
