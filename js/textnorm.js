// Text normalisation shared by the browser app (building the search index) and the
// server (parsing queries, cutting excerpts). Arabic-aware, no dependencies.
//
// Index text  = NFKC -> unified letters (أإآٱ→ا, ى/ئ→ي, ة→ه, ؤ→و) -> no diacritics/tatweel
//               -> lower case -> tokens -> Arabic light stemming (Larkey "light10").
// SQLite FTS5 (porter + unicode61) then stems English tokens itself.

const DIACRITIC = /[ؐ-ًؚ-ٰٟۖ-ۜ۟-۪ۨ-ۭ]/;
const TATWEEL = 'ـ';
const FILLER = '\u0001';
const ARABIC_CHAR = /[\u0600-ۿݐ-ݿࢠ-ࣿ]/;
const ARABIC_LETTER_G = /[ء-يٮ-ۓۺ-ۿ]/g;
const LATIN_LETTER_G = /[A-Za-zÀ-ɏ]/g;
const TOKEN_G = /[\p{L}\p{N}]+/gu;

const CHAR_MAP = {
  'آ': 'ا', 'أ': 'ا', 'إ': 'ا', 'ٱ': 'ا', // آ أ إ ٱ → ا
  'ى': 'ي', 'ئ': 'ي', 'ی': 'ي', // ى ئ ی → ي
  'ة': 'ه', 'ۀ': 'ه', // ة ۀ → ه
  'ؤ': 'و', // ؤ → و
  'ک': 'ك', // ک → ك
};
for (let i = 0; i < 10; i++) {
  CHAR_MAP[String.fromCharCode(0x0660 + i)] = String(i); // ٠-٩
  CHAR_MAP[String.fromCharCode(0x06F0 + i)] = String(i); // ۰-۹
}

function mapChar(c) {
  if (c === TATWEEL || DIACRITIC.test(c)) return FILLER;
  const m = CHAR_MAP[c];
  if (m) return m;
  const l = c.toLowerCase();
  return l.length === 1 ? l : c;
}

/** Same length as the input; removed marks become FILLER so positions match the original. */
export function alignedNormalize(text) {
  const out = new Array(text.length);
  for (let i = 0; i < text.length; i++) out[i] = mapChar(text[i]);
  return out.join('');
}

/** Normalised text for indexing and queries (NFKC, unified letters, no marks, lower case). */
export function normalizeText(text) {
  return alignedNormalize(String(text || '').normalize('NFKC')).split(FILLER).join('');
}

export function isArabic(token) {
  return ARABIC_CHAR.test(token);
}

const AR_ARTICLES = ['وال', 'بال', 'كال', 'فال', 'لل', 'ال'];
const AR_SUFFIXES = ['ها', 'ان', 'ات', 'ون', 'ين', 'يه', 'ه', 'ي'];

/** Light stemmer for normalised Arabic tokens (Larkey et al. light10, adapted to ة→ه, ى→ي). */
export function lightStem(word) {
  let w = word;
  if (w.length >= 4 && w[0] === 'و') w = w.slice(1); // و
  for (const p of AR_ARTICLES) {
    if (w.startsWith(p) && w.length - p.length >= 2) { w = w.slice(p.length); break; }
  }
  for (const s of AR_SUFFIXES) {
    if (w.endsWith(s) && w.length - s.length >= 2) w = w.slice(0, -s.length);
  }
  return w;
}

export function tokenize(normalized) {
  return normalized.match(TOKEN_G) || [];
}

/** Text stored in the full-text index. */
export function indexText(text) {
  return tokenize(normalizeText(text)).map((t) => (isArabic(t) ? lightStem(t) : t)).join(' ');
}

const STOPWORDS = new Set([
  // Arabic (normalised forms)
  'في', 'من', 'علي', 'الي', 'عن', 'مع', 'هذا', 'هذه', 'ذلك', 'تلك', 'التي', 'الذي', 'الذين', 'ما', 'ماذا',
  'كيف', 'هل', 'او', 'و', 'ثم', 'كان', 'كانت', 'يكون', 'بين', 'كل', 'بعض', 'لا', 'لم', 'لن', 'قد', 'ان',
  'اذا', 'عند', 'حول', 'لماذا', 'اي', 'هو', 'هي', 'هم', 'نحن', 'انا', 'انت', 'ايه', 'ازاي', 'يعني', 'بتاع',
  'لدي', 'ضمن', 'خلال', 'حيث', 'كذلك', 'ايضا', 'اما', 'حتي', 'منذ', 'عبر', 'نحو', 'دون', 'غير', 'بعد', 'قبل',
  'فيه', 'فيها', 'به', 'بها', 'له', 'لها', 'منه', 'منها', 'عليه', 'عليها', 'اليه', 'اليها', 'وهو', 'وهي',
  'وفي', 'ومن', 'وقد', 'وان', 'وكان', 'هناك', 'هنا', 'لكن', 'بل', 'لقد', 'انه', 'انها', 'كانوا', 'تكون',
  'ليس', 'ليست', 'فقط', 'جميع', 'عن', 'اللذين', 'اللتين', 'اللاتي', 'اللواتي',
  // English
  'the', 'a', 'an', 'of', 'in', 'on', 'for', 'to', 'and', 'or', 'with', 'by', 'from', 'is', 'are', 'was',
  'were', 'be', 'been', 'this', 'that', 'these', 'those', 'what', 'how', 'why', 'which', 'who', 'whom',
  'does', 'do', 'did', 'about', 'into', 'as', 'at', 'it', 'its', 'their', 'there', 'than', 'then', 'can',
  'could', 'should', 'would', 'not', 'no', 'my', 'our', 'your',
]);

function makeTerm(norm) {
  const arabic = isArabic(norm);
  return { norm, arabic, stem: arabic ? lightStem(norm) : norm };
}

/**
 * Parse a user/model query. Text in double quotes (or «») becomes a phrase.
 * Returns { terms: [{norm, stem, arabic}], phrases: [[term, ...]] }.
 */
export function parseQuery(query) {
  const phrases = [];
  const rest = String(query || '').replace(/["“”«»]([^"“”«»]+)["“”«»]/g, (_, p) => {
    const words = tokenize(normalizeText(p)).map(makeTerm);
    if (words.length) phrases.push(words);
    return ' ';
  });
  const all = tokenize(normalizeText(rest)).map(makeTerm);
  const content = all.filter((t) => !STOPWORDS.has(t.norm));
  const chosen = content.length ? content : all;
  const seen = new Set();
  const terms = [];
  for (const t of chosen) {
    if (seen.has(t.stem)) continue;
    seen.add(t.stem);
    terms.push(t);
  }
  return { terms: terms.slice(0, 12), phrases: phrases.slice(0, 4) };
}

function ftsTerm(t) {
  // Arabic stems get prefix matching so "منهج" also finds "منهجي"/"منهجيه" variants the stemmer kept.
  if (t.arabic) return t.stem.length >= 3 ? `"${t.stem}"*` : `"${t.stem}"`;
  return `"${t.stem}"`;
}

/**
 * Build an FTS5 MATCH expression. mode 'and': every phrase and word must match.
 * mode 'or': quoted phrases stay required, any one of the other words is enough.
 * Returns '' when there is nothing to search.
 */
export function buildMatch(parsed, mode = 'and') {
  const phrases = parsed.phrases.map((ph) => (ph.length === 1 ? ftsTerm(ph[0]) : `"${ph.map((t) => t.stem).join(' ')}"`));
  const words = parsed.terms.map(ftsTerm);
  if (mode === 'or') {
    const any = words.length > 1 ? `(${words.join(' OR ')})` : words[0] || '';
    return [...phrases, any].filter(Boolean).join(' AND ');
  }
  return [...phrases, ...words].join(' AND ');
}

const EN_SUFFIXES = ['ations', 'ation', 'ings', 'ing', 'edly', 'ed', 'ies', 'es', 's', 'ly'];
function englishNeedle(w) {
  for (const s of EN_SUFFIXES) {
    if (w.length - s.length >= 4 && w.endsWith(s)) return w.slice(0, -s.length);
  }
  return w;
}

function escapeRe(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function needleRegex(needle) {
  // Allow removed marks (FILLER) between letters, so "منهج" matches "مَنْهَج" in the original.
  return new RegExp([...needle].map(escapeRe).join('\u0001*'), 'g');
}

/**
 * Cut the most relevant excerpt (about maxLen characters) of `original` for a parsed query.
 * `original` should already be NFKC-normalised (the app stores it that way).
 */
export function findSnippet(original, parsed, maxLen = 600) {
  const text = String(original || '');
  if (!text) return '';
  const aligned = alignedNormalize(text);
  const needles = [];
  for (const t of parsed.terms) needles.push(t.arabic ? t.stem : englishNeedle(t.stem));
  for (const ph of parsed.phrases) for (const t of ph) needles.push(t.arabic ? t.stem : englishNeedle(t.stem));
  const unique = [...new Set(needles.filter((n) => n && n.length >= 2))];
  const hits = [];
  unique.forEach((n, idx) => {
    const re = needleRegex(n);
    let m;
    let guard = 0;
    while ((m = re.exec(aligned)) && guard++ < 400) {
      hits.push({ pos: m.index, idx });
      if (m[0].length === 0) re.lastIndex++;
    }
  });
  let start = 0;
  if (hits.length) {
    hits.sort((a, b) => a.pos - b.pos);
    const span = Math.floor(maxLen * 0.7);
    let best = { distinct: -1, count: -1, from: hits[0].pos, to: hits[0].pos };
    let lo = 0;
    const counts = new Map();
    for (let hi = 0; hi < hits.length; hi++) {
      counts.set(hits[hi].idx, (counts.get(hits[hi].idx) || 0) + 1);
      while (hits[hi].pos - hits[lo].pos > span) {
        const c = counts.get(hits[lo].idx) - 1;
        if (c) counts.set(hits[lo].idx, c); else counts.delete(hits[lo].idx);
        lo++;
      }
      const distinct = counts.size;
      const count = hi - lo + 1;
      if (distinct > best.distinct || (distinct === best.distinct && count > best.count)) {
        best = { distinct, count, from: hits[lo].pos, to: hits[hi].pos };
      }
    }
    const center = Math.floor((best.from + best.to) / 2);
    start = Math.max(0, center - Math.floor(maxLen / 2));
  }
  let end = Math.min(text.length, start + maxLen);
  if (end - start < maxLen) start = Math.max(0, end - maxLen);
  if (start > 0) {
    const ws = text.indexOf(' ', start);
    if (ws !== -1 && ws - start < 40) start = ws + 1;
  }
  if (end < text.length) {
    const ws = text.lastIndexOf(' ', end);
    if (ws !== -1 && end - ws < 40) end = ws;
  }
  const body = text.slice(start, end).replace(/\s+/g, ' ').trim();
  return (start > 0 ? '… ' : '') + body + (end < text.length ? ' …' : '');
}

/** 'ar' | 'en' | 'mixed' | '' (too little text). */
export function detectLanguage(text) {
  const s = String(text || '');
  const ar = (s.match(ARABIC_LETTER_G) || []).length;
  const la = (s.match(LATIN_LETTER_G) || []).length;
  const total = ar + la;
  if (total < 40) return '';
  if (ar / total >= 0.7) return 'ar';
  if (la / total >= 0.7) return 'en';
  return 'mixed';
}

const AR_COMMON = new Set(['في', 'من', 'علي', 'الي', 'ان', 'التي', 'الذي', 'عن', 'مع', 'هذا', 'هذه', 'او', 'كما', 'ذلك', 'بين', 'كان', 'وقد', 'قد', 'لا', 'ما']);
// How common words look when a PDF's font maps lam→meem and heh→ya (a frequent fault).
const BROKEN_FONT_WORDS = new Set(['عمى', 'ىذه', 'ىذا', 'ىي', 'ىو', 'ىناك', 'إلي', 'التى', 'عمي']);

// The same words written backwards: what a PDF with reversed Arabic text yields.
const AR_COMMON_REVERSED = new Set(['يف', 'نم', 'يلع', 'يلا', 'يتلا', 'يذلا', 'نع', 'عم', 'اذه', 'امك', 'كلذ', 'نيب', 'ناك']);

/**
 * Rough quality check for text pulled from a PDF page.
 * Returns { ok, reason } — not ok means the page should be read with OCR instead.
 */
export function assessPageText(text) {
  const s = String(text || '');
  const visible = s.replace(/\s+/g, '');
  if (visible.length < 25) return { ok: false, reason: 'no-text' };
  const bad = (s.match(/[�-]/g) || []).length;
  if (bad / visible.length > 0.05) return { ok: false, reason: 'unmapped-glyphs' };
  const arLetters = (s.match(ARABIC_LETTER_G) || []).length;
  if (arLetters >= 80) {
    // Broken font mapping (common in Arabic journal PDFs): letters come out wrong, e.g. «على»→«عمى»,
    // «هذه»→«ىذه». Alef maqsura (ى) inside a word, or these telltale forms, mean the text layer is unusable.
    const raw = s.match(/[ء-ي]+/g) || [];
    let midYa = 0;
    let telltale = 0;
    for (const w of raw) {
      if (/ى[ء-ي]/.test(w)) midYa++;
      if (BROKEN_FONT_WORDS.has(w)) telltale++;
    }
    if (raw.length >= 30 && (midYa / raw.length > 0.02 || telltale >= 3)) return { ok: false, reason: 'broken-font-mapping' };
    const tokens = tokenize(normalizeText(s)).filter(isArabic);
    if (tokens.length >= 20) {
      let common = 0;
      let reversed = 0;
      let single = 0;
      for (const t of tokens) {
        if (AR_COMMON.has(t)) common++;
        if (AR_COMMON_REVERSED.has(t)) reversed++;
        if (t.length === 1) single++;
      }
      if (reversed > common && reversed >= 3) return { ok: false, reason: 'reversed-arabic' };
      if (single / tokens.length > 0.35) return { ok: false, reason: 'broken-arabic' };
      if (common === 0 && tokens.length >= 60) return { ok: false, reason: 'unreadable-arabic' };
    }
  }
  return { ok: true, reason: '' };
}
