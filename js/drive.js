// Google Drive access for the library. A small Apps Script (in the library owner's Google account)
// hands out short-lived access tokens limited to the files this app created (drive.file scope).
import { getConfig } from './config.js';

const API = 'https://www.googleapis.com/drive/v3';
const UPLOAD = 'https://www.googleapis.com/upload/drive/v3';
export const DOC_MIME = 'application/vnd.google-apps.document';
export const FOLDER_MIME = 'application/vnd.google-apps.folder';

let current = null; // { token, exp, folders }

/** Ask the Apps Script for a token (and the library's folder IDs). */
export async function session(force = false) {
  if (!force && current && Date.now() < current.exp) return current;
  const cfg = getConfig();
  if (!cfg) throw Object.assign(new Error('NO_SETUP'), { code: 'NO_SETUP' });
  let data;
  try {
    // text/plain keeps this a "simple" request: no CORS preflight, which Apps Script cannot answer.
    const res = await fetch(cfg.api, { method: 'POST', body: JSON.stringify({ key: cfg.key, action: 'token' }) });
    data = await res.json();
  } catch (err) {
    throw Object.assign(new Error('مش قادرة أوصل للمكتبة. اتأكدي إن النت شغال.'), { code: 'OFFLINE', cause: err });
  }
  if (!data || data.error) {
    const code = data && data.error === 'unauthorized' ? 'BAD_KEY' : 'SERVER';
    throw Object.assign(new Error(code === 'BAD_KEY' ? 'لينك الإعداد مش صحيح.' : `المكتبة ردّت بخطأ: ${data && data.error}`), { code });
  }
  const life = Math.min(Number(data.expiresIn) || 3000, 3300);
  current = { token: data.token, exp: Date.now() + (life - 120) * 1000, folders: data.folders };
  return current;
}

export async function folders() {
  return (await session()).folders;
}

/** fetch() with the token; refreshes it once on 401. */
export async function gfetch(url, opts = {}, retry = true) {
  const s = await session();
  const res = await fetch(url, { ...opts, headers: { ...(opts.headers || {}), Authorization: `Bearer ${s.token}` } });
  if (res.status === 401 && retry) {
    await session(true);
    return gfetch(url, opts, false);
  }
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw Object.assign(new Error(`Google Drive ${res.status}: ${text.slice(0, 300)}`), { status: res.status });
  }
  return res;
}

export async function getJson(fileId) {
  return (await gfetch(`${API}/files/${fileId}?alt=media`)).json();
}

export async function putJson(fileId, obj) {
  await gfetch(`${UPLOAD}/files/${fileId}?uploadType=media`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json; charset=UTF-8' },
    body: JSON.stringify(obj),
  });
}

/** Create a file with metadata and content in one request. Google Docs are made by passing mimeType DOC_MIME and HTML content. */
export async function createFile(meta, content, contentType) {
  const boundary = `maktaba${Math.random().toString(36).slice(2)}`;
  const body = new Blob([
    `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(meta)}\r\n`,
    `--${boundary}\r\nContent-Type: ${contentType}\r\n\r\n`,
    content,
    `\r\n--${boundary}--`,
  ]);
  const res = await gfetch(`${UPLOAD}/files?uploadType=multipart&fields=id,name,webViewLink`, {
    method: 'POST',
    headers: { 'content-type': `multipart/related; boundary=${boundary}` },
    body,
  });
  return res.json();
}

/** Replace a file's content (a Google Doc is re-converted from the HTML). */
export async function replaceContent(fileId, content, contentType) {
  await gfetch(`${UPLOAD}/files/${fileId}?uploadType=media`, { method: 'PATCH', headers: { 'content-type': contentType }, body: content });
}

export async function patchMeta(fileId, meta) {
  const res = await gfetch(`${API}/files/${fileId}?fields=id,name,trashed`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json; charset=UTF-8' },
    body: JSON.stringify(meta),
  });
  return res.json();
}

/** Move to the Drive trash (recoverable for 30 days), never a permanent delete. */
export async function trash(fileId) {
  if (!fileId) return;
  try {
    await patchMeta(fileId, { trashed: true });
  } catch (err) {
    if (err.status !== 404) throw err;
  }
}

export async function download(fileId) {
  return (await gfetch(`${API}/files/${fileId}?alt=media`)).blob();
}

export async function list(q, fields = 'files(id,name,appProperties,modifiedTime)', pageSize = 200) {
  const out = [];
  let pageToken = '';
  do {
    const url = `${API}/files?q=${encodeURIComponent(q)}&fields=nextPageToken,${encodeURIComponent(fields)}&pageSize=${pageSize}&spaces=drive${pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : ''}`;
    const data = await (await gfetch(url)).json();
    out.push(...(data.files || []));
    pageToken = data.nextPageToken || '';
  } while (pageToken && out.length < 2000);
  return out;
}

/**
 * Upload a file (resumable protocol). The whole file goes in one request; if that is interrupted,
 * Drive is asked how much it received and the rest is sent (up to 3 tries), else it starts over.
 * Falls back to a simple multipart upload when the browser cannot read the session address.
 */
export async function uploadFile(meta, file, onProgress) {
  const contentType = file.type || 'application/octet-stream';
  const startSession = async (retryAuth = true) => {
    const s = await session();
    const init = await fetch(`${UPLOAD}/files?uploadType=resumable&fields=id,name`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${s.token}`,
        'content-type': 'application/json; charset=UTF-8',
        'x-upload-content-type': contentType,
        'x-upload-content-length': String(file.size),
      },
      body: JSON.stringify(meta),
    });
    if (init.status === 401 && retryAuth) { await session(true); return startSession(false); }
    if (!init.ok) throw new Error(`Google Drive upload ${init.status}: ${(await init.text().catch(() => '')).slice(0, 200)}`);
    return init.headers.get('location');
  };

  let location;
  try {
    location = await startSession();
  } catch (err) {
    location = null;
    if (err && /Google Drive upload 4\d\d/.test(err.message)) throw err;
  }
  if (!location) {
    onProgress && onProgress(0.1);
    const res = await createFile(meta, file, contentType);
    onProgress && onProgress(1);
    return res;
  }

  const send = (from) => fetch(location, {
    method: 'PUT',
    headers: from > 0 ? { 'content-range': `bytes ${from}-${file.size - 1}/${file.size}` } : {},
    body: from > 0 ? file.slice(from) : file,
  });
  const status = () => fetch(location, { method: 'PUT', headers: { 'content-range': `bytes */${file.size}` } });

  let from = 0;
  for (let attempt = 0; attempt < 3; attempt++) {
    onProgress && onProgress(from / Math.max(1, file.size));
    try {
      const res = await send(from);
      if (res.ok) { onProgress && onProgress(1); return res.json(); }
      if (res.status !== 308 && res.status < 500) throw new Error(`Google Drive upload ${res.status}: ${(await res.text().catch(() => '')).slice(0, 200)}`);
    } catch (err) {
      if (err && /Google Drive upload 4\d\d/.test(err.message)) throw err;
    }
    // Interrupted: ask Drive where it stopped.
    try {
      const st = await status();
      if (st.ok) { onProgress && onProgress(1); return st.json(); }
      const range = st.status === 308 ? st.headers.get('range') : null;
      if (range) { from = Number(range.split('-')[1]) + 1; continue; }
    } catch { /* fall through: start a new session */ }
    location = await startSession();
    from = 0;
  }
  throw new Error('Upload to Google Drive failed after 3 tries. Check the internet connection and try again.');
}

export function folderUrl(id) {
  return `https://drive.google.com/drive/folders/${id}`;
}
