/* FieldSketch Pro PWA v1.5.2 — Bosch GLM 50-27 CG Web Bluetooth & Wall-Tap Parametric Resize
 * Additive module: preserves all v1.4.0 features intact.
 */
(function (global) {
  "use strict";

  const VERSION = "1.5.2";
  const BOSCH_SERVICE_UUID = "02a6c0d0-0451-4000-b000-fb3210111989";
  const BOSCH_CHAR_UUID = "02a6c0d1-0451-4000-b000-fb3210111989";
  const BOSCH_LEGACY_SERVICE_UUID = "00005301-0000-0041-5253-534f46540000";
  const BOSCH_LEGACY_CHAR_UUID = "00004301-0000-0041-5253-534f46540000";
  // Bosch MT-protocol Sync Container / Auto-send enable frame (best-effort trigger)
  const BOSCH_CMD_SYNC_ON = new Uint8Array([0xC0, 0x55, 0x02, 0x01, 0x00, 0x1A]);
  const DEFAULT_PX_PER_MM = 0.1; // 100px = 1,000mm (1:100 fallback when sheet is uncalibrated)
  const MAX_LOG_LINES = 40;
  const MIN_WALL_MM = 10;
  const MAX_WALL_MM = 100000;

  const state = {
    status: "disconnected", // disconnected | connecting | waiting | connected
    device: null,
    server: null,
    characteristic: null,
    deviceName: "",
    lastMm: null,
    lastRawHex: "",
    lastTimestamp: "",
    autoApply: true,
    anchorMode: "start", // start | center
    logVisible: false,
    panelOpen: false,
    logs: [],
    lastSelectedWallId: null
  };

  /* ---------- Utilities ---------- */
  function fmtMm(mm) {
    if (!Number.isFinite(mm) || mm <= 0) return "-";
    return Math.round(mm).toLocaleString("ko-KR") + " mm";
  }

  function toHex(bytes) {
    return Array.from(bytes, (b) => b.toString(16).toUpperCase().padStart(2, "0")).join(" ");
  }

  function nowTime() {
    const d = new Date();
    const hh = String(d.getHours()).padStart(2, "0");
    const mm = String(d.getMinutes()).padStart(2, "0");
    const ss = String(d.getSeconds()).padStart(2, "0");
    const ms = String(d.getMilliseconds()).padStart(3, "0");
    return `${hh}:${mm}:${ss}.${ms}`;
  }

  function isBleSupported() {
    return Boolean(
      typeof navigator !== "undefined" &&
      navigator.bluetooth &&
      typeof navigator.bluetooth.requestDevice === "function"
    );
  }

  function isPlausibleMeters(v) {
    return Number.isFinite(v) && v >= 0.03 && v <= 55.0;
  }

  /* ---------- Bosch MT-Protocol / Float32 Packet Parser ---------- */
  function parseBoschPacket(input) {
    const dv = input instanceof DataView
      ? input
      : input instanceof Uint8Array
        ? new DataView(input.buffer, input.byteOffset, input.byteLength)
        : ArrayBuffer.isView(input)
          ? new DataView(input.buffer, input.byteOffset, input.byteLength)
          : input instanceof ArrayBuffer
            ? new DataView(input)
            : null;
    if (!dv || dv.byteLength === 0) {
      return { ok: false, mm: null, meters: null, format: "empty", rawHex: "" };
    }
    const bytes = new Uint8Array(dv.buffer, dv.byteOffset, dv.byteLength);
    const rawHex = toHex(bytes);
    const len = bytes.length;

    // 1. Standard Bosch MT measurement frame: 0xC0 0x55 ... or 0xC0 0x58 ... (float32 LE @ offset 7)
    if (len >= 11 && bytes[0] === 0xC0 && (bytes[1] === 0x55 || bytes[1] === 0x58)) {
      const m = dv.getFloat32(7, true);
      if (isPlausibleMeters(m)) {
        return { ok: true, mm: Math.round(m * 1000), meters: m, format: "MT-C055@7", rawHex };
      }
    }

    // 2. Alternate Bosch MT response: status 0x00, len >= 6, float32 LE @ offset 2 / 6 / 7
    if (bytes[0] === 0x00 && len >= 6) {
      const offsets = [2, 6, 7, 3];
      for (let i = 0; i < offsets.length; i++) {
        const off = offsets[i];
        if (off + 4 <= len) {
          const m = dv.getFloat32(off, true);
          if (isPlausibleMeters(m)) {
            return { ok: true, mm: Math.round(m * 1000), meters: m, format: `MT-00@${off}`, rawHex };
          }
        }
      }
    }

    // 3. Embedded 0xC0 0x55 header anywhere in frame
    for (let i = 0; i + 11 <= len; i++) {
      if (bytes[i] === 0xC0 && (bytes[i + 1] === 0x55 || bytes[i + 1] === 0x58)) {
        const m = dv.getFloat32(i + 7, true);
        if (isPlausibleMeters(m)) {
          return { ok: true, mm: Math.round(m * 1000), meters: m, format: `MT-C055@${i + 7}`, rawHex };
        }
      }
    }

    // 4. Compact raw 4-byte float32 LE frame (meters)
    if (len === 4) {
      const m = dv.getFloat32(0, true);
      if (isPlausibleMeters(m)) {
        return { ok: true, mm: Math.round(m * 1000), meters: m, format: "F32-LE@0", rawHex };
      }
    }

    // 5. Fallback heuristic scan for 10..24 byte Bosch frames with a non-zero status payload
    if (len >= 10 && len <= 24 && (bytes[0] === 0xC0 || bytes[0] === 0xC1 || bytes[0] === 0x01)) {
      const cand = [7, 8, 6, 4, 2];
      for (let i = 0; i < cand.length; i++) {
        const off = cand[i];
        if (off + 4 <= len) {
          const m = dv.getFloat32(off, true);
          if (isPlausibleMeters(m)) {
            return { ok: true, mm: Math.round(m * 1000), meters: m, format: `SCAN-F32@${off}`, rawHex };
          }
        }
      }
    }

    return { ok: false, mm: null, meters: null, format: "unparsed", rawHex };
  }

  // Build a realistic Bosch MT-protocol measurement packet (0xC0 0x55) for simulation/QA
  function buildSimulatedBoschPacket(mm) {
    const targetMm = Math.max(MIN_WALL_MM, Math.min(MAX_WALL_MM, Number(mm) || 0));
    const meters = targetMm / 1000;
    const buf = new ArrayBuffer(12);
    const view = new DataView(buf);
    const bytes = new Uint8Array(buf);
    bytes[0] = 0xC0;
    bytes[1] = 0x55;
    bytes[2] = 0x08;
    bytes[3] = 0x00;
    bytes[4] = 0x01;
    bytes[5] = 0x00;
    bytes[6] = 0x00;
    view.setFloat32(7, meters, true);
    // Simple XOR checksum byte for readable mock packet structure
    let cs = 0;
    for (let i = 0; i < 11; i++) cs ^= bytes[i];
    bytes[11] = cs;
    return bytes;
  }

  function addLog(tag, message) {
    const line = `[${nowTime()}] ${tag}: ${message}`;
    state.logs.unshift(line);
    if (state.logs.length > MAX_LOG_LINES) state.logs.length = MAX_LOG_LINES;
    const pre = document.getElementById("fs-ble-log-pre");
    if (pre) {
      pre.textContent = state.logs.join("\n") || "수신된 원본 패킷이 없습니다.";
    }
  }

  function getApp() {
    return global.FieldSketch || null;
  }

  /* ---------- Wall-Tap Parametric Dimension Resize ---------- */
  function isResizableWall(obj) {
    return Boolean(obj && (obj.type === "line" || obj.type === "dim"));
  }

  function getSelectedWall() {
    const app = getApp();
    if (!app || !app.sheet || !app.state || !app.state.selectedId) return null;
    const obj = app.sheet.objects.find((o) => o.id === app.state.selectedId);
    return isResizableWall(obj) ? obj : null;
  }

  function getWallPxLen(obj) {
    if (!obj) return 0;
    return Math.hypot((obj.x2 || 0) - (obj.x1 || 0), (obj.y2 || 0) - (obj.y1 || 0));
  }

  function getWallCurrentMm(obj) {
    const app = getApp();
    if (!app || !obj) return null;
    const px = getWallPxLen(obj);
    if (app.sheet && Number.isFinite(app.sheet.pxPerMm) && app.sheet.pxPerMm > 0) {
      return Math.round(px / app.sheet.pxPerMm);
    }
    if (obj.type === "dim" && obj.text) {
      const m = String(obj.text).replace(/,/g, "").match(/([0-9]+(?:\.[0-9]+)?)\s*(mm|cm|m)?/i);
      if (m) {
        const val = Number(m[1]);
        const unit = (m[2] || "mm").toLowerCase();
        if (unit === "m") return Math.round(val * 1000);
        if (unit === "cm") return Math.round(val * 10);
        return Math.round(val);
      }
    }
    return Math.round(px / DEFAULT_PX_PER_MM);
  }

  function applyWallLengthMm(wallId, rawMm, sourceLabel) {
    const app = getApp();
    if (!app || !app.sheet) return false;
    const targetMm = Math.round(Number(rawMm));
    if (!Number.isFinite(targetMm) || targetMm < MIN_WALL_MM || targetMm > MAX_WALL_MM) {
      app.showToast("유효한 거리(10~100,000mm)를 입력해 주세요.", true);
      return false;
    }
    const obj = app.sheet.objects.find((o) => o.id === wallId);
    if (!isResizableWall(obj)) {
      app.showToast("크기를 변경할 벽체(직선·치수선)를 먼저 선택해 주세요.", true);
      return false;
    }

    const dx = obj.x2 - obj.x1;
    const dy = obj.y2 - obj.y1;
    const curPx = Math.hypot(dx, dy);
    const ux = curPx > 1e-4 ? dx / curPx : 1;
    const uy = curPx > 1e-4 ? dy / curPx : 0;

    app.pushHistory();

    // Ensure sheet has a real pxPerMm scale so canvas length & displayed mm label stay 1:1 synced
    if (!Number.isFinite(app.sheet.pxPerMm) || app.sheet.pxPerMm <= 0) {
      app.sheet.pxPerMm = DEFAULT_PX_PER_MM;
    }
    const targetPx = Math.max(8, targetMm * app.sheet.pxPerMm);

    if (state.anchorMode === "center") {
      const mx = (obj.x1 + obj.x2) / 2;
      const my = (obj.y1 + obj.y2) / 2;
      obj.x1 = mx - ux * (targetPx / 2);
      obj.y1 = my - uy * (targetPx / 2);
      obj.x2 = mx + ux * (targetPx / 2);
      obj.y2 = my + uy * (targetPx / 2);
    } else {
      obj.x2 = obj.x1 + ux * targetPx;
      obj.y2 = obj.y1 + uy * targetPx;
    }

    if (obj.type === "dim") {
      obj.text = `${targetMm.toLocaleString("ko-KR")}mm`;
    }
    obj.measuredMm = targetMm;
    obj.measureSource = sourceLabel || "manual";

    app.renderDraw();
    app.renderUi();
    if (typeof app.updateMetaBadges === "function") app.updateMetaBadges();
    app.scheduleAutoSave();
    syncWallDimBar();
    const prefix = sourceLabel === "ble" ? "측정값 반영" : "벽체 길이 변경";
    app.showToast(`${prefix}: ${targetMm.toLocaleString("ko-KR")} mm`);
    return true;
  }

  /* ---------- Measurement Intake (Real BLE & Simulated Packet) ---------- */
  function handleIncomingPacket(dataView, isSimulated) {
    const parsed = parseBoschPacket(dataView);
    const tag = isSimulated ? "SIM" : "RX";
    if (parsed.ok) {
      addLog(tag, `len=${dataView.byteLength} [${parsed.format}] -> ${fmtMm(parsed.mm)} | ${parsed.rawHex}`);
      state.lastMm = parsed.mm;
      state.lastRawHex = parsed.rawHex;
      state.lastTimestamp = nowTime();
      if (!isSimulated) state.status = "connected";
      updateBleUi();

      const sel = getSelectedWall();
      if (state.autoApply && sel) {
        applyWallLengthMm(sel.id, parsed.mm, "ble");
      } else {
        const app = getApp();
        if (app) app.showToast(`측정값 수신: ${fmtMm(parsed.mm)}`);
      }
      return parsed;
    }
    addLog(tag, `len=${dataView.byteLength} [미해석] | ${parsed.rawHex}`);
    updateBleUi();
    return parsed;
  }

  function simulateMeasurement(rawMm) {
    const mm = Math.round(Number(rawMm));
    if (!Number.isFinite(mm) || mm < MIN_WALL_MM || mm > MAX_WALL_MM) {
      const app = getApp();
      if (app) app.showToast("테스트 거리는 10~100,000mm 사이로 입력해 주세요.", true);
      return null;
    }
    const packet = buildSimulatedBoschPacket(mm);
    return handleIncomingPacket(new DataView(packet.buffer), true);
  }

  /* ---------- Web Bluetooth GATT Connection ---------- */
  function onDeviceDisconnected() {
    state.status = "disconnected";
    state.characteristic = null;
    state.server = null;
    addLog("BLE", "측정기 연결이 해제되었습니다.");
    updateBleUi();
  }

  const OPTIONAL_SERVICES = [
    BOSCH_SERVICE_UUID,
    BOSCH_LEGACY_SERVICE_UUID,
    "00001800-0000-1000-8000-00805f9b34fb",
    "00001801-0000-1000-8000-00805f9b34fb",
    "0000180a-0000-1000-8000-00805f9b34fb",
    "0000180f-0000-1000-8000-00805f9b34fb"
  ];

  function fmtCharProps(props) {
    if (!props) return "-";
    const list = [];
    if (props.read) list.push("read");
    if (props.write) list.push("write");
    if (props.writeWithoutResponse) list.push("writeNoResp");
    if (props.notify) list.push("notify");
    if (props.indicate) list.push("indicate");
    return list.join("/") || "-";
  }

  async function subscribeCharacteristic(ch, label) {
    ch.addEventListener("characteristicvaluechanged", (ev) => {
      const v = ev && ev.target ? ev.target.value : null;
      if (v) handleIncomingPacket(v, false);
    });
    await ch.startNotifications();
    addLog("SUB", `${label} 알림 활성화 (${ch.uuid})`);
  }

  async function tryWriteSyncCmd(ch) {
    try {
      if (ch.properties && ch.properties.writeWithoutResponse && typeof ch.writeValueWithoutResponse === "function") {
        await ch.writeValueWithoutResponse(BOSCH_CMD_SYNC_ON);
        addLog("TX", `자동 수신 요청(noResp) | ${toHex(BOSCH_CMD_SYNC_ON)}`);
      } else if (ch.properties && ch.properties.write && typeof ch.writeValue === "function") {
        await ch.writeValue(BOSCH_CMD_SYNC_ON);
        addLog("TX", `자동 수신 요청 | ${toHex(BOSCH_CMD_SYNC_ON)}`);
      }
    } catch (writeErr) {
      addLog("WARN", `자동 수신 명령 생략 (${writeErr.name || "Error"}: ${writeErr.message || writeErr})`);
    }
  }

  async function discoverAndSubscribeAll(server, alreadySubscribed) {
    let subCount = 0;
    const services = await server.getPrimaryServices();
    addLog("GATT", `발견된 서비스 ${services.length}개`);
    for (let i = 0; i < services.length; i++) {
      const svc = services[i];
      addLog("SVC", `[${i + 1}] ${svc.uuid}`);
      try {
        const chars = await svc.getCharacteristics();
        for (let j = 0; j < chars.length; j++) {
          const ch = chars[j];
          const pStr = fmtCharProps(ch.properties);
          addLog("CHR", `  ${ch.uuid} (${pStr})`);
          if (
            ch.properties &&
            (ch.properties.notify || ch.properties.indicate) &&
            !alreadySubscribed.has(ch.uuid)
          ) {
            try {
              await subscribeCharacteristic(ch, "AUTO");
              alreadySubscribed.add(ch.uuid);
              subCount++;
            } catch (se) {
              addLog("WARN", `알림 실패 ${ch.uuid}: ${se.name || "Error"}: ${se.message || se}`);
            }
          }
        }
      } catch (ce) {
        addLog("WARN", `특성 조회 실패 ${svc.uuid}: ${ce.name || "Error"}: ${ce.message || ce}`);
      }
    }
    return subCount;
  }

  async function connectBosch(useAcceptAll) {
    const app = getApp();
    if (!isBleSupported()) {
      addLog("ERR", "navigator.bluetooth 미지원 환경 (Chrome HTTPS 필요)");
      if (app) app.showToast("크롬(Chrome) 브라우저에서 열어주세요.", true);
      updateBleUi();
      return false;
    }

    let stage = "requestDevice";
    try {
      state.status = "connecting";
      updateBleUi();
      addLog("BLE", useAcceptAll ? "전체 검색 시작 (acceptAllDevices)" : "Bosch/GLM 필터 검색 시작");
      const opts = useAcceptAll
        ? { acceptAllDevices: true, optionalServices: OPTIONAL_SERVICES }
        : {
            filters: [
              { namePrefix: "GLM" },
              { namePrefix: "Bosch" },
              { namePrefix: "BOSCH" },
              { namePrefix: "PLR" },
              { services: [BOSCH_SERVICE_UUID] },
              { services: [BOSCH_LEGACY_SERVICE_UUID] }
            ],
            optionalServices: OPTIONAL_SERVICES
          };

      const device = await navigator.bluetooth.requestDevice(opts);
      state.device = device;
      state.deviceName = device.name || "Bosch GLM";
      device.addEventListener("gattserverdisconnected", onDeviceDisconnected);
      addLog("BLE", `장치 선택됨: name="${device.name || "(없음)"}" id=${device.id || "(없음)"}`);

      stage = "gatt.connect";
      const server = await device.gatt.connect();
      state.server = server;
      addLog("GATT", "GATT 서버 연결 완료");

      const alreadySubscribed = new Set();
      let subscribedAny = false;

      // 1) Try confirmed GLM 50-27 CG service (02a6c0d0/02a6c0d1), then legacy 00005301/00004301
      const targets = [
        { svc: BOSCH_SERVICE_UUID, chr: BOSCH_CHAR_UUID, label: "GLM50-27" },
        { svc: BOSCH_LEGACY_SERVICE_UUID, chr: BOSCH_LEGACY_CHAR_UUID, label: "BOSCH-LEGACY" }
      ];
      for (let ti = 0; ti < targets.length && !subscribedAny; ti++) {
        const t = targets[ti];
        stage = `getPrimaryService(${t.label})`;
        try {
          const service = await server.getPrimaryService(t.svc);
          const ch = await service.getCharacteristic(t.chr);
          state.characteristic = ch;
          stage = `startNotifications(${t.label})`;
          await subscribeCharacteristic(ch, t.label);
          alreadySubscribed.add(ch.uuid);
          subscribedAny = true;
          await tryWriteSyncCmd(ch);
        } catch (primaryErr) {
          addLog("WARN", `${t.label} UUID 건너뜀(${stage}): ${primaryErr.name || "Error"}: ${primaryErr.message || primaryErr}`);
        }
      }

      // 2) Always run full discovery if primary UUID missed (logs all services/chars for diagnostics)
      if (!subscribedAny) {
        stage = "getPrimaryServices";
        const count = await discoverAndSubscribeAll(server, alreadySubscribed);
        if (count > 0) subscribedAny = true;
        addLog("GATT", `자동 탐색 구독 완료: ${count}개 특성`);
      }

      state.status = "waiting";
      addLog("BLE", subscribedAny ? "수신 대기 중 (측정기에서 거리 측정)" : "연결됨 (알림 가능한 특성 없음 — 로그 확인 필요)");
      if (app) app.showToast(`${state.deviceName} 연결 완료`);
      updateBleUi();
      return true;
    } catch (err) {
      state.status = "disconnected";
      const errName = err && err.name ? err.name : "Error";
      const errMsg = err && err.message ? err.message : String(err);
      const cancelHint = (stage === "requestDevice" && errName === "NotFoundError") ? " (선택 취소 또는 기기 미발견)" : "";
      addLog("ERR", `[${stage}] ${errName}: ${errMsg}${cancelHint}`);
      if (app) {
        app.showToast(
          cancelHint ? "블루투스 장치를 찾지 못했거나 취소되었습니다." : `연결 오류(${errName}): 로그를 확인해 주세요.`,
          true
        );
      }
      updateBleUi();
      return false;
    }
  }

  function disconnectBosch() {
    try {
      if (state.device && state.device.gatt && state.device.gatt.connected) {
        state.device.gatt.disconnect();
      }
    } catch (_) {}
    state.status = "disconnected";
    state.characteristic = null;
    state.server = null;
    addLog("BLE", "수동 연결 해제");
    updateBleUi();
  }

  /* ---------- Monochrome UI Styles ---------- */
  function injectStyles() {
    if (typeof document === "undefined" || document.getElementById("fs-v150-css")) return;
    const st = document.createElement("style");
    st.id = "fs-v150-css";
    st.textContent = [
      /* Toolbar monochrome BLE pill */
      "#fs-ble-btn{display:inline-flex;align-items:center;gap:5px;height:36px;padding:0 10px;border-radius:999px;border:1px solid rgba(148,163,184,.36);background:rgba(15,23,42,.92);color:#e2e8f0;font:700 11px/1 -apple-system,BlinkMacSystemFont,'Noto Sans KR',sans-serif;cursor:pointer;white-space:nowrap;flex-shrink:0;backdrop-filter:blur(8px);}",
      "#fs-ble-btn:hover{border-color:rgba(226,232,240,.6);color:#fff;}",
      "#fs-ble-btn svg{width:14px;height:14px;flex-shrink:0;}",
      "#fs-ble-btn .fs-ble-dot{width:7px;height:7px;border-radius:50%;background:#64748b;flex-shrink:0;}",
      "#fs-ble-btn[data-st='connecting'] .fs-ble-dot{background:#94a3b8;}",
      "#fs-ble-btn[data-st='waiting'] .fs-ble-dot{background:#e2e8f0;}",
      "#fs-ble-btn[data-st='connected'] .fs-ble-dot{background:#f8fafc;box-shadow:0 0 0 2px rgba(248,250,252,.28);}",
      "#fs-ble-btn[data-st='connected'],#fs-ble-btn[data-st='waiting']{background:#1e293b;border-color:rgba(226,232,240,.68);color:#fff;}",
      "#fs-ble-btn .fs-ble-txt-short{display:none;}",

      /* BLE Popover Panel */
      "#fs-ble-panel{position:fixed;top:56px;right:12px;z-index:9600;width:320px;max-width:calc(100vw - 20px);display:none;flex-direction:column;gap:10px;padding:12px;border-radius:14px;background:rgba(15,23,42,.97);border:1px solid rgba(148,163,184,.36);box-shadow:0 18px 42px rgba(0,0,0,.55);backdrop-filter:blur(14px);color:#f1f5f9;font:500 12px/1.4 -apple-system,BlinkMacSystemFont,'Noto Sans KR',sans-serif;}",
      "#fs-ble-panel.show{display:flex;}",
      "#fs-ble-panel .ble-head{display:flex;align-items:center;justify-content:space-between;gap:8px;padding-bottom:8px;border-bottom:1px solid rgba(148,163,184,.2);}",
      "#fs-ble-panel .ble-title{display:flex;align-items:center;gap:6px;font-weight:800;font-size:12.5px;color:#f8fafc;white-space:nowrap;flex-shrink:0;}",
      "#fs-ble-panel .ble-title svg{width:15px;height:15px;flex-shrink:0;}",
      "#fs-ble-panel .ble-status-pill{display:inline-flex;align-items:center;gap:5px;padding:3px 8px;border-radius:999px;border:1px solid rgba(148,163,184,.35);background:rgba(30,41,59,.9);font-size:11px;font-weight:700;color:#cbd5e1;white-space:nowrap;}",
      "#fs-ble-panel .ble-status-pill[data-st='connected']{color:#fff;border-color:#e2e8f0;background:#334155;}",
      "#fs-ble-panel .ble-status-pill[data-st='waiting']{color:#e2e8f0;border-color:#94a3b8;}",
      "#fs-ble-panel .ble-close{border:1px solid rgba(148,163,184,.3);background:transparent;color:#cbd5e1;border-radius:8px;height:26px;padding:0 8px;font:700 11px/1 system-ui,sans-serif;cursor:pointer;}",
      "#fs-ble-panel .ble-banner{padding:8px 10px;border-radius:9px;border:1px solid rgba(226,232,240,.35);background:rgba(51,65,85,.55);color:#f8fafc;font-size:11.5px;line-height:1.45;}",
      "#fs-ble-panel .ble-row{display:flex;align-items:center;gap:6px;flex-wrap:wrap;}",
      "#fs-ble-panel .ble-btn{height:32px;padding:0 10px;border-radius:8px;border:1px solid rgba(148,163,184,.35);background:#1e293b;color:#f1f5f9;font:700 11.5px/1 system-ui,sans-serif;cursor:pointer;white-space:nowrap;}",
      "#fs-ble-panel .ble-btn.primary{background:#f8fafc;color:#0f172a;border-color:#f8fafc;}",
      "#fs-ble-panel .ble-btn:hover{border-color:#cbd5e1;}",
      "#fs-ble-panel .ble-btn.flex1{flex:1 1 auto;justify-content:center;}",
      "#fs-ble-panel .ble-readout{display:flex;align-items:baseline;justify-content:space-between;padding:8px 10px;border-radius:10px;background:#0b1220;border:1px solid rgba(148,163,184,.22);}",
      "#fs-ble-panel .ble-readout .lbl{font-size:11px;color:#94a3b8;font-weight:600;}",
      "#fs-ble-panel .ble-readout .val{font-size:17px;font-weight:800;color:#ffffff;font-variant-numeric:tabular-nums;}",
      "#fs-ble-panel .ble-check{display:flex;align-items:center;gap:6px;font-size:11.5px;color:#cbd5e1;cursor:pointer;user-select:none;}",
      "#fs-ble-panel .ble-check input{accent-color:#e2e8f0;width:14px;height:14px;}",
      "#fs-ble-panel .ble-sim-box{padding:8px 10px;border-radius:10px;background:rgba(30,41,59,.45);border:1px solid rgba(148,163,184,.22);display:flex;flex-direction:column;gap:6px;}",
      "#fs-ble-panel .ble-sim-label{font-size:11px;font-weight:700;color:#cbd5e1;}",
      "#fs-ble-panel input[type='number']{flex:1 1 90px;min-width:0;height:30px;border-radius:7px;border:1px solid rgba(148,163,184,.35);background:#0f172a;color:#fff;padding:0 8px;font:700 12px/1 system-ui,sans-serif;text-align:right;font-variant-numeric:tabular-nums;}",
      "#fs-ble-panel .ble-preset{height:24px;padding:0 7px;border-radius:6px;border:1px solid rgba(148,163,184,.28);background:#0f172a;color:#cbd5e1;font:600 10.5px/1 system-ui,sans-serif;cursor:pointer;}",
      "#fs-ble-panel .ble-log-wrap{display:none;flex-direction:column;gap:5px;}",
      "#fs-ble-panel .ble-log-wrap.show{display:flex;}",
      "#fs-ble-log-pre{margin:0;padding:7px 8px;max-height:112px;overflow:auto;border-radius:8px;background:#020617;border:1px solid rgba(148,163,184,.22);color:#cbd5e1;font:500 10px/1.4 ui-monospace,SFMono-Regular,Menlo,monospace;white-space:pre-wrap;word-break:break-all;}",

      /* Wall-Tap Parametric Dimension Bar */
      "#fs-wall-dim-bar{position:fixed;top:62px;left:50%;transform:translateX(-50%);z-index:9350;display:none;align-items:center;gap:6px;max-width:calc(100vw - 16px);padding:6px 9px;border-radius:12px;background:rgba(15,23,42,.95);border:1px solid rgba(226,232,240,.42);box-shadow:0 12px 28px rgba(0,0,0,.48);backdrop-filter:blur(10px);color:#f8fafc;font:600 12px/1 -apple-system,BlinkMacSystemFont,'Noto Sans KR',sans-serif;}",
      "#fs-wall-dim-bar.show{display:flex;}",
      "#fs-wall-dim-bar .wd-lbl{font-size:11.5px;font-weight:700;color:#cbd5e1;white-space:nowrap;}",
      "#fs-wall-dim-bar input{width:76px;height:28px;border-radius:7px;border:1px solid rgba(148,163,184,.45);background:#0f172a;color:#ffffff;padding:0 7px;font:700 12.5px/1 system-ui,sans-serif;text-align:right;font-variant-numeric:tabular-nums;}",
      "#fs-wall-dim-bar .wd-unit{font-size:11px;color:#94a3b8;font-weight:700;}",
      "#fs-wall-dim-bar button{height:28px;padding:0 9px;border-radius:7px;border:1px solid rgba(148,163,184,.36);background:#1e293b;color:#e2e8f0;font:700 11px/1 system-ui,sans-serif;cursor:pointer;white-space:nowrap;}",
      "#fs-wall-dim-bar button.primary{background:#f8fafc;color:#0f172a;border-color:#f8fafc;}",

      /* Fold7 Cover 390x844 & narrow phone responsive spacing */
      "@media(max-width:640px){",
      "  #fs-ble-btn{height:32px;padding:0 7px;font-size:10.5px;gap:4px;}",
      "  #fs-ble-btn .fs-ble-txt-full{display:none;}",
      "  #fs-ble-btn .fs-ble-txt-short{display:inline;}",
      "  #fs-ble-panel{top:92px;right:8px;left:8px;width:auto;}",
      "  #fs-wall-dim-bar{top:92px;padding:5px 7px;gap:4px;flex-wrap:wrap;justify-content:center;}",
      "  #fs-wall-dim-bar input{width:68px;}",
      "  #fs-wall-dim-bar button{padding:0 7px;font-size:10.5px;}",
      "}"
    ].join("\n");
    document.head.appendChild(st);
  }

  function statusLabel(st) {
    if (st === "connected") return "연결됨";
    if (st === "waiting") return "수신 대기";
    if (st === "connecting") return "연결 중";
    return "미연결";
  }

  function btSvgIcon() {
    return (
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" ' +
      'stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
      '<path d="M7 7l10 10-5 5V2l5 5L7 17"/></svg>'
    );
  }

  function ensureBleButton() {
    const rail = document.querySelector(".fs-top-actions");
    if (!rail) return null;
    let btn = document.getElementById("fs-ble-btn");
    if (btn) return btn;
    btn = document.createElement("button");
    btn.type = "button";
    btn.id = "fs-ble-btn";
    btn.setAttribute("data-st", state.status);
    btn.setAttribute("aria-label", "블루투스 측정기 연결");
    btn.setAttribute("aria-expanded", "false");
    btn.title = "Bosch GLM 50-27 CG 블루투스 측정기";
    btn.innerHTML =
      btSvgIcon() +
      '<span class="fs-ble-dot" aria-hidden="true"></span>' +
      '<span class="fs-ble-txt-full">측정기 미연결</span>' +
      '<span class="fs-ble-txt-short">미연결</span>';
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      toggleBlePanel();
    });
    const first = rail.firstChild;
    rail.insertBefore(btn, first);
    return btn;
  }

  function ensureBlePanel() {
    let panel = document.getElementById("fs-ble-panel");
    if (panel) return panel;
    panel = document.createElement("div");
    panel.id = "fs-ble-panel";
    panel.setAttribute("role", "dialog");
    panel.setAttribute("aria-label", "블루투스 측정기 제어 패널");
    const unsupported = !isBleSupported();
    const isHttp = typeof location !== "undefined" && location.protocol !== "https:" && location.hostname !== "localhost" && location.hostname !== "127.0.0.1";
    const bannerHtml = unsupported
      ? `<div class="ble-banner" id="fs-ble-unsupported">크롬(Chrome) 브라우저에서 열어주세요.${isHttp ? " (HTTPS 환경이 필요합니다)" : ""} 삼성 인터넷 등 일부 브라우저에서는 Web Bluetooth가 제한됩니다.</div>`
      : "";

    panel.innerHTML = [
      '<div class="ble-head">',
      '  <div class="ble-title">' + btSvgIcon() + '<span>GLM 50-27 CG</span></div>',
      '  <div style="display:flex;align-items:center;gap:6px;">',
      '    <span class="ble-status-pill" id="fs-ble-status-pill" data-st="disconnected">미연결</span>',
      '    <button type="button" class="ble-close" id="fs-ble-close">닫기</button>',
      '  </div>',
      '</div>',
      bannerHtml,
      '<div class="ble-row">',
      '  <button type="button" class="ble-btn primary flex1" id="fs-ble-connect">블루투스 측정기 연결</button>',
      '  <button type="button" class="ble-btn" id="fs-ble-connect-all" title="모든 블루투스 장치에서 검색">전체 검색</button>',
      '</div>',
      '<div class="ble-readout">',
      '  <span class="lbl">최근 수신값</span>',
      '  <span class="val" id="fs-ble-last-val">-</span>',
      '</div>',
      '<label class="ble-check">',
      '  <input type="checkbox" id="fs-ble-auto-apply" checked>',
      '  <span>선택된 벽체에 측정값 자동 반영</span>',
      '</label>',
      '<div class="ble-sim-box">',
      '  <span class="ble-sim-label">측정값 테스트 입력 (시뮬레이션)</span>',
      '  <div class="ble-row">',
      '    <input type="number" id="fs-ble-sim-input" min="10" max="100000" step="10" value="3420" aria-label="시뮬레이션 측정값 mm">',
      '    <span style="font-size:11px;color:#94a3b8;font-weight:700;">mm</span>',
      '    <button type="button" class="ble-btn primary" id="fs-ble-sim-apply">패킷 전송</button>',
      '  </div>',
      '  <div class="ble-row">',
      '    <button type="button" class="ble-preset" data-sim-mm="1200">1,200</button>',
      '    <button type="button" class="ble-preset" data-sim-mm="2400">2,400</button>',
      '    <button type="button" class="ble-preset" data-sim-mm="3420">3,420</button>',
      '    <button type="button" class="ble-preset" data-sim-mm="4800">4,800</button>',
      '  </div>',
      '</div>',
      '<div class="ble-row" style="justify-content:space-between;">',
      '  <button type="button" class="ble-btn" id="fs-ble-log-toggle">BLE 수신 로그 (원본 패킷)</button>',
      '  <span style="font-size:10.5px;color:#94a3b8;" id="fs-ble-device-name">Bosch GLM 대기</span>',
      '</div>',
      '<div class="ble-log-wrap" id="fs-ble-log-wrap">',
      '  <div class="ble-row" style="justify-content:flex-end;">',
      '    <button type="button" class="ble-preset" id="fs-ble-log-copy">로그 복사</button>',
      '    <button type="button" class="ble-preset" id="fs-ble-log-clear">지우기</button>',
      '  </div>',
      '  <pre id="fs-ble-log-pre">수신된 원본 패킷이 없습니다.</pre>',
      '</div>'
    ].join("");
    document.body.appendChild(panel);

    panel.querySelector("#fs-ble-close").addEventListener("click", () => setBlePanelOpen(false));
    panel.querySelector("#fs-ble-connect").addEventListener("click", () => {
      if (state.status === "connected" || state.status === "waiting") disconnectBosch();
      else connectBosch(false);
    });
    panel.querySelector("#fs-ble-connect-all").addEventListener("click", () => connectBosch(true));
    panel.querySelector("#fs-ble-auto-apply").addEventListener("change", (e) => {
      state.autoApply = Boolean(e.target.checked);
    });
    panel.querySelector("#fs-ble-sim-apply").addEventListener("click", () => {
      const val = panel.querySelector("#fs-ble-sim-input").value;
      simulateMeasurement(val);
    });
    panel.querySelector("#fs-ble-sim-input").addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        simulateMeasurement(e.target.value);
      }
    });
    panel.querySelectorAll("[data-sim-mm]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const mm = Number(btn.getAttribute("data-sim-mm"));
        panel.querySelector("#fs-ble-sim-input").value = String(mm);
        simulateMeasurement(mm);
      });
    });
    panel.querySelector("#fs-ble-log-toggle").addEventListener("click", () => {
      state.logVisible = !state.logVisible;
      const w = panel.querySelector("#fs-ble-log-wrap");
      if (w) w.classList.toggle("show", state.logVisible);
    });
    panel.querySelector("#fs-ble-log-copy").addEventListener("click", () => {
      const text = state.logs.join("\n") || "수신된 원본 패킷이 없습니다.";
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(text).then(() => {
          const app = getApp();
          if (app) app.showToast("수신 로그를 복사했습니다.");
        }).catch(() => {});
      }
    });
    panel.querySelector("#fs-ble-log-clear").addEventListener("click", () => {
      state.logs = [];
      const pre = panel.querySelector("#fs-ble-log-pre");
      if (pre) pre.textContent = "수신된 원본 패킷이 없습니다.";
    });
    return panel;
  }

  function setBlePanelOpen(open) {
    state.panelOpen = Boolean(open);
    const panel = ensureBlePanel();
    const btn = document.getElementById("fs-ble-btn");
    if (panel) panel.classList.toggle("show", state.panelOpen);
    if (btn) btn.setAttribute("aria-expanded", state.panelOpen ? "true" : "false");
    updateBleUi();
    syncWallDimBar();
  }

  function toggleBlePanel() {
    setBlePanelOpen(!state.panelOpen);
  }

  function updateBleUi() {
    const lbl = statusLabel(state.status);
    const btn = document.getElementById("fs-ble-btn");
    if (btn) {
      btn.setAttribute("data-st", state.status);
      const full = btn.querySelector(".fs-ble-txt-full");
      const short = btn.querySelector(".fs-ble-txt-short");
      if (full) full.textContent = `측정기 ${lbl}`;
      if (short) short.textContent = lbl;
    }
    const pill = document.getElementById("fs-ble-status-pill");
    if (pill) {
      pill.setAttribute("data-st", state.status);
      pill.textContent = lbl;
    }
    const connBtn = document.getElementById("fs-ble-connect");
    if (connBtn) {
      connBtn.textContent = (state.status === "connected" || state.status === "waiting")
        ? "연결 해제"
        : "블루투스 측정기 연결";
    }
    const valEl = document.getElementById("fs-ble-last-val");
    if (valEl) valEl.textContent = state.lastMm ? fmtMm(state.lastMm) : "-";
    const devEl = document.getElementById("fs-ble-device-name");
    if (devEl) devEl.textContent = state.deviceName || "Bosch GLM 대기";
  }

  /* ---------- Wall-Tap Dimension Bar UI ---------- */
  function ensureWallDimBar() {
    let bar = document.getElementById("fs-wall-dim-bar");
    if (bar) return bar;
    bar = document.createElement("div");
    bar.id = "fs-wall-dim-bar";
    bar.setAttribute("role", "region");
    bar.setAttribute("aria-label", "선택 벽체 치수 조절");
    bar.innerHTML = [
      '<span class="wd-lbl" id="fs-wall-dim-title">벽체 길이</span>',
      '<input type="number" id="fs-wall-dim-input" min="10" max="100000" step="10" aria-label="벽체 길이 mm">',
      '<span class="wd-unit">mm</span>',
      '<button type="button" class="primary" id="fs-wall-dim-apply">적용</button>',
      '<button type="button" id="fs-wall-dim-anchor" title="길이 조절 시 고정 기준 전환">시작점 고정</button>',
      '<button type="button" id="fs-wall-dim-ble">측정기</button>'
    ].join("");
    document.body.appendChild(bar);

    const applyFromInput = () => {
      const sel = getSelectedWall();
      if (!sel) return;
      const inp = bar.querySelector("#fs-wall-dim-input");
      applyWallLengthMm(sel.id, inp.value, "manual");
    };
    bar.querySelector("#fs-wall-dim-apply").addEventListener("click", applyFromInput);
    bar.querySelector("#fs-wall-dim-input").addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        applyFromInput();
        e.target.blur();
      }
    });
    bar.querySelector("#fs-wall-dim-anchor").addEventListener("click", (e) => {
      state.anchorMode = state.anchorMode === "start" ? "center" : "start";
      e.target.textContent = state.anchorMode === "start" ? "시작점 고정" : "중심 기준";
    });
    bar.querySelector("#fs-wall-dim-ble").addEventListener("click", () => toggleBlePanel());
    return bar;
  }

  function syncWallDimBar() {
    const app = getApp();
    const offsetBar = document.getElementById("fs-offset-bar");
    const offsetActive = Boolean(
      (app && app.state && app.state.cadOffset && app.state.cadOffset.active) ||
      (offsetBar && offsetBar.classList.contains("show"))
    );
    const sel = getSelectedWall();
    const bar = document.getElementById("fs-wall-dim-bar") || (sel ? ensureWallDimBar() : null);
    if (!bar) return;

    if (!sel || offsetActive || state.panelOpen) {
      bar.classList.remove("show");
      if (!sel) state.lastSelectedWallId = null;
      return;
    }

    const title = bar.querySelector("#fs-wall-dim-title");
    if (title) title.textContent = sel.type === "dim" ? "치수선 길이" : "벽체 길이";
    const inp = bar.querySelector("#fs-wall-dim-input");
    const mm = getWallCurrentMm(sel);
    if (inp && document.activeElement !== inp && mm !== null) {
      inp.value = String(mm);
    }
    const anchorBtn = bar.querySelector("#fs-wall-dim-anchor");
    if (anchorBtn) anchorBtn.textContent = state.anchorMode === "start" ? "시작점 고정" : "중심 기준";

    state.lastSelectedWallId = sel.id;
    bar.classList.add("show");
  }

  function hookAppSelection() {
    const app = getApp();
    if (!app || app.__fsV150Hooked) return;
    app.__fsV150Hooked = true;
    const origUpdateCtx = app.updateContextStrip.bind(app);
    app.updateContextStrip = function () {
      const res = origUpdateCtx();
      syncWallDimBar();
      return res;
    };
    const origCancelOffset = typeof app.cancelCadOffset === "function" ? app.cancelCadOffset.bind(app) : null;
    if (origCancelOffset) {
      app.cancelCadOffset = function () {
        const res = origCancelOffset();
        syncWallDimBar();
        return res;
      };
    }
    const origStartOffset = typeof app.startCadOffset === "function" ? app.startCadOffset.bind(app) : null;
    if (origStartOffset) {
      app.startCadOffset = function (id) {
        const res = origStartOffset(id);
        syncWallDimBar();
        return res;
      };
    }
  }

  function init() {
    injectStyles();
    ensureBleButton();
    ensureBlePanel();
    ensureWallDimBar();
    updateBleUi();
    hookAppSelection();
    if (!getApp()) setTimeout(() => { hookAppSelection(); syncWallDimBar(); }, 250);
    if (!document.getElementById("fs-ble-btn")) setTimeout(ensureBleButton, 300);
  }

  if (typeof document !== "undefined") {
    if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init);
    else init();
  }

  const bleApi = Object.freeze({
    VERSION,
    BOSCH_SERVICE_UUID,
    BOSCH_CHAR_UUID,
    isBleSupported,
    parseBoschPacket,
    buildSimulatedBoschPacket,
    simulateMeasurement,
    connect: () => connectBosch(false),
    connectAll: () => connectBosch(true),
    disconnect: disconnectBosch,
    openPanel: () => setBlePanelOpen(true),
    closePanel: () => setBlePanelOpen(false),
    togglePanel: toggleBlePanel,
    getState: () => ({ ...state, logs: [...state.logs] })
  });

  const wallApi = Object.freeze({
    VERSION,
    DEFAULT_PX_PER_MM,
    isResizableWall,
    getSelectedWall,
    getWallCurrentMm,
    applyWallLengthMm,
    syncWallDimBar
  });

  if (typeof module !== "undefined" && module.exports) {
    module.exports = { bleApi, wallApi };
  }
  global.FieldSketchBLE = bleApi;
  global.FieldSketchWallDim = wallApi;
})(typeof window !== "undefined" ? window : globalThis);
