/**
 * YapShift Native Three.js 3D Workbench Engine (app-engine.js v33.2)
 * - Phase 1: Shader material cache (anti-leak), background tab pause, real GLB progress, mobile DPR cap
 * - Phase 2A: Real-time Split-Screen Wipe (setScissor dual-pass), independent L/R shader selection,
 *   and offscreen WebGLRenderTarget crossfade (Wireframe -> Clay auto-transition & manual smooth blends)
 * - Phase 2B (v33.2): Safe-zone clamped CAD Leader Lines (Top-12 volume priority, tight model framing,
 *   zero UI panel overlap, clean part names)
 */
import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { DRACOLoader } from 'three/addons/loaders/DRACOLoader.js';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';
import { SceneGraphMath } from './scene-math.js';

const EventBus = {
  listeners: {},
  on(event, fn) { (this.listeners[event] = this.listeners[event] || []).push(fn); },
  emit(event, payload) { (this.listeners[event] || []).forEach(fn => fn(payload)); }
};

function easeOutCubic(t) {
  return 1 - Math.pow(1 - t, 3);
}

function easeInOutCubic(t) {
  return t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
}

function easeOutBack(t, overshoot = 1.25) {
  const c3 = overshoot + 1;
  return 1 + c3 * Math.pow(t - 1, 3) + overshoot * Math.pow(t - 1, 2);
}

/**
 * Offscreen Dual-RenderTarget Crossfade Renderer
 */
class SplitCrossfadeRenderer {
  constructor(renderer, cfg) {
    this.renderer = renderer;
    const capDpr = window.innerWidth < 768 ? Math.min(cfg.renderer.maxPixelRatio, 1.5) : cfg.renderer.maxPixelRatio;
    const dpr = Math.min(window.devicePixelRatio || 1, capDpr);
    const w = Math.max(1, Math.floor(window.innerWidth * dpr));
    const h = Math.max(1, Math.floor(window.innerHeight * dpr));

    const rtOpts = {
      minFilter: THREE.LinearFilter,
      magFilter: THREE.LinearFilter,
      format: THREE.RGBAFormat,
      depthBuffer: true,
      stencilBuffer: false
    };
    this.rtA = new THREE.WebGLRenderTarget(w, h, rtOpts);
    this.rtB = new THREE.WebGLRenderTarget(w, h, rtOpts);

    this.quadScene = new THREE.Scene();
    this.quadCam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);

    this.quadMat = new THREE.ShaderMaterial({
      uniforms: {
        tFrom: { value: this.rtA.texture },
        tTo:   { value: this.rtB.texture },
        uMix:  { value: 0.0 }
      },
      vertexShader: `
        varying vec2 vUv;
        void main() {
          vUv = uv;
          gl_Position = vec4(position.xy, 0.0, 1.0);
        }
      `,
      fragmentShader: `
        uniform sampler2D tFrom;
        uniform sampler2D tTo;
        uniform float uMix;
        varying vec2 vUv;

        void main() {
          vec4 cA = texture2D(tFrom, vUv);
          vec4 cB = texture2D(tTo, vUv);
          gl_FragColor = mix(cA, cB, uMix);
          #include <tonemapping_fragment>
          #include <colorspace_fragment>
        }
      `,
      transparent: true,
      depthTest: false,
      depthWrite: false
    });

    const quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), this.quadMat);
    quad.frustumCulled = false;
    this.quadScene.add(quad);
  }

  resize(width, height, pixelRatio) {
    const rw = Math.max(1, Math.floor(width * pixelRatio));
    const rh = Math.max(1, Math.floor(height * pixelRatio));
    this.rtA.setSize(rw, rh);
    this.rtB.setSize(rw, rh);
  }

  renderCrossfade(renderFromFn, renderToFn, mixT, scissorRect) {
    const prevTarget = this.renderer.getRenderTarget();
    const prevScissorTest = this.renderer.getScissorTest();
    const prevClearAlpha = this.renderer.getClearAlpha();

    this.renderer.setScissorTest(false);
    this.renderer.setClearColor(0x000000, 0);

    this.renderer.setRenderTarget(this.rtA);
    this.renderer.clear(true, true, false);
    renderFromFn();

    this.renderer.setRenderTarget(this.rtB);
    this.renderer.clear(true, true, false);
    renderToFn();

    this.renderer.setRenderTarget(prevTarget);
    this.renderer.setClearAlpha(prevClearAlpha);
    if (scissorRect) {
      this.renderer.setScissorTest(true);
      this.renderer.setScissor(scissorRect.x, scissorRect.y, scissorRect.w, scissorRect.h);
    } else {
      this.renderer.setScissorTest(prevScissorTest);
    }

    this.quadMat.uniforms.uMix.value = mixT;
    this.renderer.render(this.quadScene, this.quadCam);
  }
}

/**
 * Offscreen Silhouette Mask Outline Renderer (Three.js r170)
 */
class SilhouetteOutlineRenderer {
  constructor(renderer, cfg) {
    this.renderer = renderer;
    const capDpr = window.innerWidth < 768 ? Math.min(cfg.renderer.maxPixelRatio, 1.5) : cfg.renderer.maxPixelRatio;
    const dpr = Math.min(window.devicePixelRatio || 1, capDpr);
    const w = Math.max(1, Math.floor(window.innerWidth * dpr));
    const h = Math.max(1, Math.floor(window.innerHeight * dpr));

    this.maskRT = new THREE.WebGLRenderTarget(w, h, {
      minFilter: THREE.LinearFilter,
      magFilter: THREE.LinearFilter,
      format: THREE.RGBAFormat,
      depthBuffer: true,
      stencilBuffer: false
    });

    this.maskScene = new THREE.Scene();
    this.maskScene.matrixWorldAutoUpdate = false;

    this.maskMaterial = new THREE.MeshBasicMaterial({
      color: 0xffffff,
      side: THREE.DoubleSide,
      toneMapped: false
    });

    this.maskMesh = new THREE.Mesh(new THREE.BufferGeometry(), this.maskMaterial);
    this.maskMesh.matrixAutoUpdate = false;
    this.maskMesh.matrixWorldAutoUpdate = false;
    this.maskMesh.frustumCulled = false;
    this.maskScene.add(this.maskMesh);

    this.compositeScene = new THREE.Scene();
    this.compositeCam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);

    this.compositeMaterial = new THREE.ShaderMaterial({
      uniforms: {
        tMask: { value: this.maskRT.texture },
        uTexelSize: { value: new THREE.Vector2(1 / window.innerWidth, 1 / window.innerHeight) },
        uOutlinePx: { value: cfg.interaction.hoverOutlinePx },
        uColor: { value: new THREE.Color(cfg.interaction.hoverOutlineColor) },
        uOpacity: { value: cfg.interaction.hoverOutlineOpacity }
      },
      vertexShader: `
        varying vec2 vUv;
        void main() {
          vUv = uv;
          gl_Position = vec4(position.xy, 0.0, 1.0);
        }
      `,
      fragmentShader: `
        uniform sampler2D tMask;
        uniform vec2 uTexelSize;
        uniform float uOutlinePx;
        uniform vec3 uColor;
        uniform float uOpacity;
        varying vec2 vUv;

        void main() {
          float center = texture2D(tMask, vUv).r;
          if (center > 0.5) discard;

          vec2 r = uTexelSize * uOutlinePx;
          float maxN = 0.0;

          for (int i = 0; i < 12; i++) {
            float angle = float(i) * 0.52359878;
            vec2 offset = vec2(cos(angle), sin(angle)) * r;
            maxN = max(maxN, texture2D(tMask, vUv + offset).r);
          }

          float edge = smoothstep(0.15, 0.85, maxN) * (1.0 - center);
          if (edge < 0.02) discard;

          gl_FragColor = vec4(uColor, edge * uOpacity);
        }
      `,
      transparent: true,
      depthTest: false,
      depthWrite: false,
      toneMapped: false
    });

    const quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), this.compositeMaterial);
    quad.frustumCulled = false;
    this.compositeScene.add(quad);
  }

  resize(width, height, pixelRatio) {
    const rw = Math.max(1, Math.floor(width * pixelRatio));
    const rh = Math.max(1, Math.floor(height * pixelRatio));
    this.maskRT.setSize(rw, rh);
    this.compositeMaterial.uniforms.uTexelSize.value.set(1 / width, 1 / height);
  }

  renderOverlay(hoveredMesh, camera) {
    if (!hoveredMesh || !hoveredMesh.visible || !hoveredMesh.geometry) return;

    hoveredMesh.updateWorldMatrix(true, false);
    this.maskMesh.geometry = hoveredMesh.geometry;
    this.maskMesh.matrixWorld.copy(hoveredMesh.matrixWorld);

    const prevTarget = this.renderer.getRenderTarget();
    const prevAutoClear = this.renderer.autoClear;
    const prevClearAlpha = this.renderer.getClearAlpha();

    this.renderer.setRenderTarget(this.maskRT);
    this.renderer.setClearColor(0x000000, 0);
    this.renderer.clear(true, true, false);
    this.renderer.render(this.maskScene, camera);

    this.renderer.setRenderTarget(prevTarget);
    this.renderer.autoClear = false;
    this.renderer.render(this.compositeScene, this.compositeCam);

    this.renderer.autoClear = prevAutoClear;
    this.renderer.setClearAlpha(prevClearAlpha);
  }
}

/**
 * Phase 2B (v33.2): Safe-Zone Clamped CAD Dynamic Leader Lines & Callout System
 * - Hover Mode: 3D-anchored 45° leader line to floating badge
 * - All Callouts Mode: Tight model-framed L/R columns strictly inside central safe zone,
 *   capped at Top 6 major parts per side by volume (12 max) for clean industrial blueprint clarity
 */
const CADLeaderOverlay = {
  svg: null,
  labelsRoot: null,
  pool: [],
  boundAssetId: null,
  calloutsEnabled: false,
  tmpVec: new THREE.Vector3(),
  tmpCenter: new THREE.Vector3(),
  svgNS: 'http://www.w3.org/2000/svg',

  init() {
    this.svg = document.getElementById('cad-leader-svg');
    this.labelsRoot = document.getElementById('cad-leader-labels');
  },

  cleanPartName(raw) {
    return String(raw || '').replace(/\s+0$/, '').trim();
  },

  setAllCallouts(enabled) {
    this.calloutsEnabled = Boolean(enabled);
    if (!this.calloutsEnabled) this.hideAll();
  },

  rebuildPool(ctx) {
    if (!this.svg || !this.labelsRoot) return;
    this.svg.innerHTML = '';
    this.labelsRoot.innerHTML = '';
    this.pool = [];
    this.boundAssetId = ctx ? ctx.asset.id : null;
    if (!ctx || ctx.parts.length <= 1) return;

    ctx.parts.forEach((p, idx) => {
      const g = document.createElementNS(this.svgNS, 'g');
      g.style.display = 'none';

      const line = document.createElementNS(this.svgNS, 'polyline');
      line.setAttribute('fill', 'none');
      line.setAttribute('stroke-width', '1');
      line.setAttribute('stroke-linecap', 'round');
      line.setAttribute('stroke-linejoin', 'round');

      const dot = document.createElementNS(this.svgNS, 'circle');
      dot.setAttribute('r', '2.4');

      const ring = document.createElementNS(this.svgNS, 'circle');
      ring.setAttribute('r', '5.2');
      ring.setAttribute('fill', 'none');
      ring.setAttribute('stroke-width', '0.8');

      g.appendChild(line);
      g.appendChild(ring);
      g.appendChild(dot);
      this.svg.appendChild(g);

      const cleanName = this.cleanPartName(p.name);
      const badge = document.createElement('button');
      badge.type = 'button';
      badge.dataset.action = 'isolate-part';
      badge.dataset.idx = String(idx);
      badge.className = 'cad-callout-badge pointer-events-auto hidden';
      badge.innerHTML = `<span class="cad-idx">#${String(idx + 1).padStart(2, '0')}</span><span class="cad-name">${cleanName}</span>`;
      this.labelsRoot.appendChild(badge);

      this.pool.push({ idx, g, line, dot, ring, badge, smoothY: null });
    });
  },

  hideAll() {
    for (let i = 0; i < this.pool.length; i++) {
      const item = this.pool[i];
      item.g.style.display = 'none';
      item.badge.classList.add('hidden');
      item.badge.classList.remove('is-active');
    }
  },

  solveColumnY(items, minY, maxY, minGap) {
    if (!items.length) return;
    items.sort((a, b) => a.sy - b.sy);
    for (let i = 0; i < items.length; i++) {
      items[i].targetY = Math.max(minY, Math.min(maxY, items[i].sy));
    }
    for (let i = 1; i < items.length; i++) {
      if (items[i].targetY < items[i - 1].targetY + minGap) {
        items[i].targetY = items[i - 1].targetY + minGap;
      }
    }
    const last = items.length - 1;
    if (items[last].targetY > maxY) {
      items[last].targetY = maxY;
      for (let i = last - 1; i >= 0; i--) {
        if (items[i].targetY > items[i + 1].targetY - minGap) {
          items[i].targetY = items[i + 1].targetY - minGap;
        }
      }
    }
  },

  projectPart(part, camera, w, h) {
    this.tmpVec.copy(part.localBoxCenter).applyMatrix4(part.mesh.matrixWorld);
    this.tmpVec.project(camera);
    if (this.tmpVec.z > 1) return null;
    return {
      sx: (this.tmpVec.x * 0.5 + 0.5) * w,
      sy: (-this.tmpVec.y * 0.5 + 0.5) * h
    };
  },

  update(ctx, camera, drawerOpen) {
    if (!this.svg || !this.labelsRoot) return;
    if (!ctx || !ctx.ready || ctx.parts.length <= 1 || ctx.focusedPartIdx !== null) {
      this.hideAll();
      return;
    }

    if (this.boundAssetId !== ctx.asset.id) {
      this.rebuildPool(ctx);
    }

    const w = window.innerWidth;
    const h = window.innerHeight;
    const hoveredIdx = ctx.hoveredPartIdx;

    // Central safe zone boundaries (strictly avoiding Left Assets card & Right SPECS drawer)
    const safeLeft = w >= 768 ? 296 : 16;
    const safeRight = (drawerOpen && w >= 768) ? (w - 360) : (w - 20);
    const badgeBudgetW = 168; // max width of a callout badge

    // Mode 1: Single Hover 45° CAD Leader Line (default when CALLOUTS is OFF)
    if (!this.calloutsEnabled) {
      this.hideAll();
      if (hoveredIdx === null || !this.pool[hoveredIdx]) return;

      const part = ctx.parts[hoveredIdx];
      const item = this.pool[hoveredIdx];
      const proj = this.projectPart(part, camera, w, h);
      if (!proj) return;

      const goLeft = proj.sx > safeRight - badgeBudgetW - 56;
      const dx = goLeft ? -26 : 26;
      const dy = proj.sy < 120 ? 22 : -22;
      const elbowX = proj.sx + dx;
      const elbowY = proj.sy + dy;
      const endX = elbowX + (goLeft ? -32 : 32);

      item.g.style.display = 'block';
      item.line.setAttribute('points', `${proj.sx.toFixed(1)},${proj.sy.toFixed(1)} ${elbowX.toFixed(1)},${elbowY.toFixed(1)} ${endX.toFixed(1)},${elbowY.toFixed(1)}`);
      item.line.setAttribute('stroke', 'rgba(255, 75, 75, 0.92)');
      item.line.setAttribute('stroke-width', '1.15');
      item.dot.setAttribute('cx', proj.sx.toFixed(1));
      item.dot.setAttribute('cy', proj.sy.toFixed(1));
      item.dot.setAttribute('fill', '#ff4b4b');
      item.ring.setAttribute('cx', proj.sx.toFixed(1));
      item.ring.setAttribute('cy', proj.sy.toFixed(1));
      item.ring.setAttribute('stroke', 'rgba(255, 75, 75, 0.55)');

      item.badge.classList.remove('hidden');
      item.badge.classList.add('is-active');
      item.badge.style.transform = goLeft
        ? `translate3d(${(endX - 6).toFixed(1)}px, ${elbowY.toFixed(1)}px, 0) translate(-100%, -50%)`
        : `translate3d(${(endX + 6).toFixed(1)}px, ${elbowY.toFixed(1)}px, 0) translate(0%, -50%)`;
      return;
    }

    // Mode 2: Full Callouts (Tight Model-Framed Top-12 Major Parts, Zero Overlap with Panels)
    this.tmpCenter.set(0, 0, 0).applyMatrix4(ctx.spinPivot.matrixWorld).project(camera);
    const centerX = (this.tmpCenter.x * 0.5 + 0.5) * w;

    const minY = 104;
    const maxY = h - 118;
    const minGap = 34;
    const maxPerSide = Math.min(6, Math.max(3, Math.floor((maxY - minY) / minGap)));

    const leftItems = [];
    const rightItems = [];
    const hysteresis = 24;
    let modelMinX = centerX;
    let modelMaxX = centerX;

    for (let i = 0; i < ctx.parts.length; i++) {
      const part = ctx.parts[i];
      if (!part.mesh.visible) continue;
      const proj = this.projectPart(part, camera, w, h);
      if (!proj) continue;

      if (proj.sx < modelMinX) modelMinX = proj.sx;
      if (proj.sx > modelMaxX) modelMaxX = proj.sx;

      let side = part.lastSide;
      if (!side) {
        side = proj.sx < centerX ? 'left' : 'right';
      } else if (side === 'left' && proj.sx > centerX + hysteresis) {
        side = 'right';
      } else if (side === 'right' && proj.sx < centerX - hysteresis) {
        side = 'left';
      }
      part.lastSide = side;

      const entry = { idx: i, part, sx: proj.sx, sy: proj.sy, volume: part.volume || 1, targetY: proj.sy };
      if (side === 'left') leftItems.push(entry);
      else rightItems.push(entry);
    }

    // Compute tight left/right leader endpoints clamped strictly inside [safeLeft + badgeW, safeRight - badgeW]
    const minLeftLineX = safeLeft + badgeBudgetW;
    const maxRightLineX = safeRight - badgeBudgetW;
    const leftLineX = Math.max(minLeftLineX, Math.min(centerX - 70, modelMinX - 52));
    const rightLineX = Math.min(maxRightLineX, Math.max(centerX + 70, modelMaxX + 52));

    // Keep only Top major parts per side by volume (always prioritizing hovered part)
    const capColumn = (arr) => {
      if (arr.length <= maxPerSide) return arr;
      arr.sort((a, b) => (b.idx === hoveredIdx ? 1e9 : b.volume) - (a.idx === hoveredIdx ? 1e9 : a.volume));
      return arr.slice(0, maxPerSide);
    };

    const finalLeft = capColumn(leftItems);
    const finalRight = capColumn(rightItems);

    this.solveColumnY(finalLeft, minY, maxY, minGap);
    this.solveColumnY(finalRight, minY, maxY, minGap);

    this.hideAll();

    const drawSide = (entries, isLeft) => {
      const lineX = isLeft ? leftLineX : rightLineX;
      for (let i = 0; i < entries.length; i++) {
        const e = entries[i];
        const item = this.pool[e.idx];
        if (!item) continue;

        item.smoothY = item.smoothY === null ? e.targetY : item.smoothY + (e.targetY - item.smoothY) * 0.24;
        const ly = item.smoothY;
        const isHot = hoveredIdx === e.idx;

        const stub = 18;
        const elbowX = isLeft ? Math.min(e.sx - 12, lineX + stub) : Math.max(e.sx + 12, lineX - stub);

        item.g.style.display = 'block';
        item.line.setAttribute('points', `${e.sx.toFixed(1)},${e.sy.toFixed(1)} ${elbowX.toFixed(1)},${ly.toFixed(1)} ${lineX.toFixed(1)},${ly.toFixed(1)}`);
        item.line.setAttribute('stroke', isHot ? 'rgba(255, 75, 75, 0.95)' : 'rgba(244, 244, 245, 0.28)');
        item.line.setAttribute('stroke-width', isHot ? '1.3' : '0.9');

        item.dot.setAttribute('cx', e.sx.toFixed(1));
        item.dot.setAttribute('cy', e.sy.toFixed(1));
        item.dot.setAttribute('fill', isHot ? '#ff4b4b' : 'rgba(244, 244, 245, 0.72)');

        item.ring.setAttribute('cx', e.sx.toFixed(1));
        item.ring.setAttribute('cy', e.sy.toFixed(1));
        item.ring.setAttribute('stroke', isHot ? 'rgba(255, 75, 75, 0.55)' : 'rgba(244, 244, 245, 0.16)');

        item.badge.classList.remove('hidden');
        item.badge.classList.toggle('is-active', isHot);
        item.badge.style.transform = isLeft
          ? `translate3d(${(lineX - 5).toFixed(1)}px, ${ly.toFixed(1)}px, 0) translate(-100%, -50%)`
          : `translate3d(${(lineX + 5).toFixed(1)}px, ${ly.toFixed(1)}px, 0) translate(0%, -50%)`;
      }
    };

    drawSide(finalLeft, true);
    drawSide(finalRight, false);
  }
};

/**
 * Anime.js UI Motion Choreography Helpers
 */
const MotionFX = {
  playHeroEntrance() {
    if (typeof window.anime !== 'function') return;
    window.anime({
      targets: '#hero-overlay .hero-stagger, #hero-features .arch-card',
      translateY: [22, 0],
      opacity: [0, 1],
      duration: 760,
      delay: window.anime.stagger(65, { start: 80 }),
      easing: 'easeOutExpo'
    });
  },

  playWorkbenchEntrance() {
    if (typeof window.anime !== 'function') return;
    window.anime({
      targets: '.hud-stagger',
      translateY: [16, 0],
      opacity: [0, 1],
      duration: 620,
      delay: window.anime.stagger(75),
      easing: 'easeOutExpo'
    });
  },

  animateCounter(el, targetValue) {
    if (!el) return;
    if (typeof window.anime !== 'function') {
      el.textContent = targetValue.toLocaleString();
      return;
    }
    const obj = { val: 0 };
    window.anime({
      targets: obj,
      val: targetValue,
      round: 1,
      duration: 650,
      easing: 'easeOutExpo',
      update: () => { el.textContent = Math.round(obj.val).toLocaleString(); }
    });
  },

  staggerSubpartRows() {
    if (typeof window.anime !== 'function') return;
    window.anime({
      targets: '#subpart-list .part-row',
      translateX: [12, 0],
      opacity: [0, 1],
      duration: 420,
      delay: window.anime.stagger(18),
      easing: 'easeOutExpo'
    });
  }
};

/**
 * Anime.js-Inspired Kinetic Wave Grid, Click Shockwaves & Counter-Rotating Orbital Reticle
 */
const AnimeGridStage = {
  canvas: null, ctx: null, w: 0, h: 0, dpr: 1,
  mouse: { x: -9999, y: -9999, tx: -9999, ty: -9999 },
  accentRGB: '255, 75, 75',
  explodeT: 0, targetExplodeT: 0,
  shockwaves: [],
  lastFrame: 0,
  isPaused: false,

  init() {
    const cfg = window.PortfolioConfig;
    this.accentRGB = cfg.theme.accentRGB;
    this.canvas = document.getElementById('anime-bg-canvas');
    if (!this.canvas) return;
    this.ctx = this.canvas.getContext('2d', { alpha: true });
    this.resize();
    window.addEventListener('resize', () => this.resize());
    window.addEventListener('mousemove', (e) => {
      this.mouse.tx = e.clientX;
      this.mouse.ty = e.clientY;
    }, { passive: true });
    document.addEventListener('visibilitychange', () => {
      this.isPaused = document.hidden;
    });
    requestAnimationFrame((t) => this.loop(t));
  },

  resize() {
    if (!this.canvas) return;
    const maxDpr = window.PortfolioConfig.background.maxDevicePixelRatio;
    this.dpr = Math.min(window.devicePixelRatio || 1, maxDpr);
    this.w = window.innerWidth;
    this.h = window.innerHeight;
    this.canvas.width = Math.floor(this.w * this.dpr);
    this.canvas.height = Math.floor(this.h * this.dpr);
    this.ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
  },

  setAccent(rgb) { this.accentRGB = rgb || window.PortfolioConfig.theme.accentRGB; },
  setExplodeProgress(t) { this.targetExplodeT = Math.max(0, Math.min(1, t)); },

  pulseShockwave(x, y) {
    this.shockwaves.push({
      x: x !== undefined ? x : this.w * 0.5,
      y: y !== undefined ? y : this.h * 0.5,
      r: 8,
      alpha: 0.65
    });
    if (this.shockwaves.length > 4) this.shockwaves.shift();
  },

  loop(now) {
    requestAnimationFrame((t) => this.loop(t));
    if (this.isPaused) return;
    const bgCfg = window.PortfolioConfig.background;
    if (now - this.lastFrame < bgCfg.frameIntervalMs) return;
    this.lastFrame = now;

    this.mouse.x += (this.mouse.tx - this.mouse.x) * 0.16;
    this.mouse.y += (this.mouse.ty - this.mouse.y) * 0.16;
    this.explodeT += (this.targetExplodeT - this.explodeT) * 0.12;
    this.draw(bgCfg, now);
  },

  draw(bgCfg, now) {
    const ctx = this.ctx, w = this.w, h = this.h;
    if (!ctx) return;
    ctx.clearRect(0, 0, w, h);

    const cx = w * 0.5, cy = h * 0.5;
    const rgb = this.accentRGB;

    const studioGlow = ctx.createRadialGradient(cx, cy, 30, cx, cy, Math.max(w, h) * 0.54);
    studioGlow.addColorStop(0, `rgba(${rgb}, ${0.065 + this.explodeT * 0.04})`);
    studioGlow.addColorStop(0.5, 'rgba(255, 255, 255, 0.014)');
    studioGlow.addColorStop(1, 'rgba(0, 0, 0, 0)');
    ctx.fillStyle = studioGlow;
    ctx.fillRect(0, 0, w, h);

    for (let i = this.shockwaves.length - 1; i >= 0; i--) {
      const sw = this.shockwaves[i];
      sw.r += bgCfg.shockwaveSpeed;
      sw.alpha = Math.max(0, 0.65 * (1 - sw.r / bgCfg.shockwaveMaxRadius));
      if (sw.alpha <= 0.01) {
        this.shockwaves.splice(i, 1);
        continue;
      }
      ctx.strokeStyle = `rgba(${rgb}, ${sw.alpha * 0.55})`;
      ctx.lineWidth = 1.2;
      ctx.beginPath();
      ctx.arc(sw.x, sw.y, sw.r, 0, Math.PI * 2);
      ctx.stroke();
    }

    const spacing = bgCfg.gridSpacing;
    const majorStep = bgCfg.majorCrosshairStep;
    const cols = Math.ceil(w / spacing);
    const rows = Math.ceil(h / spacing);
    const mx = this.mouse.x, my = this.mouse.y;
    const interactR = bgCfg.magneticRadius;
    const interactR2 = interactR * interactR;
    const baseCross = bgCfg.crosshairBaseSize;
    const dotSize = bgCfg.dotBaseRadius * 1.85;
    const wavePhase = now * bgCfg.ambientWaveSpeed;
    const activeNodes = [];

    ctx.beginPath();
    for (let r = 0; r <= rows; r++) {
      const baseY = r * spacing;
      const dy = baseY - my;
      const dy2 = dy * dy;
      for (let c = 0; c <= cols; c++) {
        if (r % majorStep === 0 && c % majorStep === 0) continue;
        const baseX = c * spacing;
        const dx = baseX - mx;
        const d2 = dx * dx + dy2;
        if (d2 < interactR2) {
          activeNodes.push({ baseX, baseY, dx, dy, dist: Math.sqrt(d2), isMajor: false, r, c });
        } else {
          ctx.rect(baseX - dotSize * 0.5, baseY - dotSize * 0.5, dotSize, dotSize);
        }
      }
    }
    ctx.fillStyle = `rgba(244, 244, 245, ${bgCfg.minorBaseAlpha})`;
    ctx.fill();

    ctx.beginPath();
    for (let r = 0; r <= rows; r += majorStep) {
      const baseY = r * spacing;
      const dy = baseY - my;
      const dy2 = dy * dy;
      for (let c = 0; c <= cols; c += majorStep) {
        const baseX = c * spacing;
        const dx = baseX - mx;
        const d2 = dx * dx + dy2;
        if (d2 < interactR2) {
          activeNodes.push({ baseX, baseY, dx, dy, dist: Math.sqrt(d2), isMajor: true, r, c });
        } else {
          ctx.moveTo(baseX - baseCross, baseY); ctx.lineTo(baseX + baseCross, baseY);
          ctx.moveTo(baseX, baseY - baseCross); ctx.lineTo(baseX, baseY + baseCross);
        }
      }
    }
    ctx.strokeStyle = `rgba(244, 244, 245, ${bgCfg.majorBaseAlpha})`;
    ctx.lineWidth = 1;
    ctx.stroke();

    for (let i = 0; i < activeNodes.length; i++) {
      const n = activeNodes[i];
      const mix = 1 - n.dist / interactR;
      const wave = 0.5 + 0.5 * Math.sin((n.r + n.c) * bgCfg.ambientWaveFrequency - wavePhase);
      const push = mix * mix * bgCfg.magneticPushStrength;
      const px = n.dist > 1 ? n.baseX + (n.dx / n.dist) * push : n.baseX;
      const py = n.dist > 1 ? n.baseY + (n.dy / n.dist) * push : n.baseY;
      const alpha = (n.isMajor ? bgCfg.majorBaseAlpha : bgCfg.minorBaseAlpha) +
        mix * bgCfg.hoverAlphaBoost + wave * bgCfg.ambientWaveAlphaBoost;

      if (n.isMajor) {
        const s = baseCross + mix * 2.2;
        ctx.strokeStyle = mix > 0.18 ? `rgba(${rgb}, ${alpha})` : `rgba(244, 244, 245, ${alpha})`;
        ctx.beginPath();
        ctx.moveTo(px - s, py); ctx.lineTo(px + s, py);
        ctx.moveTo(px, py - s); ctx.lineTo(px, py + s);
        ctx.stroke();
      } else {
        ctx.fillStyle = mix > 0.22 ? `rgba(${rgb}, ${alpha})` : `rgba(244, 244, 245, ${alpha})`;
        ctx.beginPath();
        ctx.arc(px, py, bgCfg.dotBaseRadius + mix * 1.15, 0, Math.PI * 2);
        ctx.fill();
      }
    }

    const rMain = Math.min(w, h) * (bgCfg.reticleRadiusRatio + this.explodeT * bgCfg.reticleExplodeExpand);
    const rotA = now * bgCfg.reticleRotationSpeed;
    const rotB = -now * bgCfg.reticleRotationSpeed * 1.6;

    ctx.strokeStyle = `rgba(255, 255, 255, ${0.05 + this.explodeT * 0.05})`;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.arc(cx, cy, rMain, 0, Math.PI * 2);
    ctx.stroke();

    ctx.beginPath();
    for (let k = 0; k < 36; k++) {
      const a = rotA + (k * Math.PI * 2) / 36;
      const tickLen = (k % 9 === 0) ? 7 : 3;
      const cos = Math.cos(a), sin = Math.sin(a);
      ctx.moveTo(cx + cos * rMain, cy + sin * rMain);
      ctx.lineTo(cx + cos * (rMain + tickLen), cy + sin * (rMain + tickLen));
    }
    ctx.strokeStyle = `rgba(255, 255, 255, ${0.09 + this.explodeT * 0.06})`;
    ctx.stroke();

    const rInner = rMain * 0.74;
    ctx.strokeStyle = `rgba(${rgb}, ${0.18 + this.explodeT * 0.14})`;
    ctx.lineWidth = 1.25;
    ctx.beginPath();
    ctx.arc(cx, cy, rInner, rotB - 0.55, rotB + 0.55);
    ctx.stroke();
    ctx.beginPath();
    ctx.arc(cx, cy, rInner, rotB + Math.PI - 0.55, rotB + Math.PI + 0.55);
    ctx.stroke();
  }
};

/**
 * Native Three.js Multi-Asset Engine with Kinetic 3D Physics, Split-Screen Wipe & CAD Callouts
 */
class ThreeStudioEngine {
  constructor() {
    const cfg = window.PortfolioConfig;
    const swCfg = cfg.splitWipe || {};
    this.container = document.getElementById('webgl-viewport');
    this.cache = new Map();
    this.activeAssetId = null;
    this.mode = 'radial';
    this.autoSpinEnabled = cfg.turntable.enabledByDefault;

    this.splitWipe = {
      enabled: false,
      ratio: swCfg.defaultRatio ?? 0.5,
      leftMode: swCfg.defaultLeftMode || 'rendered',
      rightMode: swCfg.initialRightMode || 'wire',
      activeSide: 'right',
      autoTimer: null,
      fade: null
    };

    this.initRendererAndScene(cfg);
    this.initLoaders(cfg);
    this.outlineRenderer = new SilhouetteOutlineRenderer(this.renderer, cfg);
    this.crossfadeRenderer = new SplitCrossfadeRenderer(this.renderer, cfg);
    this.bindViewportEvents();

    this.camTween = null;
    this.explodeTween = null;
    this.assemblyTween = null;
    this.clock = new THREE.Clock();
    this.elapsedTime = 0;
    this.userInteracting = false;
    this.spinResumeTimer = null;
    this.isDragging = false;
    this.pointerDownPos = { x: 0, y: 0 };

    this.isPaused = false;
    this.hasInteracted = false;
    document.addEventListener('visibilitychange', () => {
      this.isPaused = document.hidden;
      if (!this.isPaused) this.clock.getDelta();
    });

    this.raycaster = new THREE.Raycaster();
    this.pointerNDC = new THREE.Vector2();

    this.animate();
  }

  get activeCtx() { return this.cache.get(this.activeAssetId) || null; }

  initRendererAndScene(cfg) {
    const rCfg = cfg.renderer;
    this.renderer = new THREE.WebGLRenderer({
      antialias: true,
      alpha: true,
      preserveDrawingBuffer: false,
      powerPreference: 'high-performance'
    });
    const capDpr = window.innerWidth < 768 ? Math.min(rCfg.maxPixelRatio, 1.5) : rCfg.maxPixelRatio;
    const dpr = Math.min(window.devicePixelRatio || 1, capDpr);
    this.renderer.setPixelRatio(dpr);
    this.renderer.setSize(window.innerWidth, window.innerHeight);
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = rCfg.exposure;
    this.renderer.setClearColor(0x000000, 0);
    this.container.appendChild(this.renderer.domElement);

    this.scene = new THREE.Scene();

    const pmrem = new THREE.PMREMGenerator(this.renderer);
    this.envRenderTarget = pmrem.fromScene(new RoomEnvironment(), 0.04);
    this.scene.environment = this.envRenderTarget.texture;
    this.scene.environmentIntensity = rCfg.envIntensity;
    pmrem.dispose();

    this.lightRig = new THREE.Group();
    const keyLight = new THREE.DirectionalLight(0xfff4e8, rCfg.keyLightIntensity);
    keyLight.position.set(4.5, 6.5, 4.5);
    const rimLight = new THREE.DirectionalLight(0xb8c7e0, rCfg.rimLightIntensity);
    rimLight.position.set(-5.0, 3.0, -4.5);
    const fillLight = new THREE.HemisphereLight(0xe4e4e7, 0x09090b, rCfg.hemiLightIntensity);
    this.lightRig.add(keyLight, rimLight, fillLight);
    this.scene.add(this.lightRig);

    this.camera = new THREE.PerspectiveCamera(
      cfg.camera.fov,
      window.innerWidth / window.innerHeight,
      cfg.camera.near,
      cfg.camera.far
    );
    this.camera.position.set(2.4, 1.5, 2.8);

    this.controls = new OrbitControls(this.camera, this.renderer.domElement);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = cfg.camera.dampingFactor;
    this.controls.screenSpacePanning = true;

    this.controls.addEventListener('start', () => {
      this.userInteracting = true;
      this.camTween = null;
      if (this.spinResumeTimer) clearTimeout(this.spinResumeTimer);
    });
    this.controls.addEventListener('end', () => {
      this.syncBaseCameraDistance();
      if (this.spinResumeTimer) clearTimeout(this.spinResumeTimer);
      this.spinResumeTimer = setTimeout(() => {
        this.userInteracting = false;
      }, cfg.turntable.resumeAfterCameraIdleMs);
    });

    window.addEventListener('resize', () => {
      const nextCapDpr = window.innerWidth < 768 ? Math.min(rCfg.maxPixelRatio, 1.5) : rCfg.maxPixelRatio;
      const nextDpr = Math.min(window.devicePixelRatio || 1, nextCapDpr);
      this.camera.aspect = window.innerWidth / window.innerHeight;
      this.camera.updateProjectionMatrix();
      this.renderer.setPixelRatio(nextDpr);
      this.renderer.setSize(window.innerWidth, window.innerHeight);
      if (this.outlineRenderer) this.outlineRenderer.resize(window.innerWidth, window.innerHeight, nextDpr);
      if (this.crossfadeRenderer) this.crossfadeRenderer.resize(window.innerWidth, window.innerHeight, nextDpr);
    });
  }

  initLoaders(cfg) {
    this.gltfLoader = new GLTFLoader();
    const draco = new DRACOLoader();
    draco.setDecoderPath(cfg.renderer.dracoDecoderPath);
    this.gltfLoader.setDRACOLoader(draco);
  }

  refineUntexturedWhiteMaterials(root) {
    const rCfg = window.PortfolioConfig.renderer;
    if (!rCfg.untexturedTintHex) return;
    const tint = new THREE.Color(rCfg.untexturedTintHex);

    root.traverse((obj) => {
      if (!obj.isMesh || !obj.material) return;
      const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
      mats.forEach((m) => {
        if (!m || m.map) return;
        if (m.color && m.color.r > 0.94 && m.color.g > 0.94 && m.color.b > 0.94) {
          m.color.copy(tint);
          if (typeof m.roughness === 'number') m.roughness = rCfg.untexturedRoughness;
          if (typeof m.metalness === 'number') m.metalness = rCfg.untexturedMetalness;
          m.needsUpdate = true;
        }
      });
    });
  }

  bindViewportEvents() {
    const dom = this.renderer.domElement;
    const camCfg = window.PortfolioConfig.camera;

    dom.addEventListener('pointerdown', (e) => {
      if (!this.hasInteracted) {
        this.hasInteracted = true;
        EventBus.emit('engine:first-interact');
      }
      this.pointerDownPos = { x: e.clientX, y: e.clientY };
      this.isDragging = true;
      this.container.classList.add('is-orbiting');
      this.clearHover(false);
    });

    dom.addEventListener('pointermove', (e) => {
      if (this.isDragging) return;
      const ctx = this.activeCtx;
      if (!ctx || !ctx.ready || ctx.parts.length <= 1) return;

      const onlyWhenUnfocused = window.PortfolioConfig.cursor.showPartLabelOnlyWhenUnfocused;
      if (onlyWhenUnfocused && ctx.focusedPartIdx !== null) return;

      const hitIdx = this.raycastPartIndex(ctx, e.clientX, e.clientY);
      if (hitIdx !== null) this.hoverPart(hitIdx, false);
      else this.clearHover(false);
    });

    const endPointer = (e) => {
      if (!this.isDragging) return;
      this.isDragging = false;
      this.container.classList.remove('is-orbiting');

      const moved = Math.hypot(e.clientX - this.pointerDownPos.x, e.clientY - this.pointerDownPos.y);
      if (moved <= camCfg.dragClickThresholdPx && e.button === 0) {
        AnimeGridStage.pulseShockwave(e.clientX, e.clientY);
        const ctx = this.activeCtx;
        if (ctx && ctx.ready && ctx.parts.length > 1) {
          const hitIdx = this.raycastPartIndex(ctx, e.clientX, e.clientY);
          if (hitIdx !== null) this.selectSinglePartToFocus(hitIdx);
        }
      }
    };

    window.addEventListener('pointerup', endPointer);
    window.addEventListener('pointercancel', endPointer);
    dom.addEventListener('pointerleave', () => {
      if (!this.isDragging) this.clearHover(false);
    });
    dom.addEventListener('dblclick', () => this.recenter());
  }

  raycastPartIndex(ctx, clientX, clientY) {
    const rect = this.renderer.domElement.getBoundingClientRect();
    this.pointerNDC.x = ((clientX - rect.left) / rect.width) * 2 - 1;
    this.pointerNDC.y = -((clientY - rect.top) / rect.height) * 2 + 1;
    this.raycaster.setFromCamera(this.pointerNDC, this.camera);

    const visibleMeshes = ctx.parts.filter(p => p.mesh.visible).map(p => p.mesh);
    const hits = this.raycaster.intersectObjects(visibleMeshes, false);
    if (!hits.length) return null;

    const hitMesh = hits[0].object;
    const idx = ctx.meshToPartIdx.get(hitMesh);
    return idx !== undefined ? idx : null;
  }

  preloadAll(assets) {
    assets.forEach(asset => this.loadAsset(asset));
  }

  getReadyCount() {
    let n = 0;
    this.cache.forEach(ctx => { if (ctx.ready) n++; });
    return n;
  }

  loadAsset(asset) {
    if (this.cache.has(asset.id)) return this.cache.get(asset.id);

    const ctx = {
      asset, ready: false, error: null, spinPivot: null,
      parts: [], meshToPartIdx: new Map(), originalMaterials: new Map(),
      shaderCache: new Map(),
      collisionBadge: '', polys: 0, verts: 0,
      defaultCamPos: new THREE.Vector3(), defaultCamTarget: new THREE.Vector3(),
      baseCamDistance: 3.6, explodeVal: 0, shaderMode: 'rendered', lightDeg: 0,
      focusedPartIdx: null, hoveredPartIdx: null, savedPreFocusCam: null
    };
    this.cache.set(asset.id, ctx);

    this.gltfLoader.load(
      asset.modelUrl,
      (gltf) => {
        this.refineUntexturedWhiteMaterials(gltf.scene);
        const { spinPivot, normSphere } = SceneGraphMath.normalizeModel(gltf.scene);
        const stats = SceneGraphMath.measureGeometryStats(spinPivot);
        const analysis = SceneGraphMath.analyzeModelParts(spinPivot);

        ctx.spinPivot = spinPivot;
        ctx.parts = analysis.parts;
        ctx.collisionBadge = analysis.collisionBadge;
        ctx.polys = stats.tris;
        ctx.verts = stats.verts;
        asset.loadedPolys = stats.tris;

        const maxRadial = Math.max(1e-4, ...ctx.parts.map(p => p.radialDelta.length()));
        ctx.parts.forEach((p, idx) => {
          p.origScale = p.mesh.scale.clone();
          p.staggerOrder = p.radialDelta.length() / maxRadial;
          p.hoverSpringPos = 1.0;
          p.hoverSpringVel = 0.0;
          p.explodeProgress = 0.0;

          if (p.mesh.geometry) {
            if (!p.mesh.geometry.boundingBox) p.mesh.geometry.computeBoundingBox();
            const bb = p.mesh.geometry.boundingBox;
            p.localBoxCenter = bb ? bb.getCenter(new THREE.Vector3()) : new THREE.Vector3();
            const sz = bb ? bb.getSize(new THREE.Vector3()) : new THREE.Vector3(1, 1, 1);
            p.volume = Math.max(1e-6, sz.x * sz.y * sz.z);
          } else {
            p.localBoxCenter = new THREE.Vector3();
            p.volume = 1;
          }
          p.lastSide = null;

          ctx.meshToPartIdx.set(p.mesh, idx);
          ctx.originalMaterials.set(p.mesh, p.mesh.material);
        });

        const camCfg = window.PortfolioConfig.camera;
        const fovRad = THREE.MathUtils.degToRad(this.camera.fov);
        const dist = (normSphere.radius / Math.sin(fovRad * 0.5)) * camCfg.initialFramingMargin;
        const dir = new THREE.Vector3(0.68, 0.36, 0.85).normalize();

        ctx.defaultCamTarget.copy(normSphere.center);
        ctx.defaultCamPos.copy(normSphere.center).addScaledVector(dir, dist);
        ctx.baseCamDistance = dist;

        spinPivot.visible = (this.activeAssetId === asset.id);
        this.scene.add(spinPivot);
        ctx.ready = true;

        EventBus.emit('engine:preload-updated');
        if (this.activeAssetId === asset.id) {
          this.activateLoadedContext(ctx);
        }
      },
      (xhr) => {
        if (!xhr) return;
        const percent = xhr.lengthComputable && xhr.total > 0
          ? Math.min(99, Math.round((xhr.loaded / xhr.total) * 100))
          : null;
        EventBus.emit('engine:progress', {
          id: asset.id,
          percent,
          loadedMB: (xhr.loaded / (1024 * 1024)).toFixed(1)
        });
      },
      (err) => {
        ctx.error = `GLB NOT FOUND: ${asset.modelUrl}`;
        console.error('[ThreeStudioEngine] Failed to load model:', asset.modelUrl, err);
        EventBus.emit('engine:preload-updated');
        if (this.activeAssetId === asset.id) {
          EventBus.emit('engine:error', ctx.error);
        }
      }
    );

    return ctx;
  }

  triggerModelAssemblyEntrance(ctx) {
    const mCfg = window.PortfolioConfig.modelMotion;
    if (!mCfg.assemblyEntranceEnabled || !ctx || !ctx.ready) return;

    const now = performance.now();
    this.assemblyTween = {
      ctx,
      startTime: now,
      duration: mCfg.assemblyDurationMs,
      staggerSpan: mCfg.assemblyStaggerSpanMs,
      dropOffset: mCfg.assemblyDropOffset
    };

    ctx.parts.forEach(p => {
      p.mesh.scale.copy(p.origScale).multiplyScalar(0.01);
    });
  }

  activateLoadedContext(ctx) {
    this.resetModelState(ctx, false);
    const camCfg = window.PortfolioConfig.camera;
    this.controls.minDistance = ctx.baseCamDistance * camCfg.minDistanceFactor;
    this.controls.maxDistance = ctx.baseCamDistance * camCfg.maxDistanceFactor;
    this.camera.position.copy(ctx.defaultCamPos);
    this.controls.target.copy(ctx.defaultCamTarget);
    this.controls.update();

    this.triggerModelAssemblyEntrance(ctx);
    AnimeGridStage.pulseShockwave();
    EventBus.emit('engine:ready', ctx);
  }

  selectModel(asset) {
    const prevCtx = this.activeCtx;
    if (prevCtx && prevCtx.asset.id !== asset.id && prevCtx.ready) {
      this.resetModelState(prevCtx, false);
      prevCtx.spinPivot.visible = false;
    }

    this.activeAssetId = asset.id;
    this.mode = 'radial';
    this.clearHover(false);

    const targetCtx = this.loadAsset(asset);
    if (targetCtx.error) {
      EventBus.emit('engine:error', targetCtx.error);
      return;
    }

    if (targetCtx.ready) {
      targetCtx.spinPivot.visible = true;
      this.activateLoadedContext(targetCtx);
    } else {
      EventBus.emit('engine:loading', asset.modelUrl);
    }
  }

  resetModelState(ctx, animateCam = true) {
    if (!ctx || !ctx.ready) return;

    this.explodeTween = null;
    this.assemblyTween = null;
    this.clearHover(false);

    ctx.focusedPartIdx = null;
    ctx.savedPreFocusCam = null;
    ctx.parts.forEach(p => {
      p.mesh.visible = true;
      p.mesh.position.copy(p.origPos);
      p.mesh.scale.copy(p.origScale);
      p.hoverSpringPos = 1.0;
      p.hoverSpringVel = 0.0;
      p.explodeProgress = 0.0;
      p.lastSide = null;
    });

    ctx.explodeVal = 0;
    ctx.spinPivot.position.set(0, 0, 0);
    ctx.spinPivot.rotation.set(0, 0, 0);

    if (ctx.shaderMode !== 'rendered') {
      this.applyShaderModeToContext(ctx, 'rendered');
    }

    ctx.lightDeg = 0;
    this.rotateLight(0);

    if (animateCam) {
      this.tweenCameraTo(ctx.defaultCamPos, ctx.defaultCamTarget, window.PortfolioConfig.camera.transitionDurationMs);
    }
  }

  getZoomMultiplier(explodeVal) {
    const expCfg = window.PortfolioConfig.explosion;
    const factor = (parseFloat(explodeVal) || 0) / 100;
    return 1 + factor * (this.mode === 'linear' ? expCfg.cameraZoomLinear : expCfg.cameraZoomRadial);
  }

  syncBaseCameraDistance() {
    const ctx = this.activeCtx;
    if (!ctx || !ctx.ready || ctx.focusedPartIdx !== null) return;
    const curDist = this.camera.position.distanceTo(this.controls.target);
    ctx.baseCamDistance = curDist / this.getZoomMultiplier(ctx.explodeVal);
  }

  tweenCameraTo(targetPos, targetLookAt, durationMs = 650) {
    this.camTween = {
      startPos: this.camera.position.clone(),
      endPos: targetPos.clone(),
      startTarget: this.controls.target.clone(),
      endTarget: targetLookAt.clone(),
      startTime: performance.now(),
      duration: Math.max(1, durationMs)
    };
  }

  applyExplosionImmediate(ctx, percent) {
    const t = Math.max(0, Math.min(1, (parseFloat(percent) || 0) / 100));
    ctx.explodeVal = t * 100;
    const isLinear = this.mode === 'linear';
    ctx.parts.forEach(p => {
      p.explodeProgress = t;
      const delta = isLinear ? p.linearDelta : p.radialDelta;
      p.mesh.position.copy(p.origPos).addScaledVector(delta, t);
    });
    AnimeGridStage.setExplodeProgress(t);
  }

  explode(percent, adjustCam = true, durationMs = 0) {
    const ctx = this.activeCtx;
    if (!ctx || !ctx.ready || ctx.parts.length <= 1 || ctx.focusedPartIdx !== null) return;

    this.assemblyTween = null;
    const targetVal = Math.max(0, Math.min(100, parseFloat(percent) || 0));

    if (durationMs <= 0) {
      this.explodeTween = null;
      this.applyExplosionImmediate(ctx, targetVal);
    } else {
      AnimeGridStage.pulseShockwave();
      this.explodeTween = {
        ctx,
        startVals: ctx.parts.map(p => p.explodeProgress),
        endT: targetVal / 100,
        startTime: performance.now(),
        duration: durationMs,
        staggerSpan: window.PortfolioConfig.modelMotion.explodeWaveStaggerMs,
        overshoot: window.PortfolioConfig.modelMotion.explodeOvershoot
      };
      ctx.explodeVal = targetVal;
      AnimeGridStage.setExplodeProgress(targetVal / 100);
    }

    if (adjustCam) {
      const z = this.getZoomMultiplier(targetVal);
      const dir = this.camera.position.clone().sub(this.controls.target).normalize();
      const endPos = this.controls.target.clone().addScaledVector(dir, ctx.baseCamDistance * z);
      this.tweenCameraTo(endPos, this.controls.target, Math.max(250, durationMs));
    }
  }

  hoverPart(idx, fromList = false) {
    const ctx = this.activeCtx;
    if (!ctx || !ctx.ready) return;

    const onlyWhenUnfocused = window.PortfolioConfig.cursor.showPartLabelOnlyWhenUnfocused;
    if (onlyWhenUnfocused && ctx.focusedPartIdx !== null) {
      this.clearHover(fromList);
      return;
    }

    ctx.hoveredPartIdx = idx;
    EventBus.emit('engine:hover-updated', {
      idx,
      part: idx !== null ? ctx.parts[idx] : null,
      fromList
    });
  }

  clearHover(fromList = false) {
    const ctx = this.activeCtx;
    if (ctx) ctx.hoveredPartIdx = null;
    EventBus.emit('engine:hover-updated', { idx: null, part: null, fromList });
  }

  selectSinglePartToFocus(idx) {
    const ctx = this.activeCtx;
    if (!ctx || !ctx.ready || !ctx.parts[idx]) return;

    if (ctx.focusedPartIdx === idx) {
      this.exitFocusMode();
      return;
    }

    this.explodeTween = null;
    this.assemblyTween = null;

    if (!ctx.savedPreFocusCam) {
      ctx.savedPreFocusCam = {
        pos: this.camera.position.clone(),
        target: this.controls.target.clone()
      };
    }

    this.clearHover(false);
    ctx.focusedPartIdx = idx;
    ctx.spinPivot.position.y = 0;

    ctx.parts.forEach((p, i) => {
      p.mesh.visible = (i === idx);
      p.mesh.scale.copy(p.origScale);
      p.hoverSpringPos = 1.0;
      p.hoverSpringVel = 0.0;
    });

    const targetMesh = ctx.parts[idx].mesh;
    targetMesh.updateWorldMatrix(true, false);
    const box = new THREE.Box3().setFromObject(targetMesh);
    const sphere = box.getBoundingSphere(new THREE.Sphere());
    const fovRad = THREE.MathUtils.degToRad(this.camera.fov);
    const margin = window.PortfolioConfig.interaction.focusFramingMargin;
    const dist = Math.max(0.25, (sphere.radius / Math.sin(fovRad * 0.5)) * margin);
    const viewDir = this.camera.position.clone().sub(this.controls.target).normalize();
    const endPos = sphere.center.clone().addScaledVector(viewDir, dist);

    this.tweenCameraTo(endPos, sphere.center, window.PortfolioConfig.camera.transitionDurationMs);
    EventBus.emit('engine:isolation-updated', ctx);
  }

  exitFocusMode() {
    const ctx = this.activeCtx;
    if (!ctx || !ctx.ready) return;

    ctx.focusedPartIdx = null;
    this.clearHover(false);
    ctx.parts.forEach(p => { p.mesh.visible = true; });

    if (ctx.savedPreFocusCam) {
      const saved = ctx.savedPreFocusCam;
      ctx.savedPreFocusCam = null;
      this.tweenCameraTo(saved.pos, saved.target, window.PortfolioConfig.camera.transitionDurationMs);
    }

    EventBus.emit('engine:isolation-updated', ctx);
  }

  recenter() {
    const ctx = this.activeCtx;
    if (!ctx || !ctx.ready) return;
    if (ctx.focusedPartIdx !== null) {
      this.exitFocusMode();
      return;
    }
    const z = this.getZoomMultiplier(ctx.explodeVal);
    const dir = ctx.defaultCamPos.clone().sub(ctx.defaultCamTarget).normalize();
    const endPos = ctx.defaultCamTarget.clone().addScaledVector(dir, ctx.baseCamDistance * z);
    this.tweenCameraTo(endPos, ctx.defaultCamTarget, window.PortfolioConfig.camera.transitionDurationMs);
  }

  toggleAutoSpin() {
    this.autoSpinEnabled = !this.autoSpinEnabled;
    return this.autoSpinEnabled;
  }

  toggleSplitWipe(forceState) {
    const sw = this.splitWipe;
    const swCfg = window.PortfolioConfig.splitWipe || {};
    const nextEnabled = typeof forceState === 'boolean' ? forceState : !sw.enabled;

    if (sw.autoTimer) {
      clearTimeout(sw.autoTimer);
      sw.autoTimer = null;
    }
    sw.fade = null;
    sw.enabled = nextEnabled;

    if (sw.enabled) {
      sw.leftMode = swCfg.defaultLeftMode || 'rendered';
      sw.rightMode = swCfg.initialRightMode || 'wire';
      sw.activeSide = 'right';
      AnimeGridStage.pulseShockwave();

      const autoTarget = swCfg.autoSwitchToMode || 'clay';
      const autoDelay = swCfg.autoSwitchDelayMs ?? 1400;
      if (autoTarget && autoTarget !== sw.rightMode) {
        sw.autoTimer = setTimeout(() => {
          sw.autoTimer = null;
          if (sw.enabled) {
            this.setSplitSideMode('right', autoTarget, true, true);
          }
        }, autoDelay);
      }
    } else {
      const ctx = this.activeCtx;
      if (ctx && ctx.ready) {
        this.applyShaderModeToContext(ctx, ctx.shaderMode);
      }
    }

    EventBus.emit('engine:split-updated', { ...sw });
    return sw.enabled;
  }

  setSplitRatio(ratio) {
    this.splitWipe.ratio = Math.max(0.05, Math.min(0.95, ratio));
  }

  setSplitActiveSide(side) {
    if (side !== 'left' && side !== 'right') return;
    this.splitWipe.activeSide = side;
    EventBus.emit('engine:split-updated', { ...this.splitWipe });
  }

  setSplitSideMode(side, mode, withFade = true, isAuto = false) {
    const sw = this.splitWipe;
    const swCfg = window.PortfolioConfig.splitWipe || {};
    if (!sw.enabled) return;

    if (!isAuto && side === 'right' && sw.autoTimer) {
      clearTimeout(sw.autoTimer);
      sw.autoTimer = null;
    }

    const currentMode = side === 'left' ? sw.leftMode : sw.rightMode;
    if (currentMode === mode) {
      EventBus.emit('engine:split-updated', { ...sw });
      return;
    }

    if (withFade) {
      sw.fade = {
        side,
        fromMode: currentMode,
        toMode: mode,
        startTime: performance.now(),
        duration: swCfg.crossfadeDurationMs ?? 750
      };
    } else {
      sw.fade = null;
    }

    if (side === 'left') sw.leftMode = mode;
    else sw.rightMode = mode;

    EventBus.emit('engine:split-updated', { ...sw });
  }

  setShading(mode) {
    const ctx = this.activeCtx;
    if (!ctx || !ctx.ready) return;

    if (this.splitWipe.enabled) {
      this.setSplitSideMode(this.splitWipe.activeSide, mode, true, false);
      return;
    }

    this.applyShaderModeToContext(ctx, mode);
    const shaderDef = window.PortfolioConfig.theme.shaders.find(s => s.id === mode);
    if (shaderDef) AnimeGridStage.setAccent(shaderDef.rgb);
    AnimeGridStage.pulseShockwave();
  }

  applyMaterialPointerForMode(ctx, mode) {
    const themeCfg = window.PortfolioConfig.theme;

    if (mode === 'rendered') {
      ctx.parts.forEach(p => {
        p.mesh.material = ctx.originalMaterials.get(p.mesh);
      });
      return;
    }

    let modeCache = ctx.shaderCache.get(mode);
    if (!modeCache) {
      modeCache = new Map();
      ctx.shaderCache.set(mode, modeCache);
    }

    ctx.parts.forEach(p => {
      if (modeCache.has(p.mesh)) {
        p.mesh.material = modeCache.get(p.mesh);
        return;
      }

      const orig = ctx.originalMaterials.get(p.mesh);
      const convertMat = (src) => {
        if (mode === 'clay') {
          return new THREE.MeshStandardMaterial({
            color: themeCfg.clayColor,
            roughness: themeCfg.clayRoughness,
            metalness: themeCfg.clayMetalness,
            normalMap: src && src.normalMap ? src.normalMap : null,
            normalScale: src && src.normalScale ? src.normalScale.clone() : new THREE.Vector2(1, 1)
          });
        }
        if (mode === 'wire') {
          return new THREE.MeshBasicMaterial({
            color: themeCfg.wireframeColor,
            wireframe: true
          });
        }
        if (mode === 'xray') {
          const cloned = src ? src.clone() : new THREE.MeshStandardMaterial({ color: 0x94a3b8 });
          cloned.transparent = true;
          cloned.opacity = themeCfg.xrayOpacity;
          cloned.depthWrite = false;
          return cloned;
        }
        if (mode === 'albedo') {
          return new THREE.MeshBasicMaterial({
            color: src && src.color ? src.color.clone() : new THREE.Color(0xffffff),
            map: src && src.map ? src.map : null
          });
        }
        return src;
      };

      const built = Array.isArray(orig) ? orig.map(convertMat) : convertMat(orig);
      modeCache.set(p.mesh, built);
      p.mesh.material = built;
    });
  }

  applyShaderModeToContext(ctx, mode) {
    ctx.shaderMode = mode;
    this.applyMaterialPointerForMode(ctx, mode);
  }

  rotateLight(deg) {
    const rad = THREE.MathUtils.degToRad(parseFloat(deg) || 0);
    const ctx = this.activeCtx;
    if (ctx) ctx.lightDeg = parseFloat(deg) || 0;
    this.lightRig.rotation.y = rad;
    if (this.scene.environmentRotation) {
      this.scene.environmentRotation.y = rad;
    }
  }

  renderCurrentFrame(ctx, width, height, now) {
    const sw = this.splitWipe;
    if (!sw.enabled || !ctx || !ctx.ready) {
      this.renderer.setScissorTest(false);
      this.renderer.render(this.scene, this.camera);
      return;
    }

    let fadeSide = null;
    let fadeMix = 0;
    let fadeFrom = null;
    let fadeTo = null;

    if (sw.fade) {
      const rawT = Math.min(1, (now - sw.fade.startTime) / Math.max(1, sw.fade.duration));
      if (rawT >= 1) {
        sw.fade = null;
      } else {
        fadeSide = sw.fade.side;
        fadeMix = easeInOutCubic(rawT);
        fadeFrom = sw.fade.fromMode;
        fadeTo = sw.fade.toMode;
      }
    }

    const splitPx = Math.round(width * sw.ratio);
    const rightW = Math.max(0, width - splitPx);

    this.renderer.setScissorTest(true);

    if (splitPx > 0) {
      const leftRect = { x: 0, y: 0, w: splitPx, h: height };
      if (fadeSide === 'left') {
        this.crossfadeRenderer.renderCrossfade(
          () => { this.applyMaterialPointerForMode(ctx, fadeFrom); this.renderer.render(this.scene, this.camera); },
          () => { this.applyMaterialPointerForMode(ctx, fadeTo);   this.renderer.render(this.scene, this.camera); },
          fadeMix,
          leftRect
        );
      } else {
        this.renderer.setScissor(0, 0, splitPx, height);
        this.applyMaterialPointerForMode(ctx, sw.leftMode);
        this.renderer.render(this.scene, this.camera);
      }
    }

    if (rightW > 0) {
      const rightRect = { x: splitPx, y: 0, w: rightW, h: height };
      if (fadeSide === 'right') {
        this.crossfadeRenderer.renderCrossfade(
          () => { this.applyMaterialPointerForMode(ctx, fadeFrom); this.renderer.render(this.scene, this.camera); },
          () => { this.applyMaterialPointerForMode(ctx, fadeTo);   this.renderer.render(this.scene, this.camera); },
          fadeMix,
          rightRect
        );
      } else {
        this.renderer.setScissor(splitPx, 0, rightW, height);
        this.applyMaterialPointerForMode(ctx, sw.rightMode);
        this.renderer.render(this.scene, this.camera);
      }
    }

    this.renderer.setScissorTest(false);
  }

  exportScreenshot() {
    const ctx = this.activeCtx;
    if (!ctx || !ctx.ready) return;
    const rCfg = window.PortfolioConfig.renderer;

    const prevW = window.innerWidth;
    const prevH = window.innerHeight;
    const prevRatio = this.renderer.getPixelRatio();

    this.renderer.setPixelRatio(1);
    this.renderer.setSize(rCfg.screenshotWidth, rCfg.screenshotHeight, false);
    this.camera.aspect = rCfg.screenshotWidth / rCfg.screenshotHeight;
    this.camera.updateProjectionMatrix();

    const prevBg = this.scene.background;
    this.scene.background = new THREE.Color(rCfg.screenshotBgHex);
    this.renderCurrentFrame(ctx, rCfg.screenshotWidth, rCfg.screenshotHeight, performance.now());
    const dataUrl = this.renderer.domElement.toDataURL('image/png');

    this.scene.background = prevBg;
    this.renderer.setPixelRatio(prevRatio);
    this.renderer.setSize(prevW, prevH, false);
    this.camera.aspect = prevW / prevH;
    this.camera.updateProjectionMatrix();

    const a = document.createElement('a');
    a.href = dataUrl;
    a.download = `YapShift_${ctx.asset.id}_${Date.now()}.png`;
    a.click();
  }

  updateKineticModelEffects(ctx, dt, now) {
    if (!ctx || !ctx.ready) return;
    const mCfg = window.PortfolioConfig.modelMotion;

    if (this.assemblyTween && this.assemblyTween.ctx === ctx) {
      const tw = this.assemblyTween;
      let allDone = true;
      ctx.parts.forEach(p => {
        const delay = p.staggerOrder * tw.staggerSpan;
        const rawT = (now - tw.startTime - delay) / tw.duration;
        if (rawT < 1) allDone = false;
        const clamped = Math.max(0, Math.min(1, rawT));
        const eased = clamped > 0 ? easeOutBack(clamped, 1.35) : 0;
        const s = Math.max(0.01, eased);
        p.mesh.scale.copy(p.origScale).multiplyScalar(s);
        p.mesh.position.copy(p.origPos).addScaledVector(p.radialDelta, (1 - Math.min(1, eased)) * tw.dropOffset);
      });
      if (allDone) {
        ctx.parts.forEach(p => {
          p.mesh.scale.copy(p.origScale);
          p.mesh.position.copy(p.origPos);
        });
        this.assemblyTween = null;
      }
      return;
    }

    if (this.explodeTween && this.explodeTween.ctx === ctx) {
      const tw = this.explodeTween;
      const isLinear = this.mode === 'linear';
      const isReassembling = tw.endT < 0.01;
      let allDone = true;

      ctx.parts.forEach((p, idx) => {
        const order = isReassembling ? p.staggerOrder : (1 - p.staggerOrder);
        const delay = order * tw.staggerSpan;
        const rawT = (now - tw.startTime - delay) / tw.duration;
        if (rawT < 1) allDone = false;

        const clamped = Math.max(0, Math.min(1, rawT));
        const eased = clamped > 0 ? easeOutBack(clamped, tw.overshoot) : 0;
        const curT = tw.startVals[idx] + (tw.endT - tw.startVals[idx]) * eased;
        p.explodeProgress = curT;

        const delta = isLinear ? p.linearDelta : p.radialDelta;
        p.mesh.position.copy(p.origPos).addScaledVector(delta, curT);
      });

      if (allDone) {
        ctx.parts.forEach(p => { p.explodeProgress = tw.endT; });
        this.explodeTween = null;
      }
    }

    const k = mCfg.hoverSpringStiffness;
    const c = mCfg.hoverSpringDamping;
    ctx.parts.forEach((p, idx) => {
      const targetScale = (ctx.focusedPartIdx === null && ctx.hoveredPartIdx === idx)
        ? mCfg.hoverPopScale
        : 1.0;
      const force = (targetScale - p.hoverSpringPos) * k - p.hoverSpringVel * c;
      p.hoverSpringVel += force * dt;
      p.hoverSpringPos += p.hoverSpringVel * dt;

      if (Math.abs(targetScale - p.hoverSpringPos) > 0.0004 || Math.abs(p.hoverSpringVel) > 0.0004) {
        p.mesh.scale.copy(p.origScale).multiplyScalar(p.hoverSpringPos);
      } else if (p.hoverSpringPos !== targetScale) {
        p.hoverSpringPos = targetScale;
        p.hoverSpringVel = 0;
        p.mesh.scale.copy(p.origScale).multiplyScalar(targetScale);
      }
    });

    if (mCfg.idleFloatEnabled && ctx.spinPivot) {
      const targetY = ctx.focusedPartIdx === null
        ? Math.sin(this.elapsedTime * mCfg.idleFloatSpeed) * mCfg.idleFloatAmplitude
        : 0;
      ctx.spinPivot.position.y += (targetY - ctx.spinPivot.position.y) * Math.min(1, dt * 6);
    }
  }

  animate() {
    requestAnimationFrame(() => this.animate());
    if (this.isPaused) return;
    const dt = Math.min(this.clock.getDelta(), 0.05);
    this.elapsedTime += dt;
    const now = performance.now();

    if (this.camTween) {
      const t = Math.min(1, (now - this.camTween.startTime) / this.camTween.duration);
      const e = easeOutCubic(t);
      this.camera.position.lerpVectors(this.camTween.startPos, this.camTween.endPos, e);
      this.controls.target.lerpVectors(this.camTween.startTarget, this.camTween.endTarget, e);
      if (t >= 1) this.camTween = null;
    }

    const heroOverlay = document.getElementById('hero-overlay');
    const heroClosed = !heroOverlay || heroOverlay.classList.contains('hidden');
    const ctx = this.activeCtx;

    if (ctx && ctx.ready) {
      this.updateKineticModelEffects(ctx, dt, now);

      if (
        heroClosed &&
        ctx.spinPivot &&
        this.autoSpinEnabled &&
        !this.userInteracting &&
        !this.camTween &&
        ctx.focusedPartIdx === null
      ) {
        ctx.spinPivot.rotation.y += window.PortfolioConfig.turntable.radiansPerSecond * dt;
      }
    }

    this.controls.update();

    this.renderCurrentFrame(ctx, window.innerWidth, window.innerHeight, now);

    if (ctx && ctx.ready && ctx.focusedPartIdx === null && ctx.hoveredPartIdx !== null) {
      const hoveredPart = ctx.parts[ctx.hoveredPartIdx];
      if (hoveredPart) {
        this.outlineRenderer.renderOverlay(hoveredPart.mesh, this.camera);
      }
    }

    CADLeaderOverlay.update(ctx, this.camera, StudioUI.drawerOpen);
  }
}

/**
 * UI Controller & Event Binding
 */
const StudioUI = {
  engine: null,
  currentAssetId: null,
  drawerOpen: window.innerWidth >= 768,

  init() {
    const cfg = window.PortfolioConfig;
    AnimeGridStage.init();
    CADLeaderOverlay.init();
    this.hydrateBrandAndHero(cfg);
    this.engine = new ThreeStudioEngine();
    this.initCardHighlight();
    this.renderShaderBar(cfg.theme.shaders);
    this.renderSplitMenus(cfg.theme.shaders);
    this.bindSplitDrag();
    this.bindEvents();
    this.bindBus();
    this.engine.preloadAll(cfg.assets);
    this.selectAsset(cfg.assets[0].id);
  },

  hydrateBrandAndHero(cfg) {
    const b = cfg.brand;
    document.getElementById('hero-brand-name').textContent = b.name;
    document.getElementById('top-brand-name').textContent = b.name;
    document.getElementById('hero-archive-tag').textContent = b.archiveTag;
    document.getElementById('hero-github-link').href = b.githubUrl;
    document.getElementById('hero-headline').textContent = b.heroHeadline;
    document.getElementById('hero-desc').textContent = b.heroDescription;
    document.getElementById('hero-footer-left').textContent = b.footerLeft;
    document.getElementById('hero-footer-right').textContent = b.footerRight;

    document.getElementById('hero-badges').innerHTML = b.heroBadges
      .map((txt, i) => (i > 0 ? `<span class="text-zinc-600">·</span><span>${txt}</span>` : `<span>${txt}</span>`))
      .join('');

    document.getElementById('hero-features').innerHTML = b.heroFeatures.map(f => `
      <div class="arch-card rounded-xl p-5 space-y-2">
        <div class="text-[10px] font-mono text-zinc-500 tracking-widest">${f.tag}</div>
        <div class="font-display text-sm font-semibold text-zinc-100">${f.title}</div>
        <p class="text-xs text-zinc-400 leading-relaxed">${f.desc}</p>
      </div>
    `).join('');

    const presetBtn = document.getElementById('btn-explode-preset');
    presetBtn.dataset.val = cfg.explosion.presetPercent;
    presetBtn.textContent = `${cfg.explosion.presetPercent}%`;
  },

  renderSplitMenus(shaders) {
    const buildItems = (side) => shaders.map(s => `
      <button data-action="split-pick" data-side="${side}" data-mode="${s.id}" class="w-full text-left px-2.5 py-1.5 rounded-md text-[10px] font-mono text-zinc-300 hover:bg-white/10 hover:text-white transition">
        ${s.label}
      </button>
    `).join('');

    const menuL = document.getElementById('split-menu-left');
    const menuR = document.getElementById('split-menu-right');
    if (menuL) menuL.innerHTML = buildItems('left');
    if (menuR) menuR.innerHTML = buildItems('right');
  },

  bindSplitDrag() {
    const handle = document.getElementById('split-wipe-handle');
    const line = document.getElementById('split-wipe-line');
    if (!handle || !line) return;

    let dragging = false;

    const updateFromX = (clientX) => {
      const ratio = Math.max(0.05, Math.min(0.95, clientX / window.innerWidth));
      this.engine.setSplitRatio(ratio);
      line.style.left = `${(ratio * 100).toFixed(2)}%`;
    };

    const onDown = (e) => {
      dragging = true;
      this.engine.controls.enabled = false;
      handle.setPointerCapture(e.pointerId);
      e.stopPropagation();
    };

    const onMove = (e) => {
      if (!dragging) return;
      updateFromX(e.clientX);
    };

    const onUp = (e) => {
      if (!dragging) return;
      dragging = false;
      this.engine.controls.enabled = true;
      try { handle.releasePointerCapture(e.pointerId); } catch (_) {}
    };

    handle.addEventListener('pointerdown', onDown);
    handle.addEventListener('pointermove', onMove);
    handle.addEventListener('pointerup', onUp);
    handle.addEventListener('pointercancel', onUp);
  },

  updateSplitUI(sw) {
    const overlay = document.getElementById('split-wipe-overlay');
    const line = document.getElementById('split-wipe-line');
    const btnSplit = document.getElementById('btn-toggle-split');
    const lblL = document.getElementById('split-label-left');
    const lblR = document.getElementById('split-label-right');
    const shaders = window.PortfolioConfig.theme.shaders;
    const labelOf = (id) => (shaders.find(s => s.id === id)?.label || id).toUpperCase();

    if (overlay) overlay.classList.toggle('hidden', !sw.enabled);
    if (line) line.style.left = `${(sw.ratio * 100).toFixed(2)}%`;

    if (btnSplit) {
      btnSplit.className = sw.enabled
        ? 'px-2.5 py-1 rounded-lg bg-[#ff4b4b]/25 border border-[#ff4b4b]/60 text-white font-semibold transition flex items-center gap-1.5 shrink-0'
        : 'px-2.5 py-1 rounded-lg text-zinc-400 hover:text-white hover:bg-white/[0.06] border border-transparent transition flex items-center gap-1.5 shrink-0';
    }

    if (lblL) {
      lblL.innerHTML = `<span class="text-zinc-500">L ·</span> <span>${labelOf(sw.leftMode)}</span> <span class="text-zinc-500">▾</span>`;
      lblL.classList.toggle('border-[#ff4b4b]/70', sw.activeSide === 'left');
      lblL.classList.toggle('text-white', sw.activeSide === 'left');
    }

    if (lblR) {
      lblR.innerHTML = `<span class="text-zinc-500">R ·</span> <span>${labelOf(sw.rightMode)}</span> <span class="text-zinc-500">▾</span>`;
      lblR.classList.toggle('border-[#ff4b4b]/70', sw.activeSide === 'right');
      lblR.classList.toggle('text-white', sw.activeSide === 'right');
    }

    if (sw.enabled) {
      const activeMode = sw.activeSide === 'left' ? sw.leftMode : sw.rightMode;
      this.highlightShader(activeMode);
    } else if (this.engine.activeCtx) {
      this.highlightShader(this.engine.activeCtx.shaderMode);
    }
  },

  updateCalloutsButtonUI(ctx) {
    const btn = document.getElementById('btn-toggle-callouts');
    if (!btn) return;
    const canUse = Boolean(ctx && ctx.parts.length > 1 && ctx.focusedPartIdx === null);
    if (!canUse && CADLeaderOverlay.calloutsEnabled) {
      CADLeaderOverlay.setAllCallouts(false);
    }
    btn.disabled = !canUse;
    btn.classList.toggle('opacity-30', !canUse);
    btn.classList.toggle('pointer-events-none', !canUse);

    const on = CADLeaderOverlay.calloutsEnabled && canUse;
    btn.className = on
      ? 'px-2.5 py-1 rounded-lg bg-[#ff4b4b]/25 border border-[#ff4b4b]/60 text-white font-semibold transition flex items-center gap-1.5 shrink-0'
      : `px-2.5 py-1 rounded-lg text-zinc-400 hover:text-white hover:bg-white/[0.06] border border-transparent transition flex items-center gap-1.5 shrink-0 ${!canUse ? 'opacity-30 pointer-events-none' : ''}`;
  },

  syncExplodeDockAvailability(ctx) {
    const isSingleMesh = !ctx || ctx.parts.length <= 1;
    const isIsolated = Boolean(ctx && ctx.focusedPartIdx !== null);
    const disabled = isSingleMesh || isIsolated;

    const slider = document.getElementById('explode-slider');
    const group = document.getElementById('dock-explode-group');
    if (slider) slider.disabled = disabled;
    if (group) {
      group.classList.toggle('opacity-30', disabled);
      group.classList.toggle('pointer-events-none', disabled);
      group.title = isIsolated ? 'Explosion disabled during single-part focus' : '';
    }
    this.updateCalloutsButtonUI(ctx);
  },

  updateFocusExitBar(ctx) {
    const bar = document.getElementById('focus-exit-bar');
    const label = document.getElementById('focus-part-label');
    if (!bar || !label) return;

    if (ctx && ctx.focusedPartIdx !== null && ctx.parts[ctx.focusedPartIdx]) {
      label.textContent = `FOCUSED: ${CADLeaderOverlay.cleanPartName(ctx.parts[ctx.focusedPartIdx].name)}`;
      bar.classList.remove('opacity-0', 'pointer-events-none', '-translate-y-2');
    } else {
      bar.classList.add('opacity-0', 'pointer-events-none', '-translate-y-2');
    }
  },

  initCardHighlight() {
    document.addEventListener('mousemove', (e) => {
      const card = e.target.closest('.arch-card');
      if (!card) return;
      const rect = card.getBoundingClientRect();
      card.style.setProperty('--mouse-x', `${e.clientX - rect.left}px`);
      card.style.setProperty('--mouse-y', `${e.clientY - rect.top}px`);
    }, { passive: true });
  },

  closeHero() {
    const overlay = document.getElementById('hero-overlay');
    if (!overlay) return;
    overlay.classList.add('opacity-0', 'pointer-events-none');
    AnimeGridStage.pulseShockwave();
    setTimeout(() => {
      overlay.classList.add('hidden');
      MotionFX.playWorkbenchEntrance();
      const ctx = this.engine.activeCtx;
      if (ctx && ctx.ready) this.engine.triggerModelAssemblyEntrance(ctx);
    }, 420);
  },

  openHero() {
    const overlay = document.getElementById('hero-overlay');
    if (!overlay) return;
    overlay.classList.remove('hidden');
    requestAnimationFrame(() => {
      overlay.classList.remove('opacity-0', 'pointer-events-none');
      MotionFX.playHeroEntrance();
    });
  },

  updateHeroPreloadStatus() {
    const el = document.getElementById('hero-preload-status');
    if (!el) return;
    const ready = this.engine.getReadyCount();
    const total = window.PortfolioConfig.assets.length;
    if (ready >= total) {
      el.className = 'flex items-center gap-2 text-zinc-200';
      el.innerHTML = `<span class="w-1.5 h-1.5 rounded-full bg-emerald-400"></span><span>ALL ASSETS READY (${ready}/${total})</span>`;
    } else {
      el.innerHTML = `<span class="w-1.5 h-1.5 rounded-full bg-[#ff4b4b] animate-pulse"></span><span>PRELOADING ASSETS (${ready}/${total})</span>`;
    }
  },

  renderShaderBar(shaders) {
    document.getElementById('shader-toolbar').innerHTML = shaders.map(s =>
      `<button data-action="shader" data-mode="${s.id}" id="btn-shade-${s.id}" class="px-2.5 py-1 rounded-lg text-zinc-400 hover:text-white transition">${s.label}</button>`
    ).join('');
  },

  renderAssetList() {
    const assets = window.PortfolioConfig.assets;
    document.getElementById('gallery-count').textContent = String(assets.length).padStart(2, '0');
    document.getElementById('asset-list').innerHTML = assets.map((item, idx) => {
      const status = item.loadedPolys
        ? `<span class="text-[10px] font-mono text-zinc-400">${(item.loadedPolys / 1000).toFixed(1)}k</span>`
        : `<span class="text-[10px] font-mono text-zinc-600">GLB</span>`;
      return `
        <button data-action="select-asset" data-id="${item.id}" class="arch-card w-full text-left rounded-lg px-3 py-2.5 flex flex-col gap-0.5 ${item.id === this.currentAssetId ? 'active' : ''}">
          <div class="flex items-center justify-between pointer-events-none">
            <span class="text-[10px] font-mono text-[#ff4b4b]">${String(idx + 1).padStart(2, '0')}</span>
            ${status}
          </div>
          <div class="font-display text-xs font-semibold text-zinc-100 truncate pointer-events-none">${item.title}</div>
          <div class="text-[10px] text-zinc-500 truncate pointer-events-none">${item.subtitle}</div>
        </button>`;
    }).join('');
  },

  renderSubpartList(ctx, animateRows = false) {
    const listEl = document.getElementById('subpart-list');
    const resetBtn = document.getElementById('btn-show-all');
    this.updateFocusExitBar(ctx);
    this.syncExplodeDockAvailability(ctx);

    if (!ctx || ctx.parts.length <= 1) {
      if (resetBtn) resetBtn.classList.add('hidden');
      listEl.innerHTML = `<div class="p-2.5 rounded-lg bg-white/[0.02] border border-white/[0.06] text-zinc-500">Merged single-mesh asset. Use bottom shader modes or Split Wipe to inspect topology and normal baking.</div>`;
      return;
    }

    if (resetBtn) resetBtn.classList.toggle('hidden', ctx.focusedPartIdx === null);

    listEl.innerHTML = ctx.parts.map((p, idx) => {
      const isSelected = ctx.focusedPartIdx === idx;
      const cleanName = CADLeaderOverlay.cleanPartName(p.name);
      return `
        <button data-action="isolate-part" data-idx="${idx}" class="part-row w-full text-left flex items-center justify-between px-2.5 py-1.5 rounded-lg bg-white/[0.025] border border-white/[0.05] hover:border-[#ff4b4b]/60 hover:bg-white/[0.06] text-zinc-300 ${isSelected ? 'isolated' : ''}">
          <span class="truncate max-w-[210px] pointer-events-none"><b class="text-zinc-500 mr-1.5">${String(idx + 1).padStart(2, '0')}</b>${cleanName}</span>
          <span class="text-[9px] font-mono uppercase pointer-events-none ${isSelected ? 'text-[#ff4b4b]' : 'text-zinc-600'}">${isSelected ? 'FOCUSED' : 'ISOLATE'}</span>
        </button>`;
    }).join('');

    if (animateRows) MotionFX.staggerSubpartRows();
  },

  syncSidebarHoverState(hoveredIdx) {
    document.querySelectorAll('#subpart-list .part-row').forEach((row) => {
      const idx = parseInt(row.dataset.idx, 10);
      row.classList.toggle('hovered-sync', hoveredIdx !== null && idx === hoveredIdx);
    });
  },

  highlightShader(mode) {
    window.PortfolioConfig.theme.shaders.forEach(s => {
      const btn = document.getElementById('btn-shade-' + s.id);
      if (btn) {
        btn.className = s.id === mode
          ? 'px-2.5 py-1 rounded-lg bg-white/12 text-white font-semibold transition'
          : 'px-2.5 py-1 rounded-lg text-zinc-500 hover:text-zinc-200 transition';
      }
    });
  },

  setExplodeModeUI(mode) {
    this.engine.mode = mode;
    const isRadial = mode === 'radial';
    document.getElementById('btn-mode-radial').className = isRadial ? 'px-2 md:px-2.5 py-1 rounded-md bg-white/12 text-white font-medium transition' : 'px-2 md:px-2.5 py-1 rounded-md text-zinc-500 hover:text-zinc-200 transition';
    document.getElementById('btn-mode-linear').className = !isRadial ? 'px-2 md:px-2.5 py-1 rounded-md bg-white/12 text-white font-medium transition' : 'px-2 md:px-2.5 py-1 rounded-md text-zinc-500 hover:text-zinc-200 transition';
  },

  resetAllUIControls() {
    document.getElementById('explode-slider').value = 0;
    document.getElementById('explode-percent').textContent = '0%';
    document.getElementById('light-slider').value = 0;
    document.getElementById('light-deg').textContent = '0°';
    this.setExplodeModeUI('radial');
    this.highlightShader('rendered');
    AnimeGridStage.setExplodeProgress(0);
    AnimeGridStage.setAccent(window.PortfolioConfig.theme.accentRGB);
    this.updateFocusExitBar(null);
    CADLeaderOverlay.setAllCallouts(false);
  },

  selectAsset(id) {
    const asset = window.PortfolioConfig.assets.find(a => a.id === id);
    if (!asset) return;
    this.currentAssetId = id;
    this.renderAssetList();

    document.getElementById('spec-category').textContent = asset.category;
    document.getElementById('spec-title').textContent = asset.title;
    document.getElementById('spec-desc').textContent = asset.description;
    document.getElementById('spec-tags').innerHTML = asset.tags.map(t =>
      `<span class="text-[10px] font-mono px-2 py-0.5 rounded bg-white/[0.04] border border-white/[0.08] text-zinc-300">${t}</span>`
    ).join('');

    document.getElementById('workflow-list').innerHTML = asset.workflow.map(w => `
      <button data-action="workflow-step" data-wf="${w.action}" class="arch-card w-full text-left rounded-lg p-2.5 flex flex-col gap-1">
        <div class="flex items-center justify-between pointer-events-none">
          <span class="text-xs font-medium text-zinc-100"><b class="font-mono text-[#ff4b4b] mr-1.5">${w.step}</b>${w.title}</span>
          <span class="text-[9px] font-mono px-1.5 py-0.5 rounded bg-white/[0.06] text-zinc-300">${w.tag}</span>
        </div>
        <div class="text-[10px] text-zinc-500 pointer-events-none">${w.desc}</div>
      </button>
    `).join('');

    this.resetAllUIControls();
    this.engine.selectModel(asset);
  },

  toggleDrawer() {
    this.drawerOpen = !this.drawerOpen;
    const panel = document.getElementById('drawer-panel');
    const btn = document.getElementById('btn-toggle-drawer');
    if (this.drawerOpen) {
      panel.classList.remove('translate-x-[120%]', 'opacity-0', 'pointer-events-none');
      btn.className = 'px-2.5 py-1 rounded-lg bg-white/10 text-white transition flex items-center gap-1.5';
    } else {
      panel.classList.add('translate-x-[120%]', 'opacity-0', 'pointer-events-none');
      btn.className = 'px-2.5 py-1 rounded-lg text-zinc-400 hover:text-white hover:bg-white/[0.06] transition flex items-center gap-1.5';
    }
  },

  runExplodeTo(target) {
    const ctx = this.engine.activeCtx;
    if (!ctx || ctx.focusedPartIdx !== null || ctx.parts.length <= 1) return;
    const expCfg = window.PortfolioConfig.explosion;
    const slider = document.getElementById('explode-slider');
    slider.value = target;
    document.getElementById('explode-percent').textContent = Math.round(target) + '%';
    this.engine.explode(target, true, expCfg.buttonDurationMs);
  },

  bindBus() {
    EventBus.on('engine:preload-updated', () => {
      this.renderAssetList();
      this.updateHeroPreloadStatus();
    });

    EventBus.on('engine:loading', (url) => {
      document.getElementById('loading-spinner').classList.remove('hidden');
      document.getElementById('loading-text').textContent = `LOADING ${url || 'GLB MODEL'}`;
      document.getElementById('loading-overlay').classList.remove('opacity-0', 'pointer-events-none');
    });

    EventBus.on('engine:progress', ({ id, percent, loadedMB }) => {
      if (id !== this.currentAssetId) return;
      const el = document.getElementById('loading-text');
      if (!el) return;
      el.textContent = percent !== null
        ? `LOADING MODEL · ${percent}%`
        : `LOADING MODEL · ${loadedMB} MB`;
    });

    EventBus.on('engine:first-interact', () => {
      const hint = document.getElementById('viewport-hint');
      if (hint) hint.classList.add('opacity-0', 'pointer-events-none');
    });

    EventBus.on('engine:split-updated', (sw) => {
      this.updateSplitUI(sw);
    });

    EventBus.on('engine:error', (msg) => {
      document.getElementById('loading-spinner').classList.add('hidden');
      document.getElementById('loading-text').textContent = `${msg} — Place exported .glb in /models/ and run via local server or GitHub Pages.`;
      document.getElementById('loading-overlay').classList.remove('opacity-0', 'pointer-events-none');
    });

    EventBus.on('engine:isolation-updated', (ctx) => {
      this.renderSubpartList(ctx, false);
    });

    EventBus.on('engine:hover-updated', ({ idx, fromList }) => {
      if (!fromList) this.syncSidebarHoverState(idx);
    });

    EventBus.on('engine:ready', (ctx) => {
      document.getElementById('loading-overlay').classList.add('opacity-0', 'pointer-events-none');
      this.renderAssetList();
      this.updateHeroPreloadStatus();

      MotionFX.animateCounter(document.getElementById('spec-polys'), ctx.polys);
      MotionFX.animateCounter(document.getElementById('spec-verts'), ctx.verts);
      MotionFX.animateCounter(document.getElementById('spec-parts'), Math.max(1, ctx.parts.length));
      document.getElementById('spec-collision-badge').textContent = ctx.collisionBadge;

      CADLeaderOverlay.rebuildPool(ctx);
      this.renderSubpartList(ctx, true);
    });
  },

  bindEvents() {
    const expCfg = window.PortfolioConfig.explosion;
    const closeSplitMenus = () => {
      document.getElementById('split-menu-left')?.classList.add('hidden');
      document.getElementById('split-menu-right')?.classList.add('hidden');
    };

    window.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        closeSplitMenus();
        if (this.engine.activeCtx && this.engine.activeCtx.focusedPartIdx !== null) {
          this.engine.exitFocusMode();
        }
      }
    });

    const subpartList = document.getElementById('subpart-list');
    if (subpartList) {
      subpartList.addEventListener('mousemove', (e) => {
        const row = e.target.closest('[data-action="isolate-part"]');
        if (!row) return;
        this.engine.hoverPart(parseInt(row.dataset.idx, 10), true);
      });
      subpartList.addEventListener('mouseleave', () => {
        this.engine.clearHover(true);
      });
    }

    const cadLabels = document.getElementById('cad-leader-labels');
    if (cadLabels) {
      cadLabels.addEventListener('mouseover', (e) => {
        const badge = e.target.closest('[data-action="isolate-part"]');
        if (badge) this.engine.hoverPart(parseInt(badge.dataset.idx, 10), false);
      });
      cadLabels.addEventListener('mouseout', (e) => {
        const badge = e.target.closest('[data-action="isolate-part"]');
        if (badge) this.engine.clearHover(false);
      });
    }

    document.body.addEventListener('click', (e) => {
      if (!e.target.closest('#split-wipe-line')) closeSplitMenus();

      const btn = e.target.closest('[data-action]');
      if (!btn) return;
      const act = btn.dataset.action;

      if (act === 'close-hero') this.closeHero();
      if (act === 'open-hero') this.openHero();
      if (act === 'select-asset') this.selectAsset(btn.dataset.id);
      if (act === 'toggle-drawer') this.toggleDrawer();
      if (act === 'recenter') this.engine.recenter();
      if (act === 'screenshot') this.engine.exportScreenshot();
      if (act === 'toggle-split') this.engine.toggleSplitWipe();

      if (act === 'toggle-callouts') {
        const ctx = this.engine.activeCtx;
        if (!ctx || ctx.parts.length <= 1 || ctx.focusedPartIdx !== null) return;
        CADLeaderOverlay.setAllCallouts(!CADLeaderOverlay.calloutsEnabled);
        this.updateCalloutsButtonUI(ctx);
      }

      if (act === 'split-open-menu') {
        const side = btn.dataset.side;
        const menu = document.getElementById(`split-menu-${side}`);
        const other = document.getElementById(`split-menu-${side === 'left' ? 'right' : 'left'}`);
        if (other) other.classList.add('hidden');
        if (menu) menu.classList.toggle('hidden');
        this.engine.setSplitActiveSide(side);
      }

      if (act === 'split-pick') {
        const side = btn.dataset.side;
        const mode = btn.dataset.mode;
        this.engine.setSplitActiveSide(side);
        this.engine.setSplitSideMode(side, mode, true, false);
        closeSplitMenus();
      }

      if (act === 'toggle-orbit') {
        const on = this.engine.toggleAutoSpin();
        btn.innerHTML = on
          ? `<span class="w-1.5 h-1.5 rounded-full bg-[#ff4b4b]"></span><span>SPIN: ON</span>`
          : `<span class="w-1.5 h-1.5 rounded-full bg-zinc-600"></span><span class="text-zinc-500">SPIN: OFF</span>`;
      }

      if (act === 'shader') {
        this.highlightShader(btn.dataset.mode);
        this.engine.setShading(btn.dataset.mode);
      }

      if (act === 'explode-mode') {
        const ctx = this.engine.activeCtx;
        if (ctx && ctx.focusedPartIdx !== null) return;
        this.setExplodeModeUI(btn.dataset.mode);
        const curVal = parseFloat(document.getElementById('explode-slider').value) || 0;
        if (curVal > 0) this.engine.explode(curVal, true, expCfg.modeSwitchDurationMs);
      }

      if (act === 'explode-to') this.runExplodeTo(parseFloat(btn.dataset.val));

      if (act === 'workflow-step') {
        const wf = btn.dataset.wf;
        if (wf === 'explode-radial') {
          const ctx = this.engine.activeCtx;
          if (ctx && ctx.focusedPartIdx !== null) return;
          this.setExplodeModeUI('radial');
          this.runExplodeTo(expCfg.presetPercent);
        } else if (wf === 'explode-linear') {
          const ctx = this.engine.activeCtx;
          if (ctx && ctx.focusedPartIdx !== null) return;
          this.setExplodeModeUI('linear');
          this.runExplodeTo(expCfg.presetPercent);
        } else if (['wire', 'clay', 'xray', 'albedo', 'rendered'].includes(wf)) {
          this.highlightShader(wf);
          this.engine.setShading(wf);
        }
      }

      if (act === 'isolate-part') this.engine.selectSinglePartToFocus(parseInt(btn.dataset.idx, 10));
      if (act === 'show-all-parts') this.engine.exitFocusMode();
    });

    const expSlider = document.getElementById('explode-slider');
    expSlider.addEventListener('input', (e) => {
      const ctx = this.engine.activeCtx;
      if (ctx && ctx.focusedPartIdx !== null) return;
      const val = parseFloat(e.target.value) || 0;
      document.getElementById('explode-percent').textContent = Math.round(val) + '%';
      this.engine.explode(val, false, 0);
    });
    expSlider.addEventListener('change', (e) => {
      const ctx = this.engine.activeCtx;
      if (ctx && ctx.focusedPartIdx !== null) return;
      this.engine.explode(e.target.value, true, expCfg.sliderReleaseDurationMs);
    });

    document.getElementById('light-slider').addEventListener('input', (e) => {
      document.getElementById('light-deg').textContent = e.target.value + '°';
      this.engine.rotateLight(e.target.value);
    });
  }
};

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', () => StudioUI.init());
} else {
  StudioUI.init();
}
