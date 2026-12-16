import { getDocument, GlobalWorkerOptions } from './vendor/pdfjs-6.5.438/pdf.min.mjs';

const assets = new URL('./vendor/pdfjs-6.5.438/', import.meta.url);
GlobalWorkerOptions.workerSrc = new URL('pdf.worker.min.mjs', assets).href;

export async function previewPDF(container, url, signal) {
  if (signal.aborted) return;
  const documentTask = getDocument({
    url,
    // 让 PDF.js 通过 Range 按需取数据,不在后台继续下载整本。
    disableStream: true,
    disableAutoFetch: true,
    cMapUrl: new URL('cmaps/', assets).href,
    standardFontDataUrl: new URL('standard_fonts/', assets).href,
    wasmUrl: new URL('wasm/', assets).href,
    iccUrl: new URL('iccs/', assets).href,
    isEvalSupported: false,
  });
  let renderTask, resize, frame;
  const stop = () => {
    cancelAnimationFrame(frame);
    resize?.disconnect();
    renderTask?.cancel();
    return documentTask.destroy().catch(() => {});
  };
  signal.addEventListener('abort', stop, { once: true });
  let pdf;
  try {
    pdf = await documentTask.promise;
  } catch (error) {
    if (!signal.aborted) {
      signal.removeEventListener('abort', stop);
      await stop();
      throw error;
    }
    return;
  }
  if (signal.aborted) return;
  const firstPage = await pdf.getPage(1).catch(() => null);
  if (signal.aborted) return;

  const main = container.closest('#main');
  const viewer = document.createElement('div');
  viewer.className = 'pdf-preview';
  viewer.innerHTML = `
    <div class="pdf-nav">
      <button type="button" data-pdf-prev>上一页</button>
      <span role="status"></span>
      <button type="button" data-pdf-next>下一页</button>
    </div>`;
  const nav = viewer.firstElementChild;
  const previous = nav.querySelector('[data-pdf-prev]');
  const next = nav.querySelector('[data-pdf-next]');
  const status = nav.querySelector('[role="status"]');

  // 用首页尺寸占位,滚动条从一开始就能拖到末页。横竖混排时再逐页校正。
  function setSize(el, { width, height }) {
    el.style.setProperty('--pdf-ratio', `${width} / ${height}`);
    el.style.setProperty('--pdf-width', `${width * 2}px`);
  }
  const estimate = firstPage?.getViewport({ scale: 1 }) || { width: 595, height: 842 };
  setSize(viewer, estimate);
  const sheets = Array.from({ length: pdf.numPages }, (_, i) => {
    const sheet = document.createElement('div');
    sheet.className = 'pdf-sheet';
    sheet.dataset.page = i + 1;
    viewer.append(sheet);
    return sheet;
  });
  container.replaceChildren(viewer);

  // 二分查找落在阅读区内的页面,滚动时不用逐页量位置。
  function pageAt(y) {
    let lo = 0, hi = sheets.length - 1;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (sheets[mid].getBoundingClientRect().bottom <= y) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }

  let current, jumpTop, drawing = -1;
  let nearby = new Set();
  function select(i) {
    if (i === current) return;
    current = i;
    status.textContent = `${i + 1} / ${pdf.numPages} 页`;
    previous.disabled = i === 0;
    next.disabled = i === sheets.length - 1;
  }
  function jump(i) {
    main.scrollTop += sheets[i].getBoundingClientRect().top - nav.getBoundingClientRect().bottom;
    // 短页可能同时显示好几张,手动翻页后以选中的页为准,直到再次滚动。
    jumpTop = main.scrollTop;
    select(i);
    schedule();
  }
  previous.addEventListener('click', () => jump(current - 1), { signal });
  next.addEventListener('click', () => jump(current + 1), { signal });

  function release(sheet) {
    const canvas = sheet.firstElementChild;
    if (canvas) canvas.width = canvas.height = 0;
    sheet.replaceChildren();
  }

  async function draw(i) {
    drawing = i;
    const sheet = sheets[i];
    let page;
    try {
      page = i === 0 && firstPage ? firstPage : await pdf.getPage(i + 1);
      if (signal.aborted || !nearby.has(i)) return;
      const original = page.getViewport({ scale: 1 });
      if (original.width !== estimate.width || original.height !== estimate.height) {
        const before = sheets[current].getBoundingClientRect().top;
        setSize(sheet, original);
        if (i < current) main.scrollTop += sheets[current].getBoundingClientRect().top - before;
      }
      const width = sheet.clientWidth;
      const viewport = page.getViewport({ scale: width / original.width });
      const density = Math.min(devicePixelRatio || 1, 2, Math.sqrt(8e6 / (viewport.width * viewport.height)));
      const canvas = document.createElement('canvas');
      canvas.className = 'pdf-page';
      canvas.setAttribute('role', 'img');
      canvas.setAttribute('aria-label', `PDF 第 ${i + 1} 页`);
      canvas.width = Math.max(1, Math.floor(viewport.width * density));
      canvas.height = Math.max(1, Math.floor(viewport.height * density));
      canvas.dataset.width = width;
      renderTask = page.render({ canvas, viewport, transform: [density, 0, 0, density, 0, 0] });
      await renderTask.promise;
      if (signal.aborted || !nearby.has(i)) return;
      release(sheet);
      sheet.append(canvas);
    } catch (error) {
      if (signal.aborted || error.name === 'RenderingCancelledException' || !nearby.has(i)) return;
      sheet.textContent = `第 ${i + 1} 页预览失败`;
    } finally {
      page?.cleanup();
      renderTask = null;
      drawing = -1;
      schedule();
    }
  }

  function schedule() {
    if (!frame && !signal.aborted) frame = requestAnimationFrame(update);
  }
  function update() {
    frame = null;
    const top = nav.getBoundingClientRect().bottom, bottom = main.getBoundingClientRect().bottom;
    if (!viewer.clientWidth || top >= bottom) return;
    const first = pageAt(top);
    let last = pageAt(bottom);
    if (last > first && sheets[last].getBoundingClientRect().top >= bottom) last--;
    if (main.scrollTop !== jumpTop || current < first || current > last) {
      jumpTop = null;
      // 一屏能放下多张短页时,第一张滑过一半才切换页码。
      const rect = sheets[first].getBoundingClientRect();
      const pastHalf = rect.bottom - top < Math.min(rect.height, bottom - top) / 2;
      const atEnd = main.scrollTop > 0 && main.scrollTop + main.clientHeight >= main.scrollHeight - 1;
      select(atEnd ? last : pastHalf && first < last ? first + 1 : first);
    }

    // 先画当前页和其余可见页,再往前后各预载一页。每画完一张重新看滚动位置。
    const wanted = new Set([current]);
    for (let i = first; i <= last; i++) wanted.add(i);
    if (last + 1 < sheets.length) wanted.add(last + 1);
    if (first > 0) wanted.add(first - 1);
    for (const i of nearby) if (!wanted.has(i)) release(sheets[i]);
    nearby = wanted;
    if (drawing !== -1) {
      if (!nearby.has(drawing)) renderTask?.cancel();
      return;
    }
    for (const i of nearby) {
      const sheet = sheets[i];
      // 变宽时重画,新画布完成前保留旧图。
      const canvas = sheet.firstElementChild;
      if (!sheet.firstChild || (canvas && Number(canvas.dataset.width) < sheet.clientWidth)) return draw(i);
    }
  }
  main.addEventListener('scroll', schedule, { passive: true, signal });
  resize = new ResizeObserver(schedule);
  resize.observe(main);
  resize.observe(viewer);
  signal.addEventListener('abort', () => {
    for (const i of nearby) release(sheets[i]);
  }, { once: true });
  select(0);
  await update();
}
