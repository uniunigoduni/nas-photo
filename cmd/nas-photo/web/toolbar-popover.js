// Toolbar menus open on hover and close immediately outside the anchor,
// panel, or their narrow safe triangle. Click toggles the visible menu.
const TOOLBAR_GAP = 8;
const TOOLBAR_TRIANGLE_TTL_MS = 300;
// Compact layouts use real modal dialogs instead of transient hover popovers.
const MOBILE_TOOLBAR_QUERY = '(max-width: 767px)';
function toolbarUsesModal() {
  return matchMedia(MOBILE_TOOLBAR_QUERY).matches;
}
let toolbarPopup = null;
let toolbarSubmenu = null;
let toolbarApex = null;
let toolbarSubmenuApex = null;
let toolbarLastPoint = null;
let toolbarTriangleTimer = 0;
let toolbarSubmenuTriangleTimer = 0;
let toolbarBindingsInstalled = false;
let toolbarPanelSequence = 0;
let toolbarResizeObserver = null;
let toolbarMutationObserver = null;
let toolbarSubmenuResizeObserver = null;
let toolbarSubmenuMutationObserver = null;
let toolbarGroupResizeObserver = null;
let toolbarPositioning = false;
let toolbarSubmenuPositioning = false;
let toolbarGroup = null;
let toolbarSuppressedAnchor = null;
let toolbarSegments = [];
let toolbarSegmentRects = null;
let toolbarGroupRect = null;
let toolbarPanelRect = null;
let toolbarPanelRectOwner = null;
let toolbarSubmenuRect = null;
let toolbarSubmenuRectOwner = null;
const toolbarOpeners = new WeakMap();

function toolbarNow() {
  return typeof performance !== 'undefined' ? performance.now() : Date.now();
}

function clearToolbarTriangleTimer() {
  if (toolbarTriangleTimer) {
    clearTimeout(toolbarTriangleTimer);
    toolbarTriangleTimer = 0;
  }
}

function clearToolbarSubmenuTriangleTimer() {
  if (toolbarSubmenuTriangleTimer) {
    clearTimeout(toolbarSubmenuTriangleTimer);
    toolbarSubmenuTriangleTimer = 0;
  }
}

function scheduleToolbarTriangleExpiry(onExpire) {
  clearToolbarTriangleTimer();
  if (!toolbarApex) return;
  const elapsed = toolbarApex.createdAt != null ? toolbarNow() - toolbarApex.createdAt : 0;
  const remaining = Math.max(0, TOOLBAR_TRIANGLE_TTL_MS - elapsed);
  toolbarTriangleTimer = setTimeout(() => {
    toolbarTriangleTimer = 0;
    toolbarApex = null;
    onExpire?.();
  }, remaining);
}

function scheduleToolbarSubmenuTriangleExpiry(onExpire) {
  clearToolbarSubmenuTriangleTimer();
  if (!toolbarSubmenuApex) return;
  const elapsed = toolbarSubmenuApex.createdAt != null ? toolbarNow() - toolbarSubmenuApex.createdAt : 0;
  const remaining = Math.max(0, TOOLBAR_TRIANGLE_TTL_MS - elapsed);
  toolbarSubmenuTriangleTimer = setTimeout(() => {
    toolbarSubmenuTriangleTimer = 0;
    toolbarSubmenuApex = null;
    onExpire?.();
  }, remaining);
}

function invalidateToolbarRects() {
  toolbarSegmentRects = null;
  toolbarGroupRect = null;
  toolbarPanelRect = null;
  toolbarPanelRectOwner = null;
  toolbarSubmenuRect = null;
  toolbarSubmenuRectOwner = null;
}

function hasBlockingModalDialog() {
  return Boolean(document.querySelector('m3e-dialog[open]'));
}

function isToolbarInteractionPinned() {
  if (hasBlockingModalDialog()) return true;
  if (typeof activeShortcutCapture !== 'undefined' && activeShortcutCapture) return true;
  const active = document.activeElement;
  if (active && ['INPUT', 'TEXTAREA', 'SELECT'].includes(active.tagName)) {
    if (toolbarSubmenu?.panel.contains(active) || toolbarPopup?.panel.contains(active)) return true;
  }
  return false;
}

function getToolbarDestinationRect(destination) {
  if (destination === toolbarPopup?.panel) {
    if (toolbarPanelRect && toolbarPanelRectOwner === destination) return toolbarPanelRect;
    toolbarPanelRect = destination.getBoundingClientRect();
    toolbarPanelRectOwner = destination;
    return toolbarPanelRect;
  }
  if (destination === toolbarSubmenu?.panel) {
    if (toolbarSubmenuRect && toolbarSubmenuRectOwner === destination) return toolbarSubmenuRect;
    toolbarSubmenuRect = destination.getBoundingClientRect();
    toolbarSubmenuRectOwner = destination;
    return toolbarSubmenuRect;
  }
  if (destination === toolbarGroup) {
    if (toolbarGroupRect) return toolbarGroupRect;
    toolbarGroupRect = destination.getBoundingClientRect();
    return toolbarGroupRect;
  }
  return destination.getBoundingClientRect();
}

function toolbarPointerLeavesToward(source, destination, event) {
  const rect = getToolbarDestinationRect(source);
  const other = getToolbarDestinationRect(destination);
  const down = other.top >= rect.bottom;
  const up = other.bottom <= rect.top;
  if (!down && !up) return false;
  // Fast pointer movement may jump straight into the destination without
  // producing a move event inside the gap. Keep the menu for that jump too.
  if (event.clientX >= other.left && event.clientX <= other.right &&
      event.clientY >= other.top && event.clientY <= other.bottom) return true;
  // A side exit is not a route to the panel. Only preserve the popup when
  // crossing the narrow vertical gap between its trigger and content.
  const edgeY = down ? rect.bottom : rect.top;
  return Math.abs(event.clientY - edgeY) <= 3 &&
    event.clientX >= rect.left - 3 && event.clientX <= rect.right + 3;
}

function toolbarPointerLeavesHorizontallyToward(source, destination, event) {
  const rect = getToolbarDestinationRect(source);
  const other = getToolbarDestinationRect(destination);
  const left = other.right <= rect.left + 2;
  const right = other.left >= rect.right - 2;
  if (!left && !right) return false;
  if (event.clientX >= other.left && event.clientX <= other.right &&
      event.clientY >= other.top && event.clientY <= other.bottom) return true;
  const edgeX = left ? rect.left : rect.right;
  return Math.abs(event.clientX - edgeX) <= 6 &&
    event.clientY >= Math.min(rect.top, other.top) - 8 &&
    event.clientY <= Math.max(rect.bottom, other.bottom) + 8;
}

function inToolbarHorizontalBridge(point) {
  if (!toolbarPopup || !toolbarSubmenu || !point) return false;
  const parentRect = getToolbarDestinationRect(toolbarPopup.panel);
  const subRect = getToolbarDestinationRect(toolbarSubmenu.panel);
  const minX = Math.min(subRect.right, parentRect.left) - 4;
  const maxX = Math.max(subRect.right, parentRect.left) + 4;
  const minY = Math.min(subRect.top, parentRect.top) - 8;
  const maxY = Math.max(subRect.bottom, parentRect.bottom) + 8;
  return point.x >= minX && point.x <= maxX && point.y >= minY && point.y <= maxY;
}

function inToolbarTriangle(point) {
  if (!toolbarPopup || !toolbarApex || !point) return false;
  if (toolbarApex.createdAt != null && toolbarNow() - toolbarApex.createdAt >= TOOLBAR_TRIANGLE_TTL_MS) {
    toolbarApex = null;
    clearToolbarTriangleTimer();
    return false;
  }
  const destination = toolbarApex.toAnchor ? toolbarGroup : toolbarPopup.panel;
  const rect = getToolbarDestinationRect(destination);
  const edgeY = rect.top >= toolbarApex.y ? rect.top : rect.bottom;
  if ((edgeY - toolbarApex.y) * (point.y - toolbarApex.y) < 0) return false;
  if (Math.abs(point.y - toolbarApex.y) > Math.abs(edgeY - toolbarApex.y) + 4) return false;
  const span = edgeY - toolbarApex.y;
  if (Math.abs(span) < 1) return false;
  const t = (point.y - toolbarApex.y) / span;
  const left = rect.left - 12, right = rect.right + 12;
  return point.x >= toolbarApex.x + (left - toolbarApex.x) * t - 5 &&
    point.x <= toolbarApex.x + (right - toolbarApex.x) * t + 5;
}

function inToolbarSubmenuTriangle(point) {
  if (!toolbarSubmenu || !toolbarSubmenuApex || !point) return false;
  if (toolbarSubmenuApex.createdAt != null && toolbarNow() - toolbarSubmenuApex.createdAt >= TOOLBAR_TRIANGLE_TTL_MS) {
    toolbarSubmenuApex = null;
    clearToolbarSubmenuTriangleTimer();
    return false;
  }
  const rect = getToolbarDestinationRect(toolbarSubmenu.panel);
  const edgeX = rect.right <= toolbarSubmenuApex.x ? rect.right : rect.left;
  if ((edgeX - toolbarSubmenuApex.x) * (point.x - toolbarSubmenuApex.x) < 0) return false;
  if (Math.abs(point.x - toolbarSubmenuApex.x) > Math.abs(edgeX - toolbarSubmenuApex.x) + 4) return false;
  const span = edgeX - toolbarSubmenuApex.x;
  if (Math.abs(span) < 1) return false;
  const t = (point.x - toolbarSubmenuApex.x) / span;
  const top = rect.top - 12, bottom = rect.bottom + 12;
  return point.y >= toolbarSubmenuApex.y + (top - toolbarSubmenuApex.y) * t - 5 &&
    point.y <= toolbarSubmenuApex.y + (bottom - toolbarSubmenuApex.y) * t + 5;
}

// Popovers live in the top layer. Measure the visible viewport and shift
// only when the requested position collides with an edge.
function toolbarViewportBounds() {
  const viewport = window.visualViewport;
  if (viewport) return {
    left: viewport.offsetLeft, top: viewport.offsetTop,
    right: viewport.offsetLeft + viewport.width,
    bottom: viewport.offsetTop + viewport.height,
    width: viewport.width, height: viewport.height
  };
  return {left: 0, top: 0, right: innerWidth, bottom: innerHeight,
    width: innerWidth, height: innerHeight};
}
function toolbarClamp(value, lower, upper) {
  return Math.min(Math.max(value, lower), Math.max(lower, upper));
}
function toolbarPlacement(anchor, panelSize, viewport, gap = TOOLBAR_GAP, margin = 10) {
  const below = Math.max(0, viewport.bottom - margin - anchor.bottom - gap);
  const above = Math.max(0, anchor.top - gap - viewport.top - margin);
  const flipped = below < panelSize.height && above > below;
  const available = flipped ? above : below;
  const width = Math.min(panelSize.width, Math.max(0, viewport.width - margin * 2));
  const height = Math.min(panelSize.height, Math.max(0, available));
  const left = toolbarClamp(anchor.left, viewport.left + margin, viewport.right - margin - width);
  const preferredTop = flipped ? anchor.top - gap - height : anchor.bottom + gap;
  const top = toolbarClamp(preferredTop, viewport.top + margin, viewport.bottom - margin - height);
  return {left, top, flipped, maxHeight: available};
}
function toolbarSubmenuPlacement(parentRect, triggerRect, panelSize, viewport, wide = false, gap = TOOLBAR_GAP, margin = 10) {
  const availableLeft = Math.max(0, parentRect.left - gap - viewport.left - margin);
  const maxViewportWidth = Math.max(0, viewport.width - margin * 2);
  const maxWidth = wide
    ? Math.min(Math.max(availableLeft, Math.min(420, maxViewportWidth)), maxViewportWidth)
    : Math.min(420, Math.max(240, availableLeft), maxViewportWidth);
  const width = Math.min(panelSize.width, maxWidth);
  const maxHeight = Math.max(0, viewport.height - margin * 2);
  const height = Math.min(panelSize.height, maxHeight);
  const preferredLeft = parentRect.left - gap - width;
  const left = toolbarClamp(preferredLeft, viewport.left + margin, viewport.right - margin - width);
  const preferredTop = triggerRect ? triggerRect.top - 12 : parentRect.top;
  const top = toolbarClamp(preferredTop, viewport.top + margin, viewport.bottom - margin - height);
  return {left, top, maxWidth, maxHeight};
}
function positionToolbarPopup(panel, anchor) {
  if (!panel.isConnected || !anchor.isConnected) return;
  const viewport = toolbarViewportBounds();
  const margin = 10;
  // Measure the natural content with no height constraint before choosing
  // the side, available height, and final coordinates. The popup stays
  // invisible during this layout pass.
  panel.style.maxWidth = Math.max(0, Math.min(420, viewport.width - margin * 2)) + 'px';
  panel.style.maxHeight = 'none';
  panel.style.left = '0px';
  panel.style.top = '0px';
  panel.style.right = 'auto';
  panel.style.bottom = 'auto';
  const size = panel.getBoundingClientRect();
  const anchorRect = anchor.getBoundingClientRect();
  const placement = toolbarPlacement(anchorRect, {
    width: size.width,
    height: Math.max(size.height, panel.scrollHeight)
  }, viewport, TOOLBAR_GAP, margin);
  panel.style.maxHeight = Math.max(0, Math.min(placement.maxHeight, viewport.height - margin * 2)) + 'px';
  // Keep the measured width in the placement calculation. Overflow reduces
  // the panel height but must not move the anchor-aligned horizontal edge.
  panel.style.left = placement.left + 'px';
  panel.style.top = placement.top + 'px';
  toolbarPanelRect = null;
  toolbarPanelRectOwner = null;
}
function positionToolbarSubmenu(panel, trigger, parent) {
  if (!panel.isConnected || !parent.isConnected) return;
  const viewport = toolbarViewportBounds();
  const margin = 10;
  const wide = panel.classList.contains('settings-wide-submenu');
  const parentRect = parent.getBoundingClientRect();
  const triggerRect = trigger?.isConnected ? trigger.getBoundingClientRect() : null;
  const availableLeft = Math.max(0, parentRect.left - TOOLBAR_GAP - viewport.left - margin);
  const maxViewportWidth = Math.max(0, viewport.width - margin * 2);
  const measureMaxWidth = wide
    ? Math.max(0, availableLeft > 220 ? availableLeft : maxViewportWidth)
    : Math.min(420, availableLeft > 220 ? availableLeft : maxViewportWidth);
  panel.style.maxWidth = Math.max(0, measureMaxWidth) + 'px';
  panel.style.maxHeight = 'none';
  panel.style.left = 'auto';
  panel.style.right = Math.max(margin, innerWidth - (parentRect.left - TOOLBAR_GAP)) + 'px';
  panel.style.top = '0px';
  panel.style.bottom = 'auto';
  const size = panel.getBoundingClientRect();
  const placement = toolbarSubmenuPlacement(parentRect, triggerRect, {
    width: size.width,
    height: Math.max(size.height, panel.scrollHeight)
  }, viewport, wide, TOOLBAR_GAP, margin);
  panel.style.maxWidth = Math.max(0, measureMaxWidth) + 'px';
  panel.style.maxHeight = Math.max(0, placement.maxHeight) + 'px';
  if (availableLeft > 220) {
    panel.style.left = 'auto';
    panel.style.right = Math.max(margin, innerWidth - (parentRect.left - TOOLBAR_GAP)) + 'px';
  } else {
    panel.style.right = 'auto';
    panel.style.left = placement.left + 'px';
  }
  panel.style.top = placement.top + 'px';
  toolbarSubmenuRect = null;
  toolbarSubmenuRectOwner = null;
}
function queueToolbarPosition() {
  if (!toolbarPopup || toolbarPositioning) return;
  const {panel, anchor} = toolbarPopup;
  toolbarPositioning = true;
  panel.setAttribute('data-positioning', '');
  try {
    // Mutation and resize observers run before paint. Reposition in the same
    // callback rather than waiting for another animation frame.
    positionToolbarPopup(panel, anchor);
  } finally {
    panel.removeAttribute('data-positioning');
    toolbarPositioning = false;
  }
  if (toolbarSubmenu) queueToolbarSubmenuPosition();
}
function queueToolbarSubmenuPosition() {
  if (!toolbarSubmenu || !toolbarPopup || toolbarSubmenuPositioning) return;
  const {panel, trigger, parent} = toolbarSubmenu;
  toolbarSubmenuPositioning = true;
  panel.setAttribute('data-positioning', '');
  try {
    positionToolbarSubmenu(panel, trigger, parent);
  } finally {
    panel.removeAttribute('data-positioning');
    toolbarSubmenuPositioning = false;
  }
}

function onToolbarWheel(event) {
  if (!toolbarPopup || hasBlockingModalDialog()) return;
  const onSubmenu = toolbarSubmenu?.panel.contains(event.target);
  if (onSubmenu) {
    const scroller = toolbarSubmenu.panel.querySelector('.dialog-shell-content');
    if (scroller && scroller.scrollHeight > scroller.clientHeight + 1) return;
  }
  const onPopup = toolbarPopup.panel.contains(event.target) || onSubmenu;
  if (onPopup && event.cancelable) event.preventDefault();
  closeToolbarPopup();
  if (onPopup) {
    const factor = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? innerHeight : 1;
    window.scrollBy({left: event.deltaX * factor, top: event.deltaY * factor, behavior: 'instant'});
  }
}

function closeToolbarSubmenu(panel = toolbarSubmenu?.panel) {
  if (!panel) return;
  if (typeof cancelShortcutCapture === 'function') cancelShortcutCapture();
  if (toolbarSubmenu?.panel === panel) {
    toolbarSubmenuResizeObserver?.disconnect();
    toolbarSubmenuMutationObserver?.disconnect();
    toolbarSubmenuResizeObserver = null;
    toolbarSubmenuMutationObserver = null;
    if (toolbarSubmenu.trigger?.isConnected) {
      toolbarSubmenu.trigger.setAttribute('aria-expanded', 'false');
      toolbarSubmenu.trigger.removeAttribute('aria-controls');
      delete toolbarSubmenu.trigger.dataset.submenuOpen;
    }
    toolbarSubmenu = null;
    toolbarSubmenuRect = null;
    toolbarSubmenuRectOwner = null;
  }
  toolbarSubmenuApex = null;
  clearToolbarSubmenuTriangleTimer();
  if (panel.matches(':popover-open')) panel.hidePopover();
  panel.remove();
}

function closeToolbarPopup(panel = toolbarPopup?.panel) {
  if (!panel) return;
  if (toolbarSubmenu?.panel === panel) {
    closeToolbarSubmenu(panel);
    return;
  }
  closeToolbarSubmenu();
  if (toolbarPopup?.panel === panel) {
    toolbarResizeObserver?.disconnect();
    toolbarMutationObserver?.disconnect();
    toolbarResizeObserver = null;
    toolbarMutationObserver = null;
    document.removeEventListener('wheel', onToolbarWheel, {capture: true});
    toolbarPopup.anchor.setAttribute('aria-expanded', 'false');
    toolbarPopup.anchor.removeAttribute('aria-controls');
    toolbarPopup = null;
    toolbarPanelRect = null;
    toolbarPanelRectOwner = null;
  }
  toolbarApex = null;
  toolbarLastPoint = null;
  clearToolbarTriangleTimer();
  if (panel.matches(':popover-open')) panel.hidePopover();
  panel.remove();
}

function leaveToolbarSurface(source, toAnchor, event) {
  if (event.pointerType && event.pointerType !== 'mouse') return;
  if (isToolbarInteractionPinned()) return;
  if (!toolbarPopup || (toAnchor ? toolbarPopup.panel : toolbarGroup) !== source) return;
  const destination = toAnchor ? toolbarGroup : toolbarPopup.panel;
  const point = {x: event.clientX, y: event.clientY};
  if (toAnchor && toolbarSubmenu) {
    if (toolbarPointerLeavesHorizontallyToward(toolbarPopup.panel, toolbarSubmenu.panel, event) ||
        inToolbarHorizontalBridge(point)) {
      toolbarSubmenuApex = {...point, createdAt: toolbarNow()};
      return;
    }
  }
  if (!toAnchor && inToolbarTriangle(point)) return;
  if (toolbarPointerLeavesToward(source, destination, event)) {
    if (toAnchor || !toolbarApex || toolbarApex.toAnchor) toolbarApex = {...point, toAnchor, createdAt: toolbarNow()};
    scheduleToolbarTriangleExpiry(() => { if (toolbarPopup && !isToolbarInteractionPinned() && !toolbarPopup.panel.disableClose) closeToolbarPopup(); });
  } else if (!toolbarPopup.panel.disableClose) {
    closeToolbarPopup();
  }
}

function openToolbarSubmenu(panel, trigger, focusFirst = false) {
  if (!toolbarPopup) return;
  if (toolbarSubmenu?.panel === panel) return;
  closeToolbarSubmenu();
  const parent = toolbarPopup.panel;
  panel.setAttribute('data-positioning', '');
  document.body.append(panel);
  panel.id = 'toolbar-submenu-' + (++toolbarPanelSequence);
  panel.showPopover();
  toolbarSubmenu = {panel, trigger, parent};
  if (trigger) {
    trigger.setAttribute('aria-expanded', 'true');
    trigger.setAttribute('aria-controls', panel.id);
    trigger.dataset.submenuOpen = '1';
  }
  positionToolbarSubmenu(panel, trigger, parent);
  panel.removeAttribute('data-positioning');
  toolbarSubmenuResizeObserver = new ResizeObserver(queueToolbarSubmenuPosition);
  toolbarSubmenuResizeObserver.observe(panel);
  toolbarSubmenuMutationObserver = new MutationObserver(queueToolbarSubmenuPosition);
  toolbarSubmenuMutationObserver.observe(panel, {subtree: true, childList: true, characterData: true});
  panel.addEventListener('pointerenter', () => {
    toolbarApex = null;
    toolbarSubmenuApex = null;
    clearToolbarTriangleTimer();
    clearToolbarSubmenuTriangleTimer();
  });
  panel.addEventListener('pointerleave', event => {
    if (event.pointerType && event.pointerType !== 'mouse') return;
    if (!toolbarPopup || toolbarSubmenu?.panel !== panel || isToolbarInteractionPinned()) return;
    const point = {x: event.clientX, y: event.clientY};
    if (toolbarPointerLeavesHorizontallyToward(panel, toolbarPopup.panel, event) ||
        inToolbarHorizontalBridge(point)) {
      return;
    }
    if (toolbarGroup?.contains(event.relatedTarget) || toolbarPopup.panel.contains(event.relatedTarget)) return;
    closeToolbarPopup();
  });
  if (focusFirst) {
    const control = panel.querySelector('m3e-button, button, input, select, [tabindex="0"]');
    control?.focus({preventScroll: true});
  }
}

function openToolbarPopup(panel, anchor, focusFirst = false) {
  if (toolbarPopup?.panel === panel) return;
  closeToolbarPopup();
  // A popover must be in the top layer to measure its real intrinsic size.
  // Hide it only during measurement, never by suppressing scrollbars.
  panel.setAttribute('data-positioning', '');
  document.body.append(panel);
  panel.id = 'toolbar-popup-' + (++toolbarPanelSequence);
  panel.showPopover();
  toolbarPopup = {panel, anchor};
  anchor.setAttribute('aria-expanded', 'true');
  anchor.setAttribute('aria-controls', panel.id);
  positionToolbarPopup(panel, anchor);
  panel.removeAttribute('data-positioning');
  // Wheel gestures over a popup should scroll the underlying gallery, not a
  // transient menu. Register only while open so idle scrolling stays passive.
  document.addEventListener('wheel', onToolbarWheel, {capture: true, passive: false});
  toolbarResizeObserver = new ResizeObserver(queueToolbarPosition);
  toolbarResizeObserver.observe(panel);
  toolbarMutationObserver = new MutationObserver(queueToolbarPosition);
  toolbarMutationObserver.observe(panel, {subtree: true, childList: true, characterData: true});
  panel.addEventListener('pointerenter', () => { toolbarApex = null; clearToolbarTriangleTimer(); });
  panel.addEventListener('pointerleave', event => leaveToolbarSurface(panel, true, event));
  if (focusFirst) {
    const control = panel.querySelector('m3e-button, button, input, select, [tabindex="0"]');
    control?.focus({preventScroll: true});
  }
}

function openToolbarFromAnchor(anchor, focusFirst = false) {
  const opener = toolbarOpeners.get(anchor);
  if (!opener || !anchor.isConnected) return;
  if (toolbarUsesModal()) {
    closeToolbarPopup();
    // No anchor restores the original M3E modal, with backdrop dismissal
    // and its own scroll area (not the transient popover's scroll handler).
    const dialog = opener(null, false);
    if (!dialog || dialog.tagName !== 'M3E-DIALOG' || !dialog.open) return;
    dialog.id ||= 'toolbar-modal-' + (++toolbarPanelSequence);
    anchor.setAttribute('aria-expanded', 'true');
    anchor.setAttribute('aria-controls', dialog.id);
    // A modal can close via its button, backdrop, Escape or an action.
    // Clear the pressed appearance as soon as closing begins.
    const reset = () => {
      if (anchor.getAttribute('aria-controls') !== dialog.id) return;
      anchor.setAttribute('aria-expanded', 'false');
      anchor.removeAttribute('aria-controls');
    };
    dialog.addEventListener('closing', reset, {once: true});
    dialog.addEventListener('closed', reset, {once: true});
    return;
  }
  if (toolbarPopup?.anchor === anchor) return;
  opener(anchor, focusFirst);
}

function updateToolbarAnchorApex(point) {
  if (!toolbarPopup || !point) return;
  const panelRect = getToolbarDestinationRect(toolbarPopup.panel);
  const below = panelRect.top >= point.y;
  const prev = toolbarLastPoint;
  const dx = prev ? point.x - prev.x : 0;
  const dy = prev ? point.y - prev.y : 0;
  const movingToward = below ? dy > 0 : dy < 0;
  const movingAway = below ? dy < -1 : dy > 1;
  const pureHorizontal = Math.abs(dx) > 4 && Math.abs(dy) <= 0.5;
  if (!toolbarApex || toolbarApex.toAnchor || movingAway || pureHorizontal || !movingToward) {
    toolbarApex = {x: point.x, y: point.y, toAnchor: false, createdAt: toolbarNow()};
  }
}

function hoverToolbarAnchor(anchor, event) {
  if (toolbarUsesModal() || (event.pointerType && event.pointerType !== 'mouse')) return;
  const hasCoords = Number.isFinite(event.clientX) && Number.isFinite(event.clientY);
  const point = hasCoords ? {x: event.clientX, y: event.clientY} : null;
  if (toolbarPopup && toolbarPopup.anchor === anchor) {
    clearToolbarTriangleTimer();
    if (point) {
      updateToolbarAnchorApex(point);
      toolbarLastPoint = point;
    }
    return;
  }
  if (toolbarPopup && toolbarPopup.anchor !== anchor && point && toolbarApex && !toolbarApex.toAnchor) {
    if (inToolbarTriangle(point)) {
      const panelRect = getToolbarDestinationRect(toolbarPopup.panel);
      const below = panelRect.top >= toolbarApex.y;
      const movingAway = toolbarLastPoint && (below ? point.y < toolbarLastPoint.y - 2 : point.y > toolbarLastPoint.y + 2);
      toolbarLastPoint = point;
      if (!movingAway) {
        scheduleToolbarTriangleExpiry(() => {
          if (anchor.isConnected && toolbarPopup && toolbarPopup.anchor !== anchor) {
            toolbarSuppressedAnchor = null;
            openToolbarFromAnchor(anchor);
          }
        });
        return;
      }
    }
  }
  if (toolbarSuppressedAnchor === anchor) {
    if (point) toolbarLastPoint = point;
    return;
  }
  clearToolbarTriangleTimer();
  toolbarSuppressedAnchor = null;
  openToolbarFromAnchor(anchor);
  if (point && toolbarPopup?.anchor === anchor) {
    toolbarApex = {x: point.x, y: point.y, toAnchor: false, createdAt: toolbarNow()};
    toolbarLastPoint = point;
  }
}
function toolbarAnchorAt(event) {
  if (!toolbarGroup?.contains(event.target)) return null;
  const segment = event.target.closest?.('[data-toolbar-segment]');
  if (segment) return segment.querySelector('[data-toolbar-menu]');
  // The capsule's outer padding is still a hit target. Assign it to the
  // closest segment instead of leaving dead space around the end caps.
  if (!toolbarSegmentRects) {
    toolbarSegmentRects = toolbarSegments.map(({slot, menu}) => ({
      rect: slot.getBoundingClientRect(),
      menu
    }));
  }
  let nearest = null, distance = Infinity;
  for (const {rect, menu} of toolbarSegmentRects) {
    const dx = Math.max(rect.left - event.clientX, 0, event.clientX - rect.right);
    if (dx < distance) {
      distance = dx;
      nearest = menu;
    }
  }
  return nearest;
}
function bindToolbarGroup(group) {
  if (!group) return;
  toolbarGroup = group;
  toolbarSuppressedAnchor = null;
  toolbarSegments = [...group.querySelectorAll('[data-toolbar-segment]')].map(slot => ({
    slot,
    menu: slot.querySelector('[data-toolbar-menu]')
  }));
  invalidateToolbarRects();
  toolbarGroupResizeObserver?.disconnect();
  if (typeof ResizeObserver !== 'undefined') {
    toolbarGroupResizeObserver = new ResizeObserver(invalidateToolbarRects);
    toolbarGroupResizeObserver.observe(group);
  }
  installToolbarPopupListeners();
  // One event owner for five contiguous hit regions. No individual hover
  // timers, overlapping targets or empty gaps between buttons.
  const onPointer = event => {
    if (event.pointerType !== 'mouse') return;
    const anchor = toolbarAnchorAt(event);
    if (anchor) hoverToolbarAnchor(anchor, event);
  };
  group.addEventListener('pointerover', onPointer);
  group.addEventListener('pointermove', onPointer, {passive: true});
  group.addEventListener('pointerleave', event => {
    toolbarSuppressedAnchor = null;
    leaveToolbarSurface(group, false, event);
  });
}

function installToolbarPopupListeners() {
  if (toolbarBindingsInstalled) return;
  toolbarBindingsInstalled = true;
  document.addEventListener('pointermove', event => {
    if (event.pointerType !== 'mouse' || !toolbarPopup) return;
    if (isToolbarInteractionPinned()) return;
    if (!toolbarPopup.anchor.isConnected) {
      closeToolbarPopup();
      return;
    }
    const target = event.target;
    const point = {x: event.clientX, y: event.clientY};
    if (toolbarSubmenu?.panel.contains(target)) {
      toolbarApex = null;
      toolbarSubmenuApex = null;
      clearToolbarTriangleTimer();
      clearToolbarSubmenuTriangleTimer();
      return;
    }
    if (toolbarPopup.panel.contains(target)) {
      toolbarApex = null;
      clearToolbarTriangleTimer();
      return;
    }
    if (toolbarGroup?.contains(target)) return;
    if (inToolbarHorizontalBridge(point)) return;
    if (inToolbarSubmenuTriangle(point)) return;
    if (inToolbarTriangle({x: event.clientX, y: event.clientY})) return;
    if (toolbarPopup.panel.disableClose) return;
    closeToolbarPopup();
  }, {passive: true});
  document.addEventListener('pointerdown', event => {
    if (!toolbarPopup || hasBlockingModalDialog()) return;
    if (toolbarPopup.panel.contains(event.target) ||
        toolbarSubmenu?.panel.contains(event.target) ||
        toolbarPopup.anchor.contains(event.target) ||
        toolbarPopup.panel.disableClose) return;
    closeToolbarPopup();
  }, true);
  document.addEventListener('keydown', event => {
    if (event.key === 'Escape' && toolbarPopup && !hasBlockingModalDialog() && !toolbarPopup.panel.disableClose) {
      event.preventDefault();
      if (toolbarSubmenu) {
        const trigger = toolbarSubmenu.trigger;
        closeToolbarSubmenu();
        trigger?.focus({preventScroll: true});
        return;
      }
      const anchor = toolbarPopup.anchor;
      closeToolbarPopup();
      anchor.focus({preventScroll: true});
    }
  }, true);
  window.addEventListener('resize', () => {
    invalidateToolbarRects();
    if (toolbarUsesModal()) closeToolbarPopup();
    else queueToolbarPosition();
  }, {passive: true});
  window.visualViewport?.addEventListener('resize', () => {
    invalidateToolbarRects();
    queueToolbarPosition();
  }, {passive: true});
  window.visualViewport?.addEventListener('scroll', () => {
    invalidateToolbarRects();
    queueToolbarPosition();
  }, {passive: true});
  // Scrollbar dragging, keyboard scrolling and touch scrolling also dismiss.
  window.addEventListener('scroll', () => {
    invalidateToolbarRects();
    if (hasBlockingModalDialog()) return;
    if (toolbarPopup) closeToolbarPopup();
  }, {passive: true});
}

function bindToolbarMenu(anchor, opener) {
  if (!anchor) return;
  installToolbarPopupListeners();
  toolbarOpeners.set(anchor, opener);
  anchor.dataset.toolbarMenu = '1';
  anchor.setAttribute('aria-haspopup', 'dialog');
  anchor.setAttribute('aria-expanded', 'false');
  anchor.removeAttribute('data-tooltip');
  // Preserve M3E's *actual pressed shape* while the dialog is open.
  // On pointer down M3E morphs the small button from a capsule to an 8px
  // rounded rectangle; it never scales the button. Match the component's
  // own shape custom properties, leaving size and hit regions untouched.
  const root = anchor.shadowRoot;
  if (root && !root.querySelector('[data-toolbar-pressed-style]')) {
    const iconButton = anchor.localName === 'm3e-icon-button';
    const shape = iconButton
      ? 'var(--m3e-icon-button-small-shape-pressed-morph, var(--m3e-icon-button-shape-pressed-morph, 8px))'
      : 'var(--m3e-button-small-shape-pressed-morph, var(--m3e-button-shape-pressed-morph, 8px))';
    const style = document.createElement('style');
    style.dataset.toolbarPressedStyle = 'true';
    style.textContent = `
      :host([aria-expanded="true"]) .base {
        border-radius: ${shape} !important;
      }
      /* Keep the pressed corner morph, but remove the short flash on tap.
         Hover and keyboard focus indicators remain managed by M3E. */
      m3e-ripple {
        display: none !important;
      }
      m3e-state-layer {
        --m3e-state-layer-pressed-opacity: 0% !important;
      }
    `;
    root.append(style);
  }
  anchor.addEventListener('keydown', event => {
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      openToolbarFromAnchor(anchor, true);
    }
  });
  anchor.onclick = () => {
    if (toolbarUsesModal()) {
      openToolbarFromAnchor(anchor);
      return;
    }
    if (toolbarPopup?.anchor === anchor) {
      closeToolbarPopup();
      // The pointer is still over this segment; don't reopen until it leaves.
      toolbarSuppressedAnchor = anchor;
    } else {
      toolbarSuppressedAnchor = null;
      openToolbarFromAnchor(anchor, true);
    }
  };
}
