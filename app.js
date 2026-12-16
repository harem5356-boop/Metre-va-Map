/**
 * نقشه‌یار مهندسی - موتور کامل متره، نشانه‌گذاری و ترسیم برداری نقشه
 */

pdfjsLib.GlobalWorkerOptions.workerSrc = 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js';

/* ذخیره‌سازی محلی IndexedDB */
class StorageEngine {
  constructor() {
    this.dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open('NaqshehYar_ProDB', 1);
      req.onupgradeneeded = (e) => {
        const db = e.target.result;
        if (!db.objectStoreNames.contains('documents')) {
          db.createObjectStore('documents', { keyPath: 'id' });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }

  async exec(mode, fn) {
    const db = await this.dbPromise;
    return new Promise((resolve, reject) => {
      const tx = db.transaction('documents', mode);
      const store = tx.objectStore('documents');
      const req = fn(store);
      tx.oncomplete = () => resolve(req && req.result);
      tx.onerror = () => reject(tx.error);
    });
  }

  getAll() { return this.exec('readonly', s => s.getAll()); }
  get(id) { return this.exec('readonly', s => s.get(id)); }
  save(doc) { return this.exec('readwrite', s => s.put(doc)); }
  delete(id) { return this.exec('readwrite', s => s.delete(id)); }
}

const db = new StorageEngine();

/* وضعیت عمومی اپلیکیشن */
let currentDoc = null;
let pdfDocInstance = null;
let currentPageNumber = 1;
let currentZoomScale = 1.0;
let renderTask = null;
let activeTool = 'select';
let activeColor = '#ff2a2a';
let currentSelectedAnnotation = null;

let pendingPoints = [];
let temporaryAnnotation = null;
let dragOrigin = null;

const activePointers = new Map();
let pinchState = null;

/* محاسبات ریاضی و تاریخ */
const faNum = (n, d = 2) => Number(n || 0).toLocaleString('fa-IR', { maximumFractionDigits: d });
const parseFaNum = (s) => parseFloat(String(s).replace(/[۰-۹]/g, c => c.charCodeAt(0) - 1776).replace(/[٠-٩]/g, c => c.charCodeAt(0) - 1632).replace(/[\/٫،,]/g, '.'));
const formatPersianDate = (timestamp) => {
  return new Intl.DateTimeFormat('fa-IR', {
    year: 'numeric', month: 'short', day: 'numeric',
    hour: '2-digit', minute: '2-digit'
  }).format(new Date(timestamp));
};

const calcDist = (p1, p2) => Math.hypot(p2.x - p1.x, p2.y - p1.y);

const calcPolygonArea = (pts) => {
  let area = 0;
  for (let i = 0; i < pts.length; i++) {
    const j = (i + 1) % pts.length;
    area += pts[i].x * pts[j].y;
    area -= pts[j].x * pts[i].y;
  }
  return Math.abs(area) / 2;
};

const calcPolylineLength = (pts) => {
  let total = 0;
  for (let i = 1; i < pts.length; i++) total += calcDist(pts[i - 1], pts[i]);
  return total;
};

const showToast = (msg) => {
  const t = document.getElementById('toast-msg');
  t.textContent = msg;
  t.style.display = 'block';
  clearTimeout(t.timeout);
  t.timeout = setTimeout(() => { t.style.display = 'none'; }, 2200);
};

/* تشخیص انتخاب نشانه روی نقشه */
function isPointNearLine(p, a, b, tol = 10) {
  const L2 = Math.hypot(b.x - a.x, b.y - a.y) ** 2;
  if (L2 === 0) return calcDist(p, a) <= tol;
  let t = ((p.x - a.x) * (b.x - a.x) + (p.y - a.y) * (b.y - a.y)) / L2;
  t = Math.max(0, Math.min(1, t));
  return calcDist(p, { x: a.x + t * (b.x - a.x), y: a.y + t * (b.y - a.y) }) <= tol;
}

function findHitAnnotation(pt, list) {
  for (let i = list.length - 1; i >= 0; i--) {
    const ann = list[i];
    const pts = ann.points;
    if (!pts || pts.length === 0) continue;

    if (ann.type === 'cnt') {
      if (pts.some(q => calcDist(pt, q) <= 18)) return ann;
    } else if (['rect', 'cloud', 'ell'].includes(ann.type) && pts.length === 2) {
      const minX = Math.min(pts[0].x, pts[1].x), maxX = Math.max(pts[0].x, pts[1].x);
      const minY = Math.min(pts[0].y, pts[1].y), maxY = Math.max(pts[0].y, pts[1].y);
      if (pt.x >= minX - 8 && pt.x <= maxX + 8 && pt.y >= minY - 8 && pt.y <= maxY + 8) return ann;
    } else if (['poly', 'len', 'pen', 'hl'].includes(ann.type)) {
      for (let j = 1; j < pts.length; j++) {
        if (isPointNearLine(pt, pts[j - 1], pts[j])) return ann;
      }
    } else if (['polygon', 'area'].includes(ann.type)) {
      let inside = false;
      for (let j = 0, k = pts.length - 1; j < pts.length; k = j++) {
        if (((pts[j].y > pt.y) !== (pts[k].y > pt.y)) &&
            (pt.x < (pts[k].x - pts[j].x) * (pt.y - pts[j].y) / (pts[k].y - pts[j].y) + pts[j].x)) {
          inside = !inside;
        }
      }
      if (inside) return ann;
    } else if (ann.type === 'callout' && pts.length >= 2) {
      if (isPointNearLine(pt, pts[0], pts[1])) return ann;
    }
  }
  return null;
}

/* مدیریت داشبورد و فایل‌ها */
async function loadFilesToDashboard() {
  const container = document.getElementById('file-list-view');
  const files = (await db.getAll()).sort((a, b) => b.updatedAt - a.updatedAt);

  if (files.length === 0) {
    container.innerHTML = `
      <div class="empty-state">
        <div class="empty-icon">📑</div>
        <h3>هیچ نقشه‌ای در دستگاه موجود نیست</h3>
        <p>با زدن دکمه‌ی + فایل PDF نقشه‌ی اجرایی خود را وارد کنید.</p>
      </div>`;
    return;
  }

  container.innerHTML = files.map(f => `
    <div class="file-item-card" data-doc-id="${f.id}">
      <span style="font-size:28px">📄</span>
      <div class="file-details">
        <div class="file-title">${f.name}</div>
        <div class="file-meta">آخرین دسترسی: ${formatPersianDate(f.updatedAt)} | حجم: ${(f.blob.size / (1024 * 1024)).toFixed(1)} مگابایت</div>
      </div>
      <button class="icon-btn delete-file-btn" data-del-id="${f.id}">🗑</button>
    </div>
  `).join('');
}

document.getElementById('fab-add').onclick = () => document.getElementById('file-input').click();

document.getElementById('file-input').onchange = async (e) => {
  for (const file of e.target.files) {
    const docItem = {
      id: 'doc_' + Date.now() + '_' + Math.random().toString(36).slice(2, 7),
      name: file.name,
      blob: file,
      updatedAt: Date.now(),
      scales: {},
      annotations: {}
    };
    await db.save(docItem);
  }
  e.target.value = '';
  loadFilesToDashboard();
  showToast('نقشه با موفقیت اضافه شد');
};

document.getElementById('file-list-view').onclick = async (e) => {
  const delBtn = e.target.closest('.delete-file-btn');
  if (delBtn) {
    e.stopPropagation();
    if (confirm('این نقشه و تمام نشانه‌گذاری‌های آن حذف شود؟')) {
      await db.delete(delBtn.dataset.delId);
      loadFilesToDashboard();
    }
    return;
  }

  const card = e.target.closest('.file-item-card');
  if (card) openDocument(card.dataset.docId);
};

/* بارگذاری و رندر نقشه */
async function openDocument(id) {
  currentDoc = await db.get(id);
  currentDoc.annotations = currentDoc.annotations || {};
  currentDoc.scales = currentDoc.scales || {};

  try {
    const buffer = await currentDoc.blob.arrayBuffer();
    pdfDocInstance = await pdfjsLib.getDocument({ data: buffer }).promise;
  } catch (err) {
    showToast('خطا در بارگذاری فایل PDF');
    return;
  }

  document.getElementById('home-screen').classList.remove('active');
  document.getElementById('viewer-screen').classList.add('active');
  document.getElementById('viewer-doc-title').textContent = currentDoc.name;

  currentPageNumber = 1;
  const initialPage = await pdfDocInstance.getPage(1);
  const viewportMeta = initialPage.getViewport({ scale: 1.0 });

  const viewWidth = document.getElementById('viewport').clientWidth - 32;
  currentZoomScale = viewWidth / viewportMeta.width;

  renderStage();
}

async function renderStage() {
  if (!pdfDocInstance) return;
  const page = await pdfDocInstance.getPage(currentPageNumber);
  const dpr = window.devicePixelRatio || 1.5;
  const viewport = page.getViewport({ scale: currentZoomScale });

  const pdfCanvas = document.getElementById('pdf-render-canvas');
  const overlayCanvas = document.getElementById('drawing-overlay-canvas');
  const container = document.getElementById('canvas-wrapper');

  container.style.width = viewport.width + 'px';
  container.style.height = viewport.height + 'px';

  pdfCanvas.width = Math.floor(viewport.width * dpr);
  pdfCanvas.height = Math.floor(viewport.height * dpr);
  pdfCanvas.style.width = viewport.width + 'px';
  pdfCanvas.style.height = viewport.height + 'px';

  overlayCanvas.width = pdfCanvas.width;
  overlayCanvas.height = pdfCanvas.height;
  overlayCanvas.style.width = viewport.width + 'px';
  overlayCanvas.style.height = viewport.height + 'px';

  document.getElementById('btn-page-indicator').textContent = `${faNum(currentPageNumber, 0)} / ${faNum(pdfDocInstance.numPages, 0)}`;

  if (renderTask) {
    try { renderTask.cancel(); } catch (e) {}
  }

  const renderContext = {
    canvasContext: pdfCanvas.getContext('2d'),
    viewport: page.getViewport({ scale: currentZoomScale * dpr })
  };

  renderTask = page.render(renderContext);
  try {
    await renderTask.promise;
  } catch (err) {}

  drawAllAnnotations();
}

/* رسم لایه‌های نشانه‌گذاری */
function drawAllAnnotations() {
  const canvas = document.getElementById('drawing-overlay-canvas');
  const ctx = canvas.getContext('2d');
  const dpr = window.devicePixelRatio || 1.5;

  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  ctx.setTransform(currentZoomScale * dpr, 0, 0, currentZoomScale * dpr, 0, 0);

  const list = currentDoc.annotations[currentPageNumber] || [];
  list.forEach(ann => renderSingleAnnotation(ctx, ann, ann === currentSelectedAnnotation));

  if (temporaryAnnotation) {
    renderSingleAnnotation(ctx, temporaryAnnotation, false, true);
  }
}

function renderSingleAnnotation(ctx, ann, isSelected = false) {
  const pts = ann.points;
  if (!pts || pts.length === 0) return;

  ctx.save();
  ctx.strokeStyle = ann.color;
  ctx.fillStyle = ann.color;
  ctx.lineWidth = 2.5;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';

  if (isSelected) {
    ctx.shadowColor = '#0b6bcb';
    ctx.shadowBlur = 10;
  }

  const scalePpm = currentDoc.scales[currentPageNumber];

  switch (ann.type) {
    case 'pen':
    case 'hl':
      if (ann.type === 'hl') {
        ctx.globalAlpha = 0.35;
        ctx.lineWidth = 14;
      }
      ctx.beginPath();
      pts.forEach((p, idx) => idx === 0 ? ctx.moveTo(p.x, p.y) : ctx.lineTo(p.x, p.y));
      ctx.stroke();
      break;

    case 'rect': {
      const minX = Math.min(pts[0].x, pts[1].x), minY = Math.min(pts[0].y, pts[1].y);
      const w = Math.abs(pts[1].x - pts[0].x), h = Math.abs(pts[1].y - pts[0].y);
      ctx.strokeRect(minX, minY, w, h);
      break;
    }

    case 'ell': {
      const minX = Math.min(pts[0].x, pts[1].x), minY = Math.min(pts[0].y, pts[1].y);
      const w = Math.abs(pts[1].x - pts[0].x), h = Math.abs(pts[1].y - pts[0].y);
      ctx.beginPath();
      ctx.ellipse(minX + w / 2, minY + h / 2, w / 2, h / 2, 0, 0, Math.PI * 2);
      ctx.stroke();
      break;
    }

    case 'arrow':
      ctx.beginPath();
      ctx.moveTo(pts[0].x, pts[0].y);
      ctx.lineTo(pts[1].x, pts[1].y);
      ctx.stroke();
      drawArrowHead(ctx, pts[0], pts[1]);
      break;

    case 'cloud':
      drawRevisionCloud(ctx, pts[0], pts[1]);
      break;

    case 'callout': {
      const target = pts[0];
      const boxPt = pts[1];
      ctx.beginPath();
      ctx.moveTo(target.x, target.y);
      ctx.lineTo(boxPt.x, boxPt.y);
      ctx.stroke();
      drawArrowHead(ctx, boxPt, target);

      ctx.fillStyle = '#fffdf0';
      ctx.strokeStyle = ann.color;
      ctx.fillRect(boxPt.x, boxPt.y, 140, 46);
      ctx.strokeRect(boxPt.x, boxPt.y, 140, 46);

      ctx.fillStyle = '#0f172a';
      ctx.font = '12px Vazirmatn, sans-serif';
      ctx.direction = 'rtl';
      ctx.fillText(ann.text || 'توضیحات فنی', boxPt.x + 130, boxPt.y + 26);
      break;
    }

    case 'poly':
      ctx.beginPath();
      pts.forEach((p, idx) => idx === 0 ? ctx.moveTo(p.x, p.y) : ctx.lineTo(p.x, p.y));
      ctx.stroke();
      break;

    case 'polygon':
      ctx.beginPath();
      pts.forEach((p, idx) => idx === 0 ? ctx.moveTo(p.x, p.y) : ctx.lineTo(p.x, p.y));
      ctx.closePath();
      ctx.globalAlpha = 0.2;
      ctx.fill();
      ctx.globalAlpha = 1.0;
      ctx.stroke();
      break;

    case 'text':
      ctx.font = 'bold 14px Vazirmatn, sans-serif';
      ctx.direction = 'rtl';
      ctx.fillText(ann.text || '', pts[0].x, pts[0].y);
      break;

    case 'len': {
      ctx.beginPath();
      pts.forEach((p, idx) => idx === 0 ? ctx.moveTo(p.x, p.y) : ctx.lineTo(p.x, 
