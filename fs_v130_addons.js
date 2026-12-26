/* FieldSketch Pro PWA v1.3.0 — Additive Features (45° Snap, Cloud Reload, Site Autocomplete, Watermark PNG Share) */
(function (global) {
  "use strict";

  const CFG_KEY = "fs_cloud_cfg_v120";
  const SESSION_KEY = "fs_cloud_session_v120";
  const SITES_CACHE_KEY = "fs_sites_cache_v130";
  const DEFAULT_URL = "https://yzuogbfqqigvzmlzugun.supabase.co";
  const TRADES = ["목공·경량", "타일·욕실", "전기·조명", "도장·필름", "도배·장판", "설비·배관", "철거·폐기물", "샷시·창호", "가구·싱크", "공통·기타"];

  function readJson(key, fb) {
    try {
      const r = global.localStorage ? global.localStorage.getItem(key) : null;
      return r ? JSON.parse(r) : fb;
    } catch (_) { return fb; }
  }
  function writeJson(key, val) {
    try { if (global.localStorage) global.localStorage.setItem(key, JSON.stringify(val)); } catch (_) {}
  }

  function esc(v) {
    return String(v == null ? "" : v).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
  }

  // 1. 0° / 45° / 90° Angle Snap Helper (default OFF)
  const snap45State = { enabled: false };
  function snapPoint(anchor, x, y) {
    if (!anchor) return { x, y, deg: 0 };
    const dx = x - anchor.x;
    const dy = y - anchor.y;
    const dist = Math.hypot(dx, dy);
    if (dist < 1) return { x, y, deg: 0 };
    const rawRad = Math.atan2(dy, dx);
    const step = Math.PI / 4; // 45 degrees
    const snappedRad = Math.round(rawRad / step) * step;
    const deg = Math.round(((snappedRad * 180) / Math.PI + 360) % 360);
    return {
      x: anchor.x + Math.cos(snappedRad) * dist,
      y: anchor.y + Math.sin(snappedRad) * dist,
      deg
    };
  }
  function toggleSnap45(force) {
    snap45State.enabled = typeof force === "boolean" ? force : !snap45State.enabled;
    const btn = document.getElementById("fs-snap45-btn");
    if (btn) {
      btn.setAttribute("data-on", snap45State.enabled ? "1" : "0");
      btn.textContent = snap45State.enabled ? "45° ON" : "45°";
    }
    if (global.FieldSketch && typeof global.FieldSketch.showToast === "function") {
      global.FieldSketch.showToast(snap45State.enabled ? "0°/45°/90° 자동 스냅 켜짐" : "0°/45°/90° 자동 스냅 꺼짐");
    }
    return snap45State.enabled;
  }

  global.FieldSketchSnap45 = {
    get enabled() { return snap45State.enabled; },
    snapPoint,
    toggle: toggleSnap45
  };

  // 2. Supabase Auth Helper (reuses fs_cloud_sync session)
  function getCtx() {
    const cfg = readJson(CFG_KEY, {});
    const sess = readJson(SESSION_KEY, null);
    const url = String(cfg.url || DEFAULT_URL).replace(/\/+$/, "");
    const key = String(cfg.key || "").trim();
    if (!key || !sess || !sess.access_token) return null;
    if (/service_role/i.test(key) || key.startsWith("sb_secret_")) return null;
    return { url, key, token: sess.access_token };
  }

  function mergeSiteNames(lists) {
    const seen = new Set();
    const out = [];
    (lists || []).forEach((arr) => {
      (Array.isArray(arr) ? arr : []).forEach((name) => {
        const clean = String(name || "").trim();
        if (clean && !seen.has(clean)) { seen.add(clean); out.push(clean); }
      });
    });
    return out;
  }

  async function fetchActiveSiteNames() {
    const cached = readJson(SITES_CACHE_KEY, []);
    const ctx = getCtx();
    if (!ctx) return mergeSiteNames([cached]);
    const headers = { apikey: ctx.key, Authorization: "Bearer " + ctx.token };
    let fromSites = [];
    let fromSketches = [];
    try {
      const r1 = await fetch(ctx.url + "/rest/v1/sites?select=site_name&order=updated_at.desc&limit=100", { headers });
      if (r1.ok) {
        const rows = await r1.json();
        fromSites = (Array.isArray(rows) ? rows : []).map((r) => r && r.site_name);
      }
    } catch (_) {}
    try {
      const r2 = await fetch(ctx.url + "/rest/v1/field_sketches?select=site_name&order=created_at.desc&limit=100", { headers });
      if (r2.ok) {
        const rows = await r2.json();
        fromSketches = (Array.isArray(rows) ? rows : []).map((r) => r && r.site_name);
      }
    } catch (_) {}
    const merged = mergeSiteNames([fromSites, fromSketches, cached]);
    writeJson(SITES_CACHE_KEY, merged.slice(0, 120));
    return merged;
  }

  async function attachSiteDatalist() {
    const names = await fetchActiveSiteNames();
    let dl = document.getElementById("fs-sites-datalist");
    if (!dl) {
      dl = document.createElement("datalist");
      dl.id = "fs-sites-datalist";
      document.body.appendChild(dl);
    }
    dl.innerHTML = names.map((n) => '<option value="' + esc(n) + '"></option>').join("");
    const siteInp = document.getElementById("fc-site");
    if (siteInp) siteInp.setAttribute("list", "fs-sites-datalist");
    const trInp = document.getElementById("fc-trade-list");
    if (!trInp) {
      const td = document.createElement("datalist");
      td.id = "fc-trade-list";
      td.innerHTML = TRADES.map((t) => '<option value="' + esc(t) + '"></option>').join("");
      document.body.appendChild(td);
    }
    return names;
  }

  // 3. Cloud Reload / Continue Drawing
  async function fetchCloudSketches() {
    const ctx = getCtx();
    if (!ctx) return { ok: false, reason: "클라우드 로그인 후 불러올 수 있어.", rows: [] };
    try {
      const res = await fetch(
        ctx.url + "/rest/v1/field_sketches?select=id,site_name,trade,space,work_date,instruction,filename,sketch_json,created_at&order=created_at.desc&limit=40",
        { headers: { apikey: ctx.key, Authorization: "Bearer " + ctx.token } }
      );
      if (!res.ok) return { ok: false, reason: "불러오기 실패 (" + res.status + ")", rows: [] };
      const rows = await res.json();
      return { ok: true, rows: Array.isArray(rows) ? rows : [] };
    } catch (e) {
      return { ok: false, reason: (e && e.message) || "네트워크 오류", rows: [] };
    }
  }

  function applySketchJsonToCanvas(sketchJson) {
    const app = global.FieldSketch;
    if (!app || !sketchJson) return false;
    const rawState = sketchJson.rawState || sketchJson;
    if (!rawState || typeof rawState !== "object" || !Array.isArray(rawState.sheets)) return false;
    if (typeof app.applyStateObject === "function") {
      app.applyStateObject(rawState);
    } else if (typeof app.loadProjectData === "function") {
      app.loadProjectData(rawState);
    } else {
      Object.assign(app.state, rawState);
      if (typeof app.render === "function") app.render();
      if (typeof app.renderUi === "function") app.renderUi();
    }
    if (typeof app.showToast === "function") app.showToast("클라우드 스케치 불러오기 완료!");
    return true;
  }

  // 4. Foreman KakaoTalk Watermark PNG 1-Click Share
  function formatWatermarkBar(meta) {
    const m = meta || {};
    const date = m.workDate || new Date().toISOString().slice(0, 10);
    const trade = m.trade || "공통·기타";
    const space = m.space || "전체";
    const note = m.instruction || "현장 실측 확인";
    return "[ " + [date, trade, space, note].join(" | ") + " ]";
  }

  function drawWatermarkOnCanvas(srcCanvas, meta) {
    const w = (srcCanvas && srcCanvas.width) || 1200;
    const h = (srcCanvas && srcCanvas.height) || 900;
    const out = document.createElement("canvas");
    out.width = w; out.height = h;
    const ctx = out.getContext("2d");
    ctx.fillStyle = "#0f172a";
    ctx.fillRect(0, 0, w, h);
    if (srcCanvas) ctx.drawImage(srcCanvas, 0, 0, w, h);
    const barH = Math.max(44, Math.round(h * 0.065));
    ctx.fillStyle = "rgba(15, 23, 42, 0.86)";
    ctx.fillRect(0, h - barH, w, barH);
    ctx.fillStyle = "#f8fafc";
    ctx.font = "700 " + Math.max(15, Math.round(barH * 0.4)) + "px system-ui, sans-serif";
    ctx.textBaseline = "middle";
    ctx.textAlign = "left";
    ctx.fillText(formatWatermarkBar(meta), 18, h - barH / 2);
    ctx.fillStyle = "#38bdf8";
    ctx.textAlign = "right";
    ctx.fillText("FieldSketch v1.4.0", w - 18, h - barH / 2);
    return out;
  }

  async function shareWatermarkPng(meta) {
    const app = global.FieldSketch;
    let src = null;
    if (app && typeof app.exportData === "function") {
      try {
        const exp = await app.exportData();
        if (exp && exp.dataUrl) {
          const img = new Image();
          await new Promise((res, rej) => { img.onload = res; img.onerror = rej; img.src = exp.dataUrl; });
          src = img;
        }
      } catch (_) {}
    }
    if (!src) src = document.querySelector("#app canvas");
    const out = drawWatermarkOnCanvas(src, meta);
    const blob = await new Promise((res) => out.toBlob(res, "image/png"));
    if (!blob) return { ok: false, reason: "PNG 변환 실패" };
    const safeDate = String((meta && meta.workDate) || new Date().toISOString().slice(0, 10)).replace(/[^0-9]/g, "");
    const fname = "fieldsketch_" + safeDate + "_watermark.png";
    const file = (typeof File !== "undefined") ? new File([blob], fname, { type: "image/png" }) : null;
    if (file && global.navigator && typeof global.navigator.canShare === "function" && global.navigator.canShare({ files: [file] })) {
      try {
        await global.navigator.share({ files: [file], title: "현장 스케치", text: formatWatermarkBar(meta) });
        return { ok: true, mode: "share", filename: fname };
      } catch (e) {
        if (e && e.name === "AbortError") return { ok: false, aborted: true };
      }
    }
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url; a.download = fname;
    document.body.appendChild(a); a.click();
    setTimeout(() => { a.remove(); URL.revokeObjectURL(url); }, 600);
    return { ok: true, mode: "download", filename: fname };
  }

  function injectAddonStyles() {
    if (document.getElementById("fs-v130-css")) return;
    const st = document.createElement("style");
    st.id = "fs-v130-css";
    st.textContent = [
      "#fs-snap45-btn{display:inline-flex;align-items:center;height:36px;padding:0 10px;border-radius:999px;border:1px solid rgba(148,163,184,.35);background:rgba(15,23,42,.92);color:#cbd5e1;font:700 11px/1 system-ui,sans-serif;cursor:pointer;white-space:nowrap;flex-shrink:0;}",
      "#fs-snap45-btn[data-on='1']{background:#0284c7;color:#fff;border-color:#38bdf8;}",
      "#fs-reload-modal{position:fixed;inset:0;z-index:9600;display:none;align-items:center;justify-content:center;background:rgba(2,6,23,.74);padding:16px;}",
      "#fs-reload-modal.show{display:flex;}",
      "#fs-reload-modal .fr-card{width:min(460px,100%);max-height:84vh;overflow:auto;background:#111a2c;color:#f1f5f9;border:1px solid rgba(148,163,184,.3);border-radius:14px;padding:16px;font:13px/1.45 system-ui,sans-serif;}",
      "#fs-reload-modal .fr-item{display:flex;justify-content:space-between;align-items:center;gap:8px;padding:9px;border:1px solid rgba(148,163,184,.2);border-radius:9px;margin-top:8px;background:#0f172a;}",
      "#fs-reload-modal button{border:0;border-radius:7px;padding:6px 10px;font-weight:600;cursor:pointer;font-size:12px;}",
      "@media(max-width:520px){#fs-snap45-btn{height:32px;padding:0 8px;font-size:10.5px;}}"
    ].join("\n");
    document.head.appendChild(st);
  }

  async function openReloadModal() {
    injectAddonStyles();
    let m = document.getElementById("fs-reload-modal");
    if (!m) {
      m = document.createElement("div");
      m.id = "fs-reload-modal";
      m.innerHTML = '<div class="fr-card"><div style="display:flex;justify-content:space-between;align-items:center;"><strong>클라우드 스케치 불러오기 (이어 그리기)</strong><button type="button" id="fr-close" style="background:#1e293b;color:#e2e8f0;">닫기</button></div><div id="fr-list" style="margin-top:10px;">불러오는 중...</div></div>';
      document.body.appendChild(m);
      m.querySelector("#fr-close").addEventListener("click", () => m.classList.remove("show"));
      m.addEventListener("click", (e) => { if (e.target === m) m.classList.remove("show"); });
    }
    m.classList.add("show");
    const listEl = m.querySelector("#fr-list");
    listEl.textContent = "클라우드 스케치를 불러오는 중...";
    const res = await fetchCloudSketches();
    if (!res.ok) { listEl.textContent = res.reason; return; }
    if (!res.rows.length) { listEl.textContent = "저장된 클라우드 스케치가 없어."; return; }
    listEl.innerHTML = res.rows.map((r, i) =>
      '<div class="fr-item"><div style="min-width:0;"><div style="font-weight:700;font-size:12.5px;">' + esc(r.site_name || "현장미지정") + " · " + esc(r.trade || "공통") + '</div><div style="font-size:11px;color:#94a3b8;">' + esc(r.work_date || "") + " · " + esc(r.instruction || r.filename || "") + '</div></div><button type="button" data-fr-load="' + i + '" style="background:#2563eb;color:#fff;flex-shrink:0;">불러오기</button></div>'
    ).join("");
    listEl.querySelectorAll("[data-fr-load]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const row = res.rows[Number(btn.getAttribute("data-fr-load"))];
        if (row && applySketchJsonToCanvas(row.sketch_json)) m.classList.remove("show");
      });
    });
  }

  function enhanceCloudModalButtons() {
    const row = document.querySelector("#fs-cloud-modal .fc-row");
    if (!row || document.getElementById("fc-open-reload")) return;
    attachSiteDatalist();
    const bReload = document.createElement("button");
    bReload.id = "fc-open-reload"; bReload.type = "button"; bReload.className = "fc-ghost";
    bReload.textContent = "클라우드 불러오기";
    bReload.addEventListener("click", openReloadModal);
    row.appendChild(bReload);
    const bShare = document.createElement("button");
    bShare.id = "fc-watermark-share"; bShare.type = "button"; bShare.className = "fc-teal";
    bShare.textContent = "반장님 카톡 PNG 공유";
    bShare.addEventListener("click", async () => {
      const m = document.getElementById("fs-cloud-modal");
      const meta = {
        workDate: (m && m.querySelector("#fc-date")?.value) || undefined,
        trade: (m && m.querySelector("#fc-trade")?.value) || undefined,
        space: (m && m.querySelector("#fc-space")?.value) || undefined,
        instruction: (m && m.querySelector("#fc-note")?.value) || undefined
      };
      const r = await shareWatermarkPng(meta);
      const msg = m && m.querySelector("#fc-msg");
      if (msg) msg.textContent = r.ok ? (r.mode === "share" ? "카톡 공유 창 열림!" : "워터마크 PNG 저장 완료: " + r.filename) : (r.reason || "");
    });
    row.appendChild(bShare);
  }

  function mountAddons() {
    if (typeof document === "undefined" || !document.body) return;
    injectAddonStyles();
    const placeSnapBtn = () => {
      if (document.getElementById("fs-snap45-btn")) return;
      const rail = document.querySelector(".fs-top-actions");
      if (!rail) return;
      const btn = document.createElement("button");
      btn.id = "fs-snap45-btn"; btn.type = "button";
      btn.setAttribute("data-on", "0");
      btn.title = "0°/45°/90° 자동 스냅 토글";
      btn.textContent = "45°";
      btn.addEventListener("click", () => toggleSnap45());
      rail.insertBefore(btn, rail.firstChild);
    };
    placeSnapBtn();
    setTimeout(placeSnapBtn, 350);
    // Watch for cloud modal creation to inject reload & watermark share buttons
    if (typeof MutationObserver !== "undefined") {
      const obs = new MutationObserver(() => enhanceCloudModalButtons());
      obs.observe(document.body, { childList: true });
    }
    enhanceCloudModalButtons();
  }

  if (typeof document !== "undefined") {
    if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", mountAddons);
    else mountAddons();
  }

  global.FieldSketchV130 = Object.freeze({
    VERSION: "1.4.0",
    mergeSiteNames,
    fetchActiveSiteNames,
    fetchCloudSketches,
    applySketchJsonToCanvas,
    formatWatermarkBar,
    drawWatermarkOnCanvas,
    shareWatermarkPng,
    openReloadModal,
    snapPoint,
    toggleSnap45
  });
})(typeof window !== "undefined" ? window : globalThis);
