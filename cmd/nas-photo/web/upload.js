(() => {
  const SUPPORTED_EXTENSIONS = new Set([
    '.jpg', '.jpeg', '.png', '.webp', '.bmp', '.gif',
    '.mp4', '.mov', '.m4v', '.webm', '.mkv', '.avi'
  ]);
  const UPLOAD_PHASE_WEIGHT = 0.5;
  const UPLOAD_CONCURRENCY = 4;
  const SCAN_CONCURRENCY = 16;
  const RETRY_DELAYS_MS = [500, 1500, 3000];
  const MAX_EXPIRED_RECREATES = 1;
  const PROGRESS_THROTTLE_MS = 100;
  const COMMIT_POLL_INTERVAL_MS = 400;
  const INTERNAL_DRAG_TYPE = 'application/x-nas-photo-internal';
  let internalDragActive = false;

  const copy = {
    en: {
      dropTitle: 'Drop files or folders to upload',
      scanning: 'Checking dropped files…',
      preparing: 'Preparing upload…',
      noFiles: 'No supported photos or videos were found.',
      signIn: 'Sign in before uploading.',
      uploadTitle: 'Uploading to NAS-PHOTO',
      found: (count, skipped) => `${count} supported files${skipped ? ` · ${skipped} unsupported files skipped` : ''}`,
      destination: value => `Destination: ${value}`,
      uploading: (done, total) => `Uploading ${done} / ${total}`,
      committing: 'All files received. Saving the batch to the NAS…',
      completed: (count, skipped = 0) => `Upload complete · ${count} saved${skipped ? ` · ${skipped} duplicates skipped` : ''}`,
      interrupted: 'Upload was interrupted. Received files are kept temporarily for up to 1 hour.',
      commitFailed: 'The files reached this server, but saving them to the NAS failed. You can retry without re-uploading.',
      retry: 'Retry',
      discard: 'Discard',
      close: 'Close',
      expired: 'The temporary upload expired. Starting a new upload…',
      error: 'Upload failed.'
    },
    ja: {
      dropTitle: 'ファイルまたはフォルダをドロップしてアップロード',
      scanning: 'ドロップした内容を確認しています…',
      preparing: 'アップロードを準備しています…',
      noFiles: '対応している画像・動画が見つかりませんでした。',
      signIn: 'ログイン後にアップロードしてください。',
      uploadTitle: 'NAS-PHOTOへアップロード',
      found: (count, skipped) => `対応ファイル ${count}件${skipped ? ` · 非対応 ${skipped}件を除外` : ''}`,
      destination: value => `保存先: ${value}`,
      uploading: (done, total) => `アップロード中 ${done} / ${total}`,
      committing: '全ファイルを受信しました。NASへまとめて保存しています…',
      completed: (count, skipped = 0) => `アップロード完了 · 保存${count}件${skipped ? `・重複${skipped}件をスキップ` : ''}`,
      interrupted: 'アップロードが中断されました。受信済みファイルは最大1時間、一時保存されます。',
      commitFailed: 'サーバーへの受信は完了しましたが、NASへの保存に失敗しました。再アップロードせずに再試行できます。',
      retry: '再試行',
      discard: '破棄',
      close: '閉じる',
      expired: '一時ファイルの保持期限が切れました。新しいアップロードとして開始します…',
      error: 'アップロードに失敗しました。'
    }
  };

  let overlay;
  let overlayTitleEl;
  let panel;
  let panelTitleEl;
  let panelMessageEl;
  let panelDetailEl;
  let progressEl;
  let retryBtn;
  let discardBtn;
  let closeBtn;
  let lastAppliedLang = null;

  let dragDepth = 0;
  let activeSession = null;
  const activeXHRs = new Set();
  let dropInProgress = false;

  let pendingProgressValue = null;
  let progressRafId = null;
  let progressTimerId = null;
  let lastProgressRenderAt = 0;

  function language() {
    return document.documentElement.lang === 'ja' ? 'ja' : 'en';
  }

  function msg(key, ...args) {
    const value = copy[language()][key] ?? copy.en[key] ?? key;
    return typeof value === 'function' ? value(...args) : value;
  }

  function ensureUI() {
    if (!overlay) {
      overlay = document.createElement('div');
      overlay.id = 'upload-drop-overlay';
      overlay.hidden = true;
      const card = document.createElement('div');
      card.className = 'upload-drop-card';
      const title = document.createElement('strong');
      title.className = 'upload-drop-title';
      card.append(title);
      overlay.append(card);
      document.body.append(overlay);
      overlayTitleEl = title;
    }

    if (!panel) {
      panel = document.createElement('section');
      panel.id = 'upload-status-panel';
      panel.hidden = true;
      panel.innerHTML = `
        <div class="upload-status-head">
          <strong class="upload-status-title"></strong>
          <m3e-icon-button variant="standard" size="small" class="upload-close" aria-label="Close"><m3e-icon name="close"></m3e-icon></m3e-icon-button>
        </div>
        <div class="upload-status-message"></div>
        <div class="upload-status-detail"></div>
        <m3e-linear-progress-indicator class="upload-progress" variant="wavy" mode="determinate" max="1" value="0" aria-label="Upload progress"></m3e-linear-progress-indicator>
        <div class="upload-status-actions">
          <m3e-button variant="tonal" size="small" class="upload-retry"></m3e-button>
          <m3e-button variant="text" size="small" class="upload-discard"></m3e-button>
        </div>`;
      document.body.append(panel);
      panelTitleEl = $('.upload-status-title', panel);
      panelMessageEl = $('.upload-status-message', panel);
      panelDetailEl = $('.upload-status-detail', panel);
      progressEl = $('.upload-progress', panel);
      retryBtn = $('.upload-retry', panel);
      discardBtn = $('.upload-discard', panel);
      closeBtn = $('.upload-close', panel);
      closeBtn.onclick = () => {
        if (!activeSession || activeSession.finished || activeSession.failed) panel.hidden = true;
      };
      retryBtn.onclick = () => retryActiveUpload();
      discardBtn.onclick = () => discardActiveUpload();
    }

    const lang = language();
    if (lang !== lastAppliedLang) {
      lastAppliedLang = lang;
      overlayTitleEl.textContent = msg('dropTitle');
      closeBtn.setAttribute('aria-label', msg('close'));
      retryBtn.textContent = msg('retry');
      discardBtn.textContent = msg('discard');
    }
  }

  function $(selector, root = document) {
    return root.querySelector(selector);
  }

  function showOverlay() {
    if (overlay && !overlay.hidden) return;
    ensureUI();
    overlay.hidden = false;
  }

  function hideOverlay() {
    if (overlay && !overlay.hidden) overlay.hidden = true;
  }

  function showPanel(message, detail = '') {
    ensureUI();
    if (panel.hidden) panel.hidden = false;
    const title = msg('uploadTitle');
    if (panelTitleEl.textContent !== title) panelTitleEl.textContent = title;
    if (panelMessageEl.textContent !== message) panelMessageEl.textContent = message;
    if (panelDetailEl.textContent !== detail) panelDetailEl.textContent = detail;
  }

  function setActions({retry = false, discard = false, close = false} = {}) {
    ensureUI();
    retryBtn.hidden = !retry;
    discardBtn.hidden = !discard;
    closeBtn.hidden = !close;
  }

  function clearScheduledProgress() {
    if (progressRafId !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(progressRafId);
    }
    if (progressTimerId !== null) {
      clearTimeout(progressTimerId);
    }
    progressRafId = null;
    progressTimerId = null;
    pendingProgressValue = null;
  }

  function setProgress(value) {
    clearScheduledProgress();
    ensureUI();
    const normalized = Math.max(0, Math.min(1, Number.isFinite(value) ? value : 0));
    progressEl.max = 1;
    progressEl.value = normalized;
    lastProgressRenderAt = Date.now();
  }

  function flushScheduledProgress() {
    progressRafId = null;
    progressTimerId = null;
    if (pendingProgressValue === null) return;
    const value = pendingProgressValue;
    pendingProgressValue = null;
    setProgress(value);
  }

  function scheduleProgress(value) {
    pendingProgressValue = value;
    if (progressRafId !== null || progressTimerId !== null) return;
    const elapsed = Date.now() - lastProgressRenderAt;
    if (elapsed >= PROGRESS_THROTTLE_MS) {
      if (typeof requestAnimationFrame === 'function') {
        progressRafId = requestAnimationFrame(flushScheduledProgress);
      } else {
        flushScheduledProgress();
      }
      return;
    }
    progressTimerId = setTimeout(() => {
      progressTimerId = null;
      if (typeof requestAnimationFrame === 'function') {
        progressRafId = requestAnimationFrame(flushScheduledProgress);
      } else {
        flushScheduledProgress();
      }
    }, PROGRESS_THROTTLE_MS - elapsed);
  }

  function formatBytes(bytes) {
    if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    let value = bytes;
    let unit = 0;
    while (value >= 1024 && unit < units.length - 1) {
      value /= 1024;
      unit++;
    }
    const digits = unit === 0 || value >= 100 ? 0 : value >= 10 ? 1 : 2;
    return `${value.toFixed(digits)} ${units[unit]}`;
  }

  function extension(name) {
    const index = name.lastIndexOf('.');
    return index < 0 ? '' : name.slice(index).toLowerCase();
  }

  function isSupported(file) {
    return file && file.size > 0 && SUPPORTED_EXTENSIONS.has(extension(file.name));
  }

  function appendDroppedFile(file, sourcePath, output, counters) {
    if (!file) return false;
    counters.seen++;
    if (isSupported(file)) {
      output.push({file, sourcePath: sourcePath || file.name});
      return true;
    }
    counters.skipped++;
    return false;
  }

  function createConcurrencyPool(limit) {
    let active = 0;
    const queue = [];
    const pump = () => {
      while (active < limit && queue.length) {
        const {fn, resolve, reject} = queue.shift();
        active++;
        Promise.resolve()
          .then(fn)
          .then(resolve, reject)
          .finally(() => {
            active--;
            pump();
          });
      }
    };
    return fn => new Promise((resolve, reject) => {
      queue.push({fn, resolve, reject});
      pump();
    });
  }

  async function walkFileSystemHandle(handle, prefix, output, counters, pool, pending) {
    if (handle.kind === 'file') {
      pending.push(pool(async () => {
        const file = await handle.getFile();
        appendDroppedFile(file, prefix ? `${prefix}/${file.name}` : file.name, output, counters);
      }));
      return;
    }
    const current = prefix ? `${prefix}/${handle.name}` : handle.name;
    for await (const child of handle.values()) {
      await walkFileSystemHandle(child, current, output, counters, pool, pending);
    }
  }

  function readEntryFile(entry) {
    return new Promise((resolve, reject) => entry.file(resolve, reject));
  }

  function readEntryChildren(reader) {
    return new Promise((resolve, reject) => reader.readEntries(resolve, reject));
  }

  async function walkWebkitEntry(entry, prefix, output, counters, pool, pending) {
    if (entry.isFile) {
      pending.push(pool(async () => {
        const file = await readEntryFile(entry);
        appendDroppedFile(file, prefix ? `${prefix}/${file.name}` : file.name, output, counters);
      }));
      return;
    }
    if (!entry.isDirectory) return;
    const current = prefix ? `${prefix}/${entry.name}` : entry.name;
    const reader = entry.createReader();
    while (true) {
      const children = await readEntryChildren(reader);
      if (!children.length) break;
      for (const child of children) {
        await walkWebkitEntry(child, current, output, counters, pool, pending);
      }
    }
  }

  async function collectDroppedFiles(dataTransfer) {
    const output = [];
    const counters = {seen: 0, skipped: 0};
    const pool = createConcurrencyPool(SCAN_CONCURRENCY);
    const pending = [];
    const items = [...(dataTransfer.items || [])].filter(item => item.kind === 'file');
    if (items.length) {
      for (const item of items) {
        const entry = typeof item.webkitGetAsEntry === 'function' ? item.webkitGetAsEntry() : null;
        if (entry?.isDirectory) {
          await walkWebkitEntry(entry, '', output, counters, pool, pending);
          continue;
        }
        const file = item.getAsFile();
        if (file) {
          appendDroppedFile(file, file.name, output, counters);
          continue;
        }
        if (entry) {
          await walkWebkitEntry(entry, '', output, counters, pool, pending);
          continue;
        }
        if (typeof item.getAsFileSystemHandle === 'function') {
          try {
            const handle = await item.getAsFileSystemHandle();
            if (handle) {
              await walkFileSystemHandle(handle, '', output, counters, pool, pending);
              continue;
            }
          } catch (_) {}
        }
      }
      if (pending.length) await Promise.all(pending);
    }
    if (!items.length || !output.length) {
      if (items.length) {
        counters.seen = 0;
        counters.skipped = 0;
      }
      for (const file of [...(dataTransfer.files || [])]) {
        appendDroppedFile(file, file.webkitRelativePath || file.name, output, counters);
      }
    }
    const compareText = (left, right) => left < right ? -1 : left > right ? 1 : 0;
    output.sort((left, right) =>
      compareText(left.sourcePath, right.sourcePath) ||
      compareText(left.file.name, right.file.name) ||
      left.file.size - right.file.size
    );
    return {files: output, skipped: counters.skipped};
  }

  async function requestJSON(path, options = {}) {
    const response = await fetch(path, {credentials: 'same-origin', ...options});
    if (!response.ok) {
      const text = (await response.text()).trim() || `HTTP ${response.status}`;
      const error = new Error(text);
      error.status = response.status;
      throw error;
    }
    if (response.status === 204) return null;
    return response.json();
  }

  async function createOrResumeBatch(descriptors) {
    const manifest = descriptors.map(({file, sourcePath}) => ({
      name: file.name,
      sourcePath,
      size: file.size
    }));
    return requestJSON('/api/uploads/batches', {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({files: manifest})
    });
  }

  function uploadedBytes(batch) {
    return batch.files.reduce((sum, file) => sum + (file.uploaded ? file.size : 0), 0);
  }

  function uploadedCount(batch) {
    return batch.files.reduce((sum, file) => sum + (file.uploaded ? 1 : 0), 0);
  }

  function totalBytes(batch) {
    return batch.files.reduce((sum, file) => sum + file.size, 0);
  }

  function uploadPhaseProgress(done, total) {
    return total > 0 ? UPLOAD_PHASE_WEIGHT * Math.max(0, Math.min(1, done / total)) : 0;
  }

  function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
  }

  function isRetryableUploadError(error) {
    if (!error || error.aborted) return false;
    if (error.status === 404 || error.status === 410) return false;
    if (!error.status) return true;
    return error.status === 429 || (error.status >= 500 && error.status < 600);
  }

  function abortActiveXHRs() {
    for (const xhr of [...activeXHRs]) xhr.abort();
    activeXHRs.clear();
  }

  async function commitBatchWithProgress(session) {
    let settled = false;
    let result = null;
    let failure = null;
    requestJSON(`/api/uploads/batches/${encodeURIComponent(session.batch.id)}/commit`, {method: 'POST'})
      .then(value => { result = value; }, error => { failure = error; })
      .finally(() => { settled = true; });

    let lastDone = -1;
    let lastTotal = -1;
    let lastActive = null;
    while (!settled) {
      await sleep(COMMIT_POLL_INTERVAL_MS);
      if (settled) break;
      try {
        const response = await requestJSON(`/api/uploads/batches/${encodeURIComponent(session.batch.id)}/progress`);
        const progress = response.progress || {};
        const total = Number(progress.totalBytes) || 0;
        const done = Number(progress.doneBytes) || 0;
        const active = Boolean(progress.active);
        if (total > 0 && (done !== lastDone || total !== lastTotal || active !== lastActive)) {
          lastDone = done;
          lastTotal = total;
          lastActive = active;
          const rawRatio = Math.max(0, Math.min(1, done / total));
          const ratio = active ? Math.min(0.98, rawRatio) : rawRatio;
          setProgress(UPLOAD_PHASE_WEIGHT + (1 - UPLOAD_PHASE_WEIGHT) * ratio);
          showPanel(msg('committing'), `${msg('destination', session.batch.destination)} · ${formatBytes(done)} / ${formatBytes(total)}`);
        }
      } catch (_) {}
    }
    if (failure) throw failure;
    return result;
  }

  function uploadFile(batchID, index, file, onProgress) {
    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      activeXHRs.add(xhr);
      xhr.open('PUT', `/api/uploads/batches/${encodeURIComponent(batchID)}/files/${index}`);
      xhr.withCredentials = true;
      xhr.setRequestHeader('Content-Type', 'application/octet-stream');
      xhr.upload.onprogress = event => {
        if (event.lengthComputable) onProgress(event.loaded, event.total);
      };
      xhr.onload = () => {
        activeXHRs.delete(xhr);
        if (xhr.status >= 200 && xhr.status < 300) {
          try {
            resolve(JSON.parse(xhr.responseText));
          } catch (error) {
            reject(error);
          }
          return;
        }
        const error = new Error(xhr.responseText.trim() || `HTTP ${xhr.status}`);
        error.status = xhr.status;
        reject(error);
      };
      xhr.onerror = () => {
        activeXHRs.delete(xhr);
        reject(new Error('network error'));
      };
      xhr.onabort = () => {
        activeXHRs.delete(xhr);
        const error = new Error('upload aborted');
        error.aborted = true;
        reject(error);
      };
      xhr.send(file);
    });
  }

  async function uploadFileWithRetry(session, index, onProgress) {
    const file = session.descriptors[index].file;
    for (let attempt = 0; ; attempt++) {
      if (session.cancelled) {
        const error = new Error('upload aborted');
        error.aborted = true;
        throw error;
      }
      try {
        return await uploadFile(session.batch.id, index, file, onProgress);
      } catch (error) {
        if (session.cancelled || error.aborted || !isRetryableUploadError(error) || attempt >= RETRY_DELAYS_MS.length) {
          throw error;
        }
        onProgress(0);
        await sleep(RETRY_DELAYS_MS[attempt]);
      }
    }
  }

  async function refreshBatch(session) {
    try {
      const response = await requestJSON(`/api/uploads/batches/${encodeURIComponent(session.batch.id)}`);
      session.batch = response.batch;
      return true;
    } catch (error) {
      if (error.status !== 404 && error.status !== 410) throw error;
      return false;
    }
  }

  async function startBatchUpload(session, expiredRecreates = 0) {
    activeSession = session;
    session.failed = false;
    session.finished = false;
    session.cancelled = false;
    setActions({retry: false, discard: true, close: false});

    const exists = await refreshBatch(session).catch(() => true);
    if (!exists) {
      showPanel(msg('expired'), msg('found', session.descriptors.length, session.skipped));
      const created = await createOrResumeBatch(session.descriptors);
      session.batch = created.batch;
    }

    const total = totalBytes(session.batch);
    const totalFiles = session.batch.files.length;
    let completedBytes = uploadedBytes(session.batch);
    let completedCount = uploadedCount(session.batch);
    const inFlightBytes = new Map();
    const detailText = `${msg('destination', session.batch.destination)} · ${formatBytes(total)}`;

    const currentLoadedBytes = () => {
      let inFlight = 0;
      for (const loaded of inFlightBytes.values()) inFlight += loaded;
      return completedBytes + inFlight;
    };

    setProgress(uploadPhaseProgress(completedBytes, total));

    const pendingIndices = [];
    for (let index = 0; index < session.descriptors.length; index++) {
      if (!session.batch.files[index]?.uploaded) pendingIndices.push(index);
    }

    if (pendingIndices.length > 0) {
      showPanel(msg('uploading', completedCount, totalFiles), detailText);
      let cursor = 0;
      let fatalError = null;
      let expiredError = null;

      const workerCount = Math.min(UPLOAD_CONCURRENCY, pendingIndices.length);
      const workers = Array.from({length: workerCount}, async () => {
        while (cursor < pendingIndices.length && !session.cancelled && !fatalError && !expiredError) {
          const index = pendingIndices[cursor++];
          try {
            await uploadFileWithRetry(session, index, loaded => {
              inFlightBytes.set(index, loaded);
              scheduleProgress(uploadPhaseProgress(currentLoadedBytes(), total));
            });
            inFlightBytes.delete(index);
            const fileMeta = session.batch.files[index];
            if (fileMeta && !fileMeta.uploaded) {
              fileMeta.uploaded = true;
              completedBytes += fileMeta.size;
              completedCount++;
            }
            if (!session.cancelled && !fatalError && !expiredError) {
              showPanel(msg('uploading', completedCount, totalFiles), detailText);
              scheduleProgress(uploadPhaseProgress(currentLoadedBytes(), total));
            }
          } catch (error) {
            inFlightBytes.delete(index);
            if (session.cancelled || error.aborted) return;
            if (error.status === 404 || error.status === 410) {
              if (!expiredError) {
                expiredError = error;
                abortActiveXHRs();
              }
              return;
            }
            if (!fatalError) {
              fatalError = error;
              abortActiveXHRs();
            }
            return;
          }
        }
      });

      await Promise.all(workers);

      if (session.cancelled) return;
      if (expiredError) {
        if (expiredRecreates < MAX_EXPIRED_RECREATES) {
          showPanel(msg('expired'), msg('found', session.descriptors.length, session.skipped));
          const created = await createOrResumeBatch(session.descriptors);
          session.batch = created.batch;
          return startBatchUpload(session, expiredRecreates + 1);
        }
        fatalError = expiredError;
      }
      if (fatalError) {
        session.failed = true;
        clearScheduledProgress();
        showPanel(
          msg('interrupted'),
          `${completedCount} / ${totalFiles} · ${fatalError.message}`
        );
        setActions({retry: true, discard: true, close: true});
        return;
      }
      setProgress(uploadPhaseProgress(completedBytes, total));
    }

    if (session.cancelled) return;
    showPanel(msg('committing'), msg('destination', session.batch.destination));
    setProgress(UPLOAD_PHASE_WEIGHT);
    setActions({retry: false, discard: false, close: false});
    try {
      const result = await commitBatchWithProgress(session);
      session.batch = result.batch;
      setProgress(1);
      session.finished = true;
      session.failed = false;
      showPanel(msg('completed', session.batch.savedCount ?? session.batch.files.length, session.batch.skippedCount || 0), msg('destination', session.batch.destination));
      setActions({retry: false, discard: false, close: true});
      if (document.querySelector('#gallery') && typeof window.refreshGalleryItems === 'function') {
        window.refreshGalleryItems({broadcast: true}).catch(() => {});
      }
    } catch (error) {
      session.failed = true;
      showPanel(msg('commitFailed'), error.message);
      setActions({retry: true, discard: true, close: true});
    }
  }

  async function retryActiveUpload() {
    const session = activeSession;
    if (!session || session.finished) return;
    setActions({retry: false, discard: false, close: false});
    try {
      await startBatchUpload(session);
    } catch (error) {
      session.failed = true;
      showPanel(msg('error'), error.message);
      setActions({retry: true, discard: true, close: true});
    }
  }

  async function discardActiveUpload() {
    const session = activeSession;
    if (!session || session.finished) {
      if (panel) panel.hidden = true;
      return;
    }
    session.cancelled = true;
    clearScheduledProgress();
    abortActiveXHRs();
    setActions({retry: false, discard: false, close: false});
    try {
      await requestJSON(`/api/uploads/batches/${encodeURIComponent(session.batch.id)}`, {method: 'DELETE'});
    } catch (_) {}
    activeSession = null;
    if (panel) panel.hidden = true;
  }

  async function processDrop(event) {
    ensureUI();
    showPanel(msg('scanning'));
    setProgress(0);
    setActions({retry: false, discard: false, close: false});

    let collected;
    try {
      collected = await collectDroppedFiles(event.dataTransfer);
    } catch (error) {
      showPanel(msg('error'), error.message);
      setActions({close: true});
      return;
    }

    try {
      await requestJSON('/api/auth/me');
    } catch (error) {
      showPanel(msg('signIn'), error.message);
      setActions({close: true});
      return;
    }
    if (!collected.files.length) {
      showPanel(msg('noFiles'), collected.skipped ? msg('found', 0, collected.skipped) : '');
      setActions({close: true});
      return;
    }

    const bytes = collected.files.reduce((sum, item) => sum + item.file.size, 0);
    showPanel(msg('preparing'), `${msg('found', collected.files.length, collected.skipped)} · ${formatBytes(bytes)}`);
    try {
      const created = await createOrResumeBatch(collected.files);
      const session = {
        descriptors: collected.files,
        skipped: collected.skipped,
        batch: created.batch,
        failed: false,
        finished: false,
        cancelled: false
      };
      activeSession = session;
      await startBatchUpload(session);
    } catch (error) {
      showPanel(msg('error'), error.message);
      setActions({retry: !!activeSession, discard: !!activeSession, close: true});
    }
  }

  async function handleDrop(event) {
    dragDepth = 0;
    hideOverlay();
    if (dropInProgress || (activeSession && !activeSession.finished)) return;
    if (activeSession?.finished) activeSession = null;
    dropInProgress = true;
    try {
      await processDrop(event);
    } finally {
      dropInProgress = false;
    }
  }

  function resetDragUI() {
    dragDepth = 0;
    hideOverlay();
  }

  function hasFiles(event) {
    return [...(event.dataTransfer?.types || [])].includes('Files');
  }

  // Mark every drag originating here, including drags between split panes or tabs.
  // The marker is visible in dragover even while the payload itself is protected.
  document.addEventListener('dragstart', event => {
    const transfer = event.dataTransfer;
    if (!transfer) return;
    const tile = event.target.closest?.('.gallery .tile');
    if (tile) {
      const item = state.items.find(item => item.id === tile.dataset.id);
      if (!item) {
        event.preventDefault();
        return;
      }
      const contentURL = new URL(`/api/media/${encodeURIComponent(item.id)}/content`, location.href);
      const downloadURL = new URL(contentURL);
      downloadURL.searchParams.set('download', '1');
      // Do not export the browser's default thumbnail payload.
      transfer.clearData();
      transfer.setData('DownloadURL', `application/octet-stream:${item.name}:${downloadURL.href}`);
      transfer.setData('text/uri-list', contentURL.href);
      transfer.setData('text/plain', contentURL.href);
      if (item.kind !== 'video') {
        transfer.setData('text/html', `<img src="${escapeHTML(contentURL.href)}" alt="${escapeHTML(item.name)}">`);
      }
      transfer.effectAllowed = 'copy';
    }
    transfer.setData(INTERNAL_DRAG_TYPE, location.origin);
    internalDragActive = true;
  });

  function blockInternalDrop(event) {
    if (!internalDragActive && ![...(event.dataTransfer?.types || [])].includes(INTERNAL_DRAG_TYPE)) return false;
    event.preventDefault();
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'none';
    resetDragUI();
    return true;
  }

  document.addEventListener('dragenter', event => {
    if (blockInternalDrop(event)) return;
    if (!hasFiles(event)) return;
    event.preventDefault();
    dragDepth++;
    showOverlay();
  });

  document.addEventListener('dragover', event => {
    if (blockInternalDrop(event)) return;
    if (!hasFiles(event)) return;
    event.preventDefault();
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy';
    showOverlay();
  });

  document.addEventListener('dragleave', event => {
    if (event.relatedTarget === null) {
      resetDragUI();
      return;
    }
    if (!hasFiles(event)) return;
    dragDepth = Math.max(0, dragDepth - 1);
    if (!dragDepth) hideOverlay();
  });

  document.addEventListener('drop', event => {
    if (blockInternalDrop(event)) {
      internalDragActive = false;
      return;
    }
    if (!hasFiles(event)) return;
    event.preventDefault();
    handleDrop(event);
  });
  document.addEventListener('dragend', () => {
    internalDragActive = false;
    resetDragUI();
  });
  window.addEventListener('blur', resetDragUI);
})();
