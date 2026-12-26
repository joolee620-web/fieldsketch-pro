/* FieldSketch Pro PWA v1.4.0 — Additive CAD Usability Module
 * Features:
 * 1. Stamp independent W/H resize handles (4 corners + 4 edges)
 * 2. Free-angle rotate handle + 45°/90° snap (respects FieldSketchSnap45)
 * 3. Wall-line magnetic snap for stamps
 * 4. Drag-to-fill hatched insulation/wall block geometry
 * 5. CAD (O)-style offset (50/100/150/200mm + px fallback + click-side direction)
 * 6. Context menu (PC right-click) & CAD offset floating bar helpers
 */
(function (global) {
  "use strict";

  const VERSION = "1.4.0";
  const MIN_STAMP_DIM = 20;
  const MAX_STAMP_DIM = 600;
  const OFFSET_PRESETS = [50, 100, 150, 200];

  function clamp(v, lo, hi) {
    return Math.max(lo, Math.min(hi, v));
  }

  function degToRad(d) {
    return (d * Math.PI) / 180;
  }

  function radToDeg(r) {
    return (r * 180) / Math.PI;
  }

  function normalizeDeg(d) {
    const n = ((Number(d) || 0) % 360 + 360) % 360;
    return Math.round(n * 10) / 10;
  }

  /* ---------- 1. Stamp Geometry & Handles ---------- */
  function getStampDims(obj) {
    const base = Number(obj && obj.size) || 64;
    const w = clamp(Number(obj && obj.w) || base, MIN_STAMP_DIM, MAX_STAMP_DIM);
    const h = clamp(Number(obj && obj.h) || base, MIN_STAMP_DIM, MAX_STAMP_DIM);
    return { w, h };
  }

  function worldToLocal(obj, wx, wy) {
    const dx = wx - obj.x;
    const dy = wy - obj.y;
    const rad = -degToRad(obj.rot || 0);
    const c = Math.cos(rad);
    const s = Math.sin(rad);
    return { x: dx * c - dy * s, y: dx * s + dy * c };
  }

  function localToWorld(obj, lx, ly) {
    const rad = degToRad(obj.rot || 0);
    const c = Math.cos(rad);
    const s = Math.sin(rad);
    return { x: obj.x + lx * c - ly * s, y: obj.y + lx * s + ly * c };
  }

  function getStampHandles(obj, viewportScale) {
    const sc = Math.max(0.1, Number(viewportScale) || 1);
    const { w, h } = getStampDims(obj);
    const pad = 6 / sc;
    const hw = w / 2 + pad;
    const hh = h / 2 + pad;
    const rotStem = 26 / sc;
    const defs = [
      { id: "nw", lx: -hw, ly: -hh },
      { id: "n", lx: 0, ly: -hh },
      { id: "ne", lx: hw, ly: -hh },
      { id: "e", lx: hw, ly: 0 },
      { id: "se", lx: hw, ly: hh },
      { id: "s", lx: 0, ly: hh },
      { id: "sw", lx: -hw, ly: hh },
      { id: "w", lx: -hw, ly: 0 },
      { id: "rot", lx: 0, ly: -hh - rotStem }
    ];
    return defs.map((d) => {
      const p = localToWorld(obj, d.lx, d.ly);
      return { id: d.id, x: p.x, y: p.y, lx: d.lx, ly: d.ly };
    });
  }

  function hitTestStampHandle(obj, wx, wy, viewportScale) {
    if (!obj || obj.type !== "stamp") return null;
    const sc = Math.max(0.1, Number(viewportScale) || 1);
    const tol = 14 / sc;
    const handles = getStampHandles(obj, sc);
    // Prioritize rotation handle slightly so it's easy to grab
    for (let i = handles.length - 1; i >= 0; i--) {
      const h = handles[i];
      if (Math.hypot(wx - h.x, wy - h.y) <= (h.id === "rot" ? tol * 1.15 : tol)) {
        return h.id;
      }
    }
    return null;
  }

  function resizeStampByHandle(obj, handleId, wx, wy) {
    if (!obj || obj.type !== "stamp" || !handleId || handleId === "rot") return obj;
    const local = worldToLocal(obj, wx, wy);
    const cur = getStampDims(obj);
    let newW = cur.w;
    let newH = cur.h;
    if (handleId.includes("e") || handleId.includes("w")) {
      newW = clamp(Math.round(Math.abs(local.x) * 2), MIN_STAMP_DIM, MAX_STAMP_DIM);
    }
    if (handleId.includes("n") || handleId.includes("s")) {
      newH = clamp(Math.round(Math.abs(local.y) * 2), MIN_STAMP_DIM, MAX_STAMP_DIM);
    }
    obj.w = newW;
    obj.h = newH;
    obj.size = Math.round(Math.max(newW, newH));
    return obj;
  }

  function rotateStampToPoint(obj, wx, wy, snap45Enabled) {
    if (!obj) return 0;
    const cx = obj.type === "stamp" ? obj.x : (obj.x1 + obj.x2) / 2;
    const cy = obj.type === "stamp" ? obj.y : (obj.y1 + obj.y2) / 2;
    // Handle sits at top (0, -r), so add +90° to make top point toward cursor
    let deg = radToDeg(Math.atan2(wy - cy, wx - cx)) + 90;
    if (snap45Enabled) {
      deg = Math.round(deg / 45) * 45;
    }
    obj.rot = normalizeDeg(deg);
    return obj.rot;
  }

  function isPointInStamp(obj, wx, wy, extraTol) {
    const { w, h } = getStampDims(obj);
    const tol = Math.max(8, Number(extraTol) || 0);
    const local = worldToLocal(obj, wx, wy);
    return Math.abs(local.x) <= w / 2 + tol && Math.abs(local.y) <= h / 2 + tol;
  }

  /* ---------- 2. Wall-Line Magnetic Snap ---------- */
  function extractWallSegments(objects, excludeId) {
    const segs = [];
    (objects || []).forEach((o) => {
      if (!o || o.id === excludeId) return;
      if (o.type === "line") {
        segs.push({ x1: o.x1, y1: o.y1, x2: o.x2, y2: o.y2, objId: o.id });
      } else if (o.type === "rect" || o.type === "fillRect" || o.type === "wallHatch") {
        const minX = Math.min(o.x1, o.x2);
        const maxX = Math.max(o.x1, o.x2);
        const minY = Math.min(o.y1, o.y2);
        const maxY = Math.max(o.y1, o.y2);
        segs.push({ x1: minX, y1: minY, x2: maxX, y2: minY, objId: o.id });
        segs.push({ x1: maxX, y1: minY, x2: maxX, y2: maxY, objId: o.id });
        segs.push({ x1: maxX, y1: maxY, x2: minX, y2: maxY, objId: o.id });
        segs.push({ x1: minX, y1: maxY, x2: minX, y2: minY, objId: o.id });
      }
    });
    return segs;
  }

  function closestPointOnSegment(px, py, x1, y1, x2, y2) {
    const dx = x2 - x1;
    const dy = y2 - y1;
    const lenSq = dx * dx + dy * dy;
    if (lenSq < 1e-6) {
      return { x: x1, y: y1, dist: Math.hypot(px - x1, py - y1), t: 0 };
    }
    const t = clamp(((px - x1) * dx + (py - y1) * dy) / lenSq, 0, 1);
    const cx = x1 + t * dx;
    const cy = y1 + t * dy;
    return { x: cx, y: cy, dist: Math.hypot(px - cx, py - cy), t };
  }

  function snapStampToWalls(x, y, objects, excludeId, thresholdPx) {
    const thr = Number(thresholdPx) > 0 ? Number(thresholdPx) : 18;
    const segs = extractWallSegments(objects, excludeId);
    let best = null;
    for (let i = 0; i < segs.length; i++) {
      const s = segs[i];
      const cp = closestPointOnSegment(x, y, s.x1, s.y1, s.x2, s.y2);
      if (cp.dist <= thr && (!best || cp.dist < best.dist)) {
        const ang = normalizeDeg(radToDeg(Math.atan2(s.y2 - s.y1, s.x2 - s.x1)));
        best = { x: cp.x, y: cp.y, dist: cp.dist, snapped: true, segAngleDeg: ang, seg: s };
      }
    }
    return best || { x, y, dist: Infinity, snapped: false, segAngleDeg: 0, seg: null };
  }

  /* ---------- 3. CAD (O)-Style Offset ---------- */
  function resolveOffsetPx(distInput, pxPerMm) {
    const raw = Math.abs(Number(distInput) || 0);
    if (raw <= 0) return 0;
    const scale = Number(pxPerMm);
    if (Number.isFinite(scale) && scale > 0) {
      return raw * scale;
    }
    return raw;
  }

  function computeOffsetCopy(obj, distInput, sidePoint, pxPerMm, newId) {
    if (!obj || !sidePoint) return null;
    const dPx = resolveOffsetPx(distInput, pxPerMm);
    if (dPx <= 0.5) return null;
    const clone = JSON.parse(JSON.stringify(obj));
    if (newId) clone.id = newId;

    if (obj.type === "line" || obj.type === "dim") {
      const dx = obj.x2 - obj.x1;
      const dy = obj.y2 - obj.y1;
      const len = Math.hypot(dx, dy);
      if (len < 1e-4) return null;
      const nx = -dy / len;
      const ny = dx / len;
      const cross = (sidePoint.x - obj.x1) * nx + (sidePoint.y - obj.y1) * ny;
      const sign = cross >= 0 ? 1 : -1;
      clone.x1 = obj.x1 + nx * sign * dPx;
      clone.y1 = obj.y1 + ny * sign * dPx;
      clone.x2 = obj.x2 + nx * sign * dPx;
      clone.y2 = obj.y2 + ny * sign * dPx;
      return clone;
    }

    if (obj.type === "rect" || obj.type === "fillRect" || obj.type === "wallHatch") {
      const minX = Math.min(obj.x1, obj.x2);
      const maxX = Math.max(obj.x1, obj.x2);
      const minY = Math.min(obj.y1, obj.y2);
      const maxY = Math.max(obj.y1, obj.y2);
      const inside =
        sidePoint.x >= minX &&
        sidePoint.x <= maxX &&
        sidePoint.y >= minY &&
        sidePoint.y <= maxY;
      const delta = inside ? -dPx : dPx;
      const nMinX = minX - delta;
      const nMaxX = maxX + delta;
      const nMinY = minY - delta;
      const nMaxY = maxY + delta;
      if (nMaxX - nMinX < 4 || nMaxY - nMinY < 4) return null;
      clone.x1 = nMinX;
      clone.y1 = nMinY;
      clone.x2 = nMaxX;
      clone.y2 = nMaxY;
      return clone;
    }

    return null;
  }

  function isOffsettable(obj) {
    return Boolean(obj && (obj.type === "line" || obj.type === "rect" || obj.type === "fillRect" || obj.type === "wallHatch"));
  }

  /* ---------- 4. Draw Helpers (Handles & Wall Hatch) ---------- */
  function drawStampSelectionHandles(ctx, obj, viewportScale) {
    const sc = Math.max(0.1, Number(viewportScale) || 1);
    const { w, h } = getStampDims(obj);
    const pad = 6 / sc;
    const hw = w / 2 + pad;
    const hh = h / 2 + pad;
    const rotStem = 26 / sc;
    const hr = 5.5 / sc;
    const rr = 7 / sc;

    ctx.save();
    ctx.translate(obj.x, obj.y);
    ctx.rotate(degToRad(obj.rot || 0));

    // Bounding dashed frame
    ctx.strokeStyle = "rgba(6, 182, 212, 0.9)";
    ctx.lineWidth = 1.6 / sc;
    ctx.setLineDash([5 / sc, 4 / sc]);
    ctx.strokeRect(-hw, -hh, hw * 2, hh * 2);
    ctx.setLineDash([]);

    // Rotation stem
    ctx.beginPath();
    ctx.moveTo(0, -hh);
    ctx.lineTo(0, -hh - rotStem);
    ctx.strokeStyle = "#38bdf8";
    ctx.lineWidth = 1.6 / sc;
    ctx.stroke();

    // 8 Resize handles
    const pts = [
      [-hw, -hh], [0, -hh], [hw, -hh],
      [hw, 0], [hw, hh], [0, hh],
      [-hw, hh], [-hw, 0]
    ];
    ctx.fillStyle = "#ffffff";
    ctx.strokeStyle = "#0284c7";
    ctx.lineWidth = 1.8 / sc;
    pts.forEach(([x, y]) => {
      ctx.beginPath();
      ctx.rect(x - hr, y - hr, hr * 2, hr * 2);
      ctx.fill();
      ctx.stroke();
    });

    // Rotation drag knob
    ctx.beginPath();
    ctx.arc(0, -hh - rotStem, rr, 0, Math.PI * 2);
    ctx.fillStyle = "#0284c7";
    ctx.fill();
    ctx.strokeStyle = "#e0f2fe";
    ctx.lineWidth = 1.8 / sc;
    ctx.stroke();

    ctx.restore();
  }

  function drawWallHatchBlock(ctx, obj, isSelected, hexToRgba) {
    const minX = Math.min(obj.x1, obj.x2);
    const minY = Math.min(obj.y1, obj.y2);
    const w = Math.abs(obj.x2 - obj.x1);
    const h = Math.abs(obj.y2 - obj.y1);
    if (w < 1 && h < 1) return;
    const col = isSelected ? "#06b6d4" : (obj.color || "#ef4444");
    const fill = typeof hexToRgba === "function" ? hexToRgba(col, 0.16) : "rgba(239,68,68,0.16)";

    ctx.save();
    const cx = minX + w / 2;
    const cy = minY + h / 2;
    if (obj.rot) {
      ctx.translate(cx, cy);
      ctx.rotate(degToRad(obj.rot));
      ctx.translate(-cx, -cy);
    }
    ctx.fillStyle = fill;
    ctx.fillRect(minX, minY, w, h);

    // Clipped 45-degree hatch lines
    ctx.save();
    ctx.beginPath();
    ctx.rect(minX, minY, w, h);
    ctx.clip();
    ctx.strokeStyle = col;
    ctx.lineWidth = Math.max(1.2, Math.min(2.2, (obj.lineWidth || 4) * 0.45));
    const step = 12;
    ctx.beginPath();
    for (let x = minX - h; x < minX + w + h; x += step) {
      ctx.moveTo(x, minY + h);
      ctx.lineTo(x + h, minY);
    }
    ctx.stroke();
    ctx.restore();

    ctx.strokeStyle = col;
    ctx.lineWidth = isSelected ? (obj.lineWidth || 4) + 1.5 : Math.max(2, (obj.lineWidth || 4) * 0.75);
    ctx.strokeRect(minX, minY, w, h);
    ctx.restore();
  }

  /* ---------- 5. Context Menu UI (PC Right-Click) ---------- */
  function injectCadStyles() {
    if (typeof document === "undefined" || document.getElementById("fs-v140-css")) return;
    const st = document.createElement("style");
    st.id = "fs-v140-css";
    st.textContent = [
      "#fs-ctx-menu{position:fixed;z-index:9800;display:none;min-width:168px;background:rgba(15,23,42,.97);border:1px solid rgba(148,163,184,.35);border-radius:12px;padding:6px;box-shadow:0 16px 40px rgba(0,0,0,.5);backdrop-filter:blur(12px);font:600 12.5px/1.2 -apple-system,BlinkMacSystemFont,'Noto Sans KR',sans-serif;color:#f1f5f9;}",
      "#fs-ctx-menu.show{display:flex;flex-direction:column;gap:2px;}",
      "#fs-ctx-menu button{display:flex;align-items:center;justify-content:space-between;gap:12px;width:100%;border:0;background:transparent;color:#e2e8f0;padding:8px 10px;border-radius:8px;cursor:pointer;text-align:left;font:inherit;}",
      "#fs-ctx-menu button:hover{background:rgba(56,189,248,.18);color:#fff;}",
      "#fs-ctx-menu button:disabled{opacity:.38;cursor:not-allowed;}",
      "#fs-ctx-menu button.danger{color:#fca5a5;}",
      "#fs-ctx-menu button.danger:hover{background:rgba(239,68,68,.24);}",
      "#fs-ctx-menu .ctx-sep{height:1px;background:rgba(148,163,184,.2);margin:3px 4px;}",
      "#fs-offset-bar{position:fixed;top:62px;left:50%;transform:translateX(-50%);z-index:9400;display:none;align-items:center;flex-wrap:wrap;justify-content:center;gap:6px;max-width:calc(100vw - 20px);background:rgba(15,23,42,.95);border:1px solid rgba(56,189,248,.55);border-radius:12px;padding:7px 10px;box-shadow:0 12px 32px rgba(0,0,0,.45);color:#f8fafc;font:600 12px/1 system-ui,sans-serif;}",
      "#fs-offset-bar.show{display:flex;}",
      "#fs-offset-bar input{width:68px;height:28px;border-radius:7px;border:1px solid rgba(148,163,184,.4);background:#0f172a;color:#fff;padding:0 7px;font:700 12px system-ui,sans-serif;text-align:right;}",
      "#fs-offset-bar button{height:28px;padding:0 8px;border-radius:7px;border:1px solid rgba(148,163,184,.35);background:#1e293b;color:#e2e8f0;font:700 11.5px system-ui,sans-serif;cursor:pointer;white-space:nowrap;}",
      "#fs-offset-bar button.active{background:#0284c7;border-color:#38bdf8;color:#fff;}",
      "#fs-offset-bar button.close{background:#7f1d1d;border-color:#ef4444;color:#fecaca;}",
      /* Fold7 cover 390x844 & narrow phone header fix — zero clipping/collision */
      "@media(max-width:640px){",
      "  .fs-top-rail{flex-wrap:wrap;gap:5px;align-items:center;left:8px;right:8px;top:calc(8px + env(safe-area-inset-top,0px));}",
      "  .fs-brand-chip{flex:1 1 auto;min-width:0;max-width:100%;height:34px;padding:0 9px 0 7px;gap:6px;font-size:12px;}",
      "  .fs-top-actions{flex:1 1 100%;justify-content:flex-end;flex-wrap:wrap;gap:4px;}",
      "  .fs-top-actions .fs-ico-btn{width:32px;height:32px;border-radius:9px;}",
      "  #fs-cloud-fab{height:32px!important;padding:0 8px!important;font-size:10.5px!important;max-width:136px;overflow:hidden;text-overflow:ellipsis;}",
      "  #fs-snap45-btn{height:32px!important;padding:0 8px!important;font-size:10.5px!important;}",
      "  #fs-offset-bar{top:88px;padding:6px 8px;gap:4px;}",
      "  .fs-toast{top:calc(94px + env(safe-area-inset-top,0px))!important;max-width:calc(100vw - 24px);}",
      "  .fs-context-strip{max-width:calc(100vw - 16px);overflow-x:auto;flex-wrap:nowrap;justify-content:flex-start;}",
      "  .fs-context-strip > *{flex-shrink:0;}",
      "}"
    ].join("\n");
    document.head.appendChild(st);
  }

  function showContextMenu(clientX, clientY, items) {
    if (typeof document === "undefined") return;
    injectCadStyles();
    let menu = document.getElementById("fs-ctx-menu");
    if (!menu) {
      menu = document.createElement("div");
      menu.id = "fs-ctx-menu";
      menu.setAttribute("role", "menu");
      document.body.appendChild(menu);
      document.addEventListener("pointerdown", (e) => {
        if (!menu.contains(e.target)) menu.classList.remove("show");
      }, true);
      window.addEventListener("keydown", (e) => {
        if (e.key === "Escape") menu.classList.remove("show");
      });
    }
    menu.innerHTML = "";
    items.forEach((it) => {
      if (it.sep) {
        const sep = document.createElement("div");
        sep.className = "ctx-sep";
        menu.appendChild(sep);
        return;
      }
      const b = document.createElement("button");
      b.type = "button";
      b.setAttribute("role", "menuitem");
      if (it.danger) b.classList.add("danger");
      if (it.disabled) b.disabled = true;
      b.innerHTML = "<span>" + it.label + "</span>" + (it.hint ? "<small style='opacity:.6;font-size:10.5px'>" + it.hint + "</small>" : "");
      b.addEventListener("click", () => {
        menu.classList.remove("show");
        if (typeof it.action === "function") it.action();
      });
      menu.appendChild(b);
    });
    menu.classList.add("show");
    // Clamp inside viewport
    const rect = menu.getBoundingClientRect();
    const x = clamp(clientX, 8, Math.max(8, window.innerWidth - rect.width - 8));
    const y = clamp(clientY, 8, Math.max(8, window.innerHeight - rect.height - 8));
    menu.style.left = x + "px";
    menu.style.top = y + "px";
  }

  function hideContextMenu() {
    if (typeof document === "undefined") return;
    const menu = document.getElementById("fs-ctx-menu");
    if (menu) menu.classList.remove("show");
  }

  if (typeof document !== "undefined") {
    if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", injectCadStyles);
    else injectCadStyles();
  }

  const api = Object.freeze({
    VERSION,
    OFFSET_PRESETS,
    MIN_STAMP_DIM,
    MAX_STAMP_DIM,
    getStampDims,
    worldToLocal,
    localToWorld,
    getStampHandles,
    hitTestStampHandle,
    resizeStampByHandle,
    rotateStampToPoint,
    isPointInStamp,
    extractWallSegments,
    closestPointOnSegment,
    snapStampToWalls,
    resolveOffsetPx,
    computeOffsetCopy,
    isOffsettable,
    drawStampSelectionHandles,
    drawWallHatchBlock,
    injectCadStyles,
    showContextMenu,
    hideContextMenu
  });

  if (typeof module !== "undefined" && module.exports) {
    module.exports = api;
  }
  global.FieldSketchCAD = api;
})(typeof window !== "undefined" ? window : globalThis);
