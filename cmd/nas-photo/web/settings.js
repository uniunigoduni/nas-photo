let activeShortcutCapture = null;
let settingsSubmenuSeq = 0;
let cachedSettingsData = null;

function cancelShortcutCapture() {
  if (!activeShortcutCapture) return;
  document.removeEventListener('keydown', activeShortcutCapture.handler, true);
  activeShortcutCapture.restore?.();
  activeShortcutCapture = null;
}

function renderSettingsDialog(dialog, title, body, actions, singleActions = false) {
  const headerAction = arguments[5] || '';
  cancelShortcutCapture();
  renderMaterialDialog(dialog, title, body, actions, {contentClass: 'settings-dialog-body', singleActions, headerAction});
  // Phone settings pages are modal, so a backdrop tap must always return
  // to the gallery, including after switching to a nested settings page.
  if (dialog.tagName === 'M3E-DIALOG' && toolbarUsesModal()) dialog.disableClose = false;
}

function openSettingsDialog(anchor = null, pinned = false) {
  const dialog = createMaterialDialogShell('option-dialog settings-dialog', t('settings'), anchor);
  renderSettingsHome(dialog);
  openMaterialDialog(dialog, anchor, pinned);
  return dialog;
}

function openSettingsSubmenu(parentDialog, trigger, key, focusFirst = false) {
  if (!parentDialog?.classList.contains('toolbar-popup')) return;
  if (toolbarSubmenu?.trigger === trigger && toolbarSubmenu?.panel?.isConnected) {
    if (focusFirst) {
      const control = toolbarSubmenu.panel.querySelector('m3e-button, button, input, select, [tabindex="0"]');
      control?.focus({preventScroll: true});
    }
    return;
  }
  const seq = ++settingsSubmenuSeq;
  const titles = {
    shortcuts: t('shortcutSettings'),
    roots: t('rootSettings'),
    language: t('languageSettings'),
    reset: t('resetTitle')
  };
  const extraClass = key === 'roots' ? ' toolbar-submenu settings-wide-submenu' : ' toolbar-submenu';
  const sub = createMaterialDialogShell('option-dialog settings-dialog' + extraClass, titles[key] || t('settings'), trigger);
  const options = {isSubmenu: true, parentDialog, seq};
  if (key === 'language') {
    renderLanguageSettings(sub, options);
    openToolbarSubmenu(sub, trigger, focusFirst);
  } else if (key === 'reset') {
    renderResetSettings(sub, options);
    openToolbarSubmenu(sub, trigger, focusFirst);
  } else if (key === 'shortcuts') {
    void renderShortcutSettings(sub, {...options, onReady: () => openToolbarSubmenu(sub, trigger, focusFirst)});
  } else if (key === 'roots') {
    void renderRootSettings(sub, {...options, onReady: () => openToolbarSubmenu(sub, trigger, focusFirst)});
  }
}

function renderSettingsHome(dialog) {
  dialog.disableClose = false;
  if (!cachedSettingsData) {
    api('/api/settings').then(settings => { cachedSettingsData = settings; }).catch(() => {});
  }
  const isPopup = dialog.classList.contains('toolbar-popup');
  const chevron = '';
  const subAttrs = isPopup ? ' aria-haspopup="dialog" aria-expanded="false"' : '';
  const actions = isPopup ? '' : `<m3e-button variant="text" id="settings-close">${t('close')}</m3e-button>`;
  renderSettingsDialog(dialog, t('settings'), `
    <div class="settings-dialog-menu">
      <m3e-button variant="tonal" class="settings-dialog-item" data-settings="shortcuts"${subAttrs}>${chevron}${t('shortcutSettings')}</m3e-button>
      <m3e-button variant="tonal" class="settings-dialog-item" data-settings="roots"${subAttrs}>${chevron}${t('rootSettings')}</m3e-button>
      <m3e-button variant="tonal" class="settings-dialog-item" data-settings="language"${subAttrs}>${chevron}${t('languageSettings')}</m3e-button>
      <m3e-button variant="filled" class="settings-dialog-item danger" data-settings="reset"${subAttrs}>${chevron}${t('resetSettings')}</m3e-button>
      <m3e-button variant="filled" class="settings-dialog-item" id="logout">${t('logout')}</m3e-button>
    </div>`, actions, true);

  const closeBtn = $('#settings-close', dialog);
  if (closeBtn) closeBtn.onclick = () => closeMaterialDialog(dialog);
  const logoutBtn = $('#logout', dialog);
  logoutBtn.onclick = async () => {
    closeMaterialDialog(dialog);
    await api('/api/auth/logout', {method:'POST'});
    if (typeof clearServiceWorkerThumbnails === 'function') clearServiceWorkerThumbnails();
    showLogin();
  };

  if (isPopup) {
    let lastPoint = null;
    const menu = $('.settings-dialog-menu', dialog);
    const items = $$('[data-settings]', dialog);
    const activate = (button, focusFirst = false, point = null) => {
      openSettingsSubmenu(dialog, button, button.dataset.settings, focusFirst);
      if (point && toolbarSubmenu?.trigger === button) {
        toolbarSubmenuApex = {x: point.x, y: point.y, createdAt: toolbarNow()};
      }
    };
    const protectedBySubmenuTriangle = point => {
      if (!toolbarSubmenu || !inToolbarSubmenuTriangle(point)) return false;
      if (lastPoint) {
        const dx = point.x - lastPoint.x;
        const dy = point.y - lastPoint.y;
        if (dx > 1) return false;
        if (Math.abs(dy) > Math.abs(dx) * 1.8 && Math.abs(dy) > 2) return false;
      }
      return true;
    };
    items.forEach(button => {
      button.addEventListener('pointerenter', event => {
        if (event.pointerType && event.pointerType !== 'mouse') return;
        const point = {x: event.clientX, y: event.clientY};
        if (toolbarSubmenu && toolbarSubmenu.trigger !== button && protectedBySubmenuTriangle(point)) {
          lastPoint = point;
          scheduleToolbarSubmenuTriangleExpiry(() => {
            if (button.isConnected && toolbarPopup?.panel.contains(button)) {
              activate(button, false, lastPoint);
            }
          });
          return;
        }
        clearToolbarSubmenuTriangleTimer();
        activate(button, false, point);
        lastPoint = point;
      });
      button.onclick = () => activate(button, true);
      button.addEventListener('keydown', event => {
        if (event.key === 'ArrowLeft') {
          event.preventDefault();
          activate(button, true);
        }
      });
    });
    menu.addEventListener('pointermove', event => {
      if (event.pointerType !== 'mouse') return;
      const point = {x: event.clientX, y: event.clientY};
      const targetBtn = event.target.closest?.('[data-settings]');
      if (toolbarSubmenu && targetBtn === toolbarSubmenu.trigger) {
        const dx = lastPoint ? point.x - lastPoint.x : 0;
        const dy = lastPoint ? point.y - lastPoint.y : 0;
        const movingLeft = dx < 0;
        const pureVertical = Math.abs(dy) > 4 && Math.abs(dx) <= 0.5;
        if (!toolbarSubmenuApex || dx > 1 || pureVertical || !movingLeft) {
          toolbarSubmenuApex = {...point, createdAt: toolbarNow()};
        }
      } else if (targetBtn && toolbarSubmenu?.trigger !== targetBtn) {
        if (!protectedBySubmenuTriangle(point)) {
          clearToolbarSubmenuTriangleTimer();
          activate(targetBtn, false, point);
        } else {
          scheduleToolbarSubmenuTriangleExpiry(() => {
            if (targetBtn.isConnected && toolbarPopup?.panel.contains(targetBtn)) {
              activate(targetBtn, false, lastPoint);
            }
          });
        }
      }
      lastPoint = point;
    }, {passive: true});
    logoutBtn.addEventListener('pointerenter', event => {
      if (event.pointerType && event.pointerType !== 'mouse') return;
      const point = {x: event.clientX, y: event.clientY};
      if (protectedBySubmenuTriangle(point)) {
        lastPoint = point;
        scheduleToolbarSubmenuTriangleExpiry(() => {
          if (logoutBtn.isConnected && toolbarPopup?.panel.contains(logoutBtn)) {
            closeToolbarSubmenu();
          }
        });
        return;
      }
      clearToolbarSubmenuTriangleTimer();
      lastPoint = point;
      closeToolbarSubmenu();
    });
  } else {
    $('[data-settings="shortcuts"]', dialog).onclick = () => renderShortcutSettings(dialog);
    $('[data-settings="roots"]', dialog).onclick = () => renderRootSettings(dialog);
    $('[data-settings="language"]', dialog).onclick = () => renderLanguageSettings(dialog);
    $('[data-settings="reset"]', dialog).onclick = () => renderResetSettings(dialog);
  }
}

async function renderShortcutSettings(dialog, options = {}) {
  const isSubmenu = Boolean(options.isSubmenu);
  if (!isSubmenu) dialog.disableClose = true;
  const labels = {
    prev1:t('screen1Previous'), next1:t('screen1Next'), prev2:t('screen2Previous'), next2:t('screen2Next'),
    loop:t('loopToggle'), mute:t('muteToggle'), splitToggle:t('splitToggle')
  };
  const render = shortcuts => {
    if (options.seq && options.seq !== settingsSubmenuSeq) return;
    if (!dialog.isConnected && isSubmenu && opened) return;
    const actions = isSubmenu
      ? ''
      : `<m3e-button variant="text" id="settings-back">${t('backSettings')}</m3e-button>
         <m3e-button variant="filled" id="save-shortcuts">${t('save')}</m3e-button>`;
    renderSettingsDialog(dialog, t('shortcutSettings'), `
      <div class="settings-shortcut-list">${Object.entries(labels).map(([key,label]) =>
        `<m3e-button variant="tonal" class="shortcut" data-shortcut="${key}"><span class="shortcut-content"><span>${label}</span><kbd>${escapeHTML(shortcuts[key])}</kbd></span></m3e-button>`
      ).join('')}</div>
      <m3e-button variant="tonal" id="default-shortcuts">${t('restoreDefaults')}</m3e-button><p class="error"></p>`, actions, isSubmenu,
      isSubmenu ? `<m3e-button variant="filled" size="small" class="header-save-action" id="save-shortcuts">${t('save')}</m3e-button>` : '');

    dialog.addEventListener('closed', cancelShortcutCapture, {once: true});
    const backBtn = $('#settings-back', dialog);
    if (backBtn) backBtn.onclick = () => {
      cancelShortcutCapture();
      renderSettingsHome(dialog);
    };
    $$('.shortcut', dialog).forEach(button => button.onclick = () => {
      cancelShortcutCapture();
      const key = button.dataset.shortcut;
      const kbd = button.querySelector('kbd');
      kbd.textContent = t('pressKey');
      const capture = event => {
        event.preventDefault();
        event.stopImmediatePropagation();
        shortcuts[key] = event.code;
        kbd.textContent = event.code;
        document.removeEventListener('keydown', capture, true);
        if (activeShortcutCapture?.handler === capture) activeShortcutCapture = null;
      };
      activeShortcutCapture = {
        handler: capture,
        restore: () => {
          if (kbd.isConnected) kbd.textContent = shortcuts[key];
        }
      };
      document.addEventListener('keydown', capture, true);
    });
    $('#default-shortcuts', dialog).onclick = () => {
      cancelShortcutCapture();
      Object.assign(shortcuts, DEFAULT_SHORTCUTS);
      $$('.shortcut', dialog).forEach(button => button.querySelector('kbd').textContent = shortcuts[button.dataset.shortcut]);
    };
    const saveShortcuts = async () => {
      cancelShortcutCapture();
      try {
        state.shortcuts = await api('/api/settings/shortcuts', {method:'PATCH', body:JSON.stringify(shortcuts)});
        if (cachedSettingsData) cachedSettingsData = {...cachedSettingsData, shortcuts: {...state.shortcuts}};
        localStorage.setItem('nas-photo-shortcuts-sync', JSON.stringify({shortcuts:state.shortcuts, updatedAt:Date.now()}));
        if (isSubmenu) closeToolbarSubmenu(dialog);
        else renderSettingsHome(dialog);
      } catch (reason) { $('.error', dialog).textContent = reason.message; }
    };
    $('#save-shortcuts', dialog).onclick = saveShortcuts;
  };

  const initial = {...state.shortcuts, ...(cachedSettingsData?.shortcuts || {})};
  let opened = false;
  const openOnce = () => {
    if (opened || (options.seq && options.seq !== settingsSubmenuSeq)) return;
    opened = true;
    options.onReady?.();
  };
  render(initial);
  openOnce();
  try {
    const settings = await api('/api/settings');
    cachedSettingsData = settings;
    if (options.seq && options.seq !== settingsSubmenuSeq) return;
    if (isSubmenu && !dialog.isConnected) return;
    if (!activeShortcutCapture) {
      const fresh = {...state.shortcuts, ...(settings.shortcuts || {})};
      if (JSON.stringify(fresh) !== JSON.stringify(initial)) render(fresh);
    }
  } catch {
    // Keep rendered shortcuts from state.
  }
}

function renderLanguageSettings(dialog, options = {}) {
  const isSubmenu = Boolean(options.isSubmenu);
  if (!isSubmenu) dialog.disableClose = true;
  let draft = state.language;
  const actions = isSubmenu
    ? ''
    : `<m3e-button variant="text" id="settings-back">${t('backSettings')}</m3e-button>
       <m3e-button variant="filled" id="settings-save-language">${t('save')}</m3e-button>`;

  renderSettingsDialog(dialog, t('languageSettings'), `<div class="option-choice-grid settings-language-grid">
    <m3e-button variant="tonal" toggle ${draft === 'en' ? 'selected' : ''} data-language="en">English</m3e-button>
    <m3e-button variant="tonal" toggle ${draft === 'ja' ? 'selected' : ''} data-language="ja">日本語</m3e-button>
  </div>`, actions, isSubmenu,
    isSubmenu ? `<m3e-button variant="filled" size="small" class="header-save-action" id="settings-save-language">${t('save')}</m3e-button>` : '');
  $$('[data-language]', dialog).forEach(button => button.onbeforeinput = event => {
    event.preventDefault();
    draft = button.dataset.language;
    $$('[data-language]', dialog).forEach(candidate => candidate.selected = candidate.dataset.language === draft);
  });
  const backBtn = $('#settings-back', dialog);
  if (backBtn) backBtn.onclick = () => renderSettingsHome(dialog);
  const saveLanguage = async () => {
    setLanguage(draft);
    if (isSubmenu) {
      closeToolbarPopup();
      await showGallery();
    } else {
      await showGallery();
      renderSettingsHome(dialog);
    }
  };
  $('#settings-save-language', dialog).onclick = saveLanguage;
}

async function renderRootSettings(dialog, options = {}) {
  const isSubmenu = Boolean(options.isSubmenu);
  if (!isSubmenu) dialog.disableClose = true;
  let draft = (cachedSettingsData?.roots || []).map(root => ({...root}));
  let dirty = false;
  const renderRows = () => {
    if (options.seq && options.seq !== settingsSubmenuSeq) return;
    if (isSubmenu && opened && !dialog.isConnected) return;
    const actions = isSubmenu
      ? ''
      : `<m3e-button variant="text" id="settings-back">${t('backSettings')}</m3e-button>
         <m3e-button variant="filled" id="settings-save-roots" ${draft.length ? '' : 'disabled'}>${t('save')}</m3e-button>`;
    renderSettingsDialog(dialog, t('rootSettings'), `
      <div class="settings-root-list">${draft.length ? draft.map(rootRow).join('') : `<p class="empty">${t('noRoots')}</p>`}
        <m3e-button variant="tonal" id="settings-add-root"><m3e-icon slot="icon" name="add"></m3e-icon>${t('addFolder')}</m3e-button>
      </div><p class="error"></p>`, actions, isSubmenu,
      isSubmenu ? `<m3e-button variant="filled" size="small" class="header-save-action" id="settings-save-roots" ${draft.length ? '' : 'disabled'}>${t('save')}</m3e-button>` : '');

    const backBtn = $('#settings-back', dialog);
    if (backBtn) backBtn.onclick = () => renderSettingsHome(dialog);
    $$('.delete-root', dialog).forEach(button => button.onclick = () => {
      dirty = true;
      draft = draft.filter(root => root.id !== button.dataset.id);
      renderRows();
    });
    $('#settings-add-root', dialog).onclick = () => chooseFolder('', path => {
      const normalized = path.toLocaleLowerCase();
      if (!draft.some(root => root.path.toLocaleLowerCase() === normalized)) {
        const name = path.split(/[\\/]/).filter(Boolean).pop() || path;
        dirty = true;
        draft.push({id:`draft-${crypto.randomUUID()}`, path, name});
      }
      renderRows();
    });
    const saveRoots = async () => {
      try {
        await api('/api/settings/roots', {method:'PATCH', body:JSON.stringify({paths:draft.map(root => root.path)})});
        cachedSettingsData = {...(cachedSettingsData || {}), roots: draft.map(root => ({...root}))};
        if (isSubmenu) closeToolbarSubmenu(dialog);
        else renderSettingsHome(dialog);
        monitorScan(state.galleryToken, true);
      } catch (reason) { $('.error', dialog).textContent = reason.message; }
    };
    $('#settings-save-roots', dialog).onclick = saveRoots;
  };
  let opened = false;
  const openOnce = () => {
    if (opened || (options.seq && options.seq !== settingsSubmenuSeq)) return;
    opened = true;
    options.onReady?.();
  };
  if (cachedSettingsData) {
    renderRows();
    openOnce();
  }
  const settings = await api('/api/settings');
  cachedSettingsData = settings;
  if (options.seq && options.seq !== settingsSubmenuSeq) return;
  if (isSubmenu && opened && !dialog.isConnected) return;
  if (!dirty) {
    const nextDraft = (settings.roots || []).map(root => ({...root}));
    const changed = !opened || JSON.stringify(nextDraft.map(r => r.path)) !== JSON.stringify(draft.map(r => r.path));
    if (changed) {
      draft = nextDraft;
      renderRows();
    }
    openOnce();
  }
}

function renderResetSettings(dialog, options = {}) {
  const isSubmenu = Boolean(options.isSubmenu);
  if (!isSubmenu) dialog.disableClose = true;
  const actions = isSubmenu
    ? `<m3e-button variant="filled" class="danger" id="reset-app">${t('reset')}</m3e-button>`
    : `<m3e-button variant="text" id="settings-back">${t('backSettings')}</m3e-button>
       <m3e-button variant="filled" class="danger" id="reset-app">${t('reset')}</m3e-button>`;
  renderSettingsDialog(dialog, t('resetTitle'), `
    <p>${t('resetInfo')}</p>
    <label>${t('currentPassword')}<input id="reset-password" type="password" autocomplete="current-password"></label>
    <label class="confirm-check"><input id="reset-confirm" type="checkbox"> ${t('confirmImpact')}</label>
    <p class="error"></p>`, actions, isSubmenu);
  const backBtn = $('#settings-back', dialog);
  if (backBtn) backBtn.onclick = () => renderSettingsHome(dialog);
  $('#reset-app', dialog).onclick = () => {
    if (!$('#reset-confirm', dialog).checked) return $('.error', dialog).textContent = t('confirmImpactError');
    renderResetConfirmation(dialog, $('#reset-password', dialog).value);
  };
}

function renderResetConfirmation(dialog, password) {
  const isSubmenu = dialog.classList.contains('toolbar-submenu');
  if (!isSubmenu) dialog.disableClose = true;
  const actions = isSubmenu
    ? `<m3e-button variant="filled" class="danger" id="reset-confirm-final">${t('reset')}</m3e-button>`
    : `<m3e-button variant="text" id="settings-back">${t('backSettings')}</m3e-button>
       <m3e-button variant="filled" class="danger" id="reset-confirm-final">${t('reset')}</m3e-button>`;
  renderSettingsDialog(dialog, t('resetTitle'), `<p>${t('finalResetConfirm')}</p><p class="error"></p>`, actions, isSubmenu);
  const backBtn = $('#settings-back', dialog);
  if (backBtn) backBtn.onclick = () => renderResetSettings(dialog, {isSubmenu});
  $('#reset-confirm-final', dialog).onclick = async () => {
    try {
      await api('/api/settings/reset', {method:'POST', body:JSON.stringify({password})});
      if (typeof clearServiceWorkerThumbnails === 'function') clearServiceWorkerThumbnails();
      localStorage.removeItem('nas-photo-preferences');
      if (isSubmenu) closeToolbarPopup();
      else closeMaterialDialog(dialog);
      boot();
    } catch { $('.error', dialog).textContent = t('currentPasswordError'); }
  };
}

let tooltipSerial = 0;
