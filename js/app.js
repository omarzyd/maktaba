import { api } from './library.js';
import { adoptSetupFromUrl, adoptSetupText, getConfig } from './config.js';
import { extractFile, fileKind } from './extract.js';
import { buildMetadata, detectPageLabels, crossrefLookup } from './meta.js';
import { indexText, normalizeText } from './textnorm.js';
import { apaReference, parseAuthors } from './cite.js';
import { stopOcr } from './ocr.js';

const $ = (sel, root = document) => root.querySelector(sel);

/** Tiny element builder; strings become text nodes (never HTML). */
function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'dataset') Object.assign(el.dataset, v);
    else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v);
    else if (k in el && typeof v !== 'string') el[k] = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat()) {
    if (c === null || c === undefined || c === false) continue;
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return el;
}

function icon(path) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  svg.innerHTML = path;
  return svg;
}
const ICONS = {
  open: '<path d="M14 3h7v7"/><path d="M10 14 21 3"/><path d="M21 14v5a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5"/>',
  edit: '<path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z"/>',
  chat: '<path d="M21 12a8 8 0 0 1-11.6 7.1L4 20l1-4.6A8 8 0 1 1 21 12z"/>',
  trash: '<path d="M3 6h18"/><path d="M8 6V4h8v2"/><path d="M19 6l-1 14H6L5 6"/>',
};

const KIND_AR = { article: 'مقال', book: 'كتاب', chapter: 'فصل في كتاب', thesis: 'رسالة علمية', report: 'تقرير', other: 'أخرى' };
const LANG_AR = { ar: 'عربي', en: 'إنجليزي', mixed: 'عربي وإنجليزي' };

const state = {
  sources: [],
  settings: { chatgpt_url: 'https://chatgpt.com/', folder_url: '' },
  mode: 'list',
  query: '',
  jobs: [],
  running: false,
  installPrompt: null,
};

/* ---------- toast ---------- */
let toastTimer = null;
function toast(msg, ms = 3500) {
  const el = $('#toast');
  el.textContent = msg;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, ms);
}

/* ---------- data ---------- */
async function refresh() {
  try {
    state.sources = await api.list();
  } catch (err) {
    if (err.code === 'NO_SETUP' || err.code === 'BAD_KEY') {
      $('#setup').hidden = false;
      $('#app').hidden = true;
      if (err.code === 'BAD_KEY') toast('لينك الإعداد مش شغال. اطلبي لينك جديد.', 7000);
      return;
    }
    toast(`مش قادرة أوصل للمكتبة: ${err.message}`, 6000);
    state.sources = [];
  }
  render();
}

function ready() {
  return state.sources.filter((s) => s.status === 'ready');
}

/** Open the original file (from Drive) in a new tab; must run inside a click handler. */
function openOriginal(id, page) {
  api.openOriginal(id, page).catch((err) => toast(`مقدرتش أفتح الملف: ${err.message}`, 6000));
}

/* ---------- rendering ---------- */
function shortAuthors(s) {
  const list = parseAuthors(s.authors);
  if (!list.length) return '';
  const fam = (a) => (a.includes(',') ? a.split(',')[0].trim() : a);
  if (list.length === 1) return fam(list[0]);
  if (list.length === 2) return `${fam(list[0])} و${fam(list[1])}`;
  return `${fam(list[0])} وآخرون`;
}

function matchesFilter(s, words) {
  if (!words.length) return true;
  const hay = normalizeText([s.id, s.title, parseAuthors(s.authors).join(' '), s.year, s.venue, s.keywords].join(' '));
  return words.every((w) => hay.includes(w));
}

function render() {
  const all = state.sources;
  const readyCount = ready().length;
  $('#count').textContent = readyCount ? `(${readyCount})` : '';
  const pages = ready().reduce((n, s) => n + (s.page_count || 0), 0);
  $('#stats').textContent = readyCount ? `${readyCount} مصدر · ${pages.toLocaleString('ar-EG')} صفحة جاهزة لـ ChatGPT` : '';
  $('#empty').hidden = all.length > 0 || state.mode === 'text';
  $('#list').hidden = state.mode !== 'list';
  $('#hits').hidden = state.mode !== 'text';
  if (state.mode === 'list') renderList();
}

function renderList() {
  const words = normalizeText(state.query).split(/\s+/).filter(Boolean);
  const list = $('#list');
  list.replaceChildren();
  const shown = state.sources.filter((s) => matchesFilter(s, words));
  if (state.sources.length && !shown.length) {
    list.append(h('p', { class: 'empty' }, 'مفيش مصدر بالاسم ده. جرّبي "جوه النصوص" عشان تدوّري في الكلام نفسه.'));
    return;
  }
  for (const s of shown) list.append(sourceItem(s));
}

function sourceItem(s) {
  const who = shortAuthors(s);
  const missing = s.status === 'ready' && (!parseAuthors(s.authors).length || !s.year);
  const meta = h('div', { class: 'meta' },
    who && h('span', {}, who),
    s.year && h('span', {}, s.year),
    s.venue && h('span', {}, s.venue),
    s.page_count ? h('span', {}, s.file_type === 'application/pdf' || !s.file_type ? `${s.page_count} صفحة` : `${s.page_count} جزء`) : null,
    s.language && h('span', { class: 'badge' }, LANG_AR[s.language] || s.language),
    s.kind && s.kind !== 'article' && h('span', { class: 'badge' }, KIND_AR[s.kind] || s.kind),
    s.ocr_pages ? h('span', { class: 'badge warn', title: 'الصفحات دي اتقرت بالـ OCR، ممكن يكون فيها أخطاء بسيطة' }, `OCR ${s.ocr_pages} صفحة`) : null,
    missing && h('span', { class: 'badge warn' }, 'البيانات ناقصة'),
    s.status !== 'ready' && h('span', { class: 'badge bad' }, 'الرفع ما كملش'),
  );
  const ops = h('div', { class: 'ops' },
    s.has_file && h('button', { class: 'op', type: 'button', onclick: () => openOriginal(s.id) }, icon(ICONS.open), 'افتحي'),
    s.status === 'ready' && h('button', { class: 'op', type: 'button', onclick: () => openEdit(s) }, icon(ICONS.edit), 'البيانات'),
    s.status === 'ready' && h('button', { class: 'op', type: 'button', onclick: () => openPrompt('summarize', [s.id]) }, icon(ICONS.chat), 'لخّصي'),
    h('button', { class: 'op del', type: 'button', onclick: () => confirmDelete(s) }, icon(ICONS.trash), 'امسحي'),
  );
  return h('article', { class: 'item' },
    h('div', { class: 'cell-id' }, h('span', { class: 'sid' }, s.id)),
    h('div', {}, h('div', { class: 'title', dir: 'auto' }, s.title || s.file_name || 'بدون عنوان'), meta),
    ops,
  );
}

let searchSeq = 0;
async function renderHits() {
  const box = $('#hits');
  const q = state.query.trim();
  if (!q) {
    box.replaceChildren(h('p', { class: 'empty' }, 'اكتبي كلمة أو جملة، وهدوّر عليها في كل صفحات كل المصادر.'));
    return;
  }
  const seq = ++searchSeq;
  box.replaceChildren(h('p', { class: 'hint' }, 'بدوّر…'));
  try {
    const res = await api.search(q, 25);
    if (seq !== searchSeq) return;
    if (!res.results.length) {
      box.replaceChildren(h('p', { class: 'empty' }, 'ملقيتش الكلام ده في المصادر. جرّبي كلمة تانية أو مرادف أو بالإنجليزي.'));
      return;
    }
    box.replaceChildren(...res.results.map((r) => h('div', { class: 'hit' },
      h('div', { class: 'head' },
        h('span', { class: 'sid' }, r.source_id),
        h('strong', { dir: 'auto' }, r.title),
        h('span', { class: 'where' }, [r.authors, r.year].filter(Boolean).join('، '), ` · ص ${r.page}`),
        h('button', { class: 'op', type: 'button', onclick: () => openOriginal(r.source_id, r.pdf_page) }, icon(ICONS.open), 'افتحي الصفحة'),
      ),
      h('blockquote', { dir: 'auto' }, r.excerpt),
    )));
  } catch (err) {
    box.replaceChildren(h('p', { class: 'empty' }, `حصلت مشكلة في البحث: ${err.message}`));
  }
}

/* ---------- uploads ---------- */
async function sha256(file) {
  const buf = await file.arrayBuffer();
  const digest = await crypto.subtle.digest('SHA-256', buf);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function makeJob(file) {
  const bar = h('span');
  const status = h('div', { class: 'status' }, 'مستني دوره…');
  const actions = h('div', { class: 'actions' });
  const el = h('div', { class: 'job' }, h('div', {}, h('div', { class: 'name', dir: 'auto' }, file.name), status), actions, h('div', { class: 'bar' }, bar));
  const job = {
    file, el, sourceId: null,
    set(text, pct) { status.textContent = text; if (pct !== undefined) bar.style.width = `${Math.max(2, Math.min(100, pct))}%`; },
    done(text) { el.classList.add('done'); this.set(text, 100); },
    skip(text) { el.classList.add('skip'); this.set(text, 100); },
    fail(text) { el.classList.add('error'); this.set(text); },
    actions,
  };
  return job;
}

function enqueue(files) {
  const list = [...files].filter((f) => f && f.size > 0);
  if (!list.length) return;
  const queue = $('#queue');
  queue.hidden = false;
  for (const file of list) {
    const job = makeJob(file);
    queue.prepend(job.el);
    state.jobs.push(job);
  }
  runQueue();
}

async function runQueue() {
  if (state.running) return;
  state.running = true;
  try {
    while (state.jobs.length) {
      const job = state.jobs.shift();
      await processJob(job);
    }
  } finally {
    state.running = false;
    stopOcr();
  }
}

async function processJob(job) {
  const { file } = job;
  const kind = fileKind(file);
  if (!kind) {
    job.fail('نوع الملف ده مش مدعوم. استخدمي PDF أو Word (docx) أو صورة.');
    return;
  }
  try {
    job.set('بقرا الملف…', 2);
    const hash = await sha256(file);
    const existing = await api.byHash(hash);
    const done = existing.find((s) => s.status === 'ready');
    if (done) {
      job.skip(`الملف ده موجود قبل كده باسم ${done.id}، مش هضيفه تاني.`);
      return;
    }
    // Unfinished copies: remove only stale ones (another window may still be uploading a fresh one).
    for (const half of existing) {
      const age = Date.now() - Date.parse(half.created_at || 0);
      if (age < 30 * 60 * 1000) {
        job.skip(`الملف ده بيترفع دلوقتي في شباك تاني (${half.id}).`);
        return;
      }
      await api.remove(half.id).catch(() => {});
    }

    const extracted = await extractFile(file, {
      onProgress: ({ stage, page, total }) => {
        const pct = 5 + Math.round((60 * page) / Math.max(1, total));
        if (stage === 'ocr') job.set(`بقرا الصفحات المتصوّرة بالـ OCR: خلصت ${page} من ${total}… ممكن تاخد شوية`, pct);
        else job.set(`بطلّع النص (صفحة ${page} من ${total})`, pct);
      },
    });
    const totalChars = extracted.pages.reduce((n, p) => n + p.text.replace(/\s/g, '').length, 0);
    if (totalChars < 20) throw new Error('مقدرتش أطلّع أي كلام من الملف ده.');

    job.set('بدوّر على بيانات المرجع (المؤلفين والسنة)…', 67);
    const { meta } = await buildMetadata(extracted, file.name);
    const labels = detectPageLabels(extracted.pages, meta.page_range);

    const source = await api.create({ ...meta, file: { name: file.name, type: file.type || '', size: file.size, hash } });
    job.sourceId = source.id;

    job.set('برفع الملف…', 70);
    await api.uploadFile(source.id, file, (p) => job.set('برفع الملف…', 70 + Math.round(10 * p)));

    const pages = extracted.pages;
    const BATCH = 20;
    for (let i = 0; i < pages.length; i += BATCH) {
      const batch = pages.slice(i, i + BATCH).map((p, k) => ({
        page: p.page,
        label: labels[i + k] || '',
        text: p.text,
        ocr: p.ocr,
        index: indexText(p.text),
      }));
      await api.savePages(source.id, batch);
      job.set(`بحفظ النص للبحث… (${Math.min(i + BATCH, pages.length)} من ${pages.length})`, 80 + Math.round((18 * Math.min(i + BATCH, pages.length)) / pages.length));
    }
    const final = await api.complete(source.id, { language: meta.language });
    const ocrNote = final.ocr_pages ? ` (${final.ocr_pages} صفحة بالـ OCR)` : '';
    const failed = extracted.ocrFailed || [];
    const blank = extracted.pages.filter((p) => p.text.replace(/\s/g, '').length < 20 && !failed.includes(p.page)).map((p) => p.page);
    const failNote = (failed.length ? ` ⚠ مقدرتش أقرا الصفحات: ${failed.join('، ')}` : '')
      + (blank.length ? ` · صفحات فاضية أو صور من غير كلام: ${blank.length > 8 ? `${blank.length} صفحة` : blank.join('، ')}` : '');
    job.done(`اتضاف ✓ ${final.id}: ${final.title}${ocrNote}${failNote}`);
    const incomplete = !parseAuthors(final.authors).length || !final.year;
    job.actions.append(h('button', { class: 'btn small', type: 'button', onclick: () => openEdit(final) }, incomplete ? 'كمّلي البيانات' : 'راجعي البيانات'));
    await refresh();
  } catch (err) {
    console.error(err);
    if (job.sourceId) {
      // The save may have finished even though its answer got lost: check before removing anything.
      let saved;
      try {
        saved = await api.get(job.sourceId);
      } catch {
        saved = undefined; // could not check (network): never delete on a guess
      }
      if (saved && saved.status === 'ready') {
        job.done(`اتضاف ✓ ${saved.id}: ${saved.title}`);
        await refresh();
        return;
      }
      if (saved) await api.remove(job.sourceId).catch(() => {});
    }
    job.fail(`ما اتضافش: ${err.message || err}`);
    job.actions.replaceChildren(h('button', {
      class: 'btn small', type: 'button',
      onclick: () => { job.el.classList.remove('error'); job.actions.replaceChildren(); job.sourceId = null; state.jobs.push(job); runQueue(); },
    }, 'حاولي تاني'));
  }
}

/* ---------- edit dialog ---------- */
let editing = null;

function formMeta(form) {
  const f = new FormData(form);
  return {
    title: f.get('title') || '',
    authors: String(f.get('authors') || '').split('\n').map((a) => a.trim()).filter(Boolean),
    year: f.get('year') || '',
    kind: f.get('kind') || 'article',
    venue: f.get('venue') || '',
    volume: f.get('volume') || '',
    issue: f.get('issue') || '',
    page_range: f.get('page_range') || '',
    publisher: f.get('publisher') || '',
    doi: String(f.get('doi') || '').trim().replace(/^https?:\/\/(dx\.)?doi\.org\//i, ''),
    keywords: f.get('keywords') || '',
    abstract: f.get('abstract') || '',
    notes: f.get('notes') || '',
  };
}

function updateRefPreview() {
  const form = $('#form-edit');
  $('#ref-preview').textContent = `المرجع بصيغة APA: ${apaReference(formMeta(form))}`;
}

function openEdit(s) {
  editing = s;
  const form = $('#form-edit');
  $('#edit-id').textContent = s.id;
  const set = (name, value) => { form.elements[name].value = value || ''; };
  set('title', s.title);
  set('authors', parseAuthors(s.authors).join('\n'));
  for (const k of ['year', 'kind', 'venue', 'volume', 'issue', 'page_range', 'publisher', 'doi', 'keywords', 'abstract', 'notes']) set(k, s[k]);
  if (!form.elements.kind.value) form.elements.kind.value = 'article';
  updateRefPreview();
  $('#dlg-edit').showModal();
}

async function fetchDoi() {
  const form = $('#form-edit');
  const doi = form.elements.doi.value.trim().replace(/^https?:\/\/(dx\.)?doi\.org\//i, '');
  if (!doi) { toast('اكتبي الـ DOI الأول'); return; }
  const btn = $('#btn-doi');
  btn.disabled = true;
  btn.textContent = 'بجيب…';
  const forSource = editing;
  const cr = await crossrefLookup(doi);
  // The dialog may have been closed or switched to another source while waiting.
  if (editing !== forSource || !$('#dlg-edit').open || form.elements.doi.value.trim().replace(/^https?:\/\/(dx\.)?doi\.org\//i, '') !== doi) {
    btn.disabled = false;
    btn.textContent = 'جيبي البيانات';
    return;
  }
  btn.disabled = false;
  btn.textContent = 'جيبي البيانات';
  if (!cr) { toast('ملقيتش بيانات للـ DOI ده'); return; }
  const set = (name, value) => { if (value) form.elements[name].value = value; };
  set('title', cr.title);
  if (cr.authors.length) form.elements.authors.value = cr.authors.join('\n');
  for (const k of ['year', 'kind', 'venue', 'volume', 'issue', 'page_range', 'publisher', 'doi']) set(k, cr[k]);
  if (!form.elements.abstract.value) set('abstract', cr.abstract);
  updateRefPreview();
  toast('اتملت البيانات من الـ DOI. راجعيها واضغطي حفظ.');
}

async function saveEdit(ev) {
  if (ev.submitter && ev.submitter.value !== 'save') return;
  ev.preventDefault();
  if (!editing) return;
  const form = $('#form-edit');
  if (!form.reportValidity()) return;
  try {
    await api.update(editing.id, formMeta(form));
    $('#dlg-edit').close();
    toast('اتحفظت البيانات ✓');
    await refresh();
  } catch (err) {
    toast(`ما اتحفظش: ${err.message}`, 6000);
  }
}

/* ---------- delete ---------- */
function confirmDelete(s) {
  $('#confirm-title').textContent = `تمسحي ${s.id}؟`;
  $('#confirm-text').textContent = `«${s.title || s.file_name}» هيتمسح من المكتبة ومن ChatGPT، والملف الأصلي كمان. مفيش رجوع بعدها.`;
  const dlg = $('#dlg-confirm');
  dlg.returnValue = '';
  dlg.onclose = async () => {
    if (dlg.returnValue !== 'ok') return;
    try {
      await api.remove(s.id);
      toast(`اتمسح ${s.id}`);
      await refresh();
    } catch (err) {
      toast(`ما اتمسحش: ${err.message}`, 6000);
    }
  };
  dlg.showModal();
}

/* ---------- prompts for ChatGPT ---------- */
const TEMPLATES = [
  {
    id: 'ask', title: 'اسألي سؤال من مصادرك', desc: 'إجابة من مصادرك بس، مع المصدر ورقم الصفحة',
    topic: { label: 'السؤال', placeholder: 'مثال: إيه أكتر المناهج اللي استخدمتها الدراسات في موضوع…؟' },
    build: (c) => `${c.use} للإجابة عن السؤال التالي من مصادري فقط:\n${c.topic}\n\nابحث في المكتبة أكثر من مرة بصياغات مختلفة (بالعربية والإنجليزية ومرادفات)، واقرأ الصفحات المهمة قبل الإجابة. اذكر بعد كل معلومة المصدر ورقم الصفحة بصيغة (المؤلف، السنة، ص). إذا لم تجد المعلومة في المصادر فقل ذلك بوضوح، وافصل تحليلك عن كلام المصادر.`,
  },
  {
    id: 'summarize', title: 'لخّصي مصدر', desc: 'ملخص منظّم لمصدر واحد، بأرقام الصفحات', sources: 'one',
    build: (c) => `${c.use} واقرأ المصدر ${c.list} كاملاً (كل صفحاته)، ثم لخّصه بالعربية في هذه النقاط: مشكلة البحث وأهدافه، الأسئلة أو الفروض، المنهج، العينة والأدوات، أهم النتائج، التوصيات، وحدود الدراسة. اذكر رقم الصفحة بعد كل نقطة بصيغة (المؤلف، السنة، ص).`,
  },
  {
    id: 'topic', title: 'مصادرك قالت إيه عن موضوع', desc: 'كل مصدر قال إيه، وفين الاتفاق والاختلاف',
    topic: { label: 'الموضوع', placeholder: 'مثال: أثر التعلم النشط على التفكير الناقد' },
    build: (c) => `${c.use} وابحث في كل مصادري عن موضوع: «${c.topic}».\nابحث أكثر من مرة بكلمات عربية وإنجليزية ومرادفات، واقرأ الصفحات ذات الصلة. اعرض ما يقوله كل مصدر عن الموضوع مع اقتباس قصير ورقم الصفحة، ثم لخّص أوجه الاتفاق والاختلاف بين المصادر، وما الذي لم تتناوله.`,
  },
  {
    id: 'table', title: 'جدول دراسات سابقة', desc: 'جدول مقارن، وبعده الفجوة البحثية', sources: 'many-optional',
    topic: { label: 'الموضوع', placeholder: 'مثال: استراتيجيات التعلم النشط' },
    build: (c) => `${c.use} واعمل جدول دراسات سابقة عن «${c.topic}» من مصادري فقط${c.list ? ` (المصادر: ${c.list})` : ''}.\nأعمدة الجدول: المصدر (المؤلف، السنة)، الهدف، المنهج، العينة، الأدوات، أهم النتائج، أرقام الصفحات.\nبعد الجدول اكتب تعقيباً على الدراسات السابقة يوضح أوجه الاستفادة منها والفجوة البحثية.`,
  },
  {
    id: 'quotes', title: 'اقتباسات بأرقام الصفحات', desc: 'نصوص حرفية جاهزة للاستشهاد',
    topic: { label: 'الموضوع', placeholder: 'مثال: تعريف التفكير الناقد' },
    build: (c) => `${c.use} واستخرج من مصادري اقتباسات حرفية مهمة عن «${c.topic}».\nلكل اقتباس: النص كما هو بين علامتي تنصيص دون أي تعديل، ثم الاستشهاد بصيغة APA داخل النص مع رقم الصفحة. اقرأ الصفحة كاملة قبل الاقتباس للتأكد من دقة النص.`,
  },
  {
    id: 'compare', title: 'قارني بين مصادر', desc: 'مقارنة بين مصدرين أو أكتر', sources: 'many',
    build: (c) => `${c.use} واقرأ المصادر التالية: ${c.list}، ثم قارن بينها من حيث: الهدف، المنهج، العينة، الأدوات، النتائج، ونقاط الاتفاق والاختلاف. اذكر أرقام الصفحات لكل نقطة.`,
  },
  {
    id: 'write', title: 'ساعديني أكتب فقرة', desc: 'فقرة أكاديمية مدعومة بمصادرك',
    topic: { label: 'الفكرة أو العنوان', placeholder: 'مثال: أهمية تنمية التفكير الناقد في المرحلة الثانوية' },
    build: (c) => `${c.use} وساعدني في كتابة فقرة أكاديمية (حوالي 250 كلمة) عن: «${c.topic}».\nادعم كل فكرة بمصدر من مكتبتي مع الاستشهاد بصيغة APA ورقم الصفحة، ولا تستخدم معلومات من خارج المصادر إلا إذا وضّحت ذلك.`,
  },
  {
    id: 'refs', title: 'قائمة المراجع APA', desc: 'قائمة مراجع جاهزة للرسالة', sources: 'many-optional',
    build: (c) => `${c.use} واكتب قائمة المراجع بصيغة APA (الإصدار السابع) ${c.list ? `للمصادر: ${c.list}` : 'لكل المصادر الموجودة في الفهرس'}. انقل المراجع من سطر «APA» في ملف الفهرس كما هي، ولا تخترع أي بيانات، ورتّب القائمة أبجدياً.`,
  },
];

let currentTemplate = null;
let chosen = new Set();

function renderPromptCards() {
  const grid = $('#prompt-grid');
  grid.replaceChildren(...TEMPLATES.map((t) => h('button', { class: 'prompt-card', type: 'button', onclick: () => openPrompt(t.id) },
    h('strong', {}, t.title), h('span', {}, t.desc))));
}

function promptText() {
  const t = currentTemplate;
  const ids = [...chosen];
  const byId = new Map(state.sources.map((s) => [s.id, s]));
  const list = ids.map((id) => {
    const s = byId.get(id);
    return s ? `${id} («${s.title}»)` : id;
  }).join('، ');
  return t.build({ use: 'اعتمد على مصادري في مكتبة المشروع (فولدر «مصادر ChatGPT»، وابدأ بملف «S000 — فهرس المصادر»)', topic: $('#prompt-topic').value.trim(), list });
}

function renderPicker() {
  const t = currentTemplate;
  const box = $('#prompt-sources');
  const words = normalizeText($('#prompt-filter').value).split(/\s+/).filter(Boolean);
  const type = t.sources === 'one' ? 'radio' : 'checkbox';
  box.replaceChildren(...ready().filter((s) => matchesFilter(s, words)).map((s) => h('label', {},
    h('input', {
      type, name: 'src', value: s.id, checked: chosen.has(s.id),
      onchange: (e) => {
        if (type === 'radio') chosen = new Set([s.id]);
        else if (e.target.checked) chosen.add(s.id); else chosen.delete(s.id);
        $('#prompt-preview').textContent = promptText();
      },
    }),
    h('span', {}, h('span', { class: 'sid' }, s.id), ' ', h('span', { dir: 'auto' }, s.title), h('small', {}, `  ${[shortAuthors(s), s.year].filter(Boolean).join('، ')}`)),
  )));
}

function openPrompt(id, preselect = []) {
  currentTemplate = TEMPLATES.find((t) => t.id === id);
  chosen = new Set(preselect);
  const t = currentTemplate;
  $('#prompt-title').textContent = t.title;
  $('#prompt-help').textContent = t.desc;
  $('#prompt-topic-wrap').hidden = !t.topic;
  if (t.topic) {
    $('#prompt-topic-label').textContent = t.topic.label;
    $('#prompt-topic').placeholder = t.topic.placeholder;
    $('#prompt-topic').value = '';
  }
  $('#prompt-sources-wrap').hidden = !t.sources;
  if (t.sources) {
    $('#prompt-sources-label').textContent = t.sources === 'one' ? 'اختاري المصدر' : t.sources === 'many' ? 'اختاري مصدرين أو أكتر' : 'اختاري مصادر (أو سيبيها فاضية = كل المصادر)';
    $('#prompt-filter').value = '';
    renderPicker();
  }
  $('#prompt-preview').textContent = promptText();
  $('#dlg-prompt').showModal();
  if (t.topic) $('#prompt-topic').focus();
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const ta = h('textarea', { style: 'position:fixed;opacity:0' });
    ta.value = text;
    document.body.append(ta);
    ta.select();
    const ok = document.execCommand('copy');
    ta.remove();
    return ok;
  }
}

async function submitPrompt(ev) {
  if (ev.submitter && ev.submitter.value !== 'go') return;
  ev.preventDefault();
  const t = currentTemplate;
  if (t.topic && !$('#prompt-topic').value.trim()) { toast(`اكتبي ${t.topic.label} الأول`); return; }
  if (t.sources === 'one' && chosen.size !== 1) { toast('اختاري مصدر'); return; }
  if (t.sources === 'many' && chosen.size < 2) { toast('اختاري مصدرين على الأقل'); return; }
  const ok = await copyText(promptText());
  $('#dlg-prompt').close();
  window.open(state.settings.chatgpt_url || 'https://chatgpt.com/', '_blank', 'noopener');
  toast(ok ? 'الأمر اتنسخ ✓ الصقيه في ChatGPT بـ Ctrl + V واضغطي إرسال' : 'افتحي "شوفي نص الأمر" وانسخيه بإيدك', 7000);
}

/* ---------- settings ---------- */
async function loadSettings() {
  try {
    state.settings = { ...state.settings, ...(await api.settings()) };
  } catch { /* keep defaults */ }
  $('#btn-chatgpt').href = state.settings.chatgpt_url || 'https://chatgpt.com/';
}

async function openSettings() {
  const form = $('#form-settings');
  form.elements.chatgpt_url.value = state.settings.chatgpt_url || '';
  form.elements.folder_url.value = state.settings.folder_url || '';
  $('#btn-folder').href = state.settings.folder_url || '#';
  $('#settings-info').textContent = '';
  api.health().then((hl) => {
    $('#settings-info').textContent = `${hl.sources} مصدر · ${hl.pages} صفحة`;
  }).catch(() => {});
  $('#dlg-settings').showModal();
}

async function saveSettings(ev) {
  if (ev.submitter && ev.submitter.value !== 'save') return;
  ev.preventDefault();
  const form = $('#form-settings');
  const next = { chatgpt_url: form.elements.chatgpt_url.value.trim() || 'https://chatgpt.com/' };
  try {
    await api.saveSettings(next);
    state.settings = { ...state.settings, ...next };
    $('#btn-chatgpt').href = state.settings.chatgpt_url;
    $('#dlg-settings').close();
    toast('اتحفظت الإعدادات ✓');
  } catch (err) {
    toast(`ما اتحفظتش: ${err.message}`, 6000);
  }
}

/* ---------- wiring ---------- */
function setMode(mode) {
  state.mode = mode;
  for (const b of document.querySelectorAll('.seg button')) b.setAttribute('aria-selected', String(b.dataset.mode === mode));
  $('#q').placeholder = mode === 'list' ? 'دوّري بالعنوان أو المؤلف أو السنة' : 'دوّري على كلمة أو جملة جوه كل الصفحات';
  render();
  if (mode === 'text') renderHits();
}

function init() {
  const drop = $('#drop');
  const input = $('#file-input');
  drop.addEventListener('click', (e) => { if (!e.target.closest('a')) input.click(); });
  $('#btn-pick').addEventListener('click', (e) => { e.stopPropagation(); input.click(); });
  input.addEventListener('change', () => { enqueue(input.files); input.value = ''; });

  let depth = 0;
  window.addEventListener('dragenter', (e) => { e.preventDefault(); depth++; drop.classList.add('over'); });
  window.addEventListener('dragleave', () => { depth = Math.max(0, depth - 1); if (!depth) drop.classList.remove('over'); });
  window.addEventListener('dragover', (e) => e.preventDefault());
  window.addEventListener('drop', (e) => {
    e.preventDefault();
    depth = 0;
    drop.classList.remove('over');
    if (e.dataTransfer && e.dataTransfer.files.length) enqueue(e.dataTransfer.files);
  });

  let timer = null;
  $('#q').addEventListener('input', (e) => {
    state.query = e.target.value;
    clearTimeout(timer);
    timer = setTimeout(() => (state.mode === 'text' ? renderHits() : renderList()), state.mode === 'text' ? 350 : 120);
  });
  for (const b of document.querySelectorAll('.seg button')) b.addEventListener('click', () => setMode(b.dataset.mode));

  $('#form-edit').addEventListener('submit', saveEdit);
  $('#form-edit').addEventListener('input', updateRefPreview);
  $('#btn-doi').addEventListener('click', fetchDoi);
  $('#form-prompt').addEventListener('submit', submitPrompt);
  $('#prompt-topic').addEventListener('input', () => { $('#prompt-preview').textContent = promptText(); });
  $('#prompt-filter').addEventListener('input', renderPicker);
  $('#btn-settings').addEventListener('click', openSettings);
  $('#form-settings').addEventListener('submit', saveSettings);

  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    state.installPrompt = e;
    $('#btn-install').hidden = false;
  });
  $('#btn-install').addEventListener('click', async () => {
    if (!state.installPrompt) return;
    state.installPrompt.prompt();
    await state.installPrompt.userChoice.catch(() => null);
    state.installPrompt = null;
    $('#btn-install').hidden = true;
  });
  window.addEventListener('appinstalled', () => { $('#btn-install').hidden = true; toast('اتثبّت ✓ هتلاقي أيقونة المكتبة على سطح المكتب'); });
  window.addEventListener('beforeunload', (e) => {
    if (state.running) { e.preventDefault(); e.returnValue = ''; }
  });

  if ('serviceWorker' in navigator) navigator.serviceWorker.register('./sw.js').catch(() => {});

  $('#btn-copy-folder').addEventListener('click', async () => {
    const ok = await copyText($('#form-settings').elements.folder_url.value);
    toast(ok ? 'اللينك اتنسخ ✓' : 'انسخيه بإيدك');
  });
  $('#form-setup').addEventListener('submit', (ev) => {
    ev.preventDefault();
    if (adoptSetupText($('#setup-link').value)) start();
    else toast('ده مش لينك إعداد المكتبة. اتأكدي إنك نسختيه كله.', 6000);
  });

  renderPromptCards();
  adoptSetupFromUrl();
  start();
}

/** Show the library, or the one-time setup screen when this device is not connected yet. */
function start() {
  const ready = Boolean(getConfig());
  $('#setup').hidden = ready;
  $('#app').hidden = !ready;
  $('#btn-settings').hidden = !ready;
  $('#btn-chatgpt').hidden = !ready;
  if (!ready) return;
  loadSettings();
  refresh();
}

init();
