// Bibliographic details for a new source: DOI lookup (Crossref), text heuristics, printed page numbers.
import { detectLanguage } from './textnorm.js';

const DOI_RE = /\b(10\.\d{4,9}\/[^\s"'<>,;]+[^\s"'<>,;.)\]])/i;

export function findDoi(text) {
  const m = String(text || '').match(DOI_RE);
  return m ? m[1].replace(/[.,;)\]]+$/, '') : '';
}

function stripTags(s) {
  return String(s || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
}

const CROSSREF_KIND = {
  'journal-article': 'article',
  'proceedings-article': 'article',
  'posted-content': 'article',
  book: 'book',
  monograph: 'book',
  'edited-book': 'book',
  'reference-book': 'book',
  'book-chapter': 'chapter',
  'book-section': 'chapter',
  'book-part': 'chapter',
  dissertation: 'thesis',
  report: 'report',
};

/** Look a DOI up in Crossref. Returns partial metadata, or null. */
export async function crossrefLookup(doi, timeoutMs = 9000) {
  if (!doi) return null;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(`https://api.crossref.org/works/${encodeURIComponent(doi)}`, { signal: ctrl.signal });
    if (!res.ok) return null;
    const m = (await res.json()).message || {};
    const date = (m.issued && m.issued['date-parts'] && m.issued['date-parts'][0])
      || (m['published-print'] && m['published-print']['date-parts'][0])
      || (m['published-online'] && m['published-online']['date-parts'][0]) || [];
    const authors = (m.author || m.editor || [])
      .map((a) => (a.family ? (a.given ? `${a.family}, ${a.given}` : a.family) : a.name || ''))
      .filter(Boolean);
    return {
      title: stripTags((m.title || [])[0] || ''),
      authors,
      year: date[0] ? String(date[0]) : '',
      venue: stripTags((m['container-title'] || [])[0] || ''),
      volume: m.volume || '',
      issue: m.issue || '',
      page_range: (m.page || '').replace('-', '–'),
      publisher: m.publisher || '',
      doi: m.DOI || doi,
      kind: CROSSREF_KIND[m.type] || 'article',
      abstract: stripTags(m.abstract || '').replace(/^abstract\s*/i, ''),
    };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

const ABSTRACT_RE = /(?:^|\n)\s*(abstract|summary|المستخلص|مستخلص|الملخص|ملخص(?: الدراسة| البحث)?)\s*[:：.\-–—]?\s*/i;
// No \b after the Arabic words: in JavaScript, \b only knows ASCII letters.
const ABSTRACT_END_RE = /(?:^|\n|\s)(?:(?:key\s*words|keywords|index terms|introduction|1\.?\s+introduction)\b|(?:الكلمات المفتاحية|الكلمات الدالة|كلمات مفتاحية|المقدمة|مقدمة)(?=\s|[:：.\-–—]|$))/i;
const KEYWORDS_RE = /(key\s*words|keywords|index terms|الكلمات المفتاحية|الكلمات الدالة|كلمات مفتاحية)\s*[:：.\-–—]?\s*([^\n]{3,400})/i;

export function findAbstract(text) {
  const s = String(text || '');
  const m = s.match(ABSTRACT_RE);
  if (!m) return '';
  let rest = s.slice(m.index + m[0].length);
  const end = rest.search(ABSTRACT_END_RE);
  if (end > 40) rest = rest.slice(0, end);
  const words = rest.replace(/\s+/g, ' ').trim().split(' ');
  return words.slice(0, 250).join(' ');
}

export function findKeywords(text) {
  const m = String(text || '').match(KEYWORDS_RE);
  return m ? m[2].replace(/\s+/g, ' ').trim().replace(/[.。]$/, '') : '';
}

function asciiDigits(s) {
  return String(s || '')
    .replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x0660))
    .replace(/[۰-۹]/g, (d) => String(d.charCodeAt(0) - 0x06F0));
}

export function guessYear(text) {
  const s = asciiDigits(String(text || '').slice(0, 8000));
  const now = new Date().getFullYear();
  const ok = (y) => y && Number(y) >= 1900 && Number(y) <= now;
  const patterns = [
    // Publication year first (volume/issue, ©, published); received/accepted dates are earlier.
    /(?:العدد|المجلد|السنة|vol\.?|volume|no\.|issue)[^\n]{0,40}?\b((?:19|20)\d{2})\b/i,
    /(?:©|copyright|published|available online|نُشر|نشر)[^\n]{0,60}?\b((?:19|20)\d{2})\b/i,
    /(?:accepted|received|تاريخ|استلام|قبول)[^\n]{0,60}?\b((?:19|20)\d{2})\b/i,
    /\(((?:19|20)\d{2})\)/,
    // Author/affiliation line ending in a year: "… جامعة المنصورة – 2024"
    /(?:جامعة|كلية|university|college|faculty)[^\n]{0,80}?[–—\-,،]\s*((?:19|20)\d{2})\s*$/im,
  ];
  for (const re of patterns) {
    const m = s.match(re);
    if (m && ok(m[1])) return m[1];
  }
  return '';
}

const HEADER_LINE = /(مجلة|المجلة|journal|العدد|المجلد|vol\.?\s*\d|volume|issue|no\.\s*\d|issn|doi|https?:|www\.|©|copyright|pp\.|received|accepted|published|available online|\bص\s*\d|\bpage\s*\d)/i;
const AUTHOR_PREFIX = /^(?:أ\.?\s?م\.?\s?د\.?|ا\.?\s?م\.?\s?د\.?|أ\.?\s?د\.?|ا\.?\s?د\.?|م\.?\s?د\.?|د\.|الدكتور[ةه]?|الأستاذ[ةه]?(?:\s+الدكتور[ةه]?)?|الباحث[ةه]?|إعداد|اعداد|dr\.?|prof\.?|professor)\s*[:：]?\s*/i;
// Academic titles inside an author line, used to split several names.
// Dots are required so names such as «محمد» are never split.
const INNER_PREFIX = /\s*(?:[أا]\.\s?م\.\s?د\.|[أا]\.\s?د\.|م\.\s?د\.|(?<![ء-ي])د\.)\s*/;
const STOP_LINE =/^(?:المستخلص|مستخلص|الملخص|ملخص|abstract|summary|keywords|key words|الكلمات المفتاحية)/i;

/** Title from page-1 lines ({text, size}); size 0 means unknown (OCR, Word). */
export function guessTitle(lines) {
  const cand = (lines || []).slice(0, 30)
    .map((l) => ({ text: String(l.text || '').replace(/\s+/g, ' ').trim().replace(/^[-–—•·*:.\s]+/, ''), size: l.size || 0 }))
    .filter((l) => l.text.length >= 3 && !/^[\d\s.\-–—]+$/.test(asciiDigits(l.text)) && !HEADER_LINE.test(l.text)
      && !/\.{4,}|…{2,}|\|/.test(l.text)); // dotted/ruled running headers (often garbled by OCR)
  if (!cand.length) return '';
  const sizes = cand.map((l) => l.size).filter((s) => s > 0).sort((a, b) => a - b);
  const max = sizes.length ? sizes[sizes.length - 1] : 0;
  const median = sizes.length ? sizes[Math.floor(sizes.length / 2)] : 0;
  const parts = [];
  if (max > 0 && max >= median * 1.12) {
    const idx = cand.findIndex((l) => l.size >= max * 0.95);
    for (let i = idx; i < cand.length && parts.length < 3; i++) {
      const l = cand[i];
      if (l.size >= max * 0.9 && !STOP_LINE.test(l.text) && !AUTHOR_PREFIX.test(l.text)) parts.push(l.text);
      else break;
    }
  }
  if (!parts.length) {
    // No distinct title size (or the biggest text is the abstract): take the first substantial line,
    // plus its continuation when the next line has the same size and does not look like a new block.
    const idx = cand.findIndex((l) => l.text.length >= 10 && !STOP_LINE.test(l.text) && !AUTHOR_PREFIX.test(l.text));
    if (idx !== -1) {
      parts.push(cand[idx].text);
      const next = cand[idx + 1];
      if (next && next.size === cand[idx].size && next.text.length < 40 && /[؀-ۿ]/.test(next.text) === /[؀-ۿ]/.test(cand[idx].text)
        && !STOP_LINE.test(next.text) && !AUTHOR_PREFIX.test(next.text) && !/[@*]/.test(next.text)) parts.push(next.text);
    }
  }
  const title = parts.join(' ').trim();
  return title.length >= 6 && title.length <= 300 ? title : '';
}

const EN_NAME = "[A-Z][a-zA-Z'’-]+(?:\\s+[A-Z]\\.)*(?:\\s+[A-Z][a-zA-Z'’-]+)+";
const EN_NAMES_LINE = new RegExp(`^${EN_NAME}(?:\\s*(?:,|and|&)\\s*${EN_NAME})*$`);

/** Authors from page-1 lines: "د. سارة أحمد محمود – …" style lines, or a line of English names. */
export function guessAuthors(lines, title = '') {
  const texts = (lines || []).slice(0, 20).map((l) => String(l.text || '').replace(/\s+/g, ' ').trim()).filter(Boolean);
  for (const t of texts) {
    const m = t.match(AUTHOR_PREFIX);
    if (!m) continue;
    let tail = t.slice(m[0].length);
    for (let k = 0; k < 3; k++) {
      const again = tail.match(AUTHOR_PREFIX); // "إعداد: د. منى…" → strip both prefixes
      if (!again) break;
      tail = tail.slice(again[0].length);
    }
    const rest = tail.split(/\s[–—-]\s|[–—]|،|,|\(|\d|\s{2,}/)[0].trim();
    // Skip role labels such as «الطالب: إشراف الأستاذ:» (thesis cover pages)
    if (/[:：]/.test(rest) || /(إشراف|الطالب|الطالبة|الأستاذ|اعداد|إعداد)/.test(rest)) continue;
    // Several authors on one line, each with its title: «آية كاظم حسن أ.م.د.زينب ناجي علي»
    const names = rest.split(INNER_PREFIX).map((n) => n.trim()).filter(Boolean);
    if (names.length && names.every((n) => { const w = n.split(/\s+/).length; return w >= 2 && w <= 6; })) return names.slice(0, 12);
  }
  const ti = title ? texts.findIndex((t) => title.startsWith(t.slice(0, 20))) : -1;
  for (const t of texts.slice(ti + 1, ti + 4)) {
    if (/universit|department|school|institute|college|@|\d{2}/i.test(t)) continue;
    const clean = t.replace(/[\d*†‡§]+/g, '').replace(/\s+/g, ' ').trim();
    if (EN_NAMES_LINE.test(clean)) {
      return clean.split(/\s*(?:,|\band\b|&)\s*/).filter(Boolean).slice(0, 12).map((n) => {
        const parts = n.split(/\s+/);
        const family = parts.pop();
        return `${family}, ${parts.join(' ')}`;
      });
    }
  }
  return [];
}

function guessKind(text, numPages, fromCrossref, kind) {
  if (fromCrossref) return kind;
  if (/(رسالة\s+(?:مقدمة|ماجستير|دكتوراه|دكتوراة)|درجة\s+(?:الماجستير|الدكتوراه|الدكتوراة)|thesis\s+submitted|submitted\s+in\s+partial|doctoral\s+dissertation|master'?s\s+thesis|\bph\.?\s?d\.?\s+(?:thesis|dissertation))/i.test(text)) return 'thesis';
  if (numPages > 120) return 'book';
  return 'article';
}

const JUNK_TITLE = /^(untitled|microsoft word|document\d*|doc\d+|title|untitled-\d+|pdf|scan|scanned|cam\s?scanner)\b|\.(docx?|pdf|tex|indd)$/i;
const JUNK_AUTHOR = /^(admin|administrator|user|owner|pc|dell|hp|lenovo|acer|asus|windows user|microsoft|unknown|author)$/i;

function cleanFileName(name) {
  return String(name || '').replace(/\.[a-z0-9]+$/i, '').replace(/[_]+/g, ' ').replace(/\s+/g, ' ').trim();
}

/**
 * Guess metadata from the extracted pages and PDF info, then improve it with Crossref when a DOI is found.
 * Returns { meta, doiFound, fromCrossref }.
 */
export async function buildMetadata(extracted, fileName) {
  const firstPages = extracted.pages.slice(0, 2).map((p) => p.text).join('\n');
  const allSample = extracted.pages.slice(0, 15).map((p) => p.text).join('\n');
  const info = extracted.info || {};
  const doi = findDoi(firstPages) || findDoi(info.Subject || '') || findDoi(info.Keywords || '');

  const infoTitle = String(info.Title || '').trim();
  let title = guessTitle(extracted.firstLines);
  // For an Arabic paper, Latin-only PDF properties are template or editor leftovers
  // («Article_Standard», «abcom»), not its title or authors.
  const arabicDoc = detectLanguage(allSample) === 'ar';
  const fitsDoc = (s) => !arabicDoc || /[؀-ۿ]/.test(s);
  if (!title && infoTitle && !JUNK_TITLE.test(infoTitle) && infoTitle.length >= 6 && fitsDoc(infoTitle)) title = infoTitle;
  if (!title) title = cleanFileName(fileName);

  const infoAuthor = String(info.Author || '').trim();
  let authors = guessAuthors(extracted.firstLines, title);
  if (!authors.length && infoAuthor && !JUNK_AUTHOR.test(infoAuthor) && fitsDoc(infoAuthor)) {
    authors = infoAuthor.split(/;|\band\b|&|،/).map((a) => a.trim()).filter((a) => a.length > 2 && !JUNK_AUTHOR.test(a)).slice(0, 20);
  }

  const meta = {
    title,
    authors,
    year: guessYear(firstPages),
    kind: 'article',
    venue: '',
    volume: '',
    issue: '',
    page_range: '',
    publisher: '',
    doi,
    url: '',
    language: detectLanguage(allSample),
    abstract: findAbstract(firstPages),
    keywords: findKeywords(firstPages),
  };

  let fromCrossref = false;
  if (doi) {
    const cr = await crossrefLookup(doi);
    if (cr && cr.title) {
      fromCrossref = true;
      for (const [k, v] of Object.entries(cr)) {
        if (k === 'abstract') { if (!meta.abstract && v) meta.abstract = v; continue; }
        if (Array.isArray(v) ? v.length : v) meta[k] = v;
      }
    }
  }
  meta.kind = guessKind(extracted.pages.slice(0, 3).map((p) => p.text).join('\n'), extracted.numPages, fromCrossref, meta.kind);
  return { meta, doiFound: Boolean(doi), fromCrossref };
}

/**
 * Printed page numbers for each PDF page. Uses PDF page labels when they are numeric,
 * otherwise numbers found in page headers/footers (offset voting), checked against the
 * journal page range when Crossref gave one. Returns an array of strings ('' = unknown).
 */
export function detectPageLabels(pages, pageRange = '') {
  const n = pages.length;
  if (!n) return [];
  if (pages[0].pdfLabel && pages[0].pdfLabel.startsWith('§')) return pages.map((p) => p.pdfLabel);

  // Labels stored in the PDF itself (Arabic-Indic digits allowed).
  const pdfNums = pages.map((p) => asciiDigits(String(p.pdfLabel || '')).trim());
  const numericPdf = pdfNums.filter((v) => /^\d{1,4}$/.test(v)).length;
  if (numericPdf >= n * 0.8) {
    const same = pdfNums.every((v, i) => !v || Number(v) === i + 1);
    if (!same) return pdfNums.map((v) => (/^\d{1,4}$/.test(v) ? String(Number(v)) : ''));
  }

  const votes = new Map();
  pages.forEach((p, i) => {
    const found = new Set();
    for (const line of p.edgeLines || []) {
      const ascii = String(line).replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x0660)).replace(/[۰-۹]/g, (d) => String(d.charCodeAt(0) - 0x06F0));
      for (const m of ascii.matchAll(/(?:^|[\s\-–—|•·(\[])(\d{1,4})(?=$|[\s\-–—|•·)\]])/g)) {
        const v = Number(m[1]);
        if (v > 0 && v < 5000 && !(v >= 1900 && v <= 2100)) found.add(v);
      }
    }
    for (const v of found) votes.set(v - (i + 1), (votes.get(v - (i + 1)) || 0) + 1);
  });
  let best = null;
  let bestVotes = 0;
  for (const [off, c] of votes) {
    if (c > bestVotes || (c === bestVotes && best !== null && Math.abs(off) < Math.abs(best))) { best = off; bestVotes = c; }
  }

  const range = asciiDigits(String(pageRange)).split(/[-–]/);
  const first = parseInt(range[0], 10);
  const last = parseInt(range[1], 10);
  if (Number.isFinite(first)) {
    const span = Number.isFinite(last) ? last - first + 1 : null;
    const candidates = [first - 1, first - 2];
    for (const off of candidates) {
      if ((votes.get(off) || 0) >= Math.max(2, bestVotes * 0.6)) { best = off; bestVotes = Math.max(bestVotes, votes.get(off)); break; }
    }
    if (bestVotes < 2 && span && (span === n || span === n - 1)) { best = first - (n - span) - 1; bestVotes = n; }
  }

  const needed = Math.max(2, Math.ceil(n * 0.35));
  if (best === null || bestVotes < needed) return pages.map(() => '');
  return pages.map((_, i) => (i + 1 + best >= 1 ? String(i + 1 + best) : ''));
}
