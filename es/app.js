(() => {
  'use strict';
  const root = document.documentElement;
  root.classList.remove('no-js');
  root.classList.add('js');

  const deck = document.getElementById('deck');
  const slides = Array.from(deck.querySelectorAll(':scope > .slide'));
  const total = slides.length;
  const mainTotal = slides.filter((s) => !s.hasAttribute('data-appendix')).length;
  const appendixTotal = total - mainTotal;
  const slideNumber = (i) => (i < mainTotal
    ? { now: String(i + 1), of: String(mainTotal), label: `${i + 1} of ${mainTotal}`, spoken: `Slide ${i + 1} of ${mainTotal}` }
    : { now: `A${i - mainTotal + 1}`, of: `A${appendixTotal}`, label: `Appendix ${i - mainTotal + 1} of ${appendixTotal}`, spoken: `Appendix slide ${i - mainTotal + 1} of ${appendixTotal}` });
  const controls = document.getElementById('deck-controls');
  const btnPrev = controls.querySelector('.btn-prev');
  const btnNext = controls.querySelector('.btn-next');
  const btnFs = controls.querySelector('.btn-fs');
  const counterNow = controls.querySelector('.c-now');
  const counterTotal = controls.querySelector('.c-total');
  const progressBar = controls.querySelector('.progress-bar');
  const hint = controls.querySelector('.hint');
  const announcer = document.getElementById('announcer');
  const stinger = document.querySelector('.stinger');

  const SCENE_MS = 900, STINGER_SWAP_MS = 560, STINGER_END_MS = 1400, STAGGER_MS = 80, MAX_STAGGER = 7;
  const mqReduce = window.matchMedia('(prefers-reduced-motion: reduce)');
  let reduced = mqReduce.matches;
  root.classList.toggle('reduce', reduced);

  const numberFormat = new Intl.NumberFormat(root.lang || undefined);
  const toInt = (v, fallback = 0) => { const n = Number.parseInt(v, 10); return Number.isFinite(n) ? n : fallback; };
  const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, n));

  /* Kinetic typography */
  const segmenter = typeof Intl.Segmenter === 'function' ? new Intl.Segmenter(root.lang || undefined, { granularity: 'grapheme' }) : null;
  const graphemes = (s) => (segmenter ? Array.from(segmenter.segment(s), (x) => x.segment) : Array.from(s));
  function splitText(el) {
    const mode = el.dataset.split === 'chars' ? 'chars' : 'words';
    const reading = el.textContent.replace(/\s+/g, ' ').trim();
    const visual = document.createElement('span');
    visual.className = 'split-visual';
    visual.setAttribute('aria-hidden', 'true');
    let index = 0;
    const walk = (source, target) => {
      source.childNodes.forEach((child) => {
        if (child.nodeType === Node.TEXT_NODE) {
          child.textContent.split(/(\s+)/).forEach((part) => {
            if (!part) return;
            if (/^\s+$/.test(part)) { target.appendChild(document.createTextNode(' ')); return; }
            const word = document.createElement('span');
            word.className = 'w';
            const pieces = mode === 'chars' ? graphemes(part) : [part];
            pieces.forEach((piece) => {
              const span = document.createElement('span');
              span.className = 'ch';
              span.textContent = piece;
              span.style.setProperty('--i', String(index++));
              word.appendChild(span);
            });
            target.appendChild(word);
          });
        } else if (child.nodeType === Node.ELEMENT_NODE) {
          const clone = child.cloneNode(false);
          walk(child, clone);
          target.appendChild(clone);
        }
      });
    };
    walk(el, visual);
    const sr = document.createElement('span');
    sr.className = 'sr-only';
    sr.textContent = reading;
    el.replaceChildren(sr, visual);
  }

  /* Slide model */
  const model = slides.map((slide, idx) => {
    const title = slide.dataset.title || (slide.querySelector('h1, h2')?.textContent || '').trim() || `Slide ${idx + 1}`;
    slide.querySelectorAll('[data-split]').forEach(splitText);
    const items = Array.from(slide.querySelectorAll('[data-step]')).map((el) => ({
      el, from: Math.max(0, toInt(el.dataset.step)), until: el.dataset.until != null ? toInt(el.dataset.until) : Infinity,
    }));
    const perStep = new Map();
    items.forEach((it) => {
      const n = perStep.get(it.from) || 0;
      perStep.set(it.from, n + 1);
      const delay = it.el.dataset.delay != null ? toInt(it.el.dataset.delay) : Math.min(n, MAX_STAGGER) * STAGGER_MS;
      it.el.style.setProperty('--d', `${delay}ms`);
    });
    const currents = Array.from(slide.querySelectorAll('[data-current]'));
    let maxStep = 0;
    items.forEach((it) => { maxStep = Math.max(maxStep, it.from, Number.isFinite(it.until) ? it.until + 1 : 0); });
    currents.forEach((el) => {
      el.currentSteps = String(el.dataset.current).trim().split(/\s+/).map((v) => toInt(v, -1));
      maxStep = Math.max(maxStep, ...el.currentSteps);
    });
    slide.setAttribute('aria-roledescription', 'slide');
    slide.setAttribute('aria-label', `${slideNumber(idx).label}: ${title}`);
    slide.tabIndex = -1;
    return { slide, title, items, currents, maxStep, canvas: slide.querySelector('canvas.fx-canvas'), effect: null };
  });

  /* Counters */
  const counterFrames = new WeakMap();
  function setCounter(el, value) { el.textContent = numberFormat.format(Math.round(value)); }
  function runCounter(el, on, animate) {
    cancelAnimationFrame(counterFrames.get(el) || 0);
    const from = Number(el.dataset.from || 0);
    const to = Number(el.dataset.to || 0);
    if (!on) { setCounter(el, from); return; }
    if (!animate || reduced) { setCounter(el, to); return; }
    const duration = 1100, delay = 250;
    let start = 0;
    const tick = (ts) => {
      if (!start) start = ts + delay;
      const t = clamp((ts - start) / duration, 0, 1);
      const eased = 1 - Math.pow(1 - t, 3);
      setCounter(el, from + (to - from) * eased);
      if (t < 1) counterFrames.set(el, requestAnimationFrame(tick));
    };
    counterFrames.set(el, requestAnimationFrame(tick));
  }

  /* Canvas flow field */
  class FlowField {
    constructor(canvas, slide) {
      this.canvas = canvas; this.slide = slide; this.ctx = canvas.getContext('2d');
      this.raf = 0; this.running = false; this.parts = []; this.last = 0;
      this.cy = Number(slide.dataset.fxY || 0.6);
      this.frame = this.frame.bind(this);
    }
    readColors() {
      const cs = getComputedStyle(this.slide);
      this.colA = (cs.getPropertyValue('--fx-a') || '255,122,69').trim();
      this.colB = (cs.getPropertyValue('--fx-b') || '243,239,231').trim();
    }
    resize() {
      const rect = this.canvas.getBoundingClientRect();
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      this.w = Math.max(1, rect.width); this.h = Math.max(1, rect.height);
      this.canvas.width = Math.round(this.w * dpr); this.canvas.height = Math.round(this.h * dpr);
      this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      const count = clamp(Math.round((this.w * this.h) / 9000), 40, 170);
      this.parts = Array.from({ length: count }, () => this.spawn(true));
      this.readColors();
    }
    spawn(anywhere) {
      return { x: anywhere ? Math.random() * this.w : -20 - Math.random() * 200, lane: Math.random() * 2 - 1, speed: 50 + Math.random() * 110, size: 0.8 + Math.random() * 1.9, hot: Math.random() < 0.22, phase: Math.random() * Math.PI * 2 };
    }
    yFor(p) {
      const t = clamp(p.x / (this.w * 0.62), 0, 1);
      const e = t * t * (3 - 2 * t);
      const spread = this.h * 0.36;
      return this.h * this.cy + p.lane * spread * (1 - e) + Math.sin(p.x * 0.012 + p.phase) * 10 * (1 - e);
    }
    start() {
      this.resize();
      if (reduced) { this.drawStatic(); return; }
      if (this.running) return;
      this.running = true; this.last = 0;
      this.ctx.clearRect(0, 0, this.w, this.h);
      this.raf = requestAnimationFrame(this.frame);
    }
    stop() { this.running = false; cancelAnimationFrame(this.raf); this.raf = 0; }
    frame(ts) {
      if (!this.running) return;
      const dt = this.last ? Math.min(0.05, (ts - this.last) / 1000) : 0.016;
      this.last = ts;
      const { ctx } = this;
      ctx.globalCompositeOperation = 'destination-out';
      ctx.fillStyle = 'rgba(0,0,0,0.16)';
      ctx.fillRect(0, 0, this.w, this.h);
      ctx.globalCompositeOperation = 'source-over';
      for (let i = 0; i < this.parts.length; i++) {
        const p = this.parts[i];
        const merged = clamp(p.x / (this.w * 0.62), 0, 1);
        p.x += p.speed * dt * (1 + merged * 1.4);
        if (p.x > this.w + 20) { this.parts[i] = this.spawn(false); continue; }
        const y = this.yFor(p);
        ctx.beginPath();
        ctx.fillStyle = `rgba(${p.hot || merged > 0.95 ? this.colA : this.colB}, ${p.hot ? 0.9 : 0.35 + merged * 0.4})`;
        ctx.arc(p.x, y, p.size * (1 + merged * 0.6), 0, Math.PI * 2);
        ctx.fill();
      }
      this.raf = requestAnimationFrame(this.frame);
    }
    drawStatic() {
      const { ctx } = this;
      ctx.clearRect(0, 0, this.w, this.h);
      ctx.lineWidth = 1.5;
      for (let k = 0; k < 18; k++) {
        const p = { lane: (k / 17) * 2 - 1, phase: k, x: 0 };
        ctx.beginPath();
        for (let x = 0; x <= this.w; x += 12) { p.x = x; const y = this.yFor(p); if (x === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y); }
        ctx.strokeStyle = `rgba(${k % 4 === 0 ? this.colA : this.colB}, 0.28)`;
        ctx.stroke();
      }
    }
  }
  function startEffect(m) { if (!m.canvas) return; if (!m.effect) m.effect = new FlowField(m.canvas, m.slide); m.effect.start(); }
  function stopEffect(m) { if (m.effect) m.effect.stop(); }

  /* State and scenes */
  const state = { slide: 0, step: 0 };
  let shown = -1, booted = false;
  const sceneTimers = new Set(), stingerTimers = new Set();
  const later = (bucket, fn, ms) => { const id = window.setTimeout(() => { bucket.delete(id); fn(); }, ms); bucket.add(id); };
  const clearBucket = (bucket) => { bucket.forEach((id) => window.clearTimeout(id)); bucket.clear(); };
  function cancelStinger() { clearBucket(stingerTimers); stinger.classList.remove('is-running'); }

  function applySteps(m, step, animate) {
    m.slide.style.setProperty('--step', String(step));
    m.items.forEach((it) => {
      const on = step >= it.from && step <= it.until;
      if (on === it.el.classList.contains('is-revealed')) return;
      it.el.classList.toggle('is-revealed', on);
      if (it.el.hasAttribute('data-counter')) runCounter(it.el, on, animate);
    });
    m.currents.forEach((el) => el.classList.toggle('is-current', el.currentSteps.includes(step)));
  }

  function showScene(to, dir, mode) {
    clearBucket(sceneTimers);
    slides.forEach((s) => s.classList.remove('is-leaving', 'anim-fwd', 'anim-back', 'is-entering'));
    const mTo = model[to];
    const from = shown;
    const focusWasInside = from >= 0 && model[from].slide.contains(document.activeElement);
    mTo.slide.classList.add('is-resetting');
    mTo.items.forEach((it) => { it.el.classList.remove('is-revealed'); if (it.el.hasAttribute('data-counter')) runCounter(it.el, false, false); });
    mTo.currents.forEach((el) => el.classList.remove('is-current'));
    mTo.slide.style.setProperty('--step', '0');
    void mTo.slide.offsetWidth;
    mTo.slide.classList.remove('is-resetting');
    if (from >= 0 && from !== to) {
      const mFrom = model[from];
      mFrom.slide.classList.remove('is-active');
      stopEffect(mFrom);
      if (mode === 'wipe') {
        mFrom.slide.classList.add('is-leaving', dir > 0 ? 'anim-fwd' : 'anim-back');
        later(sceneTimers, () => mFrom.slide.classList.remove('is-leaving', 'anim-fwd', 'anim-back'), SCENE_MS);
      }
    }
    slides.forEach((s, i) => { const active = i === to; s.inert = !active; s.setAttribute('aria-hidden', String(!active)); });
    mTo.slide.classList.add('is-active');
    if (mode === 'wipe') mTo.slide.classList.add(dir > 0 ? 'anim-fwd' : 'anim-back');
    if (mode !== 'instant') {
      mTo.slide.classList.add('is-entering');
      later(sceneTimers, () => mTo.slide.classList.remove('is-entering', 'anim-fwd', 'anim-back'), SCENE_MS);
    }
    mTo.slide.scrollTop = 0;
    shown = to;
    if (!document.hidden) startEffect(mTo);
    controls.dataset.theme = mTo.slide.dataset.theme || 'dark';
    if (focusWasInside) mTo.slide.focus({ preventScroll: true });
    announcer.textContent = `${slideNumber(to).spoken}: ${mTo.title}`;
  }

  function go(targetSlide, targetStep, { transition = 'wipe' } = {}) {
    const si = clamp(toInt(targetSlide), 0, total - 1);
    const st = clamp(toInt(targetStep), 0, model[si].maxStep);
    const sceneChange = !booted || si !== state.slide;
    const dir = booted ? Math.sign(si - state.slide) || 1 : 1;
    state.slide = si; state.step = st;
    if (sceneChange) {
      const useStinger = booted && transition === 'wipe' && !reduced && model[si].slide.dataset.transition === 'stinger';
      cancelStinger();
      booted = true;
      if (useStinger) {
        stinger.classList.remove('is-running');
        void stinger.offsetWidth;
        stinger.classList.add('is-running');
        later(stingerTimers, () => { showScene(state.slide, dir, 'cut'); applySteps(model[state.slide], state.step, true); }, STINGER_SWAP_MS);
        later(stingerTimers, () => stinger.classList.remove('is-running'), STINGER_END_MS);
      } else {
        showScene(si, dir, transition);
        applySteps(model[si], st, transition !== 'instant');
      }
    } else if (shown === si) {
      applySteps(model[si], st, true);
    }
    updateUI();
    syncHash();
  }

  const next = () => { if (state.step < model[state.slide].maxStep) go(state.slide, state.step + 1); else if (state.slide < total - 1) go(state.slide + 1, 0); };
  const prev = () => { if (state.step > 0) go(state.slide, state.step - 1); else if (state.slide > 0) go(state.slide - 1, model[state.slide - 1].maxStep); };

  function updateUI() {
    const m = model[state.slide];
    const num = slideNumber(state.slide);
    counterNow.textContent = num.now;
    counterTotal.textContent = num.of;
    const fraction = state.slide >= mainTotal ? 1 : (state.slide + (m.maxStep ? state.step / (m.maxStep + 1) : 0) + 1) / mainTotal;
    progressBar.style.transform = `scaleX(${clamp(fraction, 0, 1)})`;
    btnPrev.disabled = state.slide === 0 && state.step === 0;
    btnNext.disabled = state.slide === total - 1 && state.step === m.maxStep;
    if (state.slide > 0 || state.step > 0) hint.classList.add('is-gone');
  }

  /* Deep links #<slide>.<step> */
  function parseHash(hash) {
    const match = /^#(\d{1,3})(?:\.(\d{1,3}))?$/.exec(hash || '');
    if (!match) return null;
    return { slide: toInt(match[1], 1) - 1, step: toInt(match[2], 0) };
  }
  function syncHash() {
    const hash = `#${state.slide + 1}.${state.step}`;
    if (window.location.hash !== hash) { try { history.replaceState(null, '', hash); } catch { window.location.hash = hash; } }
  }
  window.addEventListener('hashchange', () => {
    const target = parseHash(window.location.hash);
    if (!target) { syncHash(); return; }
    if (target.slide === state.slide && target.step === state.step) return;
    go(target.slide, target.step);
  });

  /* Input */
  const isEditable = (el) => !!el && (el.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName));
  document.addEventListener('keydown', (e) => {
    if (e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey) return;
    const target = e.target;
    if (isEditable(target)) return;
    const onControl = target instanceof Element && !!target.closest('button, a, [role="button"]');
    switch (e.key) {
      case 'ArrowRight': case 'PageDown': e.preventDefault(); next(); break;
      case 'ArrowLeft': case 'PageUp': e.preventDefault(); prev(); break;
      case ' ': case 'Spacebar': if (onControl) return; e.preventDefault(); if (e.shiftKey) prev(); else next(); break;
      case 'Home': e.preventDefault(); go(0, 0); break;
      case 'End': e.preventDefault(); go(mainTotal - 1, model[mainTotal - 1].maxStep); break;
      case 'f': case 'F': if (onControl) return; toggleFullscreen(); break;
      default:
    }
  });
  btnPrev.addEventListener('click', prev);
  btnNext.addEventListener('click', next);
  let touchStart = null;
  deck.addEventListener('touchstart', (e) => { if (e.touches.length !== 1) { touchStart = null; return; } touchStart = { x: e.touches[0].clientX, y: e.touches[0].clientY }; }, { passive: true });
  deck.addEventListener('touchend', (e) => {
    if (!touchStart || !e.changedTouches.length) return;
    const dx = e.changedTouches[0].clientX - touchStart.x;
    const dy = e.changedTouches[0].clientY - touchStart.y;
    touchStart = null;
    if (Math.abs(dx) < 50 || Math.abs(dx) < Math.abs(dy) * 1.5) return;
    if (dx < 0) next(); else prev();
  }, { passive: true });

  /* Fullscreen */
  function toggleFullscreen() {
    if (!document.fullscreenEnabled) return;
    if (document.fullscreenElement) document.exitFullscreen().catch(() => {}); else root.requestFullscreen().catch(() => {});
  }
  if (document.fullscreenEnabled) {
    btnFs.hidden = false;
    btnFs.addEventListener('click', toggleFullscreen);
    document.addEventListener('fullscreenchange', () => {
      const on = !!document.fullscreenElement;
      btnFs.setAttribute('aria-pressed', String(on));
      btnFs.setAttribute('aria-label', on ? 'Exit fullscreen' : 'Enter fullscreen');
    });
  }

  /* Lifecycle */
  document.addEventListener('visibilitychange', () => { const m = model[shown]; if (!m) return; if (document.hidden) stopEffect(m); else startEffect(m); });
  let resizeFrame = 0;
  window.addEventListener('resize', () => { cancelAnimationFrame(resizeFrame); resizeFrame = requestAnimationFrame(() => { const m = model[shown]; if (m && m.effect) { m.effect.stop(); startEffect(m); } }); });
  const onReduceChange = (e) => {
    reduced = e.matches;
    root.classList.toggle('reduce', reduced);
    if (reduced) cancelStinger();
    const m = model[shown];
    if (!m) return;
    m.items.forEach((it) => { if (it.el.hasAttribute('data-counter')) runCounter(it.el, it.el.classList.contains('is-revealed'), false); });
    if (m.effect) { m.effect.stop(); }
    if (!document.hidden) startEffect(m);
  };
  if (typeof mqReduce.addEventListener === 'function') mqReduce.addEventListener('change', onReduceChange);
  else if (typeof mqReduce.addListener === 'function') mqReduce.addListener(onReduceChange);

  /* Boot */
  counterTotal.textContent = String(mainTotal);
  controls.hidden = false;
  const initial = parseHash(window.location.hash) || { slide: 0, step: 0 };
  go(initial.slide, initial.step, { transition: 'cut' });
})();
