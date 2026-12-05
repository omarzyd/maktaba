// OCR for scanned pages and images (Arabic + English), using Tesseract.js served from /vendor.
// Several OCR workers run in parallel (one per spare CPU core, up to 3).
const BASE = new URL('../vendor/tesseract/', import.meta.url).href;

let scriptPromise = null;
function loadScript(src) {
  if (!scriptPromise) {
    scriptPromise = new Promise((resolve, reject) => {
      const el = document.createElement('script');
      el.src = src;
      el.onload = () => resolve(window.Tesseract);
      el.onerror = () => { scriptPromise = null; reject(new Error('Could not load the OCR engine.')); };
      document.head.appendChild(el);
    });
  }
  return scriptPromise;
}

/** How many pages to OCR at the same time on this computer. */
export function ocrConcurrency() {
  const cores = (typeof navigator !== 'undefined' && navigator.hardwareConcurrency) || 2;
  return Math.max(1, Math.min(3, cores - 1));
}

const idle = [];      // ready workers
const waiting = [];   // callers waiting for a worker
let created = 0;

async function newWorker() {
  const Tesseract = await loadScript(`${BASE}tesseract.min.js`);
  return Tesseract.createWorker(['ara', 'eng'], 1, {
    workerPath: `${BASE}worker.min.js`,
    corePath: `${BASE}core`,
    langPath: `${BASE}lang`,
    gzip: true,
    workerBlobURL: false,
  });
}

async function acquire() {
  if (idle.length) return idle.pop();
  if (created < ocrConcurrency()) {
    created++;
    try {
      return await newWorker();
    } catch (err) {
      created--;
      throw err;
    }
  }
  return new Promise((resolve) => waiting.push(resolve));
}

function release(worker) {
  const next = waiting.shift();
  if (next) next(worker); else idle.push(worker);
}

function withTimeout(promise, ms, what) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`OCR timeout (${what})`)), ms); }),
  ]).finally(() => clearTimeout(timer));
}

/** A worker that hung or crashed is thrown away; anyone waiting gets a fresh one. */
function retire(worker) {
  created = Math.max(0, created - 1);
  Promise.resolve(worker && worker.terminate()).catch(() => {});
  const next = waiting.shift();
  if (next) {
    created++;
    newWorker().then(next, () => { created--; next(null); });
  }
}

async function recognize(image) {
  const worker = await withTimeout(acquire(), 120_000, 'loading');
  if (!worker) throw new Error('OCR engine could not start');
  let ok = false;
  try {
    const { data } = await withTimeout(worker.recognize(image), 180_000, 'page');
    ok = true;
    return (data && data.text) || '';
  } finally {
    if (ok) release(worker); else retire(worker);
  }
}

/** Render a pdf.js page to a canvas and read it with OCR. */
export async function ocrPdfPage(page) {
  const base = page.getViewport({ scale: 1 });
  // About 2200 px on the long side (≈190 dpi for A4): enough for Arabic print, and faster than more.
  const scale = Math.max(1.5, Math.min(3, 2200 / Math.max(base.width, base.height)));
  const viewport = page.getViewport({ scale });
  const canvas = document.createElement('canvas');
  canvas.width = Math.ceil(viewport.width);
  canvas.height = Math.ceil(viewport.height);
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  // intent 'print' renders without requestAnimationFrame, which Chrome pauses in background tabs.
  await page.render({ canvas, canvasContext: ctx, viewport, intent: 'print' }).promise;
  try {
    return await recognize(canvas);
  } finally {
    canvas.width = 0;
    canvas.height = 0;
  }
}

/** OCR an image file (JPG/PNG). */
export async function ocrImage(file) {
  return recognize(file);
}

export async function stopOcr() {
  const all = idle.splice(0);
  created = 0;
  for (const w of all) await w.terminate().catch(() => {});
}
