// Reference formatting (APA 7th edition), shared by the app and the server.
// A source's authors are stored as strings: "Family, Given" when the given name is known
// (Crossref data), otherwise the name exactly as typed (common for Arabic names).

export function parseAuthors(value) {
  if (Array.isArray(value)) return value.map((a) => String(a).trim()).filter(Boolean);
  if (!value) return [];
  try {
    const parsed = JSON.parse(value);
    if (Array.isArray(parsed)) return parsed.map((a) => String(a).trim()).filter(Boolean);
  } catch { /* plain text */ }
  return String(value).split(/\n|;/).map((a) => a.trim()).filter(Boolean);
}

function splitName(author) {
  const i = author.indexOf(',');
  if (i === -1) return { family: author.trim(), given: '' };
  return { family: author.slice(0, i).trim(), given: author.slice(i + 1).trim() };
}

function initials(given) {
  return given
    .split(/[\s]+/)
    .filter(Boolean)
    .map((part) => part.split('-').map((p) => (p ? `${p[0].toUpperCase()}.` : '')).join('-'))
    .join(' ');
}

function apaName(author) {
  const { family, given } = splitName(author);
  if (!given) return family;
  return `${family}, ${initials(given)}`;
}

export function formatAuthorsAPA(authors) {
  const list = parseAuthors(authors).map(apaName);
  if (!list.length) return '';
  if (list.length === 1) return list[0];
  if (list.length === 2) return `${list[0]}, & ${list[1]}`;
  if (list.length <= 20) return `${list.slice(0, -1).join(', ')}, & ${list[list.length - 1]}`;
  return `${list.slice(0, 19).join(', ')}, . . . ${list[list.length - 1]}`;
}

function familyName(author) {
  return splitName(author).family;
}

/** In-text citation without parentheses: "Smith & Doe, 2021" / "Smith et al., 2021". */
export function citeKey(source) {
  const authors = parseAuthors(source.authors);
  const year = source.year || 'n.d.';
  if (!authors.length) {
    const title = String(source.title || 'Untitled');
    return `${title.length > 50 ? `${title.slice(0, 50)}…` : title}, ${year}`;
  }
  if (authors.length === 1) return `${familyName(authors[0])}, ${year}`;
  if (authors.length === 2) return `${familyName(authors[0])} & ${familyName(authors[1])}, ${year}`;
  return `${familyName(authors[0])} et al., ${year}`;
}

function endWithPeriod(s) {
  const t = String(s || '').trim();
  if (!t) return '';
  return /[.?!؟]$/.test(t) ? t : `${t}.`;
}

/** Full APA 7 reference as plain text. */
export function apaReference(source) {
  const authors = formatAuthorsAPA(source.authors);
  const year = source.year ? `(${source.year}).` : '(n.d.).';
  const title = endWithPeriod(source.title || 'Untitled');
  const doi = source.doi ? `https://doi.org/${String(source.doi).replace(/^https?:\/\/(dx\.)?doi\.org\//i, '')}` : (source.url || '');
  const kind = source.kind || 'article';
  const head = authors ? `${endWithPeriod(authors)} ${year}` : `${title} ${year}`;
  let titlePart = authors ? ` ${title}` : '';
  let rest = '';
  if (kind === 'thesis' && authors) {
    // APA: "Title [Doctoral dissertation, University]." with no period before the bracket.
    titlePart = ` ${String(source.title || 'Untitled').trim().replace(/[.]$/, '')}`;
  }
  if (kind === 'book') {
    rest = source.publisher ? ` ${endWithPeriod(source.publisher)}` : '';
  } else if (kind === 'chapter') {
    const inPart = source.venue ? ` In ${source.venue}` : '';
    const pages = source.page_range ? ` (pp. ${source.page_range})` : '';
    rest = `${inPart}${pages}${inPart || pages ? '.' : ''}${source.publisher ? ` ${endWithPeriod(source.publisher)}` : ''}`;
  } else if (kind === 'thesis') {
    rest = ` [Doctoral dissertation${source.publisher ? `, ${source.publisher}` : ''}].`;
  } else if (kind === 'report') {
    rest = source.publisher ? ` ${endWithPeriod(source.publisher)}` : '';
  } else {
    let venue = source.venue || '';
    if (venue) {
      if (source.volume) venue += `, ${source.volume}`;
      if (source.issue) venue += `(${source.issue})`;
      if (source.page_range) venue += `, ${source.page_range}`;
      rest = ` ${endWithPeriod(venue)}`;
    }
  }
  return `${head}${titlePart}${rest}${doi ? ` ${doi}` : ''}`.replace(/\s+/g, ' ').trim();
}
