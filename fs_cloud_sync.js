/* FieldSketch Pro PWA v1.3.0 — Optional Supabase Cloud Sync & Offline Queue */
(function (global) {
  "use strict";

  const DEFAULT_URL = "https://yzuogbfqqigvzmlzugun.supabase.co";
  const CFG_KEY = "fs_cloud_cfg_v120";
  const SESSION_KEY = "fs_cloud_session_v120";
  const QUEUE_KEY = "fs_cloud_queue_v120";
  const IDB_NAME = "fs_cloud_blobs_v120";
  const IDB_STORE = "blobs";
  const BUCKET = "field-sketches";
  const TRADES = ["목공·경량", "타일·욕실", "전기·조명", "도장·필름", "도배·장판", "설비·배관", "철거·폐기물", "샷시·창호", "가구·싱크", "공통·기타"];

  function safeSegment(v, fallback) {
    const cleaned = String(v == null ? "" : v).trim().replace(/[\\/:*?"<>|\s]+/g, "_").replace(/_+/g, "_").replace(/^_|_$/g, "");
    return cleaned ? cleaned.slice(0, 40) : (fallback || "미지정");
  }

  function todayYMD() {
    const d = new Date();
    return d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0");
  }

  function buildFileName(meta) {
    const ymd = String((meta && meta.workDate) || todayYMD()).replace(/[^0-9]/g, "").slice(0, 8) || todayYMD().replace(/-/g, "");
    const site = safeSegment(meta && meta.siteName, "현장미지정");
    const trade = safeSegment(meta && meta.trade, "공종미지정");
    const space = safeSegment(meta && meta.space, "공간미지정");
    const note = safeSegment(meta && meta.instruction, "실측스케치");
    return ymd + "_" + site + "_" + trade + "_" + space + "_" + note + ".fieldsketch.json";
  }

  function buildStoragePath(ownerId, workDate, itemId, ext) {
    const safeOwner = String(ownerId || "anon").replace(/[^a-zA-Z0-9_-]/g, "") || "anon";
    const ymd = String(workDate || todayYMD()).replace(/[^0-9]/g, "").slice(0, 8) || todayYMD().replace(/-/g, "");
    const safeId = String(itemId || ("sk_" + Date.now())).replace(/[^a-zA-Z0-9_-]/g, "") || ("sk_" + Date.now());
    const safeExt = String(ext || "webp").toLowerCase().replace(/[^a-z0-9]/g, "") || "webp";
    return safeOwner + "/" + ymd + "/" + safeId + "." + safeExt;
  }

  async function readErrorDetail(res) {
    try {
      const txt = await res.text();
      if (!txt) return "";
      try {
        const j = JSON.parse(txt);
        return [j.code, j.message || j.error || j.error_description, j.details, j.hint].filter(Boolean).join(" · ").slice(0, 220);
      } catch (_) {
        return txt.slice(0, 220);
      }
    } catch (_) { return ""; }
  }

  function assertSafeKey(rawKey) {
    const k = String(rawKey || "").trim();
    if (!k) throw new Error("Publishable / Anon 키를 입력해 줘.");
    if (k.startsWith("sb_secret_") || /service_role/i.test(k)) {
      throw new Error("보안 차단: service_role 또는 sb_secret_ 키는 절대 사용할 수 없어.");
    }
    if (k.startsWith("eyJ")) {
      const parts = k.split(".");
      if (parts.length === 3 && typeof atob === "function") {
        try {
          const payload = JSON.parse(atob(parts[1].replace(/-/g, "+").replace(/_/g, "/")));
          if (payload && payload.role === "service_role") {
            throw new Error("보안 차단: JWT role=service_role 키는 사용할 수 없어.");
          }
        } catch (e) {
          if (e && String(e.message || "").indexOf("보안 차단") === 0) throw e;
        }
      }
      return k;
    }
    if (k.startsWith("sb_publishable_")) return k;
    return k;
  }

  function buildSketchPayload(meta, appState) {
    const sheets = (appState && Array.isArray(appState.sheets)) ? appState.sheets : [];
    const totalMemos = sheets.reduce((acc, s) => acc + (Array.isArray(s.memos) ? s.memos.length : 0), 0);
    const totalObjs = sheets.reduce((acc, s) => acc + (Array.isArray(s.objects) ? s.objects.length : 0), 0);
    return {
      schemaVersion: "fieldsketch-1.0",
      exportedAt: new Date().toISOString(),
      projectId: (appState && appState.projectId) || ("fs_" + Date.now()),
      name: meta.siteName || (appState && appState.siteName) || "현장미지정",
      trade: meta.trade || "공통·기타",
      space: meta.space || "",
      workDate: meta.workDate || todayYMD(),
      instruction: meta.instruction || "",
      summary: { sheetCount: sheets.length, objectCount: totalObjs, memoCount: totalMemos },
      rawState: appState || {}
    };
  }

  function fetchWithTimeout(url, opts, ms) {
    const ctrl = (typeof AbortController !== "undefined") ? new AbortController() : null;
    const timer = ctrl ? setTimeout(() => ctrl.abort(), ms || 15000) : null;
    const merged = Object.assign({}, opts || {}, ctrl ? { signal: ctrl.signal } : {});
    return fetch(url, merged).catch((err) => {
      if (err && err.name === "AbortError") {
        const te = new Error("네트워크 응답 시간이 초과됐어.");
        te.name = "AbortError";
        throw te;
      }
      throw err;
    }).finally(() => { if (timer) clearTimeout(timer); });
  }

  function readJson(key, fallback) {
    try {
      const raw = global.localStorage ? global.localStorage.getItem(key) : null;
      return raw ? JSON.parse(raw) : fallback;
    } catch (_) { return fallback; }
  }

  function writeJson(key, val) {
    try {
      if (global.localStorage) global.localStorage.setItem(key, JSON.stringify(val));
    } catch (_) {}
  }

  function idbOpen() {
    return new Promise((resolve, reject) => {
      if (!global.indexedDB) return resolve(null);
      const req = global.indexedDB.open(IDB_NAME, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(IDB_STORE)) db.createObjectStore(IDB_STORE);
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }

  async function idbPutBlob(id, blob) {
    const db = await idbOpen();
    if (!db || !blob) return false;
    return new Promise((resolve) => {
      const tx = db.transaction(IDB_STORE, "readwrite");
      tx.objectStore(IDB_STORE).put(blob, id);
      tx.oncomplete = () => resolve(true);
      tx.onerror = () => resolve(false);
    });
  }

  async function idbGetBlob(id) {
    const db = await idbOpen();
    if (!db) return null;
    return new Promise((resolve) => {
      const tx = db.transaction(IDB_STORE, "readonly");
      const req = tx.objectStore(IDB_STORE).get(id);
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => resolve(null);
    });
  }

  async function idbDelBlob(id) {
    const db = await idbOpen();
    if (!db) return;
    try {
      const tx = db.transaction(IDB_STORE, "readwrite");
      tx.objectStore(IDB_STORE).delete(id);
    } catch (_) {}
  }

  function compressCanvas(canvas, maxDim, quality) {
    return new Promise((resolve) => {
      if (!canvas) return resolve({ blob: null, ext: "jpg", mime: "image/jpeg" });
      const w = canvas.width || 1200;
      const h = canvas.height || 900;
      const scale = Math.min(1, (maxDim || 1400) / Math.max(w, h));
      const out = document.createElement("canvas");
      out.width = Math.max(1, Math.round(w * scale));
      out.height = Math.max(1, Math.round(h * scale));
      const ctx = out.getContext("2d");
      ctx.fillStyle = "#0f172a";
      ctx.fillRect(0, 0, out.width, out.height);
      ctx.drawImage(canvas, 0, 0, out.width, out.height);
      const tryFormat = (mime, ext) => new Promise((res) => {
        if (out.toBlob) out.toBlob((b) => res(b ? { blob: b, ext, mime } : null), mime, quality || 0.78);
        else res(null);
      });
      tryFormat("image/webp", "webp").then((r) => {
        if (r && r.blob && r.blob.type === "image/webp") return resolve(r);
        tryFormat("image/jpeg", "jpg").then((j) => resolve(j || { blob: null, ext: "jpg", mime: "image/jpeg" }));
      });
    });
  }

  async function captureCurrentImage() {
    const app = global.FieldSketch;
    if (app && typeof app.exportData === "function") {
      try {
        const exp = await app.exportData();
        if (exp && exp.dataUrl) {
          const img = new Image();
          await new Promise((res, rej) => { img.onload = res; img.onerror = rej; img.src = exp.dataUrl; });
          return compressCanvas(img, 1400, 0.78);
        }
      } catch (_) {}
    }
    const cvs = document.querySelector("#app canvas");
    return compressCanvas(cvs, 1400, 0.78);
  }

  function createQueueManager(storage) {
    const st = storage || {
      get: () => readJson(QUEUE_KEY, []),
      set: (arr) => writeJson(QUEUE_KEY, arr)
    };
    return {
      list: () => {
        const arr = st.get();
        return Array.isArray(arr) ? arr : [];
      },
      enqueue: (item) => {
        const arr = (st.get() || []).filter((x) => x.id !== item.id);
        arr.push(Object.assign({ queuedAt: new Date().toISOString(), retries: 0 }, item));
        st.set(arr);
        return arr.length;
      },
      remove: (id) => {
        const arr = (st.get() || []).filter((x) => x.id !== id);
        st.set(arr);
        return arr.length;
      },
      markRetry: (id, errMsg) => {
        const arr = (st.get() || []).map((x) =>
          x.id === id ? Object.assign({}, x, { retries: (x.retries || 0) + 1, lastError: String(errMsg || "") }) : x
        );
        st.set(arr);
        return arr;
      }
    };
  }

  const queue = createQueueManager();
  let syncing = false;

  function getConfig() {
    const c = readJson(CFG_KEY, {});
    return { url: (c.url || DEFAULT_URL).replace(/\/+$/, ""), key: c.key || "" };
  }

  function getSession() {
    const s = readJson(SESSION_KEY, null);
    return (s && s.access_token && s.user && s.user.id) ? s : null;
  }

  async function signIn(url, rawKey, email, password) {
    const cleanUrl = String(url || DEFAULT_URL).trim().replace(/\/+$/, "");
    const cleanKey = assertSafeKey(rawKey);
    const res = await fetchWithTimeout(cleanUrl + "/auth/v1/token?grant_type=password", {
      method: "POST",
      headers: { apikey: cleanKey, "Content-Type": "application/json" },
      body: JSON.stringify({ email: String(email || "").trim(), password: String(password || "") })
    }, 15000);
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.access_token) throw new Error(data.error_description || data.msg || "로그인 실패 (이메일/비밀번호/키 확인)");
    writeJson(CFG_KEY, { url: cleanUrl, key: cleanKey });
    writeJson(SESSION_KEY, data);
    return data;
  }

  function signOut() {
    try { global.localStorage.removeItem(SESSION_KEY); } catch (_) {}
    updateBadge();
  }

  async function uploadItem(item, blob) {
    const cfg = getConfig();
    const sess = getSession();
    if (!cfg.url || !cfg.key || !sess) throw new Error("클라우드 로그인이 필요해.");
    const ownerId = sess.user.id;
    const ext = item.ext || "webp";
    const storagePath = buildStoragePath(ownerId, item.workDate, item.id, ext);
    let uploadedPath = null;
    if (blob) {
      const up = await fetchWithTimeout(cfg.url + "/storage/v1/object/" + BUCKET + "/" + encodeURI(storagePath), {
        method: "POST",
        headers: {
          apikey: cfg.key,
          Authorization: "Bearer " + sess.access_token,
          "Content-Type": item.mime || "image/webp",
          "x-upsert": "true"
        },
        body: blob
      }, 25000);
      if (!up.ok) { const d = await readErrorDetail(up); throw new Error("Storage 업로드 실패 (" + up.status + ")" + (d ? ": " + d : "")); }
      uploadedPath = storagePath;
    }
    const row = {
      owner_id: ownerId,
      site_name: item.siteName,
      trade: item.trade,
      space: item.space,
      work_date: item.workDate,
      instruction: item.instruction,
      filename: item.fileName,
      sketch_json: item.sketchJson,
      image_path: uploadedPath,
      image_mime: uploadedPath ? (item.mime || "image/webp") : null
    };
    const dbRes = await fetchWithTimeout(cfg.url + "/rest/v1/field_sketches", {
      method: "POST",
      headers: {
        apikey: cfg.key,
        Authorization: "Bearer " + sess.access_token,
        "Content-Type": "application/json",
        Prefer: "return=representation"
      },
      body: JSON.stringify(row)
    }, 15000);
    if (!dbRes.ok) { const d = await readErrorDetail(dbRes); throw new Error("DB 저장 실패 (" + dbRes.status + ")" + (d ? ": " + d : "")); }
    return true;
  }

  async function flushQueue() {
    if (syncing) return { ok: 0, fail: 0, skipped: true };
    const items = queue.list();
    if (!items.length) { updateBadge(); return { ok: 0, fail: 0 }; }
    if (global.navigator && global.navigator.onLine === false) { updateBadge("offline"); return { ok: 0, fail: items.length, offline: true }; }
    if (!getSession()) { updateBadge(); return { ok: 0, fail: items.length, unauth: true }; }
    syncing = true;
    updateBadge("syncing");
    let ok = 0, fail = 0, lastError = "";
    for (const item of items) {
      try {
        const blob = await idbGetBlob(item.id);
        await uploadItem(item, blob);
        queue.remove(item.id);
        await idbDelBlob(item.id);
        ok++;
      } catch (e) {
        lastError = (e && e.message) ? String(e.message) : String(e || "알 수 없는 오류");
        queue.markRetry(item.id, lastError);
        fail++;
      }
    }
    syncing = false;
    updateBadge(fail ? "warn" : "done");
    return { ok, fail, lastError };
  }

  function downloadLocalJson(fileName, payload) {
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: "application/json;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url; a.download = fileName;
    document.body.appendChild(a); a.click();
    setTimeout(() => { a.remove(); URL.revokeObjectURL(url); }, 600);
  }

  function injectStyles() {
    if (document.getElementById("fs-cloud-css")) return;
    const st = document.createElement("style");
    st.id = "fs-cloud-css";
    st.textContent = [
      "#fs-cloud-fab{display:inline-flex;align-items:center;gap:6px;height:36px;background:rgba(15,23,42,.92);color:#f1f5f9;border:1px solid rgba(148,163,184,.35);border-radius:999px;padding:0 11px;font:600 11.5px/1 system-ui,sans-serif;cursor:pointer;backdrop-filter:blur(8px);white-space:nowrap;flex-shrink:0;}",
      "#fs-cloud-fab.is-floating{position:fixed;bottom:calc(env(safe-area-inset-bottom,0px) + 12px);left:calc(env(safe-area-inset-left,0px) + 12px);z-index:30;}",
      "@media(max-width:520px){#fs-cloud-fab{padding:0 9px;font-size:11px;height:32px;}}",
      "#fs-cloud-fab .fs-dot{width:8px;height:8px;border-radius:50%;background:#64748b;}",
      "#fs-cloud-fab[data-st='done'] .fs-dot{background:#10b981;}",
      "#fs-cloud-fab[data-st='pending'] .fs-dot{background:#f59e0b;}",
      "#fs-cloud-fab[data-st='offline'] .fs-dot{background:#ef4444;}",
      "#fs-cloud-fab[data-st='syncing'] .fs-dot{background:#3b82f6;}",
      "#fs-cloud-modal{position:fixed;inset:0;z-index:9500;display:none;align-items:center;justify-content:center;background:rgba(2,6,23,.72);padding:16px;}",
      "#fs-cloud-modal.show{display:flex;}",
      "#fs-cloud-modal .fc-card{width:min(440px,100%);max-height:90vh;overflow:auto;background:#111a2c;color:#f1f5f9;border:1px solid rgba(148,163,184,.3);border-radius:14px;padding:16px;font:13px/1.45 system-ui,sans-serif;box-shadow:0 20px 50px rgba(0,0,0,.5);}",
      "#fs-cloud-modal h3{margin:0 0 10px;font-size:15px;display:flex;justify-content:space-between;align-items:center;}",
      "#fs-cloud-modal label{display:block;font-size:11.5px;color:#94a3b8;margin:8px 0 3px;}",
      "#fs-cloud-modal input,#fs-cloud-modal select{width:100%;box-sizing:border-box;background:#0f172a;color:#f1f5f9;border:1px solid rgba(148,163,184,.3);border-radius:8px;padding:7px 9px;font-size:13px;}",
      "#fs-cloud-modal .fc-grid{display:grid;grid-template-columns:1fr 1fr;gap:8px;}",
      "#fs-cloud-modal .fc-row{display:flex;gap:8px;margin-top:12px;flex-wrap:wrap;}",
      "#fs-cloud-modal button{border:0;border-radius:8px;padding:8px 12px;font-weight:600;cursor:pointer;font-size:12.5px;}",
      "#fs-cloud-modal .fc-pri{background:#2563eb;color:#fff;}",
      "#fs-cloud-modal .fc-teal{background:#0f766e;color:#fff;}",
      "#fs-cloud-modal .fc-ghost{background:#1e293b;color:#e2e8f0;border:1px solid rgba(148,163,184,.25);}",
      "#fs-cloud-modal .fc-sec{border-top:1px solid rgba(148,163,184,.18);margin-top:12px;padding-top:10px;}",
      "#fs-cloud-modal .fc-msg{font-size:12px;color:#93c5fd;margin-top:8px;min-height:16px;}"
    ].join("\n");
    document.head.appendChild(st);
  }

  function updateBadge(forced) {
    const fab = document.getElementById("fs-cloud-fab");
    if (!fab) return;
    const cnt = queue.list().length;
    const offline = global.navigator && global.navigator.onLine === false;
    const st = forced || (offline ? "offline" : (cnt ? "pending" : (getSession() ? "done" : "idle")));
    fab.setAttribute("data-st", st);
    const label = st === "syncing" ? "동기화 중..." : (offline ? ("오프라인 · 대기 " + cnt) : (cnt ? ("대기 " + cnt + "건") : (getSession() ? "클라우드 연결됨" : "클라우드 저장")));
    fab.innerHTML = '<span class="fs-dot"></span><span>' + label + "</span>";
  }

  function openModal() {
    injectStyles();
    let m = document.getElementById("fs-cloud-modal");
    if (!m) {
      m = document.createElement("div");
      m.id = "fs-cloud-modal";
      const cfg = getConfig();
      const site = (global.FieldSketch && global.FieldSketch.state && global.FieldSketch.state.siteName) || "";
      m.innerHTML =
        '<div class="fc-card">' +
          '<h3><span>클라우드 저장 · 동기화 (v1.3.0)</span><button type="button" class="fc-ghost" id="fc-close">닫기</button></h3>' +
          '<div class="fc-grid">' +
            '<div><label>현장명</label><input id="fc-site" placeholder="예: 해운대 푸르지오" value="' + site.replace(/"/g, "&quot;") + '" /></div>' +
            '<div><label>날짜</label><input id="fc-date" type="date" value="' + todayYMD() + '" /></div>' +
          '</div>' +
          '<div class="fc-grid">' +
            '<div><label>공종</label><select id="fc-trade">' + TRADES.map((t) => '<option value="' + t + '">' + t + '</option>').join("") + '</select></div>' +
            '<div><label>공간</label><input id="fc-space" placeholder="예: 거실, 안방욕실" /></div>' +
          '</div>' +
          '<label>한 줄 지시</label><input id="fc-note" placeholder="예: 콘센트 높이 1100, 간접등 박스 150" />' +
          '<div class="fc-row">' +
            '<button type="button" class="fc-pri" id="fc-save-cloud">저장 + 클라우드 큐 등록</button>' +
            '<button type="button" class="fc-teal" id="fc-sync-now">지금 동기화</button>' +
            '<button type="button" class="fc-ghost" id="fc-dl-json">JSON 로컬 저장</button>' +
          '</div>' +
          '<div class="fc-sec" id="fc-auth-box">' +
            '<label>Supabase URL</label><input id="fc-url" value="' + cfg.url.replace(/"/g, "&quot;") + '" />' +
            '<label>Publishable / Anon Key (service_role 금지)</label><input id="fc-key" type="password" placeholder="sb_publishable_... 또는 eyJ..." value="' + cfg.key.replace(/"/g, "&quot;") + '" />' +
            '<div class="fc-grid">' +
              '<div><label>이메일</label><input id="fc-email" type="email" placeholder="user@example.com" /></div>' +
              '<div><label>비밀번호</label><input id="fc-pw" type="password" placeholder="••••••••" /></div>' +
            '</div>' +
            '<div class="fc-row">' +
              '<button type="button" class="fc-pri" id="fc-login">Supabase 로그인</button>' +
              '<button type="button" class="fc-ghost" id="fc-logout">로그아웃</button>' +
            '</div>' +
          '</div>' +
          '<div class="fc-msg" id="fc-msg"></div>' +
        '</div>';
      document.body.appendChild(m);
      const setMsg = (txt) => { const el = m.querySelector("#fc-msg"); if (el) el.textContent = txt; };
      const getMeta = () => ({
        siteName: m.querySelector("#fc-site").value.trim() || "현장미지정",
        workDate: m.querySelector("#fc-date").value || todayYMD(),
        trade: m.querySelector("#fc-trade").value || "공통·기타",
        space: m.querySelector("#fc-space").value.trim(),
        instruction: m.querySelector("#fc-note").value.trim()
      });
      m.querySelector("#fc-close").addEventListener("click", () => m.classList.remove("show"));
      m.addEventListener("click", (e) => { if (e.target === m) m.classList.remove("show"); });
      m.querySelector("#fc-dl-json").addEventListener("click", () => {
        const meta = getMeta();
        const fn = buildFileName(meta);
        const payload = buildSketchPayload(meta, global.FieldSketch && global.FieldSketch.state);
        downloadLocalJson(fn, payload);
        setMsg("로컬 JSON 저장 완료: " + fn);
      });
      m.querySelector("#fc-save-cloud").addEventListener("click", async () => {
        const meta = getMeta();
        const id = "sk_" + Date.now() + "_" + Math.random().toString(36).slice(2, 7);
        const fileName = buildFileName(meta);
        const sketchJson = buildSketchPayload(meta, global.FieldSketch && global.FieldSketch.state);
        setMsg("스케치 이미지 압축 중...");
        const img = await captureCurrentImage();
        if (img && img.blob) await idbPutBlob(id, img.blob);
        queue.enqueue({ id, siteName: meta.siteName, workDate: meta.workDate, trade: meta.trade, space: meta.space, instruction: meta.instruction, fileName, sketchJson, ext: img.ext, mime: img.mime });
        updateBadge();
        if (getSession() && (!global.navigator || global.navigator.onLine !== false)) {
          setMsg("클라우드에 업로드 중...");
          const r = await flushQueue();
          setMsg(r.fail ? ("실패 " + r.fail + "건: " + (r.lastError || "큐에 보관됨")) : ("동기화 완료! (" + fileName + ")"));
        } else {
          setMsg("오프라인 큐에 저장됨 (" + queue.list().length + "건 대기) · 로그인/온라인 시 자동 전송");
        }
      });
      m.querySelector("#fc-sync-now").addEventListener("click", async () => {
        setMsg("대기 큐 동기화 중...");
        const r = await flushQueue();
        if (r.unauth) setMsg("먼저 아래에서 Supabase 로그인을 해 줘.");
        else if (r.offline) setMsg("오프라인 상태야. 연결되면 자동 전송할게.");
        else setMsg("완료: 성공 " + r.ok + "건 / 실패 " + r.fail + "건" + (r.lastError ? " (" + r.lastError + ")" : ""));
      });
      m.querySelector("#fc-login").addEventListener("click", async () => {
        try {
          setMsg("로그인 중...");
          await signIn(m.querySelector("#fc-url").value, m.querySelector("#fc-key").value, m.querySelector("#fc-email").value, m.querySelector("#fc-pw").value);
          updateBadge();
          setMsg("로그인 완료! 대기 큐 자동 동기화 시도 중...");
          const r = await flushQueue();
          if (r.ok || r.fail) setMsg("로그인 완료 · 성공 " + r.ok + " / 실패 " + r.fail + (r.lastError ? " (" + r.lastError + ")" : ""));
        } catch (e) { setMsg("오류: " + (e && e.message)); }
      });
      m.querySelector("#fc-logout").addEventListener("click", () => { signOut(); setMsg("로그아웃됐어. 오프라인 스케치는 계속 쓸 수 있어."); });
    }
    m.classList.add("show");
  }

  function mountUi() {
    if (typeof document === "undefined" || !document.body) return;
    injectStyles();
    const placeFab = () => {
      let fab = document.getElementById("fs-cloud-fab");
      if (!fab) {
        fab = document.createElement("button");
        fab.id = "fs-cloud-fab";
        fab.type = "button";
        fab.addEventListener("click", openModal);
      }
      const railActions = document.querySelector(".fs-top-actions");
      if (railActions) {
        fab.classList.remove("is-floating");
        if (fab.parentNode !== railActions) railActions.insertBefore(fab, railActions.firstChild);
      } else {
        fab.classList.add("is-floating");
        if (!fab.parentNode) document.body.appendChild(fab);
      }
      updateBadge();
    };
    placeFab();
    if (!document.querySelector(".fs-top-actions")) setTimeout(placeFab, 300);
    global.addEventListener("online", () => { updateBadge(); flushQueue(); });
    global.addEventListener("offline", () => updateBadge("offline"));
  }
  if (typeof document !== "undefined") {
    if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", mountUi);
    else mountUi();
  }

  global.FieldSketchCloudSync = Object.freeze({
    DEFAULT_URL,
    BUCKET,
    TRADES,
    safeSegment,
    buildFileName,
    buildStoragePath,
    assertSafeKey,
    buildSketchPayload,
    createQueueManager,
    flushQueue,
    openModal
  });
})(typeof window !== "undefined" ? window : globalThis);
