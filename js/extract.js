// Turn an uploaded file into page texts. PDF via pdf.js (with OCR for scanned or broken pages),
// Word via mammoth, plain text, and images via OCR.
import { assessPageText } from './textnorm.js';
import { ocrPdfPage, ocrImage, ocrConcurrency } from './ocr.js';

const PDFJS = new URL('../vendor/pdfjs/', import.meta.url).href;
let pdfjsPromise = null;

function loadPdfjs() {
  if (!pdfjsPromise) {
    pdfjsPromise = import(`${PDFJS}pdf.min.mjs`).then((lib) => {
      lib.GlobalWorkerOptions.workerSrc = `${PDFJS}pdf.worker.mjs`; // patched copy, see scripts/copy-vendor.mjs
      return lib;
    });
  }
  return pdfjsPromise;
}

/** NFKC, and no invisible direction marks (OCR and some PDFs insert LRM/RLM and bidi embeddings). */
export function cleanText(s) {
  return String(s || '').normalize('NFKC').replace(/[\u200E\u200F\u202A-\u202E\u2066-\u2069\u061C\uFEFF]/g, '');
}

// Arabic letters including presentation forms (raw PDF glyph text is often in those ranges).
const ARABIC = /[\u0600-ۿݐ-ݿࢠ-ࣿ\uFB50-\uFDFF\uFE70-\uFEFF]/g;
const LATIN = /[A-Za-z]/g;

function isRtlLine(items) {
  let ar = 0;
  let la = 0;
  for (const it of items) {
    ar += (it.s.match(ARABIC) || []).length;
    la += (it.s.match(LATIN) || []).length;
  }
  return ar > la;
}

/**
 * Text of one pdf.js page. pdf.js "normalisation" is turned off on purpose: with it on, Arabic
 * ligature glyphs (e.g. \uFCCF) come out reversed when a PDF draws each glyph separately (common
 * for Chrome and some Word exports). We order the raw glyphs by position ourselves and only then
 * expand ligatures and presentation forms with NFKC.
 */
export async function readPageText(page) {
  const content = await page.getTextContent({ disableNormalization: true });
  const built = buildPageText(content.items);
  // NFKC turns isolated mark forms (e.g. U+FE7C shadda) into "space + mark"; drop that space.
  const clean = (s) => cleanText(s).replace(SPACE_BEFORE_MARK, '$1');
  return {
    text: clean(built.text),
    lines: built.lines.map((l) => ({ ...l, text: clean(l.text) })),
  };
}

/**
 * Rebuild readable lines from pdf.js text items. Items keep their stream order (which follows
 * columns in most PDFs); a new line starts when the baseline moves. Inside a line, items are
 * ordered by x: right-to-left for Arabic lines.
 */
export function buildPageText(items) {
  const lines = [];
  let cur = null;
  for (const it of items) {
    if (!it || typeof it.str !== 'string') continue;
    if (!it.str.trim()) {
      // An explicit space glyph is a word break even when the gap is tiny (justified Arabic text).
      // (Zero-width "spaces" that some PDFs emit around diacritics are not word breaks.)
      if (cur && it.str.length && !it.hasEOL && it.transform && (it.width || 0) > 0.5) {
        cur.items.push({ s: ' ', x: it.transform[4], y: it.transform[5], w: it.width || 0, h: cur.h, space: true });
      }
      if (it.hasEOL && cur) cur.eol = true;
      continue;
    }
    const t = it.transform;
    const h = Math.hypot(t[2], t[3]) || it.height || 10;
    const item = { s: it.str, x: t[4], y: t[5], w: it.width || 0, h };
    const sameLine = cur && !cur.eol && Math.abs(item.y - cur.y) <= Math.max(2, 0.45 * Math.min(h, cur.h));
    if (sameLine) {
      cur.items.push(item);
      cur.h = Math.max(cur.h, h);
    } else {
      cur = { y: item.y, h, items: [item], eol: false };
      lines.push(cur);
    }
    if (it.hasEOL) cur.eol = true;
  }

  const out = [];
  for (const line of lines) {
    const rtl = isRtlLine(line.items);
    const sorted = orderLine(line.items, rtl);
    let text = '';
    let prev = null; // previous letter (marks are skipped when measuring gaps)
    for (const it of sorted) {
      if (it.space) { // explicit space glyph
        if (text && !/\s$/.test(text)) text += ' ';
        continue;
      }
      const isMark = MARK_ONLY.test(it.s);
      if (prev && !isMark) {
        // Distance between the two boxes, whichever side the next one is on (runs can flip direction).
        const gap = Math.max(it.x - (prev.x + prev.w), prev.x - (it.x + it.w));
        const needsSpace = gap > 0.1 * Math.min(prev.h, it.h) && !/\s$/.test(text) && !/^\s/.test(it.s)
          && !COMBINING_START.test(it.s);
        if (needsSpace) text += ' ';
      }
      text += it.s;
      if (!isMark) prev = it;
    }
    const clean = text.replace(/\s+/g, ' ').replace(SPACE_BEFORE_MARK, '$1').trim();
    out.push({ text: rtl ? fixMirroredBrackets(clean) : clean, size: line.h });
  }

  // Join lines; mend words hyphenated across line ends ("experi-\nment"), but keep the hyphen
  // in compounds ("lecture-\nbased", "think-\npair-share").
  let joined = '';
  for (let i = 0; i < out.length; i++) {
    const t = out[i].text;
    if (!t) continue;
    if (joined && /[A-Za-z]-$/.test(joined) && /^[a-z]/.test(t)) {
      const right = t.split(/[\s,.;:)]/)[0];
      const keep = right.includes('-') || COMPOUND_TAIL.test(right);
      joined = (keep ? joined : joined.slice(0, -1)) + t;
    } else {
      joined += (joined ? '\n' : '') + t;
    }
  }
  return { text: joined, lines: out.filter((l) => l.text) };
}

const AR_LETTER_ITEM = /[ء-يٮ-ۓۺ-ۿݐ-ݿ\uFB50-\uFDFF\uFE70-\uFEFC]/;
const LTR_ITEM = /[A-Za-zÀ-ɏ0-9٠-٩۰-۹]/;

function itemDir(s) {
  if (AR_LETTER_ITEM.test(s)) return 'R';
  if (LTR_ITEM.test(s)) return 'L'; // Latin words and all digits (numbers read left to right)
  return 'N';
}

/**
 * Inside an Arabic line, a number or English word drawn glyph by glyph must keep its own
 * left-to-right order (and the reverse inside an English line). Reverses each embedded run
 * of the opposite direction, with neutral items allowed between its letters.
 */
function restoreEmbeddedRuns(list, rtl) {
  const other = rtl ? 'L' : 'R';
  const LATIN = /[A-Za-zÀ-ɏ]/;
  const NUM_JOIN = /^[\s]*[.,:/%٫٬][\s]*$/; // separators inside one number: 12.5, 3/4, 1,000
  let i = 0;
  while (i < list.length) {
    if (itemDir(list[i].s) !== other) { i++; continue; }
    // Unicode bidi: Latin words keep spaces and numbers inside their run; a number on its own only
    // joins across number separators, so «45 – 2021» stays two numbers in Arabic reading order.
    let latinRun = !rtl || LATIN.test(list[i].s);
    let j = i;
    let k = i + 1;
    while (k < list.length) {
      const s = list[k].s;
      const d = itemDir(s);
      if (d === other) {
        if (LATIN.test(s)) latinRun = true; // a number next to an English word joins it: «(Bandura, 1997)»
        j = k;
        k++;
      } else if (d === 'N') {
        if (latinRun || NUM_JOIN.test(s)) { k++; continue; }
        // Numbers alone: cross other punctuation only when an English word follows («Smith, 2021»).
        let m = k;
        while (m < list.length && itemDir(list[m].s) === 'N') m++;
        if (m < list.length && LATIN.test(list[m].s)) { k = m; continue; }
        break;
      } else break;
    }
    if (rtl && latinRun) {
      // Brackets enclosing an English citation belong to it: «(Bandura, 1997)».
      if (i > 0 && /^[)\]]$/.test(list[i - 1].s)) i--;
      if (j + 1 < list.length && /^[(\[]$/.test(list[j + 1].s)) j++;
      for (let x = i; x <= j; x++) list[x].ltr = true;
    }
    if (j > i) {
      const run = list.slice(i, j + 1).reverse();
      list.splice(i, run.length, ...run);
    }
    i = j + 1;
  }
}

/**
 * Some PDFs store mirrored bracket glyphs in Arabic text («)٦٠(» for «(٦٠)»), others don't.
 * Decide per line: flip the brackets only when they come out inverted and flipping balances them.
 */
export function fixMirroredBrackets(line) {
  const MIRROR = { '(': ')', ')': '(', '[': ']', ']': '[' };
  const depthOk = (s) => {
    let d = 0;
    for (const c of s) {
      if (c === '(' || c === '[') d++;
      else if (c === ')' || c === ']') { d--; if (d < 0) return false; }
    }
    return true;
  };
  if (!/[()[\]]/.test(line) || depthOk(line)) return line;
  // Only lines holding both an opening and a closing bracket can be judged: a lone «)» may close
  // a bracket opened on the previous line.
  if (!((/\(/.test(line) && /\)/.test(line)) || (/\[/.test(line) && /\]/.test(line)))) return line;
  const flipped = line.replace(/[()[\]]/g, (c) => MIRROR[c]);
  return depthOk(flipped) ? flipped : line;
}

// Arabic diacritics (and presentation-form marks) drawn as separate glyphs must not get a space before them.
const COMBINING_START = /^[ً-ٰٟۖ-ۭ\uFE70-\uFE7F̀-ͯ]/;
const MARK_ONLY = /^[ً-ٰٟۖ-ۭ\uFE70-\uFE7F̀-ͯ]+$/;

/**
 * Reading order of the items on one line. Letters are ordered by position (right edge first for
 * Arabic, where a glyph starts); each separately drawn diacritic is attached right after the
 * letter its centre sits over, since PDFs give marks unreliable widths.
 */
function orderLine(items, rtl) {
  const bases = [];
  const marks = [];
  for (const it of items) (MARK_ONLY.test(it.s) ? marks : bases).push(it);
  bases.sort(rtl ? (a, b) => (b.x + b.w) - (a.x + a.w) : (a, b) => a.x - b.x);
  restoreEmbeddedRuns(bases, rtl);
  if (!marks.length || !bases.length) return bases.length ? bases : marks;
  const after = bases.map(() => []);
  for (const m of marks) {
    const cx = m.x + (m.w || 0) / 2;
    let best = 0;
    let bestDist = Infinity;
    for (let i = 0; i < bases.length; i++) {
      const b = bases[i];
      const dist = cx >= b.x && cx <= b.x + b.w ? 0 : Math.min(Math.abs(cx - b.x), Math.abs(cx - (b.x + b.w)));
      if (dist < bestDist) { bestDist = dist; best = i; }
    }
    after[best].push(m);
  }
  const out = [];
  bases.forEach((b, i) => { out.push(b, ...after[i]); });
  return out;
}
const SPACE_BEFORE_MARK = /\s+([ً-ٰٟۖ-ۭ̀-ͯ])/g;
const COMPOUND_TAIL = /^(based|oriented|related|level|term|scale|centered|centred|specific|making|solving|being|like|free|wide|aware|driven|focused|dependent|reported|assessed|order|year|old|time|up|out|in|on)$/;

function plainLines(text, max = 40) {
  return String(text || '').split('\n').map((t) => t.trim()).filter(Boolean).slice(0, max).map((t) => ({ text: t, size: 0 }));
}

/**
 * Extract a PDF. onProgress({stage: 'text'|'ocr', page, total}).
 * Returns { pages: [{page, text, ocr, edgeLines, pdfLabel}], info, firstLines, numPages }.
 * firstLines: page 1 lines with font sizes (size 0 when the page was read by OCR).
 */
export async function extractPdf(file, { onProgress, allowOcr = true } = {}) {
  const pdfjs = await loadPdfjs();
  const data = new Uint8Array(await file.arrayBuffer());
  const task = pdfjs.getDocument({
    data,
    cMapUrl: `${PDFJS}cmaps/`,
    cMapPacked: true,
    standardFontDataUrl: `${PDFJS}standard_fonts/`,
    wasmUrl: `${PDFJS}wasm/`,
    isEvalSupported: false,
  });
  const doc = await task.promise;
  try {
    const total = doc.numPages;
    const meta = await doc.getMetadata().catch(() => null);
    const pdfLabels = await doc.getPageLabels().catch(() => null);
    const pages = [];
    const ocrFailed = [];
    const needOcr = [];
    let firstLines = [];
    // Pass 1: the text layer of every page.
    for (let i = 1; i <= total; i++) {
      onProgress && onProgress({ stage: 'text', page: i, total });
      const page = await doc.getPage(i);
      const built = await readPageText(page);
      const quality = assessPageText(built.text);
      if (i === 1) firstLines = built.lines.slice(0, 40);
      const edge = built.lines.length > 4 ? [...built.lines.slice(0, 2), ...built.lines.slice(-2)] : built.lines;
      pages.push({
        page: i,
        text: built.text,
        ocr: false,
        edgeLines: edge.map((l) => l.text),
        pdfLabel: pdfLabels ? String(pdfLabels[i - 1] || '') : '',
      });
      if (!quality.ok && allowOcr) needOcr.push({ index: i - 1, reason: quality.reason });
      page.cleanup();
    }
    // Pass 2: OCR for scanned or broken pages, several at a time.
    let done = 0;
    const ocrOne = async ({ index, reason }) => {
      const p = pages[index];
      try {
        const page = await doc.getPage(p.page);
        const ocrText = cleanText(await ocrPdfPage(page)).replace(/[ \t]+\n/g, '\n').trim();
        page.cleanup();
        const ocrLen = ocrText.replace(/\s/g, '').length;
        const oldLen = p.text.replace(/\s/g, '').length;
        if (ocrLen > 0 && (reason !== 'no-text' || ocrLen > oldLen)) {
          p.text = ocrText;
          p.ocr = true;
          p.edgeLines = ocrText.split('\n').filter(Boolean).filter((_, k, arr) => k < 2 || k >= arr.length - 2);
        }
      } catch (err) {
        ocrFailed.push(p.page);
        console.warn('OCR failed on page', p.page, err);
      }
      done++;
      onProgress && onProgress({ stage: 'ocr', page: done, total: needOcr.length });
    };
    const queue = [...needOcr];
    const lanes = Array.from({ length: Math.min(ocrConcurrency(), queue.length) }, async () => {
      while (queue.length) await ocrOne(queue.shift());
    });
    if (lanes.length) {
      onProgress && onProgress({ stage: 'ocr', page: 0, total: needOcr.length });
      await Promise.all(lanes);
    }
    if (pages[0] && pages[0].ocr) firstLines = plainLines(pages[0].text);
    ocrFailed.sort((a, b) => a - b);
    return { pages, info: (meta && meta.info) || {}, firstLines, numPages: total, ocrFailed };
  } finally {
    await Promise.resolve(task.destroy()).catch(() => {});
  }
}

let mammothPromise = null;
function loadMammoth() {
  if (!mammothPromise) {
    mammothPromise = new Promise((resolve, reject) => {
      const el = document.createElement('script');
      el.src = new URL('../vendor/mammoth/mammoth.browser.min.js', import.meta.url).href;
      el.onload = () => resolve(window.mammoth);
      el.onerror = () => reject(new Error('Could not load the Word reader.'));
      document.head.appendChild(el);
    });
  }
  return mammothPromise;
}

/** Split long unpaged text (Word, plain text) into sections of about `words` words. */
export function splitSections(text, words = 600) {
  const paras = String(text || '').normalize('NFKC').split(/\n\s*\n|\r\n\r\n/).map((p) => p.trim()).filter(Boolean);
  const sections = [];
  let buf = [];
  let count = 0;
  for (const p of paras) {
    const n = p.split(/\s+/).length;
    if (count && count + n > words) {
      sections.push(buf.join('\n\n'));
      buf = [];
      count = 0;
    }
    buf.push(p);
    count += n;
  }
  if (buf.length) sections.push(buf.join('\n\n'));
  return sections.map((t, i) => ({ page: i + 1, text: t, ocr: false, edgeLines: [], pdfLabel: `§${i + 1}` }));
}

export async function extractDocx(file) {
  const mammoth = await loadMammoth();
  const { value } = await mammoth.extractRawText({ arrayBuffer: await file.arrayBuffer() });
  const pages = splitSections(cleanText(value));
  return { pages, info: {}, firstLines: plainLines(value), numPages: pages.length };
}

export async function extractText(file) {
  const value = await file.text();
  const pages = splitSections(value);
  return { pages, info: {}, firstLines: plainLines(value), numPages: pages.length };
}

export async function extractImage(file, { onProgress } = {}) {
  onProgress && onProgress({ stage: 'ocr', page: 1, total: 1 });
  const text = cleanText(await ocrImage(file)).trim();
  return { pages: [{ page: 1, text, ocr: true, edgeLines: [], pdfLabel: '' }], info: {}, firstLines: plainLines(text), numPages: 1 };
}

export function fileKind(file) {
  const name = (file.name || '').toLowerCase();
  const type = file.type || '';
  if (type === 'application/pdf' || name.endsWith('.pdf')) return 'pdf';
  if (name.endsWith('.docx') || type === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document') return 'docx';
  if (name.endsWith('.txt') || name.endsWith('.md') || type === 'text/plain' || type === 'text/markdown') return 'text';
  if (/\.(png|jpe?g|webp|bmp|tiff?)$/.test(name) || type.startsWith('image/')) return 'image';
  return '';
}

export async function extractFile(file, opts) {
  const kind = fileKind(file);
  if (kind === 'pdf') return extractPdf(file, opts);
  if (kind === 'docx') return extractDocx(file);
  if (kind === 'text') return extractText(file);
  if (kind === 'image') return extractImage(file, opts);
  throw new Error('UNSUPPORTED');
}
