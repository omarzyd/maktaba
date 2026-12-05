// The library, stored in Google Drive:
//   مكتبة الدكتوراه/
//     مصادر ChatGPT/      ← linked to the ChatGPT Project: one Google Doc per source part + the catalog
//     الملفات الأصلية/    ← the original PDF / Word files
//     بيانات/            ← library.json (the index) and S###.json (page texts) used by this app
// Same interface as the old server API, so the app code barely changes.
import * as drive from './drive.js';
import { apaReference, citeKey, parseAuthors } from './cite.js';
import { parseQuery, findSnippet, detectLanguage, normalizeText, lightStem } from './textnorm.js';

const FIELDS = ['title', 'authors', 'year', 'kind', 'venue', 'volume', 'issue', 'page_range', 'publisher', 'doi', 'url', 'language', 'abstract', 'keywords', 'notes'];
const KIND_AR = { article: 'مقال في مجلة', book: 'كتاب', chapter: 'فصل في كتاب', thesis: 'رسالة علمية', report: 'تقرير', other: 'أخرى' };
const LANG_AR = { ar: 'عربي', en: 'إنجليزي', mixed: 'عربي وإنجليزي' };
const INLINE_TYPES = new Set(['application/pdf', 'image/png', 'image/jpeg', 'image/webp', 'image/gif']);
const PART_PAGES = 20;
const PART_CHARS = 60_000;

let index = null;
const pendingPages = new Map();
const pendingOriginal = new Map();
const pageCache = new Map();

function now() {
  return new Date().toISOString();
}

function clean(meta) {
  const out = {};
  for (const f of FIELDS) {
    if (!(f in (meta || {}))) continue;
    if (f === 'authors') out.authors = parseAuthors(meta.authors).map((a) => a.slice(0, 200)).slice(0, 100);
    else if (f === 'kind') out.kind = KIND_AR[meta.kind] ? meta.kind : 'other';
    else out[f] = String(meta[f] ?? '').trim().slice(0, f === 'abstract' || f === 'notes' ? 8000 : 600);
  }
  return out;
}

// Every operation that reads and rewrites library.json runs one at a time, so an edit made while
// an upload is finishing can never overwrite it (or be overwritten).
let chain = Promise.resolve();
function exclusive(fn) {
  const run = chain.then(fn, fn);
  chain = run.catch(() => {});
  return run;
}

async function load() {
  const f = await drive.folders();
  const data = await drive.getJson(f.index);
  index = {
    version: 1,
    nextSeq: Number(data.nextSeq) || 1,
    settings: data.settings || {},
    catalog_id: data.catalog_id || '',
    sources: Array.isArray(data.sources) ? data.sources : [],
  };
  return index;
}

async function save() {
  const f = await drive.folders();
  await drive.putJson(f.index, index);
}

function find(id) {
  const key = String(id || '').toUpperCase();
  const s = index.sources.find((x) => x.id === key);
  if (!s) throw new Error(`مفيش مصدر برقم ${key}`);
  return s;
}

function esc(s) {
  return String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
}

function dirOf(text) {
  const lang = detectLanguage(text);
  return lang === 'en' ? 'ltr' : 'rtl';
}

/** Turn PDF lines into paragraphs: a line ending a sentence (or a short line) closes the paragraph. */
export function toParagraphs(text) {
  const lines = String(text || '').split('\n').map((l) => l.trim());
  const paras = [];
  let cur = '';
  for (const line of lines) {
    if (!line) {
      if (cur) { paras.push(cur); cur = ''; }
      continue;
    }
    cur = cur ? `${cur} ${line}` : line;
    if (/[.!?؟:؛]["»”)]*$/.test(line) || cur.length > 1500) {
      paras.push(cur);
      cur = '';
    }
  }
  if (cur) paras.push(cur);
  return paras;
}

function pageTag(id, page, label) {
  if (label && label.startsWith('§')) return `[${id} · ${label}]`;
  return label ? `[${id} · p. ${label} · pdf ${page}]` : `[${id} · pdf p. ${page}]`;
}

function docName(src, part, parts) {
  const authors = parseAuthors(src.authors);
  const who = authors.length ? authors[0].split(',')[0].trim() : '';
  const head = [src.id, [who, src.year].filter(Boolean).join(' '), src.title || 'بدون عنوان'].filter(Boolean).join(' — ');
  const name = head.length > 150 ? `${head.slice(0, 150)}…` : head;
  return parts > 1 ? `${name} (${part} من ${parts})` : name;
}

/** Split pages into document parts of at most PART_PAGES pages / PART_CHARS characters. */
export function splitParts(pages) {
  const parts = [];
  let cur = [];
  let chars = 0;
  for (const p of pages) {
    const len = (p.text || '').length;
    if (cur.length && (cur.length >= PART_PAGES || chars + len > PART_CHARS)) {
      parts.push(cur);
      cur = [];
      chars = 0;
    }
    cur.push(p);
    chars += len;
  }
  if (cur.length) parts.push(cur);
  return parts;
}

/** HTML for one Google Doc (Drive converts it). Every page starts with its citation marker. */
export function docHtml(src, pages, part, parts) {
  const authors = parseAuthors(src.authors);
  const first = pages[0];
  const last = pages[pages.length - 1];
  const rng = first.page === last.page ? `${first.page}` : `${first.page}–${last.page}`;
  const facts = [
    authors.length && `<b>المؤلفون:</b> ${esc(authors.join('؛ '))}`,
    src.year && `<b>السنة:</b> ${esc(src.year)}`,
    src.kind && `<b>النوع:</b> ${esc(KIND_AR[src.kind] || src.kind)}`,
    src.venue && `<b>المجلة/الكتاب:</b> ${esc(src.venue)}`,
    src.language && `<b>اللغة:</b> ${esc(LANG_AR[src.language] || src.language)}`,
    `<b>هذا الملف:</b> صفحات PDF ${rng} من ${src.page_count || last.page}${parts > 1 ? ` (الجزء ${part} من ${parts})` : ''}`,
  ].filter(Boolean).join(' · ');
  const out = [
    '<html><head><meta charset="utf-8"></head><body>',
    `<h1 dir="auto">${esc(src.id)} — ${esc(src.title || 'بدون عنوان')}</h1>`,
    `<p dir="auto"><b>المرجع (APA 7):</b> ${esc(apaReference(src))}</p>`,
    `<p dir="rtl">${facts}</p>`,
    `<p dir="rtl"><b>طريقة الاستشهاد:</b> (${esc(citeKey(src))}, p. N): رقم الصفحة N هو الرقم بعد p. في العلامة اللي قبل كل صفحة، زي ${esc(pageTag(src.id, first.page, first.label))}.</p>`,
  ];
  if (part === 1 && src.abstract) out.push(`<p dir="${dirOf(src.abstract)}"><b>الملخص:</b> ${esc(src.abstract)}</p>`);
  out.push('<hr>');
  for (const p of pages) {
    out.push(`<h3 dir="ltr">${esc(pageTag(src.id, p.page, p.label))}${p.ocr ? ' (OCR)' : ''}</h3>`);
    for (const para of toParagraphs(p.text)) out.push(`<p dir="${dirOf(para)}">${esc(para)}</p>`);
  }
  out.push('</body></html>');
  return out.join('\n');
}

/** HTML for the catalog: every ready source with its reference, abstract and text-file names. */
export function catalogHtml(sources) {
  const ready = sources.filter((s) => s.status === 'ready').sort((a, b) => a.seq - b.seq);
  const out = [
    '<html><head><meta charset="utf-8"></head><body>',
    '<h1 dir="rtl">S000 — فهرس المصادر (Library catalog)</h1>',
    `<p dir="rtl">عدد المصادر: ${ready.length} · آخر تحديث: ${esc(new Date().toISOString().slice(0, 10))}</p>`,
    '<p dir="ltr"><b>For ChatGPT:</b> this folder is the researcher\'s library. Each source has an ID (S001, S002, …). Its full text is in the Google Docs whose names start with that ID, page by page; every page starts with a marker such as [S012 · p. 147 · pdf 3]. Read this catalog first to find the relevant sources, then open their text files. Cite as (Author, Year, p. N) using the page marker, and use the APA reference given here for reference lists.</p>',
    '<hr>',
  ];
  for (const s of ready) {
    const authors = parseAuthors(s.authors);
    const docs = (s.docs || []).map((d) => `«${esc(d.name)}»`).join('، ');
    const facts = [
      authors.length && `<b>المؤلفون:</b> ${esc(authors.join('؛ '))}`,
      s.year && `<b>السنة:</b> ${esc(s.year)}`,
      s.kind && `<b>النوع:</b> ${esc(KIND_AR[s.kind] || s.kind)}`,
      s.venue && `<b>المجلة/الكتاب:</b> ${esc(s.venue)}`,
      s.language && `<b>اللغة:</b> ${esc(LANG_AR[s.language] || s.language)}`,
      `<b>الصفحات:</b> ${s.page_count}${s.ocr_pages ? ` (منها ${s.ocr_pages} بالـ OCR)` : ''}`,
    ].filter(Boolean).join(' · ');
    out.push(`<h2 dir="auto">${esc(s.id)} — ${esc(s.title || 'بدون عنوان')}</h2>`);
    out.push(`<p dir="rtl">${facts}</p>`);
    out.push(`<p dir="auto"><b>APA:</b> ${esc(apaReference(s))}</p>`);
    if (s.keywords) out.push(`<p dir="${dirOf(s.keywords)}"><b>الكلمات المفتاحية:</b> ${esc(s.keywords)}</p>`);
    if (s.abstract) out.push(`<p dir="${dirOf(s.abstract)}"><b>الملخص:</b> ${esc(s.abstract.length > 1500 ? `${s.abstract.slice(0, 1500)}…` : s.abstract)}</p>`);
    if (s.notes) out.push(`<p dir="${dirOf(s.notes)}"><b>ملاحظات الباحثة:</b> ${esc(s.notes)}</p>`);
    if (docs) out.push(`<p dir="rtl"><b>ملفات النص:</b> ${docs}</p>`);
  }
  out.push('</body></html>');
  return out.join('\n');
}

async function writeDocs(src, pages, made = []) {
  const f = await drive.folders();
  const parts = splitParts(pages);
  const docs = [];
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    const name = docName(src, i + 1, parts.length);
    const res = await drive.createFile({
      name,
      mimeType: drive.DOC_MIME,
      parents: [f.texts],
      appProperties: { maktaba: '1', kind: 'text', sourceId: src.id, part: String(i + 1), from: String(part[0].page), to: String(part[part.length - 1].page) },
    }, docHtml(src, part, i + 1, parts.length), 'text/html; charset=UTF-8');
    made.push(res.id);
    docs.push({ id: res.id, name, part: i + 1, from: part[0].page, to: part[part.length - 1].page });
  }
  return docs;
}

async function writeCatalog() {
  const f = await drive.folders();
  const html = catalogHtml(index.sources);
  if (index.catalog_id) {
    try {
      await drive.replaceContent(index.catalog_id, html, 'text/html; charset=UTF-8');
      return;
    } catch (err) {
      if (err.status !== 404) throw err;
    }
  }
  const res = await drive.createFile({
    name: 'S000 — فهرس المصادر (Catalog)',
    mimeType: drive.DOC_MIME,
    parents: [f.texts],
    appProperties: { maktaba: '1', kind: 'catalog' },
  }, html, 'text/html; charset=UTF-8');
  index.catalog_id = res.id;
}

async function loadPages(src) {
  if (pageCache.has(src.id)) return pageCache.get(src.id);
  if (!src.data_id) return [];
  const data = await drive.getJson(src.data_id);
  const pages = Array.isArray(data.pages) ? data.pages : [];
  pageCache.set(src.id, pages);
  return pages;
}

function publicSource(s) {
  return { ...s, has_file: Boolean(s.original_id) };
}

function quoteDrive(term) {
  return term.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
}

/** Words to send to Drive search: as typed, plus the form without the Arabic article. */
function driveTerms(query) {
  const parsed = parseQuery(query);
  const words = [];
  for (const t of parsed.terms) {
    words.push(t.norm);
    if (t.arabic && /^(ال|وال|بال|لل)/.test(t.norm)) words.push(t.norm.replace(/^(ال|وال|بال|لل)/, ''));
  }
  const phrases = parsed.phrases.map((ph) => ph.map((t) => t.norm).join(' '));
  return { parsed, words: [...new Set(words)].filter((w) => w.length >= 2).slice(0, 10), phrases };
}

function pageScore(text, parsed) {
  const norm = normalizeText(text);
  let score = 0;
  for (const t of parsed.terms) {
    const needle = t.arabic ? lightStem(t.norm) : t.norm.slice(0, Math.max(4, t.norm.length - 3));
    if (needle && norm.includes(needle)) score += 2;
  }
  for (const ph of parsed.phrases) {
    if (!norm.includes(ph.map((t) => t.norm).join(' '))) return 0; // a quoted phrase must be on the page
    score += 3;
  }
  return score;
}

const impl = {
  async health() {
    const f = await drive.folders();
    await load();
    return { ok: true, sources: index.sources.filter((s) => s.status === 'ready').length, pages: index.sources.reduce((n, s) => n + (s.page_count || 0), 0), folder: drive.folderUrl(f.texts) };
  },

  async list() {
    await load();
    return [...index.sources].sort((a, b) => b.seq - a.seq).map(publicSource);
  },

  async get(id) {
    await load();
    return publicSource(find(id));
  },

  async byHash(hash) {
    await load();
    return index.sources.filter((s) => s.file_hash === hash).map(publicSource);
  },

  async create(input) {
    await load();
    const seq = index.nextSeq++;
    const id = `S${String(seq).padStart(3, '0')}`;
    const file = input.file || {};
    const src = {
      id, seq, status: 'uploading', created_at: now(), updated_at: now(),
      kind: 'article', authors: [],
      ...clean(input),
      file_name: String(file.name || '').slice(0, 300), file_type: String(file.type || '').slice(0, 100),
      file_size: Number(file.size) || 0, file_hash: String(file.hash || '').slice(0, 100),
      page_count: 0, ocr_pages: 0, char_count: 0, docs: [],
    };
    index.sources.push(src);
    await save();
    return publicSource(src);
  },

  async uploadFile(id, file, onProgress) {
    const f = await drive.folders();
    const res = await drive.uploadFile({
      name: `${id} — ${file.name}`,
      parents: [f.originals],
      appProperties: { maktaba: '1', kind: 'original', sourceId: id },
    }, file, onProgress);
    pendingOriginal.set(id, res.id);
    // Record it at once: if the upload is interrupted later, deleting the unfinished source can find it.
    await load();
    const src = index.sources.find((s) => s.id === id);
    if (src) { src.original_id = res.id; await save(); }
  },

  async savePages(id, pages) {
    pendingPages.set(id, [...(pendingPages.get(id) || []), ...pages.map(({ page, label, text, ocr }) => ({ page, label: label || '', text: String(text || ''), ocr: Boolean(ocr) }))]);
    return { ok: true, saved: pages.length };
  },

  async complete(id, meta) {
    await load();
    const src = find(id);
    if (src.status === 'ready') return publicSource(src);
    const pages = (pendingPages.get(id) || []).sort((a, b) => a.page - b.page);
    if (!pages.length) throw new Error('No page text was saved for this source.');
    const originalId = pendingOriginal.get(id) || src.original_id;
    if (!originalId) throw new Error('The original file was not saved for this source.');
    Object.assign(src, clean(meta || {}));
    if (!src.language) src.language = detectLanguage(pages.slice(0, 15).map((p) => p.text).join('\n'));
    const f = await drive.folders();
    const made = [];
    try {
      const data = await drive.createFile({
        name: `${id}.json`, parents: [f.data], appProperties: { maktaba: '1', kind: 'data', sourceId: id },
      }, JSON.stringify({ id, pages }), 'application/json; charset=UTF-8');
      made.push(data.id);
      src.data_id = data.id;
      src.original_id = originalId;
      src.page_count = pages.length;
      src.ocr_pages = pages.filter((p) => p.ocr).length;
      src.char_count = pages.reduce((n, p) => n + p.text.length, 0);
      src.docs = await writeDocs(src, pages, made);
      src.status = 'ready';
      src.updated_at = now();
      await save(); // the index is the record of truth: save it before anything else
    } catch (err) {
      for (const fileId of made) await drive.trash(fileId).catch(() => {}); // no half-made files left behind
      throw err;
    }
    pageCache.set(id, pages);
    pendingPages.delete(id);
    pendingOriginal.delete(id);
    await writeCatalog().then(save).catch((err) => console.warn('catalog update failed; it is rebuilt on the next change', err));
    return publicSource(src);
  },

  async update(id, meta) {
    await load();
    const src = find(id);
    Object.assign(src, clean(meta || {}));
    src.updated_at = now();
    if (src.status !== 'ready') {
      await save();
      return publicSource(src);
    }
    // New docs first, then the index points at them, and only then the old docs go to the trash.
    const pages = await loadPages(src);
    const old = src.docs || [];
    const made = [];
    try {
      src.docs = await writeDocs(src, pages, made);
      await save();
    } catch (err) {
      for (const fileId of made) await drive.trash(fileId).catch(() => {});
      throw err;
    }
    for (const d of old) await drive.trash(d.id).catch(() => {});
    await writeCatalog().then(save).catch((err) => console.warn('catalog update failed', err));
    return publicSource(src);
  },

  async remove(id) {
    await load();
    const src = find(id);
    const files = [src.original_id, src.data_id, pendingOriginal.get(src.id), ...(src.docs || []).map((d) => d.id)];
    // Take it out of the index first (ChatGPT's catalog stops listing it), then trash its files.
    index.sources = index.sources.filter((s) => s.id !== src.id);
    await save();
    pendingPages.delete(src.id);
    pendingOriginal.delete(src.id);
    pageCache.delete(src.id);
    for (const fileId of files) await drive.trash(fileId).catch((err) => console.warn('could not trash', fileId, err));
    await writeCatalog().then(save).catch((err) => console.warn('catalog update failed', err));
    return { ok: true };
  },

  /** Search inside the texts with Google Drive, then pick the best pages and cut excerpts here. */
  async search(query, limit = 20) {
    await load();
    const f = await drive.folders();
    const { parsed, words, phrases } = driveTerms(query);
    if (!words.length && !phrases.length) return { query, results: [] };
    const base = `'${f.texts}' in parents and trashed = false and mimeType = '${drive.DOC_MIME}'`;
    const phraseQ = phrases.map((p) => `fullText contains '${quoteDrive(`"${p}"`)}'`);
    const wordQ = words.map((w) => `fullText contains '${quoteDrive(w)}'`);
    const all = [...phraseQ, ...wordQ];
    let files = await drive.list(`${base} and (${all.join(' and ')})`, 'files(id,name,appProperties)');
    if (!files.length && wordQ.length > 1) {
      // Widen to any of the words, but quoted phrases stay required.
      const wide = [...phraseQ, `(${wordQ.join(' or ')})`];
      files = await drive.list(`${base} and ${wide.join(' and ')}`, 'files(id,name,appProperties)');
    }
    const bySource = new Map();
    for (const file of files) {
      const p = file.appProperties || {};
      if (p.kind !== 'text' || !p.sourceId) continue;
      const range = bySource.get(p.sourceId) || [];
      range.push([Number(p.from) || 1, Number(p.to) || 99999]);
      bySource.set(p.sourceId, range);
    }
    const results = [];
    for (const [sid, ranges] of [...bySource.entries()].slice(0, 12)) {
      const src = index.sources.find((s) => s.id === sid);
      if (!src || src.status !== 'ready') continue;
      const pages = (await loadPages(src)).filter((pg) => ranges.some(([a, b]) => pg.page >= a && pg.page <= b));
      const scored = pages.map((pg) => ({ pg, score: pageScore(pg.text, parsed) })).filter((x) => x.score > 0).sort((a, b) => b.score - a.score).slice(0, 3);
      for (const { pg } of scored) {
        results.push({
          source_id: src.id,
          title: src.title,
          authors: (() => { const a = parseAuthors(src.authors); return a.length > 2 ? `${a[0].split(',')[0]} وآخرون` : a.map((x) => x.split(',')[0]).join(' و'); })(),
          year: src.year,
          page: pg.label || String(pg.page),
          pdf_page: pg.page,
          ocr: pg.ocr,
          excerpt: findSnippet(pg.text, parsed, 600),
        });
      }
    }
    return { query, results: results.slice(0, limit) };
  },

  async settings() {
    await load();
    const f = await drive.folders();
    return {
      chatgpt_url: index.settings.chatgpt_url || 'https://chatgpt.com/',
      folder_url: drive.folderUrl(f.texts),
    };
  },

  async saveSettings(s) {
    await load();
    if ('chatgpt_url' in s) {
      const u = String(s.chatgpt_url || '').trim();
      if (u && !/^https:\/\//i.test(u)) throw new Error('اللينك لازم يبدأ بـ https://');
      index.settings.chatgpt_url = u;
    }
    await save();
    return { ok: true };
  },

  /** Open the original file in a new tab. Call from a click handler (opens the tab first, then fills it). */
  async openOriginal(id, page) {
    const win = window.open('', '_blank');
    try {
      if (win) win.document.body.textContent = 'بفتح الملف…';
      await load();
      const src = find(id);
      if (!src.original_id) throw new Error('الملف الأصلي مش موجود');
      const blob = await drive.download(src.original_id);
      // Only PDFs and images open in the browser; anything else downloads (it could contain a script).
      const type = String(src.file_type || '').toLowerCase();
      if (INLINE_TYPES.has(type)) {
        const url = URL.createObjectURL(new Blob([blob], { type })) + (page ? `#page=${page}` : '');
        if (win) win.location.href = url; else window.open(url, '_blank');
      } else {
        if (win) win.close();
        const a = document.createElement('a');
        a.href = URL.createObjectURL(new Blob([blob], { type: 'application/octet-stream' }));
        a.download = src.file_name || src.id;
        document.body.append(a);
        a.click();
        a.remove();
      }
    } catch (err) {
      if (win) win.close();
      throw err;
    }
  },
};


// Public API: every method that touches library.json runs exclusively (see exclusive()).
// savePages only buffers in memory; openOriginal must open its tab synchronously (pop-up rules).
export const api = Object.fromEntries(Object.entries(impl).map(([name, fn]) => [
  name,
  name === 'savePages' || name === 'openOriginal' ? fn.bind(impl) : (...args) => exclusive(() => fn.apply(impl, args)),
]));
