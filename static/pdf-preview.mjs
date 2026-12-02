import { getDocument, GlobalWorkerOptions } from './vendor/pdfjs-6.5.438/pdf.min.mjs';

const assets = new URL('./vendor/pdfjs-6.5.438/', import.meta.url);
GlobalWorkerOptions.workerSrc = new URL('pdf.worker.min.mjs', assets).href;

export async function previewPDF(container, url, signal) {
  if (signal.aborted) return;
  const documentTask = getDocument({
    url,
    cMapUrl: new URL('cmaps/', assets).href,
    standardFontDataUrl: new URL('standard_fonts/', assets).href,
    wasmUrl: new URL('wasm/', assets).href,
    iccUrl: new URL('iccs/', assets).href,
    isEvalSupported: false,
  });
  let renderTask;
  const stop = () => {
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

  container.innerHTML = `
    <div class="pdf-nav">
      <button type="button" data-pdf-prev>上一页</button>
      <span role="status"></span>
      <button type="button" data-pdf-next>下一页</button>
    </div>
    <canvas class="pdf-page" role="img" hidden></canvas>`;
  const previous = container.querySelector('[data-pdf-prev]');
  const next = container.querySelector('[data-pdf-next]');
  const status = container.querySelector('[role="status"]');
  const canvas = container.querySelector('canvas');
  let pageNumber;

  async function showPage(number) {
    previous.disabled = next.disabled = true;
    status.textContent = `正在载入第 ${number} 页…`;
    try {
      const page = await pdf.getPage(number);
      if (signal.aborted) return;
      const original = page.getViewport({ scale: 1 });
      const width = Math.min(container.clientWidth || 800, original.width * 2);
      const viewport = page.getViewport({ scale: width / original.width });
      const density = Math.min(devicePixelRatio || 1, 2, Math.sqrt(8e6 / (viewport.width * viewport.height)));
      canvas.width = Math.max(1, Math.floor(viewport.width * density));
      canvas.height = Math.max(1, Math.floor(viewport.height * density));
      canvas.style.width = `${viewport.width}px`;
      renderTask = page.render({ canvas, viewport, transform: [density, 0, 0, density, 0, 0] });
      await renderTask.promise;
      if (signal.aborted) return;
      page.cleanup();
      canvas.setAttribute('aria-label', `PDF 第 ${number} 页`);
      canvas.hidden = false;
      status.textContent = `${number} / ${pdf.numPages} 页`;
    } catch {
      if (signal.aborted) return;
      canvas.hidden = true;
      status.textContent = `第 ${number} 页预览失败`;
    } finally {
      renderTask = null;
      if (!signal.aborted) {
        pageNumber = number;
        previous.disabled = number <= 1;
        next.disabled = number >= pdf.numPages;
      }
    }
  }

  previous.addEventListener('click', () => showPage(pageNumber - 1));
  next.addEventListener('click', () => showPage(pageNumber + 1));
  await showPage(1);
}
