/* FAINT project page: BibTeX copy, ground-truth player, factor explorer, mask viewer.
   Plain JavaScript, no dependencies. Every number shown is read from static/ at run time. */
(() => {
  'use strict';

  const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  // Track colours, as in the corpus demo videos: track k takes colour k mod 8.
  const PALETTE = ['#ff6347', '#2ecc71', '#5dade2', '#f1c40f', '#bb8fce', '#1abc9c', '#e67e22', '#ec407a'];
  const STATE = ['visible', 'occluded', 'saturated', 'too dim', 'off frame'];
  const BOX_PAD = 4;      // source px around the e2 box, so the line does not sit on the target
  const BOX_MIN = 20;     // source px, smallest box side drawn
  const TRAIL = 30;       // frames

  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
  const dpr = () => window.devicePixelRatio || 1;

  const cache = new Map();
  function loadJSON(url) {
    if (!cache.has(url)) {
      cache.set(url, fetch(url).then((r) => {
        if (!r.ok) throw new Error(url + ' (' + r.status + ')');
        return r.json();
      }));
    }
    return cache.get(url);
  }
  function loadImage(url) {
    if (!cache.has(url)) {
      cache.set(url, new Promise((resolve, reject) => {
        const image = new Image();
        image.onload = () => resolve(image);
        image.onerror = () => reject(new Error(url));
        image.src = url;
      }));
    }
    return cache.get(url);
  }
  function loadFailed(element, error) {
    const p = document.createElement('p');
    p.className = 'warning';
    p.textContent = 'Could not load ' + error.message + '. If this page was opened as a local file, ' +
      'serve the folder over HTTP instead (see README).';
    element.replaceChildren(p);
  }

  // ------------------------------------------------------------------ BibTeX copy
  function setupCopy() {
    document.querySelectorAll('[data-copy]').forEach((button) => {
      const label = button.querySelector('span');
      button.addEventListener('click', async () => {
        const code = document.getElementById(button.dataset.copy).querySelector('code');
        try {
          await navigator.clipboard.writeText(code.textContent.trim());
        } catch (e) {
          const range = document.createRange();
          range.selectNodeContents(code);
          const selection = window.getSelection();
          selection.removeAllRanges();
          selection.addRange(range);
          return;  // leave it selected for Ctrl+C
        }
        button.classList.add('copied');
        label.textContent = 'Copied';
        setTimeout(() => { button.classList.remove('copied'); label.textContent = 'Copy'; }, 2000);
      });
    });
  }

  // ------------------------------------------------------------------ ground-truth player
  function setupPlayer(root) {
    const sequences = JSON.parse(root.dataset.sequences);
    const viewer = root.querySelector('.gt-viewer');
    const video = viewer.querySelector('video');
    const canvas = viewer.querySelector('.gt-overlay');
    const ctx = canvas.getContext('2d');
    const loading = viewer.querySelector('.comp-loading');
    const progress = viewer.querySelector('.comp-progress');
    const fill = viewer.querySelector('.comp-progress-fill');
    const counter = root.querySelector('.frame-counter');
    const playButton = root.querySelector('[data-action="play"]');
    const chipsBox = root.querySelector('.chips');
    const meta = root.querySelector('.player-meta');
    const nameEl = root.querySelector('.scene-name');
    const kicker = root.querySelector('.scene-kicker');
    const tabs = Array.from(root.querySelectorAll('.scene-tabs .tab'));
    const layers = { boxes: true, trails: true, ids: true };

    let current = -1;       // selected sequence index
    let token = 0;          // guards against out-of-order loads
    let data = null;        // the sequence's ground truth
    let sprite = null;      // its chip sprite
    let bySlot = null;      // bySlot[f][slot] = frame row or null
    let trails = null;      // trails[slot][f] = [x, y] or null
    let chips = [];
    let frame = 0;
    let userPaused = false;
    let inView = false;
    let rvfc = null;

    // Divider ----------------------------------------------------------------
    let dragging = false;
    function setSplit(percent) {
      const p = clamp(percent, 0, 100);
      viewer.style.setProperty('--split', p + '%');
      viewer.setAttribute('aria-valuenow', String(Math.round(p)));
    }
    function splitAt(clientX) {
      const rect = viewer.getBoundingClientRect();
      setSplit(((clientX - rect.left) / rect.width) * 100);
    }
    viewer.addEventListener('pointerdown', (e) => {
      if (e.target.closest('.comp-progress')) return;
      dragging = true;
      viewer.setPointerCapture(e.pointerId);
      splitAt(e.clientX);
    });
    viewer.addEventListener('pointermove', (e) => { if (dragging) splitAt(e.clientX); });
    viewer.addEventListener('pointerup', () => { dragging = false; });
    viewer.addEventListener('pointercancel', () => { dragging = false; });
    viewer.addEventListener('keydown', (e) => {
      const value = parseFloat(viewer.getAttribute('aria-valuenow'));
      const now = Number.isFinite(value) ? value : 50;   // 0 is a valid position
      if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
        setSplit(now + (e.key === 'ArrowLeft' ? -5 : 5));
        e.preventDefault();
      } else if (e.key === ' ' || e.key === 'k') {
        togglePlay();
        e.preventDefault();
      } else if (e.key === ',' || e.key === '.') {
        step(e.key === ',' ? -1 : 1);
        e.preventDefault();
      }
    });

    // Seeking ----------------------------------------------------------------
    let seeking = false;
    function seekAt(clientX) {
      if (!data || !video.duration) return;
      const rect = progress.getBoundingClientRect();
      const f = Math.floor(clamp((clientX - rect.left) / rect.width, 0, 0.9999) * data.n_frames);
      showFrame(f);
      video.currentTime = (f + 0.5) / data.fps;
    }
    progress.addEventListener('pointerdown', (e) => {
      seeking = true;
      progress.setPointerCapture(e.pointerId);
      seekAt(e.clientX);
      e.stopPropagation();
    });
    progress.addEventListener('pointermove', (e) => { if (seeking) seekAt(e.clientX); });
    progress.addEventListener('pointerup', () => { seeking = false; });

    // Playback ---------------------------------------------------------------
    function setPlayIcon() {
      const playing = !video.paused;
      playButton.querySelector('.icon-play').style.display = playing ? 'none' : '';
      playButton.querySelector('.icon-pause').style.display = playing ? '' : 'none';
      playButton.setAttribute('aria-label', playing ? 'Pause' : 'Play');
    }
    function play() { video.play().catch(() => {}); }
    function togglePlay() {
      if (video.paused) { userPaused = false; play(); } else { userPaused = true; video.pause(); }
    }
    function step(delta) {
      if (!data) return;
      userPaused = true;
      video.pause();
      const f = clamp(frame + delta, 0, data.n_frames - 1);
      showFrame(f);
      video.currentTime = (f + 0.5) / data.fps;
    }
    playButton.addEventListener('click', togglePlay);
    root.querySelector('[data-action="prev"]').addEventListener('click', () => step(-1));
    root.querySelector('[data-action="next"]').addEventListener('click', () => step(1));
    video.addEventListener('play', setPlayIcon);
    video.addEventListener('pause', setPlayIcon);

    root.querySelectorAll('[data-layer]').forEach((box) => {
      box.addEventListener('change', () => { layers[box.dataset.layer] = box.checked; draw(); });
    });

    // Frame clock: the overlay follows the frame the browser actually presents.
    function frameAt(seconds, exact) {
      if (!data) return 0;
      const f = exact ? Math.round(seconds * data.fps) : Math.floor(seconds * data.fps + 1e-3);
      return clamp(f, 0, data.n_frames - 1);
    }
    const hasRVFC = 'requestVideoFrameCallback' in HTMLVideoElement.prototype;
    function arm() {
      if (!hasRVFC || rvfc !== null) return;
      rvfc = video.requestVideoFrameCallback((now, info) => {
        rvfc = null;
        showFrame(frameAt(info.mediaTime, true));
        arm();
      });
    }
    if (!hasRVFC) {
      const tick = () => {
        if (!video.paused) showFrame(frameAt(video.currentTime, false));
        requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
    }
    video.addEventListener('seeked', () => showFrame(frameAt(video.currentTime, false)));

    function showFrame(f) {
      if (!data) return;
      frame = f;
      draw();
      updateChips();
      counter.textContent = 'Frame ' + (f + 1) + ' / ' + data.n_frames;
      fill.style.width = ((f + 1) / data.n_frames) * 100 + '%';
    }

    // Drawing ----------------------------------------------------------------
    function resize() {
      const w = Math.round(viewer.clientWidth * dpr());
      const h = Math.round(viewer.clientHeight * dpr());
      if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; }
      draw();
    }

    function screenBox(box) {
      let x0 = box[0] - BOX_PAD, y0 = box[1] - BOX_PAD;
      let x1 = box[0] + box[2] + BOX_PAD, y1 = box[1] + box[3] + BOX_PAD;
      if (x1 - x0 < BOX_MIN) { const c = (x0 + x1) / 2; x0 = c - BOX_MIN / 2; x1 = c + BOX_MIN / 2; }
      if (y1 - y0 < BOX_MIN) { const c = (y0 + y1) / 2; y0 = c - BOX_MIN / 2; y1 = c + BOX_MIN / 2; }
      return [Math.max(x0, 0), Math.max(y0, 0), Math.min(x1, data.width), Math.min(y1, data.height)];
    }

    function draw() {
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      if (!data || !canvas.width) return;
      const s = canvas.width / data.width;
      const px = dpr() / s;                  // one CSS pixel, in source pixels
      ctx.setTransform(s, 0, 0, s, 0, 0);
      const rows = bySlot[frame];

      if (layers.trails) {
        ctx.lineWidth = 1.6 * px;
        ctx.lineJoin = 'round';
        ctx.lineCap = 'round';
        trails.forEach((points, slot) => {
          if (!points[frame]) return;
          ctx.beginPath();
          let n = 0;
          for (let g = frame; g >= 0 && g > frame - TRAIL && points[g]; g--) {
            const [x, y] = points[g];
            if (n++ === 0) ctx.moveTo(x + 0.5, y + 0.5); else ctx.lineTo(x + 0.5, y + 0.5);
          }
          if (n > 1) { ctx.strokeStyle = colourOf(slot); ctx.globalAlpha = 0.85; ctx.stroke(); }
        });
        ctx.globalAlpha = 1;
      }

      if (layers.boxes || layers.ids) {
        ctx.font = '700 ' + 12 * px + 'px "Source Sans 3", sans-serif';
        ctx.textBaseline = 'top';
        rows.forEach((row, slot) => {
          if (!row || !row[3]) return;
          const [x0, y0, x1, y1] = screenBox(row[3]);
          const colour = colourOf(slot);
          if (layers.boxes) {
            ctx.lineWidth = 2 * px;
            ctx.setLineDash(row[5] ? [] : [5 * px, 4 * px]);
            ctx.strokeStyle = colour;
            ctx.strokeRect(x0, y0, x1 - x0, y1 - y0);
            ctx.setLineDash([]);
          }
          if (layers.ids) {
            const label = '#' + row[0];
            const w = ctx.measureText(label).width + 6 * px;
            const h = 15 * px;
            let ly = y0 - h - 2 * px;
            if (ly < 0) ly = y1 + 2 * px;
            ctx.fillStyle = 'rgba(0,0,0,0.75)';
            ctx.fillRect(x0, ly, w, h);
            ctx.fillStyle = colour;
            ctx.fillText(label, x0 + 3 * px, ly + 1.5 * px);
          }
        });
      }
    }

    function colourOf(slot) { return PALETTE[data.tracks[slot].id % PALETTE.length]; }

    // Chips ------------------------------------------------------------------
    function buildChips() {
      chipsBox.replaceChildren();
      chips = data.tracks.map((track, slot) => {
        const el = document.createElement('div');
        el.className = 'chip';
        el.style.setProperty('--track', colourOf(slot));
        const c = document.createElement('canvas');
        c.width = data.chip;
        c.height = data.chip;
        const id = document.createElement('span');
        id.className = 'chip-id';
        id.textContent = '#' + track.id + (track.kind ? ' ' + track.kind : '');
        const state = document.createElement('span');
        state.className = 'chip-state';
        el.append(c, id, state);
        chipsBox.append(el);
        return { el, ctx: c.getContext('2d'), state };
      });
    }

    function updateChips() {
      const rows = bySlot[frame];
      const side = data.chip;
      chips.forEach((chip, slot) => {
        const row = rows[slot];
        chip.ctx.clearRect(0, 0, side, side);
        if (!row) { chip.state.textContent = 'not in record'; return; }
        if (row[7]) chip.ctx.drawImage(sprite, slot * side, frame * side, side, side, 0, 0, side, side);
        const state = STATE[row[4]] || 'visible';
        const scr = row[6] === null ? '' : 'SCR ' + row[6].toFixed(1);
        chip.state.textContent = row[4] === 0 ? (scr || state) : (row[4] === 4 || !scr ? state : state + ' · ' + scr);
        chip.el.classList.toggle('hidden-target', !row[5]);
      });
    }

    // Loading a sequence -----------------------------------------------------
    function prepare(d) {
      const slotOf = new Map(d.tracks.map((t, k) => [t.id, k]));
      const n = d.tracks.length;
      bySlot = d.frames.map((rows) => {
        const out = new Array(n).fill(null);
        rows.forEach((row) => { out[slotOf.get(row[0])] = row; });
        return out;
      });
      // Trail points; a trail breaks when the target is off frame with no box.
      trails = d.tracks.map((_, slot) => bySlot.map((rows) => {
        const row = rows[slot];
        if (!row || (row[4] === 4 && !row[3])) return null;
        return [row[1], row[2]];
      }));
    }

    function describe(d) {
      const camera = d.camera === 'static' ? 'static'
        : d.camera + ' pan at ' + d.pan.toFixed(2) + ' px/frame';
      const kinds = Array.from(new Set(d.tracks.map((t) => t.kind).filter(Boolean))).join(', ');
      const scr = d.tracks.map((t) => t.scr).filter((v) => v !== null);
      return 'Background: an ' + d.background + ' frame with its own targets painted out, magnified ' +
        d.plate_scale.toFixed(2) + '×. Camera: ' + camera +
        ', jitter ' + d.jitter_rms.toFixed(2) + ' px RMS; temporal noise σ ' + d.noise_dn.toFixed(1) +
        ' DN. ' + d.tracks.length + ' synthetic targets (' + kinds + '), requested SCR ' +
        Math.min(...scr).toFixed(1) + '–' + Math.max(...scr).toFixed(1) + '. ' + d.n_frames +
        ' frames shown at a nominal 30 fps; H.264 compression softens the dimmest targets, the chips do not.';
    }

    function readyCheck() {
      if (data && video.readyState >= 2) loading.hidden = true;
    }
    video.addEventListener('loadeddata', readyCheck);

    async function select(index) {
      if (index === current) return;
      current = index;
      const my = ++token;
      const seq = sequences[index];
      tabs.forEach((tab, j) => tab.setAttribute('aria-selected', String(j === index)));
      nameEl.textContent = seq.name;
      kicker.textContent = 'FAINT-HD-Sky · ' + seq.id;
      data = null;
      draw();
      loading.hidden = false;

      const base = 'static/videos/' + seq.id;
      if (rvfc !== null) { video.cancelVideoFrameCallback(rvfc); rvfc = null; }
      video.pause();
      video.poster = base + '-poster.webp';
      video.preload = 'auto';
      video.src = base + '.mp4';
      video.load();
      arm();

      try {
        const [d, image] = await Promise.all([loadJSON(base + '.json'), loadImage(base + '-chips.png')]);
        if (my !== token) return;
        prepare(d);
        data = d;
        sprite = image;
        kicker.textContent = 'FAINT-HD-Sky · ' + d.id + ' · ' +
          (d.camera === 'static' ? 'static camera' : d.camera + ' pan');
        meta.textContent = describe(d);
        buildChips();
        resize();
        showFrame(0);
        readyCheck();
        if (inView && !userPaused && !reduceMotion) play();
      } catch (error) {
        if (my === token) loadFailed(chipsBox, error);
      }
    }

    tabs.forEach((tab, j) => tab.addEventListener('click', () => select(j)));

    new ResizeObserver(resize).observe(viewer);

    // Load when the player approaches the viewport; play while it is in view.
    new IntersectionObserver((entries, observer) => {
      if (entries.some((e) => e.isIntersecting)) { observer.disconnect(); select(0); }
    }, { rootMargin: '400px 0px' }).observe(viewer);
    new IntersectionObserver((entries) => {
      inView = entries[0].isIntersecting;
      if (!data) return;
      if (inView && !userPaused && !reduceMotion) play();
      else if (!inView) video.pause();
    }, { threshold: 0.35 }).observe(viewer);
  }

  // ------------------------------------------------------------------ factor explorer
  async function setupExplorer(root) {
    let meta, tiles, masks, context;
    try {
      [meta, tiles, masks, context] = await Promise.all([
        loadJSON('static/explorer/explorer.json'), loadImage('static/explorer/tiles.png'),
        loadImage('static/explorer/masks.png'), loadImage('static/explorer/context.png')]);
    } catch (error) {
      loadFailed(root, error);
      return;
    }
    const levels = meta.levels;
    const side = meta.crop[2];
    const ns = levels.scr.length;
    const nr = levels.r_src.length;
    const view = root.querySelector('.explorer-view canvas');
    const g = view.getContext('2d');
    const ring = document.createElement('canvas');
    const showMask = root.querySelector('[data-mask]');
    const out = (name) => root.querySelector('[data-out="' + name + '"]');
    const inputs = {};
    const NOISE = { 0.006: '½×', 0.012: '1×', 0.024: '2×', 0.048: '4×' };
    const label = {
      scr: (v) => v.toFixed(1),
      r_src: (v) => (v === 0 ? '0 px (point)' : v + ' px'),
      temporal: (v) => (NOISE[v] || v) + ' (σ ' + (255 * v).toFixed(1) + ' DN)',
    };
    const tick = { scr: (v) => String(v), r_src: (v) => String(v), temporal: (v) => NOISE[v] || String(v) };

    Object.keys(levels).forEach((key) => {
      const input = root.querySelector('[data-factor="' + key + '"]');
      input.max = String(levels[key].length - 1);
      input.value = String(levels[key].indexOf(meta.base[key]));
      input.addEventListener('input', render);
      inputs[key] = input;
      root.querySelector('[data-ticks="' + key + '"]').replaceChildren(
        ...levels[key].map((v) => Object.assign(document.createElement('span'), { textContent: tick[key](v) })));
    });
    showMask.addEventListener('change', render);
    root.querySelector('[data-reset]').addEventListener('click', () => {
      Object.keys(levels).forEach((key) => { inputs[key].value = String(levels[key].indexOf(meta.base[key])); });
      render();
    });

    // Context thumbnail with the crop marked.
    const thumb = root.querySelector('.context canvas');
    const tg = thumb.getContext('2d');
    tg.drawImage(context, 0, 0, thumb.width, thumb.height);
    const k = thumb.width / meta.size;
    tg.strokeStyle = '#ff8a3d';
    tg.lineWidth = 2;
    tg.strokeRect(meta.crop[0] * k, meta.crop[1] * k, side * k, side * k);

    function outline(sx, sy, size) {
      // Ring just outside the mask: dilate by compositing shifted copies, then cut the mask out.
      ring.width = size;
      ring.height = size;
      const r = ring.getContext('2d');
      r.imageSmoothingEnabled = false;
      const t = Math.max(1, Math.round(size / side / 6));
      [[-t, 0], [t, 0], [0, -t], [0, t], [-t, -t], [t, t], [-t, t], [t, -t]].forEach(([dx, dy]) => {
        r.drawImage(masks, sx, sy, side, side, dx, dy, size, size);
      });
      r.globalCompositeOperation = 'destination-out';
      r.drawImage(masks, sx, sy, side, side, 0, 0, size, size);
      r.globalCompositeOperation = 'source-in';
      r.fillStyle = '#4fd1ff';
      r.fillRect(0, 0, size, size);
      g.drawImage(ring, 0, 0);
    }

    function render() {
      const a = +inputs.temporal.value;
      const b = +inputs.r_src.value;
      const c = +inputs.scr.value;
      const size = Math.round(view.clientWidth * dpr()) || 384;
      if (view.width !== size) { view.width = size; view.height = size; }
      const sx = c * side;
      const sy = (a * nr + b) * side;
      g.imageSmoothingEnabled = false;
      g.drawImage(tiles, sx, sy, side, side, 0, 0, size, size);
      if (showMask.checked) outline(sx, sy, size);

      const [real, area, saturated] = meta.cells[a][b][c];
      const requested = levels.scr[c];
      const error = (real / requested - 1) * 100;
      root.querySelector('[data-value="scr"]').textContent = label.scr(requested);
      root.querySelector('[data-value="r_src"]').textContent = label.r_src(levels.r_src[b]);
      root.querySelector('[data-value="temporal"]').textContent = label.temporal(levels.temporal[a]);
      out('real').textContent = real.toFixed(2);
      out('err').textContent = (error >= 0 ? '+' : '−') + Math.abs(error).toFixed(1) + '%';
      out('area').textContent = area + ' px';
      out('sat').hidden = !saturated;
    }

    new ResizeObserver(render).observe(view);
    render();
  }

  // ------------------------------------------------------------------ mask viewer
  async function setupMasks(root) {
    let d, crop;
    try {
      [d, crop] = await Promise.all([loadJSON('static/masks/conventions.json'), loadImage('static/masks/crop.png')]);
    } catch (error) {
      loadFailed(root, error);
      return;
    }
    const RULES = ['half_peak', 'e2', 'energy90', 'sigma3'];
    const NAME = { half_peak: 'half-peak', e2: 'e⁻²', energy90: 'energy 90%', sigma3: '3σ noise' };
    const COLOUR = { pred: '#ff8a3d', gt: '#4fd1ff' };
    const choice = { pred: 'half_peak', gt: 'e2' };
    const canvas = root.querySelector('canvas');
    const g = canvas.getContext('2d');
    const n = d.size;
    const grid = {};
    RULES.forEach((rule) => { grid[rule] = d.masks[rule].map((row) => Array.from(row, (ch) => ch === '1')); });
    const area = (rule) => grid[rule].reduce((s, row) => s + row.filter(Boolean).length, 0);

    ['pred', 'gt'].forEach((role) => {
      const box = root.querySelector('.segmented[data-role="' + role + '"]');
      RULES.forEach((rule) => {
        const button = document.createElement('button');
        button.className = 'tab';
        button.type = 'button';
        button.textContent = NAME[rule];
        button.dataset.rule = rule;
        button.addEventListener('click', () => { choice[role] = rule; render(); });
        box.append(button);
      });
    });

    function edges(rule, cell) {
      const m = grid[rule];
      const on = (y, x) => y >= 0 && x >= 0 && y < n && x < n && m[y][x];
      g.beginPath();
      for (let y = 0; y < n; y++) {
        for (let x = 0; x < n; x++) {
          if (!m[y][x]) continue;
          if (!on(y - 1, x)) { g.moveTo(x * cell, y * cell); g.lineTo((x + 1) * cell, y * cell); }
          if (!on(y + 1, x)) { g.moveTo(x * cell, (y + 1) * cell); g.lineTo((x + 1) * cell, (y + 1) * cell); }
          if (!on(y, x - 1)) { g.moveTo(x * cell, y * cell); g.lineTo(x * cell, (y + 1) * cell); }
          if (!on(y, x + 1)) { g.moveTo((x + 1) * cell, y * cell); g.lineTo((x + 1) * cell, (y + 1) * cell); }
        }
      }
    }

    function pairStats(a, b) {
      return d.corpus.pairs[a + '|' + b] || d.corpus.pairs[b + '|' + a] || null;
    }

    function render() {
      root.querySelectorAll('.segmented').forEach((box) => {
        box.querySelectorAll('.tab').forEach((t) => {
          t.setAttribute('aria-pressed', String(t.dataset.rule === choice[box.dataset.role]));
          t.setAttribute('aria-selected', String(t.dataset.rule === choice[box.dataset.role]));
        });
      });
      const size = Math.round(canvas.clientWidth * dpr()) || 340;
      if (canvas.width !== size) { canvas.width = size; canvas.height = size; }
      const cell = size / n;
      g.imageSmoothingEnabled = false;
      g.drawImage(crop, 0, 0, size, size);
      g.lineCap = 'square';
      g.lineWidth = Math.max(2, 3 * dpr());
      g.strokeStyle = COLOUR.gt;
      edges(choice.gt, cell);
      g.stroke();
      g.setLineDash(choice.pred === choice.gt ? [] : [cell / 3, cell / 4]);
      g.strokeStyle = COLOUR.pred;
      edges(choice.pred, cell);
      g.stroke();
      g.setLineDash([]);
      // Sub-pixel centre: pixel (i, j) spans [i, i+1), so the centre sits at x + 0.5.
      const cx = (d.centre[0] + 0.5) * cell;
      const cy = (d.centre[1] + 0.5) * cell;
      const arm = cell * 0.45;
      g.strokeStyle = '#fff';
      g.lineWidth = Math.max(1.5, 2 * dpr());
      g.beginPath();
      g.moveTo(cx - arm, cy); g.lineTo(cx + arm, cy);
      g.moveTo(cx, cy - arm); g.lineTo(cx, cy + arm);
      g.stroke();

      const a = grid[choice.pred];
      const b = grid[choice.gt];
      let inter = 0;
      let union = 0;
      for (let y = 0; y < n; y++) {
        for (let x = 0; x < n; x++) {
          if (a[y][x] && b[y][x]) inter++;
          if (a[y][x] || b[y][x]) union++;
        }
      }
      const iou = union ? inter / union : 0;
      root.querySelector('[data-out="iou"]').textContent = iou.toFixed(2);
      root.querySelector('[data-out="target"]').textContent =
        'A prediction equal to the ' + NAME[choice.pred] + ' mask (' + area(choice.pred) + ' px) scored against the ' +
        NAME[choice.gt] + ' mask (' + area(choice.gt) + ' px).';
      const corpusEl = root.querySelector('[data-out="corpus"]');
      const stats = choice.pred === choice.gt ? null : pairStats(choice.pred, choice.gt);
      if (!stats) {
        corpusEl.textContent = 'Same rule on both sides: IoU is 1 by construction.';
        return;
      }
      const share = (stats.below_05 * 100).toFixed(1) + '%';
      corpusEl.replaceChildren(
        'Across ' + d.corpus.n_targets.toLocaleString('en-US') + ' FAINT-512 targets: median IoU ' +
          stats.median.toFixed(3) + ' (p10–p90 ' + stats.p10.toFixed(2) + '–' + stats.p90.toFixed(2) + '); ',
        Object.assign(document.createElement('span'), { className: stats.below_05 > 0.5 ? 'fail' : '', textContent: share }),
        ' of them fall below IoU 0.5.' +
          (choice.pred === 'sigma3' || choice.gt === 'sigma3'
            ? ' The 3σ rule leaves ' + (d.corpus.empty_rate.sigma3 * 100).toFixed(1) + '% of visible targets with an empty mask.'
            : ''));
    }

    new ResizeObserver(render).observe(canvas);
    render();
  }

  // ------------------------------------------------------------------ start
  function start() {
    setupCopy();
    const player = document.getElementById('player');
    if (player) setupPlayer(player);
    const explorer = document.getElementById('explorer-widget');
    if (explorer) setupExplorer(explorer);
    const masks = document.getElementById('maskview');
    if (masks) setupMasks(masks);
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start);
  else start();
})();
