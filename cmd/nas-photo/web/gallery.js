function rebuildItemIndex() {
  const indexMap = state.itemIndexById instanceof Map ? state.itemIndexById : (state.itemIndexById = new Map());
  indexMap.clear();
  for (let i = 0; i < state.items.length; i += 1) {
    indexMap.set(state.items[i].id, i);
  }
  return indexMap;
}

function appendItemIndex(startIndex) {
  const indexMap = state.itemIndexById instanceof Map ? state.itemIndexById : (state.itemIndexById = new Map());
  for (let i = startIndex; i < state.items.length; i += 1) {
    indexMap.set(state.items[i].id, i);
  }
  return indexMap;
}

function ensureItemIndex() {
  if (!(state.itemIndexById instanceof Map) || state.itemIndexById.size !== state.items.length) {
    return rebuildItemIndex();
  }
  return state.itemIndexById;
}

function invalidateGalleryTopCache() {
  if (state.galleryRiverGeometry) state.galleryRiverGeometry.galleryTop = null;
}

function getGalleryRiverMetrics(gallery, className) {
  const key = `${className}:${window.innerWidth <= 767 ? 'm' : 'd'}`;
  if (state.galleryStyleCache?.key === key) return state.galleryStyleCache;
  const style = getComputedStyle(gallery);
  const metrics = {
    key,
    paddingLeft: parseFloat(style.paddingLeft) || 0,
    paddingRight: parseFloat(style.paddingRight) || 0,
    paddingTop: parseFloat(style.paddingTop) || 0,
    gap: parseFloat(style.getPropertyValue('--river-gap')) || 0,
    targetHeight: parseFloat(style.getPropertyValue('--river-target-height')) || 180
  };
  state.galleryStyleCache = metrics;
  return metrics;
}

function cancelPendingImages(node) {
  if (!node || node.nodeType !== 1) return;
  if (node.tagName === 'IMG') {
    if (!node.complete || !node.naturalWidth) node.removeAttribute('src');
    return;
  }
  const images = node.querySelectorAll('img');
  for (let i = 0; i < images.length; i += 1) {
    const img = images[i];
    if (!img.complete || !img.naturalWidth) img.removeAttribute('src');
  }
}

async function showGallery({seeded = false, initialViewState = null} = {}) {
  if ($('#gallery')) {
    updateGalleryLabels();
    updateGalleryItems();
    return refreshGalleryItems();
  }
  const token = ++state.galleryToken;
  clearTimeout(state.pollTimer);
  state.galleryRefreshRequest?.controller.abort();
  state.galleryRefreshRequest = null;
  state.scanMonitorToken++;
  state.scanWatch = {scan: false, thumbnails: false, cleanup: false};
  state.galleryObserver?.disconnect();
  state.galleryObserver = null;
  disconnectBatchThumbObserver();
  cancelAnimationFrame(state.galleryRenderFrame);
  state.galleryRenderFrame = 0;
  state.galleryRiverGeometry = null;
  state.galleryRiverRange = null;
  state.galleryStyleCache = null;
  cancelGalleryScroll();
  state.galleryQuery = queryString();
  document.body.classList.remove('viewer-open');
  if (!seeded) {
    state.items = [];
    state.nextOffset = 0;
  }
  rebuildItemIndex();
  state.pageLoadRequest = null;
  app.innerHTML = `<m3e-linear-progress-indicator class="progress" variant="wavy" mode="indeterminate" aria-label="${t('loading')}" hidden></m3e-linear-progress-indicator>
    <p class="notice job-status" id="job-status" hidden></p>
    <header class="top-shell"><div class="top-layout">
      <strong class="top-title">NAS-PHOTO</strong>
      <div class="top top-actions top-toolbar" role="toolbar" aria-label="NAS-PHOTO">
        <div class="toolbar-segment" data-toolbar-segment="sort-menu"><m3e-button variant="tonal" size="small" id="sort-menu" aria-label="${t('sort')}" data-tooltip="${t('sortTip')}"><m3e-icon slot="icon" name="sort"></m3e-icon><span class="toolbar-label">${t('sort')}</span></m3e-button></div>
        <div class="toolbar-segment" data-toolbar-segment="view-menu"><m3e-button variant="tonal" size="small" id="view-menu" aria-label="${t('view')}" data-tooltip="${t('viewTip')}"><m3e-icon slot="icon" name="grid_view"></m3e-icon><span class="toolbar-label">${t('view')}</span></m3e-button></div>
        <div class="toolbar-segment" data-toolbar-segment="filter-menu"><m3e-button variant="tonal" size="small" id="filter-menu" aria-label="${t('filter')}" data-tooltip="${t('filterTip')}"><m3e-icon slot="icon" name="filter_alt"></m3e-icon><span class="toolbar-label">${t('filter')}</span></m3e-button></div>
        <div class="toolbar-segment" data-toolbar-segment="scan-menu"><m3e-button variant="tonal" size="small" id="scan-menu" aria-label="${t('rescan')}" data-tooltip="${t('rescanTip')}"><m3e-icon slot="icon" name="sync"></m3e-icon><span class="toolbar-label">${t('rescan')}</span></m3e-button></div>
        <div class="toolbar-segment toolbar-segment-settings" data-toolbar-segment="settings"><m3e-icon-button variant="tonal" size="small" id="settings" aria-label="${t('settings')}" data-tooltip="${t('settingsTip')}"><m3e-icon name="settings"></m3e-icon></m3e-icon-button></div>
      </div>
    </div></header>
    <div class="selection-summary" id="selection-summary"></div>
    <main class="gallery ${state.layout} size-${state.size}" id="gallery"><p class="empty">${t('loading')}</p></main>`;
  connectGalleryShell();
  if (seeded) {
    const scrollY = Math.max(0, Number(initialViewState?.galleryScrollY) || 0);
    if (initialViewState?.media && findItem(initialViewState.media)) {
      openViewer(initialViewState.media);
      state.viewerScrollY = scrollY;
      restoreViewerZoom(initialViewState);
      restoreViewerVideo(initialViewState);
      document.documentElement.classList.remove('embedded-opening-viewer');
      updateGalleryItems();
    } else {
      updateGalleryItems();
      if (scrollY) window.scrollTo(0, scrollY);
    }
    if (state.nextOffset >= 0) void loadRemainingPages(token);
    monitorScan(token);
    return;
  }
  try {
    await loadPage(0, token);
    void loadRemainingPages(token);
    monitorScan(token);
  } catch (reason) {
    if (token === state.galleryToken) $('#gallery').innerHTML = `<p class="error">${escapeHTML(reason.message)}</p>`;
  }
}

async function refreshGalleryItems({broadcast = false} = {}) {
  const gallery = $('#gallery');
  if (!gallery) return;
  state.galleryRefreshRequest?.controller.abort();
  const request = {controller: new AbortController(), query: queryString()};
  state.galleryRefreshRequest = request;
  const params = new URLSearchParams(request.query);
  params.set('snapshot', '1');
  try {
    // Keep the published items and DOM usable until the complete replacement is ready.
    const page = await api(`/api/media?${params}`, {signal: request.controller.signal});
    if (state.galleryRefreshRequest !== request || $('#gallery') !== gallery) return;
    const preserveAnchor = state.galleryQuery === request.query;
    const token = ++state.galleryToken;
    const previousItems = state.items;
    state.galleryQuery = request.query;
    state.items = page.items || [];
    rebuildItemIndex();
    state.total = page.total || 0;
    state.nextOffset = -1;
    state.pageLoadRequest = null;
    updateGalleryItems(preserveAnchor);
    syncViewerGalleryItems(previousItems);
    if (broadcast) mediaLibraryChannel?.postMessage({type: 'libraryChanged'});
    monitorScan(token);
  } catch (reason) {
    if (request.controller.signal.aborted || state.galleryRefreshRequest !== request) return;
    const status = $('#job-status');
    if (status && $('#gallery') === gallery) {
      status.hidden = false;
      status.textContent = reason.message;
      invalidateGalleryTopCache();
    }
    throw reason;
  } finally {
    if (state.galleryRefreshRequest === request) state.galleryRefreshRequest = null;
  }
}

async function loadPage(offset, token = state.galleryToken) {
  const params = new URLSearchParams(state.galleryQuery || queryString());
  params.set('offset', String(offset));
  const page = await api(`/api/media?${params}`);
  if (token !== state.galleryToken) return;
  const previousItems = state.items;
  const incoming = page.items || [];
  if (offset === 0) {
    state.items = incoming.slice();
    rebuildItemIndex();
  } else if (incoming.length) {
    const startIndex = state.items.length;
    state.items.push(...incoming);
    appendItemIndex(startIndex);
  }
  state.total = page.total || 0;
  state.nextOffset = page.nextOffset;
  updateGalleryItems();
  syncViewerGalleryItems(previousItems);
}

async function loadNextPage(token = state.galleryToken) {
  if (token !== state.galleryToken || state.nextOffset < 0) return false;
  if (state.pageLoadRequest?.token === token) {
    await state.pageLoadRequest.promise;
    return token === state.galleryToken;
  }

  const offset = state.nextOffset;
  const request = {token, promise: loadPage(offset, token)};
  state.pageLoadRequest = request;
  try {
    await request.promise;
    return token === state.galleryToken;
  } finally {
    if (state.pageLoadRequest === request) state.pageLoadRequest = null;
  }
}

async function loadRemainingPages(token = state.galleryToken) {
  try {
    while (token === state.galleryToken && state.nextOffset >= 0) {
      if (!await loadNextPage(token)) return;
      await new Promise(resolve => setTimeout(resolve, 0));
    }
  } catch (reason) {
    const gallery = $('#gallery');
    if (token === state.galleryToken && gallery) {
      gallery.insertAdjacentHTML('beforeend', `<p class="error">${escapeHTML(reason.message)}</p>`);
    }
  }
}

function captureGalleryPosition(gallery, ids) {
  const viewerOpen = document.body.classList.contains('viewer-open');
  const scrollY = viewerOpen ? state.viewerScrollY : window.scrollY;
  const viewportTop = scrollY - window.scrollY;
  let anchor = null;
  for (const tile of gallery.querySelectorAll('.tile')) {
    if (ids && !ids.has(tile.dataset.id)) continue;
    const rect = tile.getBoundingClientRect();
    if (rect.bottom > viewportTop) {
      anchor = {tile, offset: rect.top - viewportTop};
      break;
    }
  }
  return {scrollY, anchor, focus: gallery.contains(document.activeElement) ? document.activeElement : null};
}

function restoreGalleryPosition(position) {
  let scrollY = position.scrollY;
  if (position.anchor?.tile.isConnected) {
    scrollY = position.anchor.tile.getBoundingClientRect().top + window.scrollY - position.anchor.offset;
  }
  if (document.body.classList.contains('viewer-open')) state.viewerScrollY = Math.max(0, scrollY);
  else if (Math.abs(window.scrollY - scrollY) > 0.5) {
    window.scrollTo({top: Math.max(0, scrollY), left: window.scrollX, behavior: 'instant'});
  }
  if (position.focus?.isConnected && document.activeElement !== position.focus) {
    position.focus.focus({preventScroll: true});
  }
}

function reconcileGalleryChildren(parent, children) {
  let cursor = parent.firstChild;
  for (const child of children) {
    if (child === cursor) cursor = cursor.nextSibling;
    else parent.insertBefore(child, cursor);
  }
  while (cursor) {
    const next = cursor.nextSibling;
    cursor.remove();
    cursor = next;
  }
}

function updateGalleryItems(preserveAnchor = true) {
  const gallery = $('#gallery');
  if (!gallery) return;
  if (state.layout === 'river') {
    updateRiverGallery(preserveAnchor);
    return;
  }
  state.galleryObserver?.disconnect();
  state.galleryObserver = null;
  state.galleryRiverGeometry = null;
  state.galleryRiverRange = null;
  const ids = ensureItemIndex();
  const position = captureGalleryPosition(gallery, ids);
  if (!preserveAnchor) position.anchor = null;
  const existingTiles = new Map([...gallery.querySelectorAll('.tile')].map(tile => [tile.dataset.id, tile]));
  let geometryChanged = Boolean(state.galleryLayoutFrame);
  const newTiles = [];
  const tiles = state.items.map((item, index) => {
    let tile = existingTiles.get(item.id);
    if (!tile || tile.dataset.kind !== item.kind) {
      const template = document.createElement('template');
      template.innerHTML = tileHTML(item, index < 16).trim();
      tile = template.content.firstElementChild;
      newTiles.push(tile);
      geometryChanged = true;
    } else {
      if (tile.getAttribute('aria-label') !== item.name) tile.setAttribute('aria-label', item.name);
      if (tile.dataset.tooltip !== t('mediaTip')) tile.dataset.tooltip = t('mediaTip');
      const source = mediaThumbnailURL(item);
      const contentVersion = mediaContentVersion(item);
      if (tile.dataset.contentVersion !== contentVersion) {
        tile.dataset.contentVersion = contentVersion;
        state.aspectRatios.delete(item.id);
        state.aspectRatioVersions.delete(item.id);
      }
      if (tile.dataset.thumbnailSource !== source) {
        replaceGalleryThumbnail(tile, source);
      }
      const ratio = String(galleryAspectRatio(item));
      if (tile.dataset.aspectRatio !== ratio) {
        tile.dataset.aspectRatio = ratio;
        geometryChanged = true;
      }
    }
    return tile;
  });
  const className = `gallery ${state.layout} size-${state.size}`;
  geometryChanged ||= gallery.className !== className || existingTiles.size !== tiles.length ||
    [...existingTiles.values()].some((tile, index) => tile !== tiles[index]);
  if (gallery.className !== className) gallery.className = className;
  cancelAnimationFrame(state.galleryLayoutFrame);
  state.galleryLayoutFrame = 0;
  if (!state.items.length) {
    const empty = gallery.querySelector(':scope > .empty') || document.createElement('p');
    empty.className = 'empty';
    empty.textContent = t('noMedia');
    reconcileGalleryChildren(gallery, [empty]);
  } else if (geometryChanged) {
    tiles.forEach(tile => {
      tile.style.removeProperty('width');
      tile.style.removeProperty('height');
    });
    reconcileGalleryChildren(gallery, tiles);
  }
  $$(':scope > .error', gallery).forEach(error => error.remove());
  bindGalleryThumbnails(gallery, newTiles);
  restoreGalleryPosition(position);
  updateGallerySummary();
}

function updateGalleryLabels() {
  const labels = [['sort-menu', 'sort', 'sortTip'], ['view-menu', 'view', 'viewTip'],
    ['filter-menu', 'filter', 'filterTip'], ['scan-menu', 'rescan', 'rescanTip']];
  labels.forEach(([id, label, tip]) => {
    const button = $(`#${id}`);
    if (!button) return;
    button.lastChild.textContent = t(label);
    button.dataset.tooltip = t(tip);
  });
  const settings = $('#settings');
  settings?.setAttribute('aria-label', t('settings'));
  if (settings) settings.dataset.tooltip = t('settingsTip');
  $('.progress')?.setAttribute('aria-label', t('loading'));
}

function updateGallerySummary() {
  const sortLabels = {captured: t('captured'), created: t('created'), modified: t('modified'), name: t('name'), random: t('random')};
  const filterLabels = {'': t('all'), image: t('images'), video: t('videos')};
  const filterConditionLabel = state.filterCondition === 'duplicates' ? ` · ${t('duplicates')}` : '';
  const subSortLabel = state.subSort === 'same-day-name' && ['captured', 'created', 'modified'].includes(state.sort)
    ? ` · ${t('sameDayName')}` : '';
  $('#selection-summary').textContent =
    `${sortLabels[state.sort]}${state.sort === 'random' ? '' : ` · ${state.order === 'asc' ? t('ascending') : t('descending')}`}${subSortLabel} / ` +
    `${state.layout === 'river' ? t('river') : t('square')} · ${{small:t('small'),medium:t('medium'),large:t('large')}[state.size]} / ` +
    `${filterLabels[state.filter]}${filterConditionLabel} · ${state.total}`;
}

function galleryAspectRatio(item) {
  if (item.kind === 'video') return 1;
  const decodedRatio = state.aspectRatioVersions.get(item.id) === mediaContentVersion(item)
    ? state.aspectRatios.get(item.id) : null;
  return decodedRatio || (Number(item.width) > 0 && Number(item.height) > 0
    ? Number(item.width) / Number(item.height) : 4 / 3);
}

const BATCH_THUMB_CACHE_MAX = 2000;
const BATCH_THUMB_CHUNK_SIZE = 48;
const BATCH_THUMB_MAX_CONCURRENT = 3;
const BATCH_THUMB_PRUNE_INTERVAL = 64;
const batchThumbCache = new Map();
const batchThumbInFlight = new Map();
const staleBatchBlobUrls = new Set();
const batchThumbQueueHigh = [];
const batchThumbQueueRest = [];
let batchThumbActiveStreams = 0;
let batchThumbDrainScheduled = false;
let batchThumbAddsSincePrune = 0;
let batchThumbObserver = null;

function supportsBatchThumbnails() {
  return typeof fetch === 'function' &&
    typeof ReadableStream === 'function' &&
    typeof URL === 'function' &&
    typeof URL.createObjectURL === 'function' &&
    typeof location === 'object' &&
    /^https?:$/.test(location.protocol);
}

function collectInUseBlobUrls() {
  const inUse = new Set();
  if (typeof document === 'undefined') return inUse;
  const imgs = document.querySelectorAll('img[src^="blob:"]');
  for (let i = 0; i < imgs.length; i += 1) {
    const srcAttr = imgs[i].getAttribute('src');
    if (srcAttr) inUse.add(srcAttr);
  }
  return inUse;
}

function pruneBatchThumbCache(protectedKey = '') {
  batchThumbAddsSincePrune = 0;
  if (batchThumbCache.size <= BATCH_THUMB_CACHE_MAX && staleBatchBlobUrls.size === 0) return;
  const inUse = collectInUseBlobUrls();
  if (staleBatchBlobUrls.size > 0) {
    for (const url of staleBatchBlobUrls) {
      if (!inUse.has(url)) {
        staleBatchBlobUrls.delete(url);
        try { URL.revokeObjectURL(url); } catch {}
      }
    }
  }
  if (batchThumbCache.size > BATCH_THUMB_CACHE_MAX) {
    for (const [k, u] of batchThumbCache) {
      if (batchThumbCache.size <= BATCH_THUMB_CACHE_MAX) break;
      if (k === protectedKey || inUse.has(u)) continue;
      batchThumbCache.delete(k);
      try { URL.revokeObjectURL(u); } catch {}
    }
  }
}

function setBatchThumbCache(key, objectUrl) {
  const prev = batchThumbCache.get(key);
  if (prev && prev !== objectUrl) {
    staleBatchBlobUrls.add(prev);
  }
  batchThumbCache.delete(key);
  batchThumbCache.set(key, objectUrl);
  batchThumbAddsSincePrune += 1;
  if ((batchThumbCache.size > BATCH_THUMB_CACHE_MAX || staleBatchBlobUrls.size >= BATCH_THUMB_PRUNE_INTERVAL) &&
      batchThumbAddsSincePrune >= BATCH_THUMB_PRUNE_INTERVAL) {
    pruneBatchThumbCache(key);
  }
}

function disconnectBatchThumbObserver() {
  batchThumbObserver?.disconnect();
  batchThumbObserver = null;
}

function ensureBatchThumbObserver() {
  if (batchThumbObserver || typeof IntersectionObserver !== 'function') return batchThumbObserver;
  batchThumbObserver = new IntersectionObserver(entries => {
    const visibleTiles = [];
    for (let i = 0; i < entries.length; i += 1) {
      const entry = entries[i];
      if (!entry.isIntersecting) continue;
      const tile = entry.target;
      batchThumbObserver?.unobserve(tile);
      if (tile.isConnected) visibleTiles.push(tile);
    }
    if (visibleTiles.length) enqueueBatchThumbTiles(visibleTiles);
  }, {rootMargin: '600px 0px'});
  return batchThumbObserver;
}

function clearBatchThumbCache() {
  for (const url of batchThumbCache.values()) {
    try { URL.revokeObjectURL(url); } catch {}
  }
  for (const url of staleBatchBlobUrls) {
    try { URL.revokeObjectURL(url); } catch {}
  }
  batchThumbCache.clear();
  staleBatchBlobUrls.clear();
  batchThumbInFlight.clear();
  batchThumbQueueHigh.length = 0;
  batchThumbQueueRest.length = 0;
  batchThumbAddsSincePrune = 0;
  disconnectBatchThumbObserver();
}
if (typeof window === 'object') {
  window.clearBatchThumbCache = clearBatchThumbCache;
  window.getLiveBatchThumbURL = key => (key ? batchThumbCache.get(key) || '' : '');
}

function applyBatchThumbToTile(tile, objectUrl, fallbackSrc) {
  const img = tile?.querySelector?.('img:not([data-thumbnail-pending])');
  if (!img) return;
  delete img.dataset.batchThumbSrc;
  if (objectUrl) {
    img.src = objectUrl;
  } else if (fallbackSrc) {
    img.src = fallbackSrc;
  }
}

function applyBatchThumbToLiveTiles(id, fallbackTile, objectUrl, fallbackSrc) {
  let applied = false;
  if (typeof document !== 'undefined' && id) {
    const escaped = typeof CSS !== 'undefined' && typeof CSS.escape === 'function' ? CSS.escape(id) : id;
    const liveTiles = document.querySelectorAll(`#gallery .tile[data-id="${escaped}"]`);
    for (let i = 0; i < liveTiles.length; i += 1) {
      applyBatchThumbToTile(liveTiles[i], objectUrl, fallbackSrc);
      applied = true;
    }
  }
  if (!applied && fallbackTile?.isConnected) {
    applyBatchThumbToTile(fallbackTile, objectUrl, fallbackSrc);
  }
}

async function streamThumbnailBatchChunk(entries) {
  const ids = entries.map(e => e.id);
  const byId = new Map(entries.map(e => [e.id, e]));
  const gen = state.thumbnailVersion || 0;
  const decoder = new TextDecoder();
  const fallbackAll = () => {
    for (const entry of byId.values()) {
      batchThumbInFlight.delete(entry.id);
      applyBatchThumbToLiveTiles(entry.id, entry.tile, '', entry.thumb);
    }
  };
  batchThumbActiveStreams += 1;
  try {
    const res = await fetch(`/api/thumbnails/batch?ids=${encodeURIComponent(ids.join(','))}&g=${gen}`, {credentials: 'same-origin'});
    if (!res.ok || !res.body) {
      fallbackAll();
      return;
    }
    const reader = res.body.getReader();
    let buf = new Uint8Array(0);
    const appendChunk = chunk => {
      if (!buf.length) {
        buf = chunk;
        return;
      }
      const next = new Uint8Array(buf.length + chunk.length);
      next.set(buf, 0);
      next.set(chunk, buf.length);
      buf = next;
    };
    while (true) {
      const {done, value} = await reader.read();
      if (value && value.length) appendChunk(value);
      let offset = 0;
      while (buf.length - offset >= 2) {
        const idLen = (buf[offset] << 8) | buf[offset + 1];
        if (buf.length - offset < 2 + idLen + 4) break;
        const dataOffset = offset + 2 + idLen + 4;
        const dataLen = ((buf[offset + 2 + idLen] << 24) >>> 0) +
          (buf[offset + 2 + idLen + 1] << 16) +
          (buf[offset + 2 + idLen + 2] << 8) +
          buf[offset + 2 + idLen + 3];
        if (buf.length - dataOffset < dataLen) break;
        const id = decoder.decode(buf.subarray(offset + 2, offset + 2 + idLen));
        const entry = byId.get(id);
        byId.delete(id);
        batchThumbInFlight.delete(id);
        if (entry) {
          if (dataLen > 0) {
            const jpegCopy = buf.slice(dataOffset, dataOffset + dataLen);
            const objUrl = URL.createObjectURL(new Blob([jpegCopy], {type: 'image/jpeg'}));
            setBatchThumbCache(entry.thumb, objUrl);
            applyBatchThumbToLiveTiles(id, entry.tile, objUrl, entry.thumb);
          } else {
            applyBatchThumbToLiveTiles(id, entry.tile, '', entry.thumb);
          }
        }
        offset = dataOffset + dataLen;
      }
      if (offset > 0) buf = buf.subarray(offset);
      if (done) break;
    }
    fallbackAll();
  } catch {
    fallbackAll();
  } finally {
    batchThumbActiveStreams = Math.max(0, batchThumbActiveStreams - 1);
    scheduleBatchThumbDrain();
  }
}

function dequeueBatchThumbChunk() {
  const chunk = [];
  const takeFrom = queue => {
    while (queue.length && chunk.length < BATCH_THUMB_CHUNK_SIZE) {
      const entry = queue.shift();
      if (!entry) continue;
      const cached = batchThumbCache.get(entry.thumb);
      if (cached) {
        batchThumbInFlight.delete(entry.id);
        applyBatchThumbToLiveTiles(entry.id, entry.tile, cached, entry.thumb);
        continue;
      }
      if (entry.tile && entry.tile.isConnected === false) {
        batchThumbInFlight.delete(entry.id);
        continue;
      }
      chunk.push(entry);
    }
  };
  takeFrom(batchThumbQueueHigh);
  if (chunk.length < BATCH_THUMB_CHUNK_SIZE) takeFrom(batchThumbQueueRest);
  return chunk;
}

function drainBatchThumbQueue() {
  batchThumbDrainScheduled = false;
  while (batchThumbActiveStreams < BATCH_THUMB_MAX_CONCURRENT &&
      (batchThumbQueueHigh.length > 0 || batchThumbQueueRest.length > 0)) {
    const chunk = dequeueBatchThumbChunk();
    if (!chunk.length) break;
    void streamThumbnailBatchChunk(chunk);
  }
}

function scheduleBatchThumbDrain() {
  if (batchThumbDrainScheduled) return;
  if (batchThumbQueueHigh.length === 0 && batchThumbQueueRest.length === 0) return;
  batchThumbDrainScheduled = true;
  Promise.resolve().then(drainBatchThumbQueue);
}

function enqueueBatchThumbTiles(tiles) {
  if (!supportsBatchThumbnails() || !tiles || !tiles.length) return;
  for (let i = 0; i < tiles.length; i += 1) {
    const tile = tiles[i];
    const img = tile?.querySelector?.('img[data-batch-thumb-src]');
    if (!img) continue;
    const id = tile.dataset.id;
    const thumb = img.dataset.batchThumbSrc;
    if (!id || !thumb) continue;
    const cached = batchThumbCache.get(thumb);
    if (cached) {
      applyBatchThumbToTile(tile, cached, thumb);
      continue;
    }
    if (batchThumbInFlight.has(id)) continue;
    batchThumbInFlight.set(id, thumb);
    const entry = {id, tile, thumb};
    if (img.getAttribute('fetchpriority') === 'high') batchThumbQueueHigh.push(entry);
    else batchThumbQueueRest.push(entry);
  }
  scheduleBatchThumbDrain();
}

function fetchBatchThumbnails(tiles) {
  if (!supportsBatchThumbnails() || !tiles || !tiles.length) return;
  const immediate = [];
  const lazyObserver = state.layout !== 'river' ? ensureBatchThumbObserver() : null;
  for (let i = 0; i < tiles.length; i += 1) {
    const tile = tiles[i];
    const img = tile?.querySelector?.('img[data-batch-thumb-src]');
    if (!img) continue;
    const thumb = img.dataset.batchThumbSrc;
    if (!thumb) continue;
    const cached = batchThumbCache.get(thumb);
    if (cached) {
      applyBatchThumbToTile(tile, cached, thumb);
      continue;
    }
    if (lazyObserver && img.getAttribute('fetchpriority') !== 'high') {
      lazyObserver.observe(tile);
    } else {
      immediate.push(tile);
    }
  }
  if (immediate.length) enqueueBatchThumbTiles(immediate);
}

function tileHTML(item, highPriority = false) {
  const thumb = mediaThumbnailURL(item);
  const priorityAttr = highPriority ? ' fetchpriority="high"' : '';
  const useBatch = supportsBatchThumbnails();
  const cachedObj = useBatch ? batchThumbCache.get(thumb) : '';
  const imgSrcAttr = useBatch && !cachedObj
    ? `data-batch-thumb-src="${escapeHTML(thumb)}"`
    : `src="${escapeHTML(cachedObj || thumb)}"`;
  return `<button class="tile" draggable="true" data-id="${item.id}" data-kind="${item.kind}" data-aspect-ratio="${galleryAspectRatio(item)}" data-content-version="${escapeHTML(mediaContentVersion(item))}" data-thumbnail-source="${escapeHTML(thumb)}" aria-label="${escapeHTML(item.name)}" data-tooltip="${t('mediaTip')}">
    <span class="thumb-fallback"></span>
    <img ${imgSrcAttr} draggable="false" loading="${highPriority ? 'eager' : 'lazy'}" decoding="async"${priorityAttr} alt="">
    ${item.kind === 'video' ? '<span class="play-mark" aria-hidden="true"><m3e-icon name="play_arrow"></m3e-icon></span>' : ''}
  </button>`;
}

function replaceGalleryThumbnail(tile, source) {
  $('img[data-thumbnail-pending]', tile)?.remove();
  tile.dataset.thumbnailSource = source;
  const current = $('img', tile);
  const image = new Image();
  image.draggable = false;
  image.alt = '';
  image.decoding = 'async';
  image.loading = 'lazy';
  if (!current) {
    image.src = source;
    tile.append(image);
    return;
  }
  // Load a second image without covering the displayed thumbnail. Native lazy
  // loading still prioritizes visible tiles when all thumbnails are regenerated.
  image.dataset.thumbnailPending = '1';
  image.style.opacity = '0';
  const discard = () => {
    const active = $('img[data-thumbnail-pending]', tile) === image;
    image.remove();
    if (active && tile.dataset.thumbnailSource === source) tile.dataset.thumbnailSource = '';
  };
  image.onload = async () => {
    try { await image.decode(); } catch { discard(); return; }
    if (!image.isConnected || tile.dataset.thumbnailSource !== source) return;
    delete image.dataset.thumbnailPending;
    image.style.removeProperty('opacity');
    if (current.isConnected) current.replaceWith(image);
    updateThumbnailAspectRatio(image);
  };
  image.onerror = discard;
  image.src = source;
  tile.append(image);
}

function updateThumbnailAspectRatio(image) {
  if (!image || image.dataset.thumbnailPending) return;
  const tile = image.closest('.tile');
  if (!tile || !image.naturalWidth || !image.naturalHeight || $('img[data-thumbnail-pending]', tile)) return;
  const ratio = image.naturalWidth / image.naturalHeight;
  state.aspectRatios.set(tile.dataset.id, ratio);
  state.aspectRatioVersions.set(tile.dataset.id, tile.dataset.contentVersion);
  if (tile.dataset.kind !== 'video' && Math.abs(Number(tile.dataset.aspectRatio) - ratio) > 0.001) {
    tile.dataset.aspectRatio = String(ratio);
    scheduleRiverLayout();
  }
}

function handleGalleryThumbnailLoad(event) {
  const image = event.target;
  if (!image || image.tagName !== 'IMG' || image.dataset.thumbnailPending) return;
  updateThumbnailAspectRatio(image);
}

function handleGalleryThumbnailError(event) {
  const image = event.target;
  if (!image || image.tagName !== 'IMG' || image.dataset.thumbnailPending) return;
  if (!image.hasAttribute('src')) return;
  const tile = image.closest('.tile');
  image.remove();
  if (tile && !$('img[data-thumbnail-pending]', tile)) tile.dataset.thumbnailSource = '';
}

let hoverPrefetchTimer = 0;
let hoverPrefetchId = '';

function scheduleGalleryHoverPrefetch(event) {
  if (event.pointerType && event.pointerType !== 'mouse') return;
  const tile = event.target?.closest?.('.tile[data-kind="image"]');
  const id = tile?.dataset?.id || '';
  if (!id || id === hoverPrefetchId) return;
  clearTimeout(hoverPrefetchTimer);
  hoverPrefetchId = id;
  hoverPrefetchTimer = setTimeout(() => {
    hoverPrefetchTimer = 0;
    if (typeof preloadFullImage !== 'function' || state.viewer) return;
    const item = typeof itemById === 'function' ? itemById(id) : state.items.find(entry => entry.id === id);
    if (item && item.kind === 'image') {
      void preloadFullImage(item, typeof viewerPreloadGeneration === 'number' ? viewerPreloadGeneration : 0);
    }
  }, 100);
}

function cancelGalleryHoverPrefetch(event) {
  const tile = event.target?.closest?.('.tile[data-kind="image"]');
  if (!tile || (event.relatedTarget && tile.contains(event.relatedTarget))) return;
  if (tile.dataset.id === hoverPrefetchId) {
    clearTimeout(hoverPrefetchTimer);
    hoverPrefetchTimer = 0;
    hoverPrefetchId = '';
  }
}

function ensureGalleryThumbnailDelegation(gallery) {
  if (!gallery || gallery.dataset.thumbDelegated) return;
  gallery.dataset.thumbDelegated = '1';
  gallery.addEventListener('load', handleGalleryThumbnailLoad, true);
  gallery.addEventListener('error', handleGalleryThumbnailError, true);
  gallery.addEventListener('pointerover', scheduleGalleryHoverPrefetch, true);
  gallery.addEventListener('pointerout', cancelGalleryHoverPrefetch, true);
}

function bindGalleryThumbnails(gallery, tiles = null) {
  if (!gallery) return;
  if (gallery.id === 'gallery') ensureGalleryThumbnailDelegation(gallery);
  if (tiles) {
    fetchBatchThumbnails(tiles);
    for (let i = 0; i < tiles.length; i += 1) {
      const image = tiles[i].querySelector('img:not([data-thumbnail-pending])');
      if (image && image.complete && image.naturalWidth) updateThumbnailAspectRatio(image);
    }
    return;
  }
  fetchBatchThumbnails(gallery.querySelectorAll('.tile'));
  const images = gallery.querySelectorAll('img:not([data-thumbnail-pending])');
  for (let i = 0; i < images.length; i += 1) {
    if (images[i].complete) updateThumbnailAspectRatio(images[i]);
  }
}

// River geometry is calculated for the complete sorted list, but only rows near
// the viewport become DOM nodes. The exact existing row-breaking algorithm is kept.
function updateRiverGallery(preserveAnchor = true) {
  const gallery = $('#gallery');
  if (!gallery || !window.NasPhotoLayout) return;
  disconnectBatchThumbObserver();
  cancelAnimationFrame(state.galleryLayoutFrame);
  state.galleryLayoutFrame = 0;
  const ids = ensureItemIndex();
  const position = captureGalleryPosition(gallery, ids);
  if (!preserveAnchor) position.anchor = null;

  const className = `gallery river size-${state.size}`;
  if (gallery.className !== className) gallery.className = className;
  const metrics = getGalleryRiverMetrics(gallery, className);
  const clientWidth = gallery.clientWidth;
  const width = Math.max(1, clientWidth - metrics.paddingLeft - metrics.paddingRight);
  const gap = metrics.gap;
  const targetHeight = metrics.targetHeight;
  const itemCount = state.items.length;
  const ratios = new Array(itemCount);
  for (let i = 0; i < itemCount; i += 1) ratios[i] = galleryAspectRatio(state.items[i]);
  const rows = window.NasPhotoLayout.computeJustifiedRows(ratios, width, targetHeight, gap);
  const totalHeight = window.NasPhotoLayout.positionJustifiedRows(rows, gap);
  const galleryRectTop = gallery.getBoundingClientRect().top + window.scrollY;
  state.galleryRiverGeometry = {
    rows, totalHeight, gap, paddingTop: metrics.paddingTop,
    galleryTop: galleryRectTop + metrics.paddingTop
  };
  state.galleryMeasuredWidth = clientWidth;
  state.galleryRiverVersion++;
  state.galleryRiverRange = null;

  if (!rows.length) {
    const empty = gallery.querySelector(':scope > .empty') || document.createElement('p');
    empty.className = 'empty';
    empty.textContent = t('noMedia');
    reconcileGalleryChildren(gallery, [empty]);
  } else {
    // Publish the new complete height first. Otherwise window.scrollTo() can
    // clamp to the *old* scroll range when fresh items were inserted above us.
    renderVisibleRiverRows(true);
    // The old first visible photo, not an index, is the stable refresh anchor.
    // This also works when that photo is removed from the DOM by virtualization.
    if (position.anchor) {
      const id = position.anchor.tile.dataset.id;
      const index = ids.has(id) ? ids.get(id) : state.items.findIndex(item => item.id === id);
      const row = window.NasPhotoLayout.justifiedRowForItem(rows, index);
      if (row) {
        const scrollY = Math.max(0, state.galleryRiverGeometry.galleryTop +
          row.top - position.anchor.offset);
        if (document.body.classList.contains('viewer-open')) {
          if (Math.abs(state.viewerScrollY - scrollY) > 0.5) {
            state.viewerScrollY = scrollY;
            renderVisibleRiverRows();
          }
        } else if (Math.abs(window.scrollY - scrollY) > 0.5) {
          window.scrollTo({top: scrollY, left: window.scrollX, behavior: 'instant'});
          renderVisibleRiverRows();
        }
      }
    }
  }
  if (position.focus && !position.focus.isConnected) {
    const focusedId = position.focus.closest('.tile')?.dataset.id;
    const replacement = focusedId && gallery.querySelector(
      `.tile[data-id="${CSS.escape(focusedId)}"]`);
    replacement?.focus({preventScroll: true});
  }
  updateGallerySummary();

  if (!state.galleryObserver && 'ResizeObserver' in window) {
    state.galleryObserver = new ResizeObserver(() => {
      if (!gallery.isConnected || state.layout !== 'river') return;
      invalidateGalleryTopCache();
      if (Math.abs(gallery.clientWidth - state.galleryMeasuredWidth) < 0.5) return;
      scheduleRiverLayout();
    });
    state.galleryObserver.observe(gallery);
  }
}

function scheduleRiverLayout() {
  if (state.layout !== 'river') return;
  cancelAnimationFrame(state.galleryLayoutFrame);
  state.galleryLayoutFrame = requestAnimationFrame(() => {
    state.galleryLayoutFrame = 0;
    updateRiverGallery();
  });
}

function scheduleRiverWindow() {
  if (state.layout !== 'river' || state.galleryRenderFrame) return;
  state.galleryRenderFrame = requestAnimationFrame(() => {
    state.galleryRenderFrame = 0;
    renderVisibleRiverRows();
  });
}

function renderVisibleRiverRows(force = false) {
  const gallery = $('#gallery');
  const geometry = state.galleryRiverGeometry;
  if (!gallery || !geometry?.rows.length || state.layout !== 'river') return;
  const {rows, gap, totalHeight, paddingTop} = geometry;
  if (geometry.galleryTop === null || geometry.galleryTop === undefined) {
    geometry.galleryTop = gallery.getBoundingClientRect().top + window.scrollY + paddingTop;
  }
  const galleryTop = geometry.galleryTop;
  const scrollY = document.body.classList.contains('viewer-open')
    ? state.viewerScrollY : window.scrollY;
  const viewportTop = scrollY - galleryTop;
  const viewportBottom = viewportTop + window.innerHeight;
  const overscan = Math.max(window.innerHeight * 1.5, 700);
  const range = window.NasPhotoLayout.visibleJustifiedRows(
    rows, viewportTop - overscan, viewportBottom + overscan);
  if (!force && state.galleryRiverRange?.start === range.start &&
      state.galleryRiverRange?.end === range.end &&
      state.galleryRiverRange?.version === state.galleryRiverVersion) return;

  const previousRows = new Map(
    [...gallery.querySelectorAll(':scope > .river-row')]
      .map(row => [Number(row.dataset.riverIndex), row]));
  const existingTiles = new Map(
    [...gallery.querySelectorAll('.tile')].map(tile => [tile.dataset.id, tile]));
  const desired = [];
  const newTiles = [];

  if (range.start > 0) {
    const spacer = gallery.querySelector(':scope > .river-spacer-start') ||
      document.createElement('div');
    spacer.className = 'river-spacer river-spacer-start';
    spacer.style.height = `${rows[range.start].top}px`;
    spacer.setAttribute('aria-hidden', 'true');
    desired.push(spacer);
  }

  for (let rowIndex = range.start; rowIndex < range.end; rowIndex++) {
    const row = rows[rowIndex];
    const inViewport = row.bottom > viewportTop && row.top < viewportBottom;
    const element = previousRows.get(rowIndex) || document.createElement('div');
    element.className = `river-row${row.justified ? ' justified' : ''}`;
    element.dataset.riverIndex = String(rowIndex);
    element.style.gap = `${row.gap}px`;
    element.style.marginBottom = rowIndex + 1 === rows.length ? '0px' : `${gap}px`;
    const tiles = [];
    for (let index = row.start; index < row.end; index++) {
      const item = state.items[index];
      let tile = existingTiles.get(item.id);
      if (tile) existingTiles.delete(item.id);
      if (!tile || tile.dataset.kind !== item.kind) {
        if (tile) cancelPendingImages(tile);
        const template = document.createElement('template');
        template.innerHTML = tileHTML(item, inViewport).trim();
        tile = template.content.firstElementChild;
        newTiles.push(tile);
      } else {
        if (tile.getAttribute('aria-label') !== item.name) tile.setAttribute('aria-label', item.name);
        if (tile.dataset.tooltip !== t('mediaTip')) tile.dataset.tooltip = t('mediaTip');
        const contentVersion = mediaContentVersion(item);
        if (tile.dataset.contentVersion !== contentVersion) {
          tile.dataset.contentVersion = contentVersion;
          state.aspectRatios.delete(item.id);
          state.aspectRatioVersions.delete(item.id);
        }
        const source = mediaThumbnailURL(item);
        if (tile.dataset.thumbnailSource !== source) replaceGalleryThumbnail(tile, source);
        else if (tile.querySelector('img[data-batch-thumb-src]')) newTiles.push(tile);
      }
      tile.dataset.aspectRatio = String(galleryAspectRatio(item));
      tile.style.width = `${Math.max(1, row.widths[index - row.start])}px`;
      tile.style.height = `${Math.max(1, row.height)}px`;
      tiles.push(tile);
    }
    reconcileGalleryChildren(element, tiles);
    desired.push(element);
  }

  if (range.end < rows.length) {
    const spacer = gallery.querySelector(':scope > .river-spacer-end') ||
      document.createElement('div');
    spacer.className = 'river-spacer river-spacer-end';
    const lastRow = rows[range.end - 1];
    spacer.style.height = `${Math.max(0, totalHeight - lastRow.bottom - gap)}px`;
    spacer.setAttribute('aria-hidden', 'true');
    desired.push(spacer);
  }
  reconcileGalleryChildren(gallery, desired);
  for (const evicted of existingTiles.values()) cancelPendingImages(evicted);
  state.galleryRiverRange = {...range, version: state.galleryRiverVersion};
  bindGalleryThumbnails(gallery, newTiles);
}

const GALLERY_SCROLL_SPEED_PX_PER_SEC = 1400;

const galleryScroll = {
  frame: 0,
  direction: 0,
  positionY: null,
  lastAppliedY: null,
  lastTime: 0,
  loadingMore: false
};

function cancelGalleryScroll() {
  cancelAnimationFrame(galleryScroll.frame);
  galleryScroll.frame = 0;
  galleryScroll.direction = 0;
  galleryScroll.positionY = null;
  galleryScroll.lastAppliedY = null;
  galleryScroll.lastTime = 0;
  galleryScroll.loadingMore = false;
}

function applyGalleryScrollPosition(y) {
  window.scrollTo({top: Math.max(0, y), left: window.scrollX, behavior: 'instant'});
  if (state.layout === 'river') renderVisibleRiverRows();
}

function requestMoreGalleryRows(gallery) {
  if (galleryScroll.loadingMore || state.nextOffset < 0) return;
  galleryScroll.loadingMore = true;
  void loadNextPage().finally(() => {
    galleryScroll.loadingMore = false;
    if (document.body.classList.contains('viewer-open') || $('#gallery') !== gallery) {
      cancelGalleryScroll();
    }
  });
}

function stepGalleryScrollFrame(now) {
  galleryScroll.frame = 0;
  const gallery = $('#gallery');
  if (!gallery || !galleryScroll.direction || document.body.classList.contains('viewer-open')) {
    cancelGalleryScroll();
    return;
  }

  const actualY = window.scrollY;
  if (galleryScroll.lastAppliedY !== null && Math.abs(actualY - galleryScroll.lastAppliedY) > 6) {
    // External scroll (e.g. scrollbar drag) took over.
    cancelGalleryScroll();
    return;
  }

  const dt = galleryScroll.lastTime ? Math.min(50, Math.max(1, now - galleryScroll.lastTime)) : 16;
  galleryScroll.lastTime = now;
  const direction = galleryScroll.direction;
  const maxScrollY = Math.max(0, document.documentElement.scrollHeight - window.innerHeight);
  const currentY = Math.min(maxScrollY, Math.max(0, galleryScroll.positionY ?? actualY));
  const nextY = Math.min(
    maxScrollY,
    Math.max(0, currentY + direction * (GALLERY_SCROLL_SPEED_PX_PER_SEC * dt / 1000))
  );

  if (direction > 0 && state.nextOffset >= 0 && nextY >= maxScrollY - window.innerHeight) {
    requestMoreGalleryRows(gallery);
  }

  const beforeActualY = window.scrollY;
  applyGalleryScrollPosition(nextY);
  const afterActualY = window.scrollY;
  const atTop = direction < 0 && nextY <= 0;
  const atBottom = direction > 0 && nextY >= maxScrollY;
  const clampedByBrowser = Math.abs(nextY - beforeActualY) > 2 && Math.abs(afterActualY - beforeActualY) < 0.01;

  if (atTop || ((atBottom || clampedByBrowser) && state.nextOffset < 0)) {
    cancelGalleryScroll();
    return;
  }

  galleryScroll.positionY = clampedByBrowser ? afterActualY : nextY;
  galleryScroll.lastAppliedY = afterActualY;
  galleryScroll.frame = requestAnimationFrame(stepGalleryScrollFrame);
}

function startGalleryHold(delta) {
  const direction = Number(delta) > 0 ? 1 : Number(delta) < 0 ? -1 : 0;
  const gallery = $('#gallery');
  if (!direction || !gallery || document.body.classList.contains('viewer-open')) return false;
  if (!state.items.length) return false;

  const maxScrollY = Math.max(0, document.documentElement.scrollHeight - window.innerHeight);
  if (direction < 0 && window.scrollY <= 0) return false;
  if (direction > 0 && window.scrollY >= maxScrollY && state.nextOffset < 0) return false;

  const sameDirection = galleryScroll.direction === direction && galleryScroll.frame;
  galleryScroll.direction = direction;
  if (!sameDirection) {
    cancelAnimationFrame(galleryScroll.frame);
    galleryScroll.frame = 0;
    const now = performance.now();
    galleryScroll.positionY = window.scrollY;
    galleryScroll.lastAppliedY = window.scrollY;
    galleryScroll.lastTime = now - 16;
    stepGalleryScrollFrame(now);
  }
  return true;
}

function stopGalleryHold(delta = 0) {
  const direction = Number(delta) > 0 ? 1 : Number(delta) < 0 ? -1 : 0;
  if (direction && galleryScroll.direction && galleryScroll.direction !== direction) return;
  cancelGalleryScroll();
}

window.addEventListener('scroll', scheduleRiverWindow, {passive: true});
window.addEventListener('wheel', cancelGalleryScroll, {passive: true});
window.addEventListener('touchstart', cancelGalleryScroll, {passive: true});
window.addEventListener('pointerdown', cancelGalleryScroll, {passive: true});
window.addEventListener('resize', () => {
  cancelGalleryScroll();
  const gallery = $('#gallery');
  if (!gallery || state.layout !== 'river') return;
  if (Math.abs(gallery.clientWidth - state.galleryMeasuredWidth) > 0.5) scheduleRiverLayout();
  else scheduleRiverWindow();
}, {passive: true});

function connectGalleryShell() {
  bindToolbarGroup($('.top-toolbar'));
  const gallery = $('#gallery');
  if (gallery) {
    ensureGalleryThumbnailDelegation(gallery);
    gallery.onclick = event => {
      const tile = event.target.closest('.tile');
      if (tile && gallery.contains(tile)) openViewerFromTile(tile);
    };
  }
  bindToolbarMenu($('#sort-menu'), (anchor, pinned) => showSortDialog(anchor, pinned));
  bindToolbarMenu($('#view-menu'), (anchor, pinned) => optionDialog(t('view'), [
    [t('display'), 'layout', [[t('square'), 'square'], [t('river'), 'river']]],
    [t('size'), 'size', [[t('small'), 'small'], [t('medium'), 'medium'], [t('large'), 'large']]]
  ], {layout: state.layout, size: state.size}, draft => {
    state.layout = draft.layout;
    state.size = draft.size;
    savePreferences();
    updateGalleryItems();
  }, anchor, pinned));
  bindToolbarMenu($('#filter-menu'), (anchor, pinned) => optionDialog(t('filter'), [
    [t('mediaType'), 'filter', [[t('all'), ''], [t('images'), 'image'], [t('videos'), 'video']]],
    [t('filterCondition'), 'filterCondition', [[t('noFilterCondition'), ''], [t('duplicates'), 'duplicates']]]
  ], {filter: state.filter, filterCondition: state.filterCondition}, draft => {
    state.filter = draft.filter;
    state.filterCondition = draft.filterCondition;
    savePreferences();
    return refreshGalleryItems();
  }, anchor, pinned));
  bindToolbarMenu($('#scan-menu'), (anchor, pinned) => actionDialog(t('rescan'), [
    [t('index'), [[t('rescanNow'), 'scan']]],
    [t('thumbnails'), [
      [t('generateThumbnails'), 'thumbnails'],
      [t('regenerateThumbnails'), 'regenerate-thumbnails'],
      [t('cleanupThumbnails'), 'cleanup-thumbnails']
    ]]
  ], async value => {
    const status = $('#job-status');
    try {
      if (value === 'scan') {
        await api('/api/index/rescan', {method: 'POST'});
        monitorScan(state.galleryToken, true);
        return;
      }
      if (value === 'cleanup-thumbnails') {
        await api('/api/thumbnails/cleanup', {method: 'POST'});
        status.hidden = false;
        status.textContent = t('thumbnailCleanupWorking');
        invalidateGalleryTopCache();
        monitorScan(state.galleryToken, false, false, true);
        return;
      }
      if (value === 'thumbnails') await api('/api/thumbnails/generate', {method: 'POST'});
      if (value === 'regenerate-thumbnails') await api('/api/thumbnails/regenerate', {method: 'POST'});
      status.hidden = false;
      status.textContent = t('thumbnailWorking');
      invalidateGalleryTopCache();
      monitorScan(state.galleryToken, false, true);
    } catch (reason) {
      status.hidden = false;
      status.textContent = reason.message;
      invalidateGalleryTopCache();
    }
  }, anchor, pinned));
  bindToolbarMenu($('#settings'), (anchor, pinned) => openSettingsDialog(anchor, pinned));
}

async function monitorScan(token, observedRunning = false, observedThumbnailing = false, observedCleanup = false) {
  if (token !== state.galleryToken || !$('#gallery')) return;
  observedRunning ||= state.scanWatch.scan;
  observedThumbnailing ||= state.scanWatch.thumbnails;
  observedCleanup ||= state.scanWatch.cleanup;
  state.scanWatch.scan = observedRunning;
  state.scanWatch.thumbnails = observedThumbnailing;
  state.scanWatch.cleanup = observedCleanup;
  const monitorToken = ++state.scanMonitorToken;
  clearTimeout(state.pollTimer);
  try {
    const progress = await api('/api/index/current');
    if (token !== state.galleryToken || monitorToken !== state.scanMonitorToken || !$('#gallery')) return;
    const bar = $('.progress');
    const scanning = progress.scanning || progress.scanPending;
    const working = scanning || progress.thumbnailing || progress.thumbnailCleaning;
    const thumbnailPercent = progress.thumbnailTotal > 0
      ? Math.round(progress.thumbnailDone * 100 / progress.thumbnailTotal)
      : 0;
    const cleanupPercent = progress.thumbnailCleanupTotal > 0
      ? Math.round(progress.thumbnailCleanupDone * 100 / progress.thumbnailCleanupTotal)
      : 0;
    if (bar.hidden !== !working) {
      bar.hidden = !working;
      invalidateGalleryTopCache();
    }
    const indeterminate = (scanning && (!progress.scanning || !progress.total)) || (progress.thumbnailCleaning && !progress.thumbnailCleanupTotal);
    bar.mode = indeterminate ? 'indeterminate' : 'determinate';
    bar.max = 100;
    if (!indeterminate) {
      bar.value = progress.thumbnailCleaning ? cleanupPercent : (progress.thumbnailing ? thumbnailPercent : (progress.percent || 0));
    }
    state.scanWatch.scan = observedRunning || scanning;
    state.scanWatch.thumbnails = observedThumbnailing || progress.thumbnailing;
    state.scanWatch.cleanup = observedCleanup || progress.thumbnailCleaning;
    if (!working && observedThumbnailing) {
      state.scanWatch.thumbnails = false;
      state.thumbnailVersion = Date.now();
      updateGalleryItems();
      showThumbnailResult(progress);
    }
    if (!working && observedCleanup) {
      state.scanWatch.cleanup = false;
      showThumbnailCleanupResult(progress);
    }
    if (working) {
      state.pollTimer = setTimeout(() => monitorScan(
        token,
        observedRunning || scanning,
        observedThumbnailing || progress.thumbnailing,
        observedCleanup || progress.thumbnailCleaning
      ), 250);
    } else if (observedRunning) {
      state.scanWatch.scan = false;
      if (progress.phase === 'ready') {
        await refreshGalleryItems();
        mediaLibraryChannel?.postMessage({type: 'libraryChanged'});
      }
    }
  } catch {
    if (token !== state.galleryToken || monitorToken !== state.scanMonitorToken || !$('#gallery')) return;
    state.scanWatch.scan ||= observedRunning;
    state.pollTimer = setTimeout(() => monitorScan(token, observedRunning, observedThumbnailing, observedCleanup), 2000);
  }
}

function showThumbnailCleanupResult(progress) {
  const status = $('#job-status');
  if (!status) return;
  const total = Number(progress.thumbnailCleanupTotal) || 0;
  const removed = Number(progress.thumbnailCleanupRemoved) || 0;
  const errors = Number(progress.thumbnailCleanupErrors) || 0;
  const detail = (progress.thumbnailCleanupErrorDetails || [])[0];
  status.hidden = false;
  invalidateGalleryTopCache();
  if (errors) {
    status.textContent = state.language === 'ja'
      ? `${total}件を確認し、${removed}件を削除、${errors}件の削除に失敗しました。${detail ? ` ${detail}` : ''}`
      : `Checked ${total} thumbnails; removed ${removed}; ${errors} deletions failed.${detail ? ` ${detail}` : ''}`;
    return;
  }
  status.textContent = state.language === 'ja'
    ? (removed ? `${total}件を確認し、不要なサムネイルを${removed}件削除しました。` : `${total}件を確認しました。不要なサムネイルはありません。`)
    : (removed ? `Checked ${total} thumbnails and removed ${removed} unused files.` : `Checked ${total} thumbnails. No unused thumbnails were found.`);
}

function showThumbnailResult(progress) {
  const status = $('#job-status');
  if (!status) return;
  const done = Number(progress.thumbnailDone) || 0;
  const total = Number(progress.thumbnailTotal) || 0;
  const errors = Number(progress.thumbnailErrors) || 0;
  const succeeded = Math.max(0, done - errors);
  const detail = (progress.thumbnailErrorDetails || [])[0];
  status.hidden = false;
  invalidateGalleryTopCache();
  if (errors) {
    status.textContent = state.language === 'ja'
      ? `${total}件中${succeeded}件を生成、${errors}件失敗しました。${detail ? ` ${detail}` : ''}`
      : `Generated ${succeeded} of ${total} thumbnails; ${errors} failed.${detail ? ` ${detail}` : ''}`;
    return;
  }
  status.textContent = state.language === 'ja'
    ? (total ? `${total}件のサムネイルを生成しました。` : '生成が必要なサムネイルはありません。')
    : (total ? `Generated ${total} thumbnails.` : 'No thumbnails needed to be generated.');
}
