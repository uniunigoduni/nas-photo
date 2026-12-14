/* Lightweight zero-dependency Material 3 Expressive Web Components for NAS-PHOTO. */
(() => {
  const ICONS = {
    add: 'M450-450H200v-60h250v-250h60v250h250v60H510v250h-60v-250Z',
    arrow_back: 'm274-450 248 248-42 42-320-320 320-320 42 42-248 248h526v60H274Z',
    arrow_forward: 'M686-450H160v-60h526L438-758l42-42 320 320-320 320-42-42 248-248Z',
    close: 'm249-207-42-42 231-231-231-231 42-42 231 231 231-231 42 42-231 231 231 231-42 42-231-231-231 231Z',
    delete: 'M261-120q-24.75 0-42.37-17.63Q201-155.25 201-180v-570h-41v-60h188v-30h264v30h188v60h-41v570q0 24-18 42t-42 18H261Zm438-630H261v570h438v-570ZM367-266h60v-399h-60v399Zm166 0h60v-399h-60v399ZM261-750v570-570Z',
    filter_alt: 'M440-160q-17 0-28.5-11.5T400-200v-240L161-745q-14-17-4-36t31-19h584q21 0 31 19t-4 36L560-440v240q0 17-11.5 28.5T520-160h-80Zm40-276 240-304H240l240 304Zm0 0Z',
    folder: 'M140-160q-24 0-42-18.5T80-220v-520q0-23 18-41.5t42-18.5h281l60 60h339q23 0 41.5 18.5T880-680v460q0 23-18.5 41.5T820-160H140Zm0-60h680v-460H456l-60-60H140v520Zm0 0v-520 520Z',
    grid_view: 'M120-510v-330h330v330H120Zm0 390v-330h330v330H120Zm390-390v-330h330v330H510Zm0 390v-330h330v330H510ZM180-570h210v-210H180v210Zm390 0h210v-210H570v210Zm0 390h210v-210H570v210Zm-390 0h210v-210H180v210Zm390-390Zm0 180Zm-180 0Zm0-180Z',
    keyboard_arrow_up: 'M480-554 283-357l-43-43 240-240 240 240-43 43-197-197Z',
    play_arrow: 'M320-203v-560l440 280-440 280Zm60-280Zm0 171 269-171-269-171v342Z',
    repeat: 'M280-80 120-240l160-160 42 44-86 86h464v-160h60v220H236l86 86-42 44Zm-80-450v-220h524l-86-86 42-44 160 160-160 160-42-44 86-86H260v160h-60Z',
    settings: 'm388-80-20-126q-19-7-40-19t-37-25l-118 54-93-164 108-79q-2-9-2.5-20.5T185-480q0-9 .5-20.5T188-521L80-600l93-164 118 54q16-13 37-25t40-18l20-127h184l20 126q19 7 40.5 18.5T669-710l118-54 93 164-108 77q2 10 2.5 21.5t.5 21.5q0 10-.5 21t-2.5 21l108 78-93 164-118-54q-16 13-36.5 25.5T592-206L572-80H388Zm48-60h88l14-112q33-8 62.5-25t53.5-41l106 46 40-72-94-69q4-17 6.5-33.5T715-480q0-17-2-33.5t-7-33.5l94-69-40-72-106 46q-23-26-52-43.5T538-708l-14-112h-88l-14 112q-34 7-63.5 24T306-642l-106-46-40 72 94 69q-4 17-6.5 33.5T245-480q0 17 2.5 33.5T254-413l-94 69 40 72 106-46q24 24 53.5 41t62.5 25l14 112Zm44-210q54 0 92-38t38-92q0-54-38-92t-92-38q-54 0-92 38t-38 92q0 54 38 92t92 38Zm0-130Z',
    sort: 'M120-240v-60h240v60H120Zm0-210v-60h480v60H120Zm0-210v-60h720v60H120Z',
    sync: 'M167-160v-60h130l-15-12q-64-51-93-111t-29-134q0-106 62.5-190.5T387-784v62q-75 29-121 96.5T220-477q0 63 23.5 109.5T307-287l30 21v-124h60v230H167Zm407-15v-63q76-29 121-96.5T740-483q0-48-23.5-97.5T655-668l-29-26v124h-60v-230h230v60H665l15 14q60 56 90 120t30 123q0 106-62 191T574-175Z',
    volume_off: 'M813-56 681-188q-28 20-60.5 34.5T553-131v-62q23-7 44.5-15.5T638-231L473-397v237L273-360H113v-240h156L49-820l43-43 764 763-43 44Zm-36-232-43-43q20-34 29.5-71.92Q773-440.85 773-481q0-103.32-60-184.66T553-769v-62q124 28 202 125.5T833-481q0 51-14 100t-42 93ZM643-422l-90-90v-130q47 22 73.5 66t26.5 96q0 15-2.5 29.5T643-422ZM473-592 369-696l104-104v208Zm-60 286v-150l-84-84H173v120h126l114 114Zm-42-192Z',
  };

  class M3eTheme extends HTMLElement {
    connectedCallback() {
      this.style.display = 'contents';
    }
  }

  class M3eIcon extends HTMLElement {
    static get observedAttributes() { return ['name']; }
    constructor() {
      super();
      this.attachShadow({mode: 'open'}).innerHTML = `
        <style>
          :host { display: inline-flex; align-items: center; justify-content: center; width: var(--m3e-icon-size, 20px); height: var(--m3e-icon-size, 20px); flex: 0 0 auto; line-height: 1; }
          svg { width: 100%; height: 100%; fill: currentColor; display: block; }
        </style>
        <svg viewBox="0 -960 960 960" aria-hidden="true"><path></path></svg>`;
    }
    connectedCallback() { this._sync(); }
    attributeChangedCallback() { this._sync(); }
    _sync() {
      const d = ICONS[this.getAttribute('name') || ''] || '';
      const path = this.shadowRoot.querySelector('path');
      if (path) path.setAttribute('d', d);
    }
  }

  const BUTTON_SHARED_CSS = `
    :host {
      display: inline-flex;
      vertical-align: middle;
      box-sizing: border-box;
      -webkit-tap-highlight-color: transparent;
      user-select: none;
    }
    :host([disabled]) {
      pointer-events: none;
      opacity: 0.38;
    }
    .base {
      position: relative;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 8px;
      width: 100%;
      height: 40px;
      margin: 0;
      border: 0;
      border-radius: 20px;
      font: 500 0.875rem/1.25 var(--nas-type-body-large-font, Inter, "Segoe UI", system-ui, sans-serif);
      letter-spacing: 0.01em;
      cursor: pointer;
      outline: none;
      box-sizing: border-box;
      overflow: hidden;
      transition: border-radius var(--md-sys-motion-spring-fast-spatial, 175ms cubic-bezier(0.42, 1.67, 0.21, 0.90)),
        background-color var(--md-sys-motion-spring-fast-effects, 75ms ease-out),
        color var(--md-sys-motion-spring-fast-effects, 75ms ease-out);
      background: var(--m3e-tonal-button-container-color, var(--md-sys-color-secondary-container, #3e4759));
      color: var(--m3e-tonal-button-label-text-color, var(--md-sys-color-on-secondary-container, #dae2f9));
    }
    .base::before {
      content: "";
      position: absolute;
      inset: 0;
      background: currentColor;
      opacity: 0;
      pointer-events: none;
      transition: opacity var(--md-sys-motion-spring-fast-effects, 75ms ease-out);
    }
    .base:hover::before { opacity: 0.08; }
    .base:focus-visible { outline: 2px solid var(--md-sys-color-primary, #aac7ff); outline-offset: 2px; }
    .base:focus-visible::before { opacity: 0.10; }
    .base:active::before { opacity: var(--m3e-state-layer-pressed-opacity, 0.12); }
    .base:active {
      border-radius: var(--m3e-button-small-shape-pressed-morph, var(--m3e-button-shape-pressed-morph, 8px));
    }
    :host([variant="filled"]) .base {
      background: var(--m3e-filled-button-container-color, var(--md-sys-color-primary, #aac7ff));
      color: var(--m3e-filled-button-label-text-color, var(--md-sys-color-on-primary, #002f64));
    }
    :host([variant="filled"]) .base:hover {
      color: var(--m3e-filled-button-hover-label-text-color, var(--m3e-filled-button-label-text-color, var(--md-sys-color-on-primary, #002f64)));
    }
    :host([variant="filled"]) .base:hover::before {
      background: var(--m3e-filled-button-hover-state-layer-color, currentColor);
    }
    :host([variant="filled"]) .base:focus-visible {
      color: var(--m3e-filled-button-focus-label-text-color, var(--m3e-filled-button-label-text-color, var(--md-sys-color-on-primary, #002f64)));
    }
    :host([variant="filled"]) .base:active {
      color: var(--m3e-filled-button-pressed-label-text-color, var(--m3e-filled-button-label-text-color, var(--md-sys-color-on-primary, #002f64)));
    }
    :host([variant="text"]) .base {
      background: transparent;
      color: var(--md-sys-color-primary, #aac7ff);
    }
    :host([variant="outlined"]) .base {
      background: transparent;
      color: var(--md-sys-color-primary, #aac7ff);
      border: 1px solid var(--md-sys-color-outline, #8e9099);
    }
    :host([toggle][selected]) .base {
      background: var(--m3e-button-selected-container-color, var(--md-sys-color-primary, #aac7ff));
      color: var(--m3e-button-selected-label-text-color, var(--md-sys-color-on-primary, #002f64));
      border-radius: 12px;
    }
    :host([toggle][selected]) .base:hover {
      color: var(--m3e-button-hover-selected-label-text-color, var(--m3e-button-selected-label-text-color, var(--md-sys-color-on-primary, #002f64)));
    }
    :host([toggle][selected]) .base:focus-visible {
      color: var(--m3e-button-focus-selected-label-text-color, var(--m3e-button-selected-label-text-color, var(--md-sys-color-on-primary, #002f64)));
    }
    .label {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      min-width: 0;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    ::slotted([slot="icon"]) {
      --m3e-icon-size: 18px;
    }
  `;

  function wireButtonHost(el, isIconOnly) {
    const shadow = el.attachShadow({mode: 'open', delegatesFocus: true});
    shadow.innerHTML = `
      <style>${BUTTON_SHARED_CSS}${isIconOnly ? `
        :host { width: 40px; height: 40px; }
        .base {
          padding: 0;
          width: 40px;
          height: 40px;
          background: var(--m3e-icon-button-container-color, var(--md-sys-color-secondary-container, #3e4759));
          color: var(--md-sys-color-on-secondary-container, #dae2f9);
        }
        :host([variant="standard"]) .base,
        :host(:not([variant])) .base {
          background: var(--m3e-icon-button-container-color, transparent);
          color: var(--md-sys-color-on-surface-variant, #c4c6d0);
        }
        :host([variant="tonal"]) .base {
          background: var(--m3e-icon-button-container-color, var(--md-sys-color-secondary-container, #3e4759));
          color: var(--md-sys-color-on-secondary-container, #dae2f9);
        }
        :host([variant="filled"]) .base {
          background: var(--m3e-icon-button-container-color, var(--md-sys-color-primary, #aac7ff));
          color: var(--md-sys-color-on-primary, #002f64);
        }
        .base:active {
          border-radius: var(--m3e-icon-button-small-shape-pressed-morph, var(--m3e-icon-button-shape-pressed-morph, 8px));
        }
        ::slotted(m3e-icon) { --m3e-icon-size: 20px; }
      ` : `
        .base { padding: 0 20px; }
        :host([size="small"]) .base { padding: 0 16px; }
        :host([variant="text"]) .base { padding: 0 12px; }
      `}</style>
      <button class="base" part="base" type="button">${isIconOnly ? '<slot></slot>' : '<slot name="icon"></slot><span class="label"><slot></slot></span>'}</button>`;
    const btn = shadow.querySelector('.base');
    btn.addEventListener('click', event => {
      if (el.disabled) {
        event.preventDefault();
        event.stopImmediatePropagation();
        return;
      }
      if (el.hasAttribute('toggle')) {
        const before = new Event('beforeinput', {bubbles: true, cancelable: true});
        const allow = el.dispatchEvent(before);
        if (allow) el.selected = !el.selected;
      }
      if ((el.getAttribute('type') || '').toLowerCase() === 'submit') {
        const form = el.closest('form');
        if (form) form.requestSubmit();
      }
    });
    return btn;
  }

  class M3eBaseButton extends HTMLElement {
    static get observedAttributes() { return ['disabled', 'selected', 'aria-label', 'aria-expanded', 'aria-pressed']; }
    constructor(isIconOnly) {
      super();
      this._btn = wireButtonHost(this, isIconOnly);
    }
    connectedCallback() { this._sync(); }
    attributeChangedCallback() { this._sync(); }
    _sync() {
      if (!this._btn) return;
      this._btn.disabled = this.disabled;
      const label = this.getAttribute('aria-label');
      if (label !== null) this._btn.setAttribute('aria-label', label);
      else this._btn.removeAttribute('aria-label');
      if (this.hasAttribute('toggle')) {
        this._btn.setAttribute('aria-pressed', String(this.selected));
      } else {
        this._btn.removeAttribute('aria-pressed');
      }
    }
    get disabled() { return this.hasAttribute('disabled'); }
    set disabled(v) { this.toggleAttribute('disabled', Boolean(v)); }
    get selected() { return this.hasAttribute('selected'); }
    set selected(v) { this.toggleAttribute('selected', Boolean(v)); }
    get variant() { return this.getAttribute('variant') || ''; }
    set variant(v) { if (v) this.setAttribute('variant', v); else this.removeAttribute('variant'); }
    get type() { return this.getAttribute('type') || 'button'; }
    set type(v) { this.setAttribute('type', v); }
    click() { if (!this.disabled) this._btn.click(); }
    focus(opts) { this._btn.focus(opts); }
  }

  class M3eButton extends M3eBaseButton {
    constructor() { super(false); }
  }

  class M3eIconButton extends M3eBaseButton {
    constructor() { super(true); }
  }

  class M3eDialog extends HTMLElement {
    static get observedAttributes() { return ['open', 'disable-close']; }
    constructor() {
      super();
      this._open = false;
      this._disableClose = false;
      const shadow = this.attachShadow({mode: 'open'});
      shadow.innerHTML = `
        <style>
          :host { display: contents; }
          .base {
            box-sizing: border-box;
            width: auto;
            min-width: var(--m3e-dialog-min-width, min(320px, calc(100vw - 2rem)));
            max-width: var(--m3e-dialog-max-width, min(560px, calc(100vw - 2rem)));
            max-height: calc(100dvh - 2rem);
            margin: auto;
            padding: 0;
            border: 1px solid var(--md-sys-color-outline-variant, #44474e);
            border-radius: var(--m3e-dialog-shape, 28px);
            background: var(--m3e-dialog-container-color, var(--md-sys-color-surface-container-high, #292a2d));
            color: var(--m3e-dialog-color, var(--md-sys-color-on-surface, #e3e2e6));
            box-shadow: var(--nas-elevation-level4, 0 8px 28px #0007);
            overflow: hidden;
          }
          .base[open] {
            display: flex;
            flex-direction: column;
          }
          .base::backdrop {
            background-color: color-mix(in srgb, var(--m3e-dialog-scrim-color, #000) var(--m3e-dialog-scrim-opacity, 32%), transparent);
          }
          .surface {
            display: flex;
            flex-direction: column;
            gap: 1rem;
            padding: 1.35rem;
            min-height: 0;
            max-height: calc(100dvh - 2rem);
            box-sizing: border-box;
            overflow: hidden;
          }
          .header {
            flex: 0 0 auto;
            font: var(--nas-type-title-medium, 600 1.05rem/1.4 system-ui);
          }
          .content {
            flex: 1 1 auto;
            min-height: 0;
            overflow: auto;
          }
          .actions {
            flex: 0 0 auto;
          }
        </style>
        <dialog class="base" part="base">
          <div class="surface">
            <div class="header"><slot name="header"></slot></div>
            <div class="content"><slot></slot></div>
            <div class="actions"><slot name="actions"></slot></div>
          </div>
        </dialog>`;
      this._dlg = shadow.querySelector('.base');
      this._dlg.addEventListener('cancel', event => {
        if (this.disableClose) {
          event.preventDefault();
          return;
        }
        event.preventDefault();
        this.open = false;
      });
      this._dlg.addEventListener('click', event => {
        if (event.target === this._dlg && !this.disableClose) {
          this.open = false;
        }
      });
    }
    connectedCallback() {
      if (this._open && !this._dlg.open) {
        try { this._dlg.showModal(); } catch {}
      }
    }
    attributeChangedCallback(name, _old, value) {
      if (name === 'open') {
        const next = value !== null;
        if (next !== this._open) this.open = next;
      } else if (name === 'disable-close') {
        this._disableClose = value !== null;
      }
    }
    get disableClose() { return this._disableClose; }
    set disableClose(v) { this._disableClose = Boolean(v); }
    get open() { return this._open; }
    set open(v) {
      const next = Boolean(v);
      if (next === this._open) return;
      this._open = next;
      if (next) {
        this.setAttribute('open', '');
        if (this.isConnected && !this._dlg.open) {
          try { this._dlg.showModal(); } catch {}
        }
      } else {
        this.dispatchEvent(new Event('closing'));
        if (this._dlg.open) {
          try { this._dlg.close(); } catch {}
        }
        this.removeAttribute('open');
        this.dispatchEvent(new Event('closed'));
      }
    }
  }

  class M3eLinearProgressIndicator extends HTMLElement {
    constructor() {
      super();
      this.attachShadow({mode: 'open'}).innerHTML = `
        <style>
          :host {
            display: block;
            width: 100%;
            height: var(--m3e-linear-progress-indicator-thickness, 4px);
            background: var(--m3e-progress-indicator-track-color, var(--md-sys-color-surface-container-highest, #343538));
            border-radius: 999px;
            overflow: hidden;
            position: relative;
          }
          :host([hidden]) { display: none; }
          .bar {
            position: absolute;
            inset: 0 auto 0 0;
            width: 40%;
            border-radius: 999px;
            background: var(--m3e-progress-indicator-color, var(--md-sys-color-primary, #aac7ff));
            animation: nas-indeterminate 1.1s cubic-bezier(0.4, 0, 0.2, 1) infinite;
          }
          @keyframes nas-indeterminate {
            0% { transform: translateX(-110%); }
            100% { transform: translateX(350%); }
          }
        </style>
        <div class="bar"></div>`;
    }
  }

  class M3eTooltip extends HTMLElement {
    static get observedAttributes() { return ['for']; }
    constructor() {
      super();
      this.showDelay = 500;
      this.position = 'above';
      this._timer = 0;
      this._target = null;
      this._bound = null;
      const shadow = this.attachShadow({mode: 'open'});
      shadow.innerHTML = `
        <style>
          :host {
            position: fixed;
            inset: auto;
            margin: 0;
            padding: 6px 10px;
            border: 0;
            border-radius: 6px;
            background: var(--md-sys-color-inverse-surface, #e3e2e6);
            color: var(--md-sys-color-inverse-on-surface, #2f3033);
            font: 500 0.78rem/1.3 var(--nas-type-body-large-font, system-ui, sans-serif);
            white-space: nowrap;
            pointer-events: none;
            box-shadow: 0 4px 12px #0006;
            z-index: 9999;
          }
          :host(:not(:popover-open)) { display: none; }
        </style>
        <slot></slot>`;
    }
    connectedCallback() {
      if (!this.hasAttribute('popover')) this.setAttribute('popover', 'manual');
      this._attach();
    }
    disconnectedCallback() {
      this.hide();
      this._detach();
    }
    attributeChangedCallback() {
      this._detach();
      this._attach();
    }
    _attach() {
      const id = this.getAttribute('for');
      if (!id) return;
      const target = document.getElementById(id);
      if (!target) return;
      this._target = target;
      const schedule = () => {
        this._clear();
        if (!this.textContent?.trim()) return;
        this._timer = setTimeout(() => {
          this._timer = 0;
          this._show();
        }, Math.max(0, Number(this.showDelay) || 0));
      };
      const hide = () => this.hide();
      this._bound = {schedule, hide};
      target.addEventListener('pointerenter', schedule);
      target.addEventListener('focusin', schedule);
      target.addEventListener('pointerleave', hide);
      target.addEventListener('pointerdown', hide);
      target.addEventListener('focusout', hide);
    }
    _detach() {
      if (this._target && this._bound) {
        this._target.removeEventListener('pointerenter', this._bound.schedule);
        this._target.removeEventListener('focusin', this._bound.schedule);
        this._target.removeEventListener('pointerleave', this._bound.hide);
        this._target.removeEventListener('pointerdown', this._bound.hide);
        this._target.removeEventListener('focusout', this._bound.hide);
      }
      this._target = null;
      this._bound = null;
    }
    _clear() {
      if (this._timer) {
        clearTimeout(this._timer);
        this._timer = 0;
      }
    }
    showFor(target) {
      if (!target?.isConnected || !this.isConnected) return;
      this._target = target;
      this._show();
    }
    _show() {
      if (!this.isConnected || !this._target?.isConnected) return;
      try {
        if (!this.matches(':popover-open')) this.showPopover();
      } catch { return; }
      const rect = this._target.getBoundingClientRect();
      const tip = this.getBoundingClientRect();
      const gap = 8;
      let top = this.position === 'below' ? rect.bottom + gap : rect.top - tip.height - gap;
      if (top < 6) top = rect.bottom + gap;
      if (top + tip.height > innerHeight - 6) top = Math.max(6, rect.top - tip.height - gap);
      const left = Math.min(Math.max(6, rect.left + (rect.width - tip.width) / 2), Math.max(6, innerWidth - tip.width - 6));
      this.style.left = Math.round(left) + 'px';
      this.style.top = Math.round(top) + 'px';
    }
    hide() {
      this._clear();
      try {
        if (this.matches(':popover-open')) this.hidePopover();
      } catch {}
    }
  }

  if (!customElements.get('m3e-theme')) customElements.define('m3e-theme', M3eTheme);
  if (!customElements.get('m3e-icon')) customElements.define('m3e-icon', M3eIcon);
  if (!customElements.get('m3e-button')) customElements.define('m3e-button', M3eButton);
  if (!customElements.get('m3e-icon-button')) customElements.define('m3e-icon-button', M3eIconButton);
  if (!customElements.get('m3e-dialog')) customElements.define('m3e-dialog', M3eDialog);
  if (!customElements.get('m3e-linear-progress-indicator')) customElements.define('m3e-linear-progress-indicator', M3eLinearProgressIndicator);
  if (!customElements.get('m3e-tooltip')) customElements.define('m3e-tooltip', M3eTooltip);
})();
