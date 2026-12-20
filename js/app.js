(() => {
  'use strict';

  const CFG = window.APP_CONFIG;
  const $ = (sel, root = document) => root.querySelector(sel);
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
  ));
  const LS = {
    get(key, fallback) {
      try { const v = localStorage.getItem(key); return v == null ? fallback : JSON.parse(v); }
      catch { return fallback; }
    },
    set(key, value) { try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* 容量滿或無痕模式 */ } },
  };

  const ROUTE_COLORS = ['#2563eb', '#db2777', '#7c3aed', '#0891b2', '#a16207', '#dc2626', '#0f766e', '#9333ea'];
  const TOWN_BY_ID = new Map(CFG.towns.map((t) => [t.id, t]));

  const state = {
    cars: new Map(),      // townId -> { list, at }
    carErrors: new Map(), // townId -> 錯誤訊息
    routes: new Map(),    // townId -> { list, at }
    routeErrors: new Map(),
    removal: new Map(),   // routeId -> { minutes, meters, pointId }
    tracks: new Map(),    // routeId -> [[lat, lng], ...] | 'loading' | 'failed'
    lastOk: null,
    loading: false,
    me: null,             // { lat, lng, acc }
    home: LS.get('gt.home', null),                    // { lat, lng, address, approx, matched }
    myRoutes: new Set(LS.get('gt.myRoutes', []).map((k) => (k === 'wanrong:4112' ? 'off:wr-south' : k)).filter((k) => !k.startsWith('wanrong:'))),     // 會到我家的路線 "townId:routeId"
    myStops: LS.get('gt.myStops', {}),                // 路線 key -> 官方站點索引(我家是哪一站)
    tab: 'cars',
    openRoutes: new Set(),
    seenUnknownStates: new Set(),
    filters: Object.assign(
      { towns: {}, styles: {}, movingOnly: false, shown: {}, showTimes: false }, // shown: 在地圖上顯示的路線;showTimes: 站點旁是否顯示時間
      LS.get('gt.filters', {}),
    ),
  };
  if (!state.filters.shown || typeof state.filters.shown !== 'object') state.filters.shown = {};

  /* ====================== 時間 / 距離 ====================== */

  // API 的時間字串是台灣時間 "YYYY-MM-DD HH:mm:ss"
  function parseTW(str) {
    if (!str || typeof str !== 'string') return null;
    const t = Date.parse(str.trim().replace(' ', 'T') + '+08:00');
    return Number.isFinite(t) ? t : null;
  }
  // 以台灣時間為準的「現在」
  function twNow() {
    const d = new Date(Date.now() + 8 * 3600e3);
    return {
      day: (d.getUTCDay() + 6) % 7, // 0 = 週一 … 6 = 週日(與 RoutePeriod 相同)
      hhmm: String(d.getUTCHours()).padStart(2, '0') + ':' + String(d.getUTCMinutes()).padStart(2, '0'),
    };
  }
  const WEEKDAYS = ['週一', '週二', '週三', '週四', '週五', '週六', '週日'];
  const clock = (ms, withSec = true) => new Date(ms).toLocaleTimeString('zh-TW', {
    timeZone: 'Asia/Taipei', hour12: false, hour: '2-digit', minute: '2-digit', ...(withSec ? { second: '2-digit' } : {}),
  });
  function ago(ms) {
    if (ms == null) return '時間不明';
    const s = Math.max(0, (Date.now() - ms) / 1000);
    if (s < 60) return '剛剛';
    if (s < 3600) return Math.floor(s / 60) + ' 分鐘前';
    if (s < 86400) return Math.floor(s / 3600) + ' 小時前';
    return Math.floor(s / 86400) + ' 天前';
  }
  function haversine(a, b) {
    const R = 6371000, rad = Math.PI / 180;
    const dLat = (b.lat - a.lat) * rad, dLng = (b.lng - a.lng) * rad;
    const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLng / 2) ** 2;
    return 2 * R * Math.asin(Math.sqrt(h));
  }
  const fmtDist = (m) => (m < 1000 ? Math.round(m / 10) * 10 + ' 公尺' : (m / 1000).toFixed(m < 10000 ? 1 : 0) + ' 公里');

  /* ====================== API ====================== */

  async function api(param) {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), CFG.requestTimeoutSeconds * 1000);
    try {
      const res = await fetch(CFG.apiUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8' },
        body: 'Param=' + encodeURIComponent(JSON.stringify(param)),
        cache: 'no-store',
        signal: ctl.signal,
      });
      if (!res.ok) throw new Error('伺服器回應 HTTP ' + res.status);
      let data;
      try { data = await res.json(); } catch { throw new Error('伺服器回傳的不是 JSON'); }
      if (!data || data.status !== 1 || !Array.isArray(data.result)) {
        throw new Error(data && data.error ? '伺服器錯誤:' + data.error : '伺服器回傳格式不符');
      }
      return data.result;
    } catch (err) {
      if (err.name === 'AbortError') throw new Error('連線逾時');
      if (err instanceof TypeError) throw new Error(navigator.onLine === false ? '目前沒有網路' : '無法連線到樂圾通伺服器');
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }

  /* ====================== 資料整理 ====================== */

  function normCar(raw, town) {
    const lat = Number(raw.Log_GISY), lng = Number(raw.Log_GISX);
    const style = raw.Car_Style || '車種不明';
    return {
      key: town.id + ':' + (raw.Car_Unicode ?? raw.Car_Number),
      town,
      plate: raw.Car_Number || '(無車牌)',
      unicode: String(raw.Car_Unicode ?? ''),
      style,
      kind: style.includes('回收') ? 'recycle' : style.includes('垃圾') ? 'garbage' : 'other',
      lat, lng,
      hasPos: Number.isFinite(lat) && Number.isFinite(lng) && Math.abs(lat) > 1 && Math.abs(lng) > 1,
      dir: Number(raw.Log_Direct) || 0,
      timeStr: raw.Log_DTime || '',
      time: parseTW(raw.Log_DTime),
      useState: raw.UseState,
      // 引擎是否發動:取自 Log_Warm 的狀態位元(實測行駛中的車都有這個位元,停在車庫的沒有)
      engineOn: /^[0-9a-f]+$/i.test(raw.Log_Warm || '') ? (parseInt(raw.Log_Warm, 16) & CFG.engineOnMask) !== 0 : null,
      movedM: 0, // 和上一次更新相比移動了幾公尺(refreshTown 會填)
      raw,
    };
  }

  function stateInfo(car) {
    // UseState 實測不論行駛或停車都是 3,不能用來判斷;改看引擎狀態位元與實際位移
    if (car.movedM >= CFG.movingMeters) return { label: '行駛中', moving: true };
    if (car.engineOn === true) return { label: '發動中', moving: true };
    if (car.engineOn === false) return { label: '熄火', moving: false };
    const known = CFG.useStates[car.useState];
    if (known) return known;
    if (!state.seenUnknownStates.has(car.useState)) {
      state.seenUnknownStates.add(car.useState);
      console.warn('[垃圾車地圖] 遇到沒見過的 UseState 值:', car.useState, '(先當成行駛中顯示)', car.raw);
    }
    return { label: '行駛中', moving: true, unknown: true };
  }

  // 'ok' | 'stale'(訊號延遲)| 'dead'(超過一小時,變灰)
  function freshness(car) {
    if (car.time == null) return 'dead';
    const min = (Date.now() - car.time) / 60000;
    if (min > CFG.deadMinutes) return 'dead';
    if (min > CFG.staleMinutes) return 'stale';
    return 'ok';
  }
  const isMoving = (car) => stateInfo(car).moving && freshness(car) !== 'dead';

  function normRoute(raw, town) {
    const points = (raw.Points || []).map((p) => ({
      id: p.Point_ID,
      name: p.PointName || '',
      lat: Number(p.GISY), lng: Number(p.GISX),
      seq: Number(p.Seq) || 0,
      details: (p.Details || []).map((d) => ({ time: d.Time || '', days: d.RoutePeriod || [] })),
    })).sort((a, b) => a.seq - b.seq);
    return {
      id: raw.Route_ID,
      townId: town.id,
      name: raw.RouteName || '(未命名路線)',
      carUnicode: String(raw.CarUnicode ?? ''),
      plate: raw.Car_Number || '',
      start: raw.StartTime || '', end: raw.EndTime || '',
      points,
    };
  }
  // true = 今天有收運;false = 今天沒有;null = 系統沒有站點資料,無法判斷
  function runsToday(route, day) {
    if (!route.points.length) {
      const off = officialOf(route);
      if (off && off.days) return off.days.includes(day);
      // 沒有站點的路線(萬榮):從路線名稱括號裡的星期判讀,判讀不出來才回傳 null
      const days = routeDays(route);
      return days ? days.includes(day) : null;
    }
    return route.points.some((p) => p.details.some((d) => d.days.includes(day)));
  }
  const stopTime = (point, day) => (point.details.find((d) => d.days.includes(day)) || {}).time || '';
  const shortStop = (name, town) => name.replace(/^花蓮縣/, '').replace(new RegExp('^' + town.name), '') || name;
  const timeRange = (r) => (r.start && r.end ? `${r.start}–${r.end}` : '');

  function routesOfCar(car) {
    const entry = state.routes.get(car.town.id);
    if (!entry || !car.unicode) return [];
    return entry.list.filter((r) => r.carUnicode === car.unicode);
  }
  function etaText(route) {
    const rem = state.removal.get(route.id);
    if (!rem || !(rem.minutes >= 0)) return '';
    // 收班後伺服器有時還留著舊的預估值,只在表定時段內顯示
    const { hhmm } = twNow();
    if (route.start && route.end && (hhmm < route.start || hhmm > route.end)) return '';
    const point = route.points.find((p) => p.id === rem.pointId);
    const town = TOWN_BY_ID.get(route.townId);
    const where = point ? `下一站「${shortStop(point.name, town)}」` : '下一站';
    return `${where}約 ${rem.minutes} 分鐘` + (rem.meters >= 0 ? `(${fmtDist(rem.meters)})` : '');
  }
  // 車輛的「負責路線」文字(純文字,呼叫端自行跳脫)
  function carRouteLines(car) {
    const all = routesOfCar(car);
    if (!state.routes.has(car.town.id)) return ['(班表尚未載入)'];
    if (!all.length) return ['未指定路線'];
    const { day } = twNow();
    const lines = [];
    for (const r of all) {
      const today = runsToday(r, day);
      if (today === false) continue;
      let line = r.name + (timeRange(r) ? ` ${timeRange(r)}` : '');
      if (today === null) line += '(系統無站點資料)';
      const eta = etaText(r);
      if (eta) line += ` · ${eta}`;
      lines.push(line);
    }
    return lines.length ? lines : [`今日(${WEEKDAYS[day]})無排定路線`];
  }

  /* ====================== 地圖 ====================== */

  const map = L.map('map', { zoomControl: false, attributionControl: true });
  L.control.zoom({ position: 'bottomright' }).addTo(map);
  map.attributionControl.setPrefix(false);

  // 底圖:可切換,選擇記在這台裝置上
  let baseLayer = null;
  let baseOverlay = null;
  let baseId = null;
  function setBaseMap(id) {
    const def = CFG.baseMaps.find((b) => b.id === id) || CFG.baseMaps.find((b) => b.id === CFG.defaultBaseMap) || CFG.baseMaps[0];
    if (def.id === baseId) return;
    if (baseLayer) map.removeLayer(baseLayer);
    if (baseOverlay) { map.removeLayer(baseOverlay); baseOverlay = null; }
    baseLayer = L.tileLayer(def.url, { maxZoom: 20, maxNativeZoom: def.maxNativeZoom || 19, attribution: def.attribution, className: def.className || '' });
    map.getContainer().classList.toggle('base-dark', def.className === 'tiles-dark');
    baseLayer.addTo(map);
    baseLayer.bringToBack();
    if (def.overlayUrl) {
      baseOverlay = L.tileLayer(def.overlayUrl, { maxZoom: 20, maxNativeZoom: def.maxNativeZoom || 19, zIndex: 2, opacity: def.overlayOpacity ?? 1 });
      baseOverlay.addTo(map);
    }
    baseId = def.id;
    LS.set('gt.base', baseId);
    for (const b of document.querySelectorAll('.base-opt')) b.setAttribute('aria-checked', String(b.dataset.base === baseId));
  }
  setBaseMap(LS.get('gt.base', CFG.defaultBaseMap));

  const mqMobile = window.matchMedia('(max-width: 767px)');
  const fitPadding = () => (mqMobile.matches
    ? { paddingTopLeft: [24, 96], paddingBottomRight: [24, Math.min(el.panel.offsetHeight - sheet.y, window.innerHeight * 0.55) + 24] }
    : { padding: [36, 36] });
  map.fitBounds(CFG.defaultBounds, mqMobile.matches ? { paddingTopLeft: [0, 70], paddingBottomRight: [0, 112] } : {});

  // 圖層順序:路線線條 < 方向箭頭 < 站點圓點
  map.createPane('arrows').style.zIndex = 410;
  map.createPane('stops').style.zIndex = 420;
  const stopLayer = L.layerGroup().addTo(map);
  const arrowLayer = L.layerGroup().addTo(map);
  let arrowSources = []; // [{ lines, color, dim }]
  const carLayer = L.layerGroup().addTo(map);
  const carMarkers = new Map();  // car.key -> marker
  const stopMarkers = new Map(); // point id -> marker
  let meMarker = null, meCircle = null;

  function syncZoomClass() {
    const z = map.getZoom();
    const el = map.getContainer();
    el.classList.toggle('z-lt-13', z < 13);
    el.classList.toggle('z-lt-15', z < 15);
    el.classList.toggle('hide-times', !state.filters.showTimes);
  }
  // 站點圓點跟著縮放:拉遠變小,拉近變大
  function stopStyle(z) {
    if (z >= 16) return { radius: 6, weight: 3 };
    if (z >= 15) return { radius: 5, weight: 2.5 };
    if (z >= 14) return { radius: 4, weight: 2 };
    if (z >= 13) return { radius: 3, weight: 1.5 };
    return { radius: 2, weight: 1 };
  }
  function resizeStops() {
    const st = stopStyle(map.getZoom());
    stopLayer.eachLayer((l) => { if (l.options && l.options.isStop) l.setStyle(st).setRadius(st.radius); });
  }
  // 路線方向箭頭:畫面上大約每 ARROW_GAP 像素一個,大小跟著縮放
  const ARROW_GAP = 110;
  function arrowSize(z) {
    if (z >= 17) return 16;
    if (z >= 16) return 14;
    if (z >= 15) return 12;
    if (z >= 14) return 10;
    if (z >= 13) return 8;
    return 7;
  }
  function drawArrows() {
    arrowLayer.clearLayers();
    const z = map.getZoom();
    const size = arrowSize(z);
    const bounds = map.getBounds().pad(0.2);
    for (const { lines, color, dim } of arrowSources) {
      for (const line of lines) {
        let acc = ARROW_GAP / 2;
        for (let i = 1; i < line.length; i++) {
          const a = map.project(line[i - 1], z), b = map.project(line[i], z);
          const len = a.distanceTo(b);
          if (!len) continue;
          let t = ARROW_GAP - acc;
          while (t <= len) {
            const p = a.add(b.subtract(a).multiplyBy(t / len));
            const ll = map.unproject(p, z);
            if (bounds.contains(ll)) {
              const ang = Math.atan2(b.y - a.y, b.x - a.x) * 180 / Math.PI;
              L.marker(ll, {
                pane: 'arrows', interactive: false, keyboard: false,
                icon: L.divIcon({
                  className: 'track-arrow', iconSize: [size, size],
                  html: `<svg viewBox="0 0 10 10" width="${size}" height="${size}" style="transform:rotate(${ang.toFixed(0)}deg);opacity:${dim ? 0.5 : 0.95}"><path d="M1 1.5 L9 5 L1 8.5 L3 5 Z" fill="${color}" stroke="#fff" stroke-width="1" stroke-linejoin="round"/></svg>`,
                }),
              }).addTo(arrowLayer);
            }
            t += ARROW_GAP;
          }
          acc = len - (t - ARROW_GAP);
        }
      }
    }
  }
  map.on('zoomend', syncZoomClass);
  map.on('zoomend', resizeStops);
  map.on('zoomend moveend', drawArrows);
  syncZoomClass();

  // 右上角按鈕:我的位置、顯示全部車輛
  const MapButtons = L.Control.extend({
    options: { position: 'topright' },
    onAdd() {
      const box = L.DomUtil.create('div', 'map-btns');
      box.innerHTML = `
        <button type="button" class="map-btn" id="btn-locate" aria-label="我的位置" title="我的位置">
          <svg viewBox="0 0 24 24" width="24" height="24" aria-hidden="true"><g fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="12" cy="12" r="6.5"/><path d="M12 2v3.5M12 18.5V22M2 12h3.5M18.5 12H22"/></g><circle cx="12" cy="12" r="2.6" fill="currentColor"/></svg>
        </button>
        <button type="button" class="map-btn" id="btn-fit" aria-label="顯示全部車輛" title="顯示全部車輛">
          <svg viewBox="0 0 24 24" width="24" height="24" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" d="M4 9V4h5M15 4h5v5M20 15v5h-5M9 20H4v-5"/></svg>
        </button>
        <button type="button" class="map-btn" id="btn-base" aria-label="切換底圖" title="切換底圖" aria-haspopup="true" aria-expanded="false">
          <svg viewBox="0 0 24 24" width="24" height="24" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round" stroke-linecap="round" d="M12 3 3 8l9 5 9-5-9-5ZM3 12.5l9 5 9-5M3 17l9 5 9-5"/></svg>
        </button>
        <div id="base-menu" role="menu" aria-label="底圖" hidden>
          ${CFG.baseMaps.map((b) => `<button type="button" class="base-opt" role="menuitemradio" data-base="${esc(b.id)}" aria-checked="${b.id === baseId}"><b>${esc(b.name)}</b><small>${esc(b.note || '')}</small></button>`).join('')}
        </div>`;
      L.DomEvent.disableClickPropagation(box);
      L.DomEvent.disableScrollPropagation(box);
      return box;
    },
  });
  map.addControl(new MapButtons());

  function truckHtml(car, withLabel) {
    const fresh = freshness(car);
    const cls = [
      'truck', 'k-' + car.kind,
      isMoving(car) ? 'is-moving' : 'is-off',
      fresh === 'stale' ? 'is-stale' : '',
      fresh === 'dead' ? 'is-dead' : '',
    ].join(' ');
    const glyph = car.kind === 'garbage' ? '垃' : car.kind === 'recycle' ? '回' : '車';
    const label = withLabel
      ? `<div class="truck-label">${esc(car.style.replace('資源回收車', '回收車'))} ${esc(car.plate)}</div>` : '';
    return `<div class="${cls}"><div class="truck-arrow" style="transform:rotate(${car.dir}deg)"></div><div class="truck-badge">${glyph}</div>${label}</div>`;
  }

  function badgesHtml(car) {
    const info = stateInfo(car);
    const fresh = freshness(car);
    const out = [];
    if (fresh === 'dead') out.push('<span class="badge dead">超過 1 小時未回報</span>');
    else {
      out.push(info.moving
        ? `<span class="badge moving">${esc(info.label)}</span>`
        : `<span class="badge off">${esc(info.label)}</span>`);
      if (fresh === 'stale') out.push('<span class="badge warn">訊號延遲</span>');
    }
    return out.join(' ');
  }

  function popupHtml(car) {
    const info = stateInfo(car);
    const stateNote = info.unknown ? `(UseState ${esc(car.useState)})` : '';
    let dist = '';
    if (car.hasPos && state.home) dist += `<dt>離我家</dt><dd>直線 ${fmtDist(haversine(state.home, car))}</dd>`;
    if (car.hasPos && state.me) dist += `<dt>離我現在</dt><dd>直線 ${fmtDist(haversine(state.me, car))}</dd>`;
    return `<div class="pop">
      <h2>${esc(car.plate)}</h2>
      <div>${badgesHtml(car)} ${stateNote}</div>
      <dl>
        <dt>車種</dt><dd>${esc(car.style)}</dd>
        <dt>所屬</dt><dd>${esc(car.town.name)}</dd>
        <dt>負責路線</dt><dd>${carRouteLines(car).map(esc).join('<br>')}</dd>
        <dt>最後回報</dt><dd>${esc(car.timeStr || '不明')}<br>(${ago(car.time)})</dd>
        ${dist}
      </dl></div>`;
  }

  function allCars() {
    const out = [];
    for (const town of CFG.towns) {
      const entry = state.cars.get(town.id);
      if (entry) out.push(...entry.list);
    }
    return out;
  }
  const townOn = (id) => state.filters.towns[id] !== false;
  const styleOn = (style) => state.filters.styles[style] !== false;
  function visibleCars() {
    return allCars().filter((c) => townOn(c.town.id) && styleOn(c.style) && (!state.filters.movingOnly || isMoving(c)));
  }

  function renderMarkers(cars) {
    const keep = new Set();
    for (const car of cars) {
      if (!car.hasPos) continue;
      keep.add(car.key);
      const icon = L.divIcon({ className: 'truck-wrap', html: truckHtml(car, true), iconSize: [44, 44], iconAnchor: [22, 22], popupAnchor: [0, -20] });
      const z = isMoving(car) ? 1000 : freshness(car) === 'dead' ? -1000 : 0;
      let marker = carMarkers.get(car.key);
      if (!marker) {
        marker = L.marker([car.lat, car.lng], { icon, zIndexOffset: z, title: `${car.style} ${car.plate}`, alt: `${car.style} ${car.plate}` });
        marker.bindPopup(popupHtml(car), { maxWidth: 300 });
        marker.addTo(carLayer);
        carMarkers.set(car.key, marker);
      } else {
        marker.setLatLng([car.lat, car.lng]);
        marker.setIcon(icon);
        marker.setZIndexOffset(z);
        marker.setPopupContent(popupHtml(car));
      }
    }
    for (const [key, marker] of carMarkers) {
      if (!keep.has(key)) { carLayer.removeLayer(marker); carMarkers.delete(key); }
    }
  }

  /* ====================== 路線站點圖層 ====================== */

  // 路線顏色固定:官方資料指定的優先(南區 = 紅),其餘依序取色盤(色盤裡沒有紅色系)
  const PALETTE = ['#2563eb', '#7c3aed', '#0891b2', '#a16207', '#0f766e', '#c026d3', '#4d7c0f', '#475569', '#4338ca', '#0369a1', '#65a30d', '#7e22ce', '#155e75', '#854d0e'];
  function lineColors() {
    const m = new Map();
    let i = 0;
    for (const l of allLines()) m.set(l.key, (l.official && l.official.color) || PALETTE[i++ % PALETTE.length]);
    return m;
  }
  const isShown = (key) => state.filters.shown[key] === true;
  // 要畫在地圖上的路線:在「路線」分頁打勾的。今天沒收運的畫成虛線。
  function shownLines() {
    const { day } = twNow();
    const colors = lineColors();
    return allLines().filter((l) => isShown(l.key))
      .map((l) => ({ line: l, today: !!(l.days && l.days.includes(day)), color: colors.get(l.key) }));
  }

  function stopMarker(lat, lng, time, color, dim) {
    const st = stopStyle(map.getZoom());
    const marker = L.circleMarker([lat, lng], { radius: st.radius, color, weight: st.weight, fillColor: '#fff', fillOpacity: 1, opacity: dim ? 0.5 : 1, isStop: true, pane: 'stops' });
    marker.bindTooltip(time, { permanent: true, direction: 'right', offset: [7, 0], className: 'stop-tip', opacity: dim ? 0.6 : 1 });
    return marker;
  }

  function renderStops() {
    stopLayer.clearLayers();
    stopMarkers.clear();
    arrowSources = [];
    const { day, hhmm } = twNow();
    for (const { line, today, color } of shownLines()) {
      const town = TOWN_BY_ID.get(line.townId);
      if (!townOn(town.id)) continue;
      const offDay = !today;
      const dayText = line.days ? line.days.map((d) => WEEKDAYS[d]).join('、') : '不明';
      if (line.trackId != null) {
        const fixed = fixedTrack(line.trackId);
        const track = fixed || state.tracks.get(line.trackId);
        if (Array.isArray(track) && track.length > 1) {
          const path = L.polyline(track, { color, weight: offDay ? 3 : 4, opacity: offDay ? 0.5 : 0.6, dashArray: offDay ? '6 8' : null });
          path.bindPopup(`<div class="pop"><h2>${esc(line.name)}</h2>
            <dl><dt>鄉鎮</dt><dd>${esc(town.name)}</dd><dt>收運日</dt><dd>${esc(dayText)}${offDay ? '(今天沒有)' : ''}</dd>
            <dt>時段</dt><dd>${esc(line.time || '不明')}</dd><dt>車輛</dt><dd>${esc(line.plate || '未指定')}</dd></dl>
            <p class="pop-hint">${fixed ? '這條線是實際行車軌跡校正到道路後的路線。' : '這條線是樂圾通記錄的行車軌跡。'}</p></div>`);
          path.addTo(stopLayer);
          if (fixed) arrowSources.push({ lines: Array.isArray(fixed[0][0]) ? fixed : [fixed], color, dim: offDay });
        } else if (track === undefined) {
          loadTrack({ id: line.trackId });
        }
      }
      if (line.route && line.route.points.length) {
        const useDay = today ? day : (line.days || [])[0];
        for (const p of line.route.points) {
          if (!Number.isFinite(p.lat) || !Number.isFinite(p.lng)) continue;
          const time = stopTime(p, useDay);
          if (!time) continue;
          const marker = stopMarker(p.lat, p.lng, time, color, offDay || time < hhmm);
          marker.bindPopup(`<div class="pop"><h2>${esc(time)}</h2><div>${esc(shortStop(p.name, town))}</div>
            <dl><dt>路線</dt><dd>${esc(line.name)}</dd><dt>鄉鎮</dt><dd>${esc(town.name)}</dd><dt>收運日</dt><dd>${esc(dayText)}${offDay ? '(今天沒有)' : ''}</dd><dt>車輛</dt><dd>${esc(line.plate || '未指定')}</dd></dl></div>`);
          marker.addTo(stopLayer);
          stopMarkers.set(String(p.id), marker);
        }
      } else if (line.official && line.official.stops) {
        const o = line.official;
        o.stops.forEach((st, i) => {
          if (!hasCoord(st)) return;
          const marker = stopMarker(st[2], st[3], st[0], color, offDay || st[0] < hhmm);
          marker.bindPopup(`<div class="pop"><h2>${esc(st[0])}</h2><div>${esc(st[1])}</div>
            <dl><dt>路線</dt><dd>${esc(o.name)}</dd><dt>鄉鎮</dt><dd>${esc(town.name)}</dd><dt>收運日</dt><dd>${esc(dayText)}${offDay ? '(今天沒有)' : ''}</dd></dl>
            <p class="pop-hint">${o.calibrated ? '位置已依實際行車軌跡校正到路線上。' : '位置由公所路線圖推算,可能有數十公尺誤差。'}</p></div>`);
          marker.addTo(stopLayer);
          stopMarkers.set(`off:${o.id}:${i}`, marker);
        });
      }
    }
    drawArrows();
  }

  // 校正後的路線(js/tracks.js):有的話直接用,不向樂圾通要規劃路線
  function fixedTrack(trackId) {
    const o = (window.OFFICIAL_ROUTES || []).find((x) => x.eupRouteIds && String(x.eupRouteIds[0]) === String(trackId));
    return (o && window.OFFICIAL_TRACKS && window.OFFICIAL_TRACKS[o.id]) || null;
  }

  async function loadTrack(route) {
    const cacheKey = 'gt.track.' + route.id;
    const cached = LS.get(cacheKey, null);
    if (cached && Array.isArray(cached.pts) && Date.now() - cached.at < 7 * 86400e3) {
      state.tracks.set(route.id, cached.pts);
      return; // 呼叫端正在畫圖層,下一輪 renderStops 會畫出來
    }
    state.tracks.set(route.id, 'loading');
    try {
      const rows = await api({ Route_ID: route.id, MethodName: 'GetRoutePlanDetail' });
      const pts = rows
        .map((r) => [Number(r.Route_GISY) / 1e6, Number(r.Route_GISX) / 1e6])
        .filter(([lat, lng]) => Number.isFinite(lat) && Number.isFinite(lng) && lat > 1 && lng > 1);
      state.tracks.set(route.id, pts);
      LS.set(cacheKey, { at: Date.now(), pts });
      renderStops();
    } catch (err) {
      // 軌跡線只是輔助,失敗就只顯示站點
      console.warn('[垃圾車地圖] 路線軌跡載入失敗', route.id, err.message);
      state.tracks.set(route.id, cached && Array.isArray(cached.pts) ? cached.pts : 'failed');
      if (cached) renderStops();
      renderRoutes();
    }
  }

  /* ====================== 清單與面板 ====================== */

  const el = {
    status: $('#status'), error: $('#error'), summary: $('#summary'),
    filters: $('#filters'), carList: $('#car-list'), routeList: $('#route-list'),
    refresh: $('#btn-refresh'), panel: $('#panel'),
    grip: $('#sheet-grip'), body: $('#panel-body'), toast: $('#toast'),
  };

  function saveFilters() { LS.set('gt.filters', state.filters); }

  function renderFilters() {
    const styles = new Set(['垃圾車', '資源回收車']);
    for (const c of allCars()) styles.add(c.style);
    const chip = (group, value, label, on) =>
      `<button type="button" class="chip" data-group="${group}" data-value="${esc(value)}" aria-pressed="${on}">${esc(label)}</button>`;
    el.filters.innerHTML = `
      <div class="filter-row"><span>鄉別</span>${CFG.towns.map((t) => chip('towns', t.id, t.name, townOn(t.id))).join('')}</div>
      <div class="filter-row"><span>車種</span>${[...styles].map((s) => chip('styles', s, s, styleOn(s))).join('')}</div>
      <div class="filter-row"><span>狀態</span>${chip('movingOnly', '1', '只看行駛中', state.filters.movingOnly)}</div>`;
  }

  // 距離的基準點:有設定我家就用我家,否則用 GPS 位置
  const refPoint = () => state.home || state.me;
  const refLabel = () => (state.home ? '離家' : '距我');

  function sortCars(cars) {
    const ref = refPoint();
    const rank = (c) => (isMoving(c) ? 0 : freshness(c) === 'dead' ? 2 : 1);
    return cars.slice().sort((a, b) => {
      if (ref) {
        const da = a.hasPos ? haversine(ref, a) : Infinity;
        const db = b.hasPos ? haversine(ref, b) : Infinity;
        if (da !== db) return da - db;
      }
      return rank(a) - rank(b)
        || CFG.towns.indexOf(a.town) - CFG.towns.indexOf(b.town)
        || a.plate.localeCompare(b.plate);
    });
  }

  function renderCarList(cars) {
    const total = allCars();
    if (!total.length) {
      el.carList.innerHTML = `<li class="empty">${state.loading ? '正在取得車輛位置…' : '目前沒有車輛資料。'}</li>`;
      return;
    }
    if (!cars.length) {
      el.carList.innerHTML = `<li class="empty">${state.filters.movingOnly ? '目前沒有行駛中的車輛。' : '沒有符合篩選條件的車輛。'}</li>`;
      return;
    }
    el.carList.innerHTML = sortCars(cars).map((car) => {
      const dist = refPoint() && car.hasPos ? `<span class="car-dist"><small>${refLabel()}</small> ${fmtDist(haversine(refPoint(), car))}</span>` : '<span></span>';
      return `<li><button type="button" class="car ${freshness(car) === 'dead' ? 'is-dead' : ''}" data-key="${esc(car.key)}">
        <span class="car-icon">${truckHtml(car, false)}</span>
        <span class="car-title">${esc(car.plate)} <small>${esc(car.style)}・${esc(car.town.name)}</small></span>
        ${dist}
        <span class="car-sub">${badgesHtml(car)}<span>${ago(car.time)}回報</span>${car.hasPos ? '' : '<span>無定位</span>'}</span>
        <span class="car-sub">${carRouteLines(car).map(esc).join(';')}</span>
      </button></li>`;
    }).join('');
  }

  const officialStopsHtml = (stops, hhmm, id) => stops.map((st, i) => (hasCoord(st)
    ? `<li class="stop-row"><button type="button" class="stop ${st[0] < hhmm ? 'past' : ''}" data-ostop="off:${esc(id)}:${i}"><time>${esc(st[0])}</time><span>${esc(st[1])}</span></button>`
      + `<button type="button" class="bell" data-bell="${esc(id + '|' + st[1])}" aria-pressed="${state.alerts.keys.includes(id + '|' + st[1])}" title="車子經過這一站時提醒我" aria-label="${esc(st[1])} 到站提醒">🔔</button></li>`
    : `<li><div class="stop nomap ${st[0] < hhmm ? 'past' : ''}"><time>${esc(st[0])}</time><span>${esc(st[1])}(無座標)</span></div></li>`)).join('');

  function renderRoutes() {
    const { day, hhmm } = twNow();
    const colors = lineColors();
    const all = allLines();
    const lineHtml = (l, today) => {
      const town = TOWN_BY_ID.get(l.townId);
      const starred = state.myRoutes.has(l.key);
      let stops = '', count = 0;
      if (l.route && l.route.points.length) {
        const useDay = today ? day : (l.days || [])[0];
        for (const p of l.route.points) {
          const time = stopTime(p, useDay);
          if (!time) continue;
          count++;
          stops += `<li><button type="button" class="stop ${today && time < hhmm ? 'past' : ''}" data-point="${esc(p.id)}"><time>${esc(time)}</time><span>${esc(shortStop(p.name, town))}</span></button></li>`;
        }
      } else if (l.official && l.official.stops) {
        count = l.official.stops.length;
        stops = officialStopsHtml(l.official.stops, today ? hhmm : '', l.official.id);
      }
      const items = today && l.official ? itemsOn(l.official, day) : [];
      const eta = today && l.route ? etaText(l.route) : '';
      const sub = [
        l.days ? '每週' + l.days.map((d) => DAY_CHARS[d]).join('、') : '星期不明',
        today ? '' : '今天沒收',
        l.plate, l.style,
        count ? `${count} 站` : '沒有站點資料',
        items.length ? '今天收 ' + items.join('、') : '',
        eta,
      ].filter(Boolean).map(esc).join('・');
      return `<details class="route ${today ? '' : 'off'}" data-route="${esc(l.key)}" ${state.openRoutes.has(l.key) ? 'open' : ''}>
        <summary style="--rc:${colors.get(l.key)}">
          <input type="checkbox" class="show-chk" data-show="${esc(l.key)}" ${isShown(l.key) ? 'checked' : ''} aria-label="在地圖上顯示 ${esc(l.name)}" title="在地圖上顯示這條路線">
          <span class="route-name">${esc(l.name)}</span><span class="route-time">${esc(l.time)}</span>
          <button type="button" class="star" data-star="${esc(l.key)}" aria-pressed="${starred}" title="${starred ? '從我家的路線移除' : '加入我家的路線'}" aria-label="${starred ? '從我家的路線移除' : '加入我家的路線'}:${esc(l.name)}">${starred ? '★' : '☆'}</button>
          <span class="route-sub">${sub}</span>
        </summary>
        ${l.official && l.official.note ? `<p class="note">${esc(l.official.note)}</p>` : ''}
        <ul class="stops">${stops}</ul></details>`;
    };
    let html = `<p class="note">打勾的路線會畫在地圖上(今天有收運是實線,沒收運是虛線)。☆ 是加入「我家的路線」。點路線名稱可以展開站點。</p>
      <div class="show-all"><button type="button" class="btn ghost" data-showall="1">全部顯示</button><button type="button" class="btn ghost" data-showall="0">全部隱藏</button></div>
      <label class="switch-row compact"><input type="checkbox" class="times-chk" ${state.filters.showTimes ? 'checked' : ''}><span>在地圖的站點旁顯示時間</span></label>`;
    for (const town of CFG.towns) {
      const entry = state.routes.get(town.id);
      const err = state.routeErrors.get(town.id);
      const runs = (l) => !!(l.days && l.days.includes(day));
      const lines = all.filter((l) => l.townId === town.id)
        .sort((a, b) => (runs(b) - runs(a)) || a.time.localeCompare(b.time));
      html += `<h3 class="town-h">${esc(town.name)}</h3>`;
      html += lines.length ? lines.map((l) => lineHtml(l, runs(l))).join('') : `<p class="note">${err ? '班表載入失敗:' + esc(err) : '班表載入中…'}</p>`;
      if (entry) html += `<p class="note small">樂圾通班表取得時間:${new Date(entry.at).toLocaleString('zh-TW', { timeZone: 'Asia/Taipei', hour12: false, month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })}${err ? '(更新失敗,顯示的是已儲存的班表)' : ''}</p>`;
    }
    el.routeList.innerHTML = html;
  }

  function renderStatus() {
    const failed = CFG.towns.filter((t) => state.carErrors.has(t.id));
    if (state.loading && !state.lastOk) el.status.textContent = '正在取得車輛位置…';
    else if (state.loading) el.status.textContent = `更新中…(上次 ${clock(state.lastOk)})`;
    else if (state.lastOk) {
      const sec = pollSeconds();
      el.status.textContent = `上次更新 ${clock(state.lastOk)}・` + (sec > CFG.refreshSeconds ? `無車行駛,每 ${sec >= 120 ? Math.round(sec / 60) + ' 分鐘' : sec + ' 秒'}更新` : `每 ${sec} 秒更新`)
        + (state.alerts && state.alerts.on ? '・🔔' : '');
    }
    else el.status.textContent = '尚未取得資料';
    el.refresh.classList.toggle('busy', state.loading);

    if (!failed.length) { el.error.hidden = true; return; }
    const parts = failed.map((t) => {
      const entry = state.cars.get(t.id);
      const kept = entry ? `仍顯示 ${clock(entry.at)} 的位置` : '目前沒有可顯示的位置';
      return `${esc(t.name)}更新失敗(${esc(state.carErrors.get(t.id))}),${kept}`;
    });
    el.error.innerHTML = `⚠ ${parts.join(';')}。<button type="button" id="btn-retry">重試</button>`;
    el.error.hidden = false;
  }

  function render() {
    const cars = visibleCars();
    const total = allCars();
    renderMarkers(cars);
    renderFilters();
    renderCarList(cars);
    renderRoutes();
    renderHome();
    renderStatus();
    const moving = total.filter(isMoving).length;
    const note = todayNote();
    el.summary.textContent = total.length
      ? (note ? `今天收 ${note}・` : '') + `共 ${total.length} 台・行駛中 ${moving} 台`
        + (cars.length !== total.length ? `・顯示 ${cars.length} 台` : '')
        + (refPoint() ? (state.home ? '・依離家距離排序' : '・依距離排序') : '')
      : '尚無車輛資料';
  }

  let toastTimer = null;
  function toast(msg) {
    el.toast.textContent = msg;
    el.toast.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { el.toast.hidden = true; }, 4500);
  }

  /* ====================== 更新流程 ====================== */

  let pollTimer = null;

  async function refreshTown(town) {
    const [cars, removal] = await Promise.allSettled([
      api({ Cust_ID: town.custId, Team_ID: town.teamId, MethodName: 'GetCarStatusGarbage' }),
      api({ Cust_ID: String(town.custId), MethodName: 'GetRemovalStatus' }),
    ]);
    if (removal.status === 'fulfilled') {
      for (const r of removal.value) {
        state.removal.set(r.routeId, {
          minutes: Number(r.reachMinutes), meters: Number(r.reachDistance), pointId: r.removealPointToArrivalId,
        });
      }
    } else {
      console.warn('[垃圾車地圖] 到站預估更新失敗', town.name, removal.reason.message);
    }
    if (cars.status === 'fulfilled') {
      const prev = new Map(((state.cars.get(town.id) || {}).list || []).map((c) => [c.key, c]));
      const list = cars.value.map((raw) => {
        const car = normCar(raw, town);
        const old = prev.get(car.key);
        if (old && old.hasPos && car.hasPos) {
          // 車機還沒回報新位置時沿用上次算出的位移,免得「行駛中」一閃一閃
          car.movedM = car.time === old.time ? old.movedM : haversine(old, car);
        }
        return car;
      });
      state.cars.set(town.id, { list, at: Date.now() });
      state.carErrors.delete(town.id);
      return true;
    }
    // 失敗:保留上一次的資料,只記錄錯誤
    state.carErrors.set(town.id, cars.reason.message || '未知錯誤');
    return false;
  }

  async function refresh() {
    if (state.loading) return;
    clearTimeout(pollTimer);
    state.loading = true;
    renderStatus();
    try {
      const results = await Promise.all(CFG.towns.map((t) => refreshTown(t).catch((err) => {
        state.carErrors.set(t.id, err.message || '未知錯誤');
        return false;
      })));
      if (results.some(Boolean)) state.lastOk = Date.now();
      checkAlerts();
    } finally {
      state.loading = false;
      render();
      schedule();
    }
  }

  // 有車在跑、或現在落在任何一條路線的表定時段(提前 15 分鐘)內 → 正常頻率;
  // 其餘時間(車都熄火停在車庫)放慢,減少對樂圾通伺服器的請求。
  function pollSeconds() {
    const idle = CFG.idleRefreshSeconds || CFG.refreshSeconds;
    if (idle <= CFG.refreshSeconds || allCars().some(isMoving)) return CFG.refreshSeconds;
    const { day, hhmm } = twNow();
    const toMin = (t) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3, 5));
    const now = toMin(hhmm);
    for (const l of allLines()) {
      const [start, end] = (l.time || '').split('–');
      if (!start || !end) continue;
      if (l.days && !l.days.includes(day)) continue;
      if (now >= toMin(start) - 15 && now <= toMin(end)) return CFG.refreshSeconds;
    }
    return idle;
  }

  function schedule() {
    clearTimeout(pollTimer);
    if (document.hidden) return; // 分頁在背景時暫停輪詢
    pollTimer = setTimeout(refresh, pollSeconds() * 1000);
  }

  async function loadRoutes() {
    let changed = false;
    for (const town of CFG.towns) {
      const cached = LS.get('gt.routes.' + town.id, null);
      if (cached && Array.isArray(cached.list)) { state.routes.set(town.id, cached); changed = true; }
    }
    if (changed) { render(); renderStops(); }
    await Promise.all(CFG.towns.map(async (town) => {
      const have = state.routes.get(town.id);
      if (have && Date.now() - have.at < CFG.routeCacheHours * 3600e3) return;
      try {
        const rows = await api({ Cust_ID: String(town.custId), MethodName: 'GetAllRouteBasicData' });
        const entry = { at: Date.now(), list: rows.map((r) => normRoute(r, town)) };
        state.routes.set(town.id, entry);
        state.routeErrors.delete(town.id);
        LS.set('gt.routes.' + town.id, entry);
      } catch (err) {
        state.routeErrors.set(town.id, err.message);
      }
    }));
    render();
    renderStops();
  }

  /* ====================== 我的位置 ====================== */

  let watchId = null;
  let firstFix = true;

  function locate() {
    const btn = $('#btn-locate');
    if (!navigator.geolocation) { toast('這個瀏覽器不支援定位。'); return; }
    if (watchId != null && state.me) { map.flyTo([state.me.lat, state.me.lng], Math.max(map.getZoom(), 14)); return; }
    if (watchId != null) return;
    btn.classList.add('busy');
    firstFix = true;
    watchId = navigator.geolocation.watchPosition((pos) => {
      state.me = { lat: pos.coords.latitude, lng: pos.coords.longitude, acc: pos.coords.accuracy };
      btn.classList.remove('busy');
      btn.classList.add('active');
      const ll = [state.me.lat, state.me.lng];
      if (!meMarker) {
        meCircle = L.circle(ll, { radius: state.me.acc, color: '#2563eb', weight: 1, fillOpacity: 0.1, interactive: false }).addTo(map);
        meMarker = L.marker(ll, {
          icon: L.divIcon({ className: 'truck-wrap', html: '<div class="me-dot"></div>', iconSize: [18, 18], iconAnchor: [9, 9] }),
          zIndexOffset: 2000, title: '我的位置', alt: '我的位置',
        }).addTo(map);
      } else {
        meMarker.setLatLng(ll);
        meCircle.setLatLng(ll).setRadius(state.me.acc);
      }
      if (firstFix) {
        firstFix = false;
        map.flyTo(ll, Math.max(map.getZoom(), 14));
        toast('已取得位置,清單改為依直線距離排序。');
      }
      render();
    }, (err) => {
      btn.classList.remove('busy');
      navigator.geolocation.clearWatch(watchId);
      watchId = null;
      const msg = err.code === 1 ? '定位權限被拒絕,請在瀏覽器設定中允許本網站使用位置。'
        : err.code === 3 ? '定位逾時,請到空曠處再試一次。' : '無法取得位置。';
      toast(msg);
    }, { enableHighAccuracy: true, maximumAge: 15000, timeout: 20000 });
  }

  function fitAll() {
    const pts = visibleCars().filter((c) => c.hasPos).map((c) => [c.lat, c.lng]);
    if (state.me) pts.push([state.me.lat, state.me.lng]);
    if (state.home) pts.push([state.home.lat, state.home.lng]);
    if (!pts.length) { toast('目前沒有可顯示的車輛。'); return; }
    map.flyToBounds(L.latLngBounds(pts).pad(0.15), { ...fitPadding(), maxZoom: 16, duration: 0.6 });
  }

  /* ====================== 手機底部面板 ====================== */

  const PEEK = 112;
  const sheet = { pos: 'peek', y: 0, drag: null, suppressClick: false };
  const sheetOffsets = () => {
    const h = el.panel.offsetHeight;
    return { full: 0, half: Math.round(h * 0.5), peek: Math.max(0, h - PEEK) };
  };
  function applySheetY(y) {
    sheet.y = y;
    el.panel.style.setProperty('--sheet-y', y + 'px');
    el.body.style.paddingBottom = y + 'px'; // 面板下半截在螢幕外,補上內距才能捲到底
  }
  function setSheet(pos) {
    sheet.pos = pos;
    if (!mqMobile.matches) {
      el.panel.style.removeProperty('--sheet-y');
      el.body.style.paddingBottom = '';
      return;
    }
    applySheetY(sheetOffsets()[pos]);
  }
  el.grip.addEventListener('pointerdown', (e) => {
    if (!mqMobile.matches) return;
    sheet.drag = { startY: e.clientY, startOffset: sheet.y, moved: false, id: e.pointerId };
  });
  el.grip.addEventListener('pointermove', (e) => {
    const d = sheet.drag;
    if (!d) return;
    const dy = e.clientY - d.startY;
    if (!d.moved) {
      if (Math.abs(dy) < 6) return;
      d.moved = true;
      try { el.grip.setPointerCapture(d.id); } catch { /* 舊瀏覽器 */ }
      el.panel.classList.add('dragging');
    }
    applySheetY(Math.min(sheetOffsets().peek, Math.max(0, d.startOffset + dy)));
  });
  const endDrag = (e) => {
    const d = sheet.drag;
    if (!d) return;
    sheet.drag = null;
    el.panel.classList.remove('dragging');
    if (!d.moved) {
      // 點一下把手:收合 ↔ 半開(點分頁按鈕則交給分頁處理)
      if (!e.target.closest('.tab')) setSheet(sheet.pos === 'peek' ? 'half' : 'peek');
      return;
    }
    sheet.suppressClick = true;
    setTimeout(() => { sheet.suppressClick = false; }, 0);
    const offs = sheetOffsets();
    const dir = e.clientY - d.startY; // 往下為正
    const order = ['full', 'half', 'peek'];
    let nearest = order.reduce((best, k) => (Math.abs(offs[k] - sheet.y) < Math.abs(offs[best] - sheet.y) ? k : best), 'peek');
    // 明顯的拖曳方向優先:至少往那個方向移動一格
    const from = order.indexOf(sheet.pos), to = order.indexOf(nearest);
    if (Math.abs(dir) > 40 && to === from) nearest = order[Math.min(2, Math.max(0, from + Math.sign(dir)))];
    setSheet(nearest);
  };
  el.grip.addEventListener('pointerup', endDrag);
  el.grip.addEventListener('pointercancel', endDrag);
  el.grip.addEventListener('click', (e) => {
    if (sheet.suppressClick) { e.stopPropagation(); e.preventDefault(); }
  }, true);

  /* ====================== 事件 ====================== */

  function setTab(tab) {
    state.tab = tab;
    for (const b of document.querySelectorAll('.tab')) b.setAttribute('aria-selected', String(b.dataset.tab === tab));
    $('#tab-cars').hidden = tab !== 'cars';
    $('#tab-routes').hidden = tab !== 'routes';
    $('#tab-home').hidden = tab !== 'home';
    if (tab === 'home') renderHome();
    el.body.scrollTop = 0;
  }
  document.querySelector('.tabs').addEventListener('click', (e) => {
    const b = e.target.closest('.tab');
    if (!b) return;
    setTab(b.dataset.tab);
    if (mqMobile.matches && sheet.pos === 'peek') setSheet('half');
  });

  el.filters.addEventListener('click', (e) => {
    const b = e.target.closest('.chip');
    if (!b) return;
    const { group, value } = b.dataset;
    if (group === 'movingOnly') state.filters.movingOnly = !state.filters.movingOnly;
    else state.filters[group][value] = state.filters[group][value] === false; // 預設為開,false 才是關
    saveFilters();
    render();
    if (group === 'towns') renderStops();
  });

  el.carList.addEventListener('click', (e) => {
    const b = e.target.closest('.car');
    if (!b) return;
    const marker = carMarkers.get(b.dataset.key);
    if (!marker) { toast('這台車目前沒有定位資料。'); return; }
    if (mqMobile.matches) setSheet('peek');
    map.flyTo(marker.getLatLng(), Math.max(map.getZoom(), 16), { duration: 0.6 });
    map.once('moveend', () => marker.openPopup());
  });

  function setShown(key, on) {
    if (on) state.filters.shown[key] = true; else delete state.filters.shown[key];
    saveFilters();
    renderStops();
  }
  el.routeList.addEventListener('change', (e) => {
    if (e.target.classList.contains('show-chk')) setShown(e.target.dataset.show, e.target.checked);
    if (e.target.classList.contains('times-chk')) {
      state.filters.showTimes = e.target.checked;
      saveFilters();
      syncZoomClass();
    }
  });

  el.routeList.addEventListener('toggle', (e) => {
    const d = e.target.closest && e.target.closest('details.route');
    if (!d) return;
    if (d.open) state.openRoutes.add(d.dataset.route); else state.openRoutes.delete(d.dataset.route);
  }, true);
  el.routeList.addEventListener('click', (e) => {
    const star = e.target.closest('.star');
    if (star) {
      e.preventDefault(); // 不要連帶展開/收合
      const on = !state.myRoutes.has(star.dataset.star);
      toggleMyRoute(star.dataset.star, on);
      toast(on ? '已加入我家的路線,到「我家」分頁可以看收運表。' : '已從我家的路線移除。');
      return;
    }
    const bell = e.target.closest('.bell');
    if (bell) {
      const key = bell.dataset.bell;
      const had = state.alerts.keys.includes(key);
      state.alerts.keys = had ? state.alerts.keys.filter((k) => k !== key) : [...state.alerts.keys, key];
      saveAlerts();
      bell.setAttribute('aria-pressed', String(!had));
      renderAlerts();
      toast(had ? '已取消這一站的提醒。' : state.alerts.on ? '車子經過這一站時會提醒你。' : '已加入。記得到「我家」分頁把到站提醒打開。');
      return;
    }
    const all = e.target.closest('[data-showall]');
    if (all) {
      state.filters.shown = {};
      if (all.dataset.showall === '1') for (const l of allLines()) state.filters.shown[l.key] = true;
      saveFilters();
      renderRoutes();
      renderStops();
      return;
    }
    const b = e.target.closest('.stop');
    if (!b) return;
    const box = b.closest('details.route');
    if (box && !isShown(box.dataset.route)) { // 點站點時自動把這條路線打勾顯示
      setShown(box.dataset.route, true);
      const chk = box.querySelector('.show-chk');
      if (chk) chk.checked = true;
    }
    const marker = stopMarkers.get(b.dataset.ostop) || stopMarkers.get(String(b.dataset.point));
    if (!marker) { toast('這個站沒有座標,無法在地圖上顯示。'); return; }
    if (mqMobile.matches) setSheet('peek');
    map.flyTo(marker.getLatLng(), Math.max(map.getZoom(), 17), { duration: 0.6 });
    map.once('moveend', () => marker.openPopup());
  });

  el.refresh.addEventListener('click', refresh);
  el.error.addEventListener('click', (e) => { if (e.target.id === 'btn-retry') refresh(); });
  document.addEventListener('click', (e) => {
    const menu = $('#base-menu'), baseBtn = $('#btn-base');
    const opt = e.target.closest('.base-opt');
    const toggle = e.target.closest('#btn-base');
    if (opt) setBaseMap(opt.dataset.base);
    // 點選項、點別處都收起選單;只有點切換鈕才開關
    const open = toggle ? menu.hidden : false;
    menu.hidden = !open;
    baseBtn.setAttribute('aria-expanded', String(open));
    if (e.target.closest('#btn-locate')) locate();
    else if (e.target.closest('#btn-fit')) fitAll();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { $('#base-menu').hidden = true; $('#btn-base').setAttribute('aria-expanded', 'false'); }
  });
  map.on('click movestart', () => { $('#base-menu').hidden = true; $('#btn-base').setAttribute('aria-expanded', 'false'); });

  document.addEventListener('visibilitychange', () => {
    if (document.hidden) clearTimeout(pollTimer);
    else refresh(); // 回到前景立刻更新一次
  });
  window.addEventListener('online', refresh);
  const onLayoutChange = () => { setSheet(sheet.pos); map.invalidateSize(); };
  window.addEventListener('resize', onLayoutChange);
  mqMobile.addEventListener('change', onLayoutChange);

  /* ====================== 我家:地址、標記、收運表 ====================== */

  let homeMarker = null;
  let pickingHome = false;
  const saveHome = () => LS.set('gt.home', state.home);

  function drawHome() {
    if (!state.home) {
      if (homeMarker) { map.removeLayer(homeMarker); homeMarker = null; }
      return;
    }
    const ll = [state.home.lat, state.home.lng];
    if (homeMarker) { homeMarker.setLatLng(ll); return; }
    homeMarker = L.marker(ll, {
      draggable: true, zIndexOffset: 1500, title: '我家(可拖曳調整位置)', alt: '我家',
      icon: L.divIcon({ className: 'truck-wrap', html: '<div class="home-dot">家</div>', iconSize: [34, 34], iconAnchor: [17, 17], popupAnchor: [0, -16] }),
    });
    homeMarker.bindPopup(() => `<div class="pop"><h2>我家</h2><div>${esc(state.home.address || '')}</div>
      <p class="pop-hint">位置不準的話,按住這個圖示拖到正確的地方。</p></div>`);
    homeMarker.on('dragend', () => {
      const p = homeMarker.getLatLng();
      state.home = { ...state.home, lat: p.lat, lng: p.lng, approx: false };
      saveHome();
      render();
      toast('已更新我家的位置。');
    });
    homeMarker.addTo(map);
  }

  // 免金鑰的地址查詢只有 OpenStreetMap 的 Nominatim 可用;鄉下門牌常查不到,
  // 所以依序退到「路/聚落 → 村里 → 鄉鎮」,再讓使用者拖曳圖示修正。
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  async function geocode(address) {
    const full = /[縣市]/.test(address) ? address : (CFG.geocodePrefix || '') + address;
    const tries = [
      full,
      full.replace(/\d+\s*(?:[-之]\s*\d+)?\s*號.*$/, ''),
      (full.match(/^.*?[村里]/) || [])[0],
      (full.match(/^.+?[縣市].+?[鄉鎮市區]/) || [])[0],
    ].filter((q, i, arr) => q && arr.indexOf(q) === i);
    for (let i = 0; i < tries.length; i++) {
      if (i) await sleep(1100); // Nominatim 使用規範:每秒最多一次
      const ctl = new AbortController();
      const timer = setTimeout(() => ctl.abort(), CFG.requestTimeoutSeconds * 1000);
      try {
        const url = 'https://nominatim.openstreetmap.org/search?format=jsonv2&limit=1&countrycodes=tw&accept-language=zh-TW&q='
          + encodeURIComponent(tries[i]);
        const res = await fetch(url, { signal: ctl.signal });
        if (!res.ok) throw new Error('地址查詢服務回應 HTTP ' + res.status);
        const hit = (await res.json())[0];
        if (hit && Number.isFinite(Number(hit.lat)) && Number.isFinite(Number(hit.lon))) {
          const exact = i === 0 && ['house', 'building', 'house_number'].includes(hit.addresstype || hit.type);
          return { lat: Number(hit.lat), lng: Number(hit.lon), exact, matched: hit.name || tries[i] };
        }
      } catch (err) {
        if (err.name === 'AbortError') throw new Error('地址查詢逾時');
        if (err instanceof TypeError) throw new Error('無法連線到地址查詢服務');
        throw err;
      } finally {
        clearTimeout(timer);
      }
    }
    return null;
  }

  function setHome(home, zoom) {
    state.home = home;
    saveHome();
    drawHome();
    render();
    if (home) map.flyTo([home.lat, home.lng], Math.max(map.getZoom(), zoom || 16), { duration: 0.6 });
  }

  // 路線在星期幾收運:有站點的看班表;沒站點的(萬榮)從路線名稱括號裡的「一、五」判讀
  function routeDays(route) {
    if (route.points.length) {
      const days = new Set();
      for (const p of route.points) for (const d of p.details) for (const x of d.days) days.add(x);
      return [...days].sort();
    }
    const m = route.name.match(/[(（]([^()（）]*)[)）]\s*$/);
    if (!m) return null;
    const days = [...m[1]].map((ch) => '一二三四五六日'.indexOf(ch)).filter((i) => i >= 0);
    return days.length ? [...new Set(days)].sort() : null;
  }
  const routeKey = (r) => r.townId + ':' + r.id;
  function routeCarStyle(route) {
    const entry = state.cars.get(route.townId);
    const car = entry && entry.list.find((c) => c.unicode === route.carUnicode);
    return car ? car.style : '';
  }
  function allRoutes() {
    const out = [];
    for (const town of CFG.towns) {
      const entry = state.routes.get(town.id);
      if (entry) for (const r of entry.list) out.push(r);
    }
    return out;
  }
  // ---- 官方登錄資料(js/official.js):收運項目與萬榮站點時刻 ----
  const OFFICIAL = window.OFFICIAL_ROUTES || [];
  const ITEM_NAMES = [['garbage', '垃圾'], ['food', '廚餘'], ['recycle', '回收'], ['glass', '玻璃']];
  const DAY_CHARS = '一二三四五六日';
  const officialOf = (route) => OFFICIAL.find((o) => o.townId === route.townId && (o.eupRouteIds || []).includes(route.id));
  const officialDays = (o) => (o.days ? o.days.slice() : [...new Set(ITEM_NAMES.flatMap(([k]) => o[k] || []))].sort());
  const hasCoord = (st) => Number.isFinite(st[2]) && Number.isFinite(st[3]);
  // 離家最近的官方站點(500 公尺內才算)
  function nearestStop(o) {
    if (!state.home || !o || !o.stops) return null;
    let best = null;
    o.stops.forEach((st, i) => {
      if (!hasCoord(st)) return;
      const d = haversine(state.home, { lat: st[2], lng: st[3] });
      if (!best || d < best.d) best = { i, st, d };
    });
    return best && best.d <= 500 ? best : null;
  }
  const itemsOn = (o, d) => ITEM_NAMES.filter(([k]) => (o[k] || []).includes(d)).map(([, n]) => n);
  const officialSummary = (o) => ITEM_NAMES.filter(([k]) => (o[k] || []).length).map(([k, n]) => `${n}:${o[k].map((d) => DAY_CHARS[d]).join('')}`).join(' ');

  // 「會到我家的路線」可選清單:樂圾通的路線,加上只登錄在官方查詢網的路線
  // 所有路線的統一清單。
  // 有官方站點資料的鄉鎮(萬榮):只列官方的路線,樂圾通的路線只拿來取軌跡與車牌;
  // 其他鄉鎮(瑞穗):列樂圾通的路線,官方資料只補上收運項目。
  function allLines() {
    const out = [];
    const routes = allRoutes();
    const officialTowns = new Set(OFFICIAL.filter((o) => o.stops).map((o) => o.townId));
    for (const r of routes) {
      if (officialTowns.has(r.townId)) continue;
      const o = officialOf(r);
      out.push({
        key: routeKey(r), townId: r.townId, name: r.name, route: r, official: o, trackId: r.id,
        days: routeDays(r) || (o ? officialDays(o) : null), time: timeRange(r), style: routeCarStyle(r), plate: r.plate,
      });
    }
    for (const o of OFFICIAL) {
      if (!o.stops) continue;
      const st = o.stops;
      const trackId = (o.eupRouteIds || [])[0];
      const eup = trackId != null ? routes.find((r) => r.id === trackId && r.townId === o.townId) : null;
      out.push({
        key: 'off:' + o.id, townId: o.townId, name: o.name, route: null, official: o, trackId: trackId ?? null,
        days: officialDays(o), time: st.length ? `${st[0][0]}–${st[st.length - 1][0]}` : '',
        style: eup ? routeCarStyle(eup) : '', plate: eup ? eup.plate : '',
      });
    }
    return out;
  }
  const selectedLines = () => allLines().filter((l) => state.myRoutes.has(l.key));
  const myStopOf = (line) => {
    const idx = state.myStops[line.key];
    return line.official && line.official.stops && Number.isInteger(idx) ? line.official.stops[idx] : null;
  };
  const lineWhen = (line) => {
    const stop = myStopOf(line);
    if (stop) return `約 ${stop[0]} 到「${stop[1]}」`;
    const near = nearestStop(line.official);
    return near ? `約 ${near.st[0]} 到離家最近的站(${near.st[1]},${fmtDist(near.d)})` : line.time;
  };
  function dayInfo(d, lines) {
    const on = lines.filter((l) => (l.days || []).includes(d));
    const keys = ITEM_NAMES.filter(([k]) => on.some((l) => l.official && (l.official[k] || []).includes(d)));
    return { on, keys, items: keys.map(([, n]) => n) };
  }
  // 今天收什麼(顯示在面板最上面那一行)
  function todayNote() {
    const mine = selectedLines();
    if (!mine.length) return '';
    const info = dayInfo(twNow().day, mine);
    return info.on.length ? info.items.join('、') : '';
  }

  function renderHome() {
    const box = $('#tab-home');
    const active = document.activeElement;
    if (active && box.contains(active) && active.type === 'text') return; // 正在打字時不重畫

    const h = state.home;
    $('#home-status').textContent = !h ? '尚未設定。輸入地址後按「查詢」,或直接在地圖上點選。'
      : h.approx ? `⚠ 找不到精確門牌,先標在「${h.matched || '附近'}」。請把地圖上淡藍色的「家」圖示拖到你家的實際位置(切到航照圖比較好找)。`
        : '已設定。位置不準的話,可以拖曳地圖上淡藍色的「家」圖示。';
    $('#btn-home-show').hidden = !h;
    $('#btn-home-clear').hidden = !h;

    const { day } = twNow();
    const mine = selectedLines();
    const itemsHtml = (info) => (!mine.length ? '—'
      : !info.on.length ? '<span class="it-none">沒收</span>'
        : info.keys.length ? info.keys.map(([k, n]) => `<span class="it it-${k}">${n}</span>`).join('、') : '有車(收運項目未登錄)');

    const today = dayInfo(day, mine);
    $('#today-line').innerHTML = `<b>今天(${WEEKDAYS[day]})</b>:${mine.length ? itemsHtml(today) : '還沒選路線'}`
      + (today.on.length ? `<br>${today.on.map((l) => `${esc(l.style || '收運車')} ${esc(lineWhen(l))}`).join('<br>')}` : '');

    const unknownDays = mine.filter((l) => !l.days);
    $('#week-table').innerHTML = `<table class="week"><thead><tr><th>星期</th><th>收什麼</th></tr></thead><tbody>${
      WEEKDAYS.map((name, d) => `<tr class="${d === day ? 'today' : ''}">
        <th scope="row">${name}${d === day ? '<small>今天</small>' : ''}</th>
        <td>${itemsHtml(dayInfo(d, mine))}</td></tr>`).join('')
    }</tbody></table>`
      + (unknownDays.length ? `<p class="note">無法判斷星期的路線:${unknownDays.map((l) => esc(l.name)).join('、')}</p>` : '')
      + '<p class="note small">萬榮鄉「收什麼」是依你提供的清運表;瑞穗鄉來自環境部「全國垃圾車清運路線查詢網」。萬榮各站的時間與位置來自萬榮鄉公所網站的路線圖(位置由圖推算,可能有數十公尺誤差)。請以實際為準。</p>';

    let html = '';
    if (!mine.length) html = '<p class="note">還沒有選路線。到「路線」分頁,在會到你家的路線右邊按 ☆ 就會出現在這裡。</p>';
    for (const l of mine) {
      const town = TOWN_BY_ID.get(l.townId);
      const dayText = l.days ? '每週' + l.days.map((d) => DAY_CHARS[d]).join('、') : '星期不明';
      const summary = l.official ? officialSummary(l.official) : '';
      html += `<div class="my-route"><span><b>${esc(l.name)}</b><small>${esc(town.name)}・${esc(dayText)}・${esc(l.time)}${l.plate ? '・' + esc(l.plate) : ''}</small>
        ${summary ? `<small>${esc(summary)}</small>` : ''}</span>
        <button type="button" class="btn ghost" data-unstar="${esc(l.key)}">移除</button></div>`;
      if (l.official && l.official.stops && l.official.stops.some(hasCoord)) {
        const near = nearestStop(l.official);
        html += `<label class="my-stop">我家是哪一站
          <select data-stop-for="${esc(l.key)}"><option value="">${near ? `自動:離家最近的站(${esc(near.st[1])},${fmtDist(near.d)})` : state.home ? '未指定(500 公尺內沒有站)' : '未指定(設定我家後會自動挑最近的站)'}</option>${
            l.official.stops.map((st, n) => `<option value="${n}" ${state.myStops[l.key] === n ? 'selected' : ''}>${esc(st[0])} ${esc(st[1])}</option>`).join('')
          }</select></label>`;
      }
    }
    $('#my-routes').innerHTML = html;
    if (state.alerts) renderAlerts();
  }

  $('#home-addr').value = (state.home && state.home.address) || '';
  $('#home-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const addr = $('#home-addr').value.trim();
    if (!addr) { toast('請先輸入地址。'); return; }
    const btn = $('#btn-home-search');
    btn.disabled = true;
    $('#home-status').textContent = '查詢中…(找不到門牌時會逐步放寬,最多約 5 秒)';
    try {
      const hit = await geocode(addr);
      btn.disabled = false;
      $('#home-addr').blur();
      if (!hit) {
        $('#home-status').textContent = '找不到這個地址。請按「在地圖上點選位置」直接指定你家。';
        return;
      }
      setHome({ lat: hit.lat, lng: hit.lng, address: addr, approx: !hit.exact, matched: hit.matched }, hit.exact ? 17 : 15);
      if (mqMobile.matches) setSheet('peek');
      toast(hit.exact ? '已在地圖上標出我家。' : '只找到大概位置,請拖曳「家」圖示到正確的地方。');
    } catch (err) {
      btn.disabled = false;
      $('#home-status').textContent = `查詢失敗(${err.message})。可以改按「在地圖上點選位置」。`;
    }
  });
  $('#btn-home-pick').addEventListener('click', () => {
    pickingHome = true;
    map.getContainer().classList.add('picking');
    if (mqMobile.matches) setSheet('peek');
    toast('請在地圖上點一下你家的位置。');
  });
  map.on('click', (e) => {
    if (!pickingHome) return;
    pickingHome = false;
    map.getContainer().classList.remove('picking');
    const address = $('#home-addr').value.trim() || (state.home && state.home.address) || '';
    setHome({ lat: e.latlng.lat, lng: e.latlng.lng, address, approx: false }, map.getZoom());
    toast('已設定我家的位置,可以再拖曳微調。');
  });
  $('#btn-home-show').addEventListener('click', () => {
    if (!state.home) return;
    if (mqMobile.matches) setSheet('peek');
    map.flyTo([state.home.lat, state.home.lng], Math.max(map.getZoom(), 16), { duration: 0.6 });
  });
  $('#btn-home-clear').addEventListener('click', () => {
    $('#home-addr').value = '';
    setHome(null);
    toast('已移除我家的位置。');
  });
  $('#my-routes').addEventListener('change', (e) => {
    const stopFor = e.target.dataset && e.target.dataset.stopFor;
    if (stopFor) {
      if (e.target.value === '') delete state.myStops[stopFor]; else state.myStops[stopFor] = Number(e.target.value);
      LS.set('gt.myStops', state.myStops);
      render();
      return;
    }
  });
  function toggleMyRoute(key, on) {
    if (on) { state.myRoutes.add(key); state.filters.shown[key] = true; saveFilters(); } else state.myRoutes.delete(key);
    LS.set('gt.myRoutes', [...state.myRoutes]);
    render();
    renderStops();
  }
  $('#my-routes').addEventListener('click', (e) => {
    const b = e.target.closest('[data-unstar]');
    if (b) toggleMyRoute(b.dataset.unstar, false);
  });
  drawHome();

  /* ====================== 到站提醒(只在這個頁面開著時有效) ====================== */

  // 提醒的站以「路線代碼|站名」記錄,例如 "wr-south|節點 90"
  state.alerts = Object.assign({ on: false, keys: (CFG.defaultAlerts || []).slice() }, LS.get('gt.alerts', {}));
  state.alertFired = LS.get('gt.alertFired', { date: '', keys: [] });
  const saveAlerts = () => LS.set('gt.alerts', state.alerts);
  { // 補上後來才加進預設的提醒站(CFG.addedAlerts),每一批只補一次
    const done = LS.get('gt.alertsAdded', []);
    let changed = false;
    for (const [tag, keys] of Object.entries(CFG.addedAlerts || {})) {
      if (done.includes(tag)) continue;
      for (const k of keys) if (!state.alerts.keys.includes(k)) state.alerts.keys.push(k);
      done.push(tag);
      changed = true;
    }
    if (changed) { saveAlerts(); LS.set('gt.alertsAdded', done); }
  }
  const twDate = () => new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10);
  const toMin = (t) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3, 5));
  const lastPos = new Map(); // car.key -> { lat, lng, t }:上一次更新時的位置
  let audioCtx = null;
  let wakeLock = null;
  let alarmTimer = null;

  function alertStop(key) {
    const [oid, name] = key.split('|');
    const o = OFFICIAL.find((x) => x.id === oid);
    const st = o && o.stops && o.stops.find((s) => s[1] === name);
    return st ? { o, st } : null;
  }
  // 每個站一天只提醒一次,由第一台經過的車觸發,不鎖定哪一台:
  // 垃圾車的 GPS 有時整趟卡住,這時跟著跑的回收車還是會觸發。
  function firedToday(key) {
    if (state.alertFired.date !== twDate()) state.alertFired = { date: twDate(), keys: [] };
    return state.alertFired.keys.includes(key);
  }

  // 點 p 到線段 a–b 的距離(公尺)。車子每 30 秒才回報一次,用線段才不會「跳過」站點。
  function distToSegment(p, a, b) {
    const rad = Math.PI / 180, R = 6371000, cos = Math.cos(p.lat * rad);
    const xy = (q) => [(q.lng - p.lng) * rad * cos * R, (q.lat - p.lat) * rad * R];
    const [ax, ay] = xy(a), [bx, by] = xy(b);
    const dx = bx - ax, dy = by - ay, len2 = dx * dx + dy * dy;
    const t = len2 ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / len2)) : 0;
    return Math.hypot(ax + t * dx, ay + t * dy);
  }

  function checkAlerts() {
    const { day, hhmm } = twNow();
    const now = toMin(hhmm);
    const before = CFG.alertBeforeMinutes ?? 45, after = CFG.alertAfterMinutes ?? 90, radius = CFG.alertRadiusMeters ?? 80;
    if (state.alerts.on) {
      for (const key of state.alerts.keys) {
        if (firedToday(key)) continue;
        const hit = alertStop(key);
        if (!hit || !hasCoord(hit.st) || !officialDays(hit.o).includes(day)) continue;
        const t = toMin(hit.st[0]);
        if (now < t - before || now > t + after) continue; // 只在表定時間前後才判斷,避免回程或別的班次誤報
        const stop = { lat: hit.st[2], lng: hit.st[3] };
        const entry = state.cars.get(hit.o.townId);
        for (const car of (entry ? entry.list : [])) {
          if (!car.hasPos || freshness(car) === 'dead') continue;
          const prev = lastPos.get(car.key);
          const moved = prev ? haversine(prev, car) : 0;
          if (!isMoving(car) && moved < 20) continue; // 停著沒動的車不算
          const usable = prev && car.time - prev.t < 5 * 60e3 && moved < 2500;
          const d = usable ? distToSegment(stop, prev, car) : haversine(stop, car);
          if (d <= radius) { fireAlert(key, hit, car); break; }
        }
      }
    }
    if (state.alerts.on && !wakeLock && !document.hidden) syncWakeLock(); // 沒拿到就每次更新再試
    for (const car of allCars()) if (car.hasPos && car.time) lastPos.set(car.key, { lat: car.lat, lng: car.lng, t: car.time });
  }

  function ensureAudio() {
    try {
      // iPhone:設成 playback,靜音開關打開時也照樣出聲(iOS 17 起支援)
      if (navigator.audioSession && navigator.audioSession.type !== 'playback') navigator.audioSession.type = 'playback';
    } catch { /* 忽略 */ }
    audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)();
    return audioCtx;
  }
  // 預錄語音(audio/voice.wav)裡每一段的 [開始秒數, 長度]。iPhone 的網頁朗讀功能在加到主畫面的 App 裡不可靠,所以用錄好的。
  const VOICE = { prefix: [0, 1.394], suffix: [1.444, 0.26], generic: [1.754, 1.38], test: [3.184, 0.569],
    d0: [3.804, 0.356], d1: [4.21, 0.281], d2: [4.541, 0.208], d3: [4.799, 0.392], d4: [5.242, 0.358],
    d5: [5.649, 0.256], d6: [5.955, 0.255], d7: [6.26, 0.342], d8: [6.652, 0.299], d9: [7.002, 0.262],
    prefixR: [7.313, 1.385], genericR: [8.748, 1.373],
    about: [10.17, 0.541], minHome: [10.762, 1.284], ten: [12.095, 0.346] };
  let voiceBuf = null, voiceLoading = null, audioOut = null, voiceErr = '';
  function loadVoice() {
    if (voiceBuf || voiceLoading) return voiceLoading || Promise.resolve();
    voiceLoading = fetch('audio/voice.wav', { cache: 'no-cache' })
      .then((r) => { if (!r.ok) throw new Error('下載失敗 ' + r.status); return r.arrayBuffer(); })
      .then((ab) => new Promise((ok, no) => {
        // 有的 iPhone 版本只回呼、有的只回 Promise,兩種都接
        const p = ensureAudio().decodeAudioData(ab, ok, (e) => no(e || new Error('解碼失敗')));
        if (p && p.then) p.then(ok, no);
      }))
      .then((buf) => { voiceBuf = buf; voiceErr = ''; })
      .catch((e) => { voiceErr = (e && (e.message || e.name)) || '未知錯誤'; })
      .finally(() => { voiceLoading = null; });
    return voiceLoading;
  }
  // 提醒視窗下方的小字:語音有沒有載好、音訊狀態,手機上沒聲音時方便判斷原因
  function audioDiag() {
    const el = $('#alarm-diag');
    if (!el) return;
    el.textContent = `語音:${voiceBuf ? '已載入' : voiceErr ? '載入失敗(' + voiceErr + ')' : '載入中'}・音訊:${audioCtx ? audioCtx.state : '未啟動'}`;
  }
  function output() {
    if (!audioOut) { // 飽和器:把聲音推到喇叭能出的最大音量(小聲的部分放大約 4 倍,大聲的部分壓平)
      audioOut = audioCtx.createWaveShaper();
      const n = 2048, curve = new Float32Array(n), k = 4;
      for (let i = 0; i < n; i++) curve[i] = Math.tanh(k * (i / (n - 1) * 2 - 1)) / Math.tanh(k);
      audioOut.curve = curve;
      audioOut.oversample = '2x';
      audioOut.connect(audioCtx.destination);
    }
    return audioOut;
  }
  // 在使用者點擊時呼叫:音訊不是 running 就整個重建。iPhone 的音訊被別的 App、來電、鎖螢幕打斷後
  // (interrupted),resume() 常常永遠不會成功,只有在點擊當下重建一個新的才會恢復。
  function wakeAudio() {
    try {
      ensureAudio();
      if (audioCtx.state === 'running') return;
      if (audioCtx.state !== 'suspended') { // interrupted / closed
        try { audioCtx.close(); } catch { /* 忽略 */ }
        audioCtx = null; audioOut = null;
        ensureAudio();
      }
      audioCtx.resume().catch(() => {});
    } catch { /* 忽略 */ }
  }
  // App 開著、提醒開啟時,每 20 秒送出一小段靜音,避免 iPhone 閒置太久把音訊收起來
  setInterval(() => {
    if (!state.alerts.on || document.hidden || !audioCtx) return;
    try {
      if (audioCtx.state !== 'running') { audioCtx.resume().catch(() => {}); return; }
      const src = audioCtx.createBufferSource();
      src.buffer = audioCtx.createBuffer(1, 1, audioCtx.sampleRate);
      src.connect(audioCtx.destination);
      src.start();
    } catch { /* 忽略 */ }
  }, 20000);
  // iPhone 會在兩次響鈴之間把音訊暫停(suspended / interrupted),要等恢復後再排聲音
  function withAudio(fn) {
    try {
      ensureAudio();
      if (audioCtx.state === 'running') fn();
      else audioCtx.resume().then(fn).catch(() => {});
    } catch { /* 沒有音訊或尚未有使用者互動 */ }
  }
  // 舊式電話鈴:兩個鈴碗的金屬音,被鈴錘以每秒 25 下敲打。一聲 = 「鈴鈴」兩段。回傳總長度(秒)。
  function phoneRing(times) {
    const bursts = [];
    for (let i = 0; i < times; i++) bursts.push(i * 1.5, i * 1.5 + 0.6);
    withAudio(() => {
      const t0 = audioCtx.currentTime + 0.03;
      for (const dt of bursts) {
        const t = t0 + dt, len = 0.42;
        const env = audioCtx.createGain(), trem = audioCtx.createGain(), lfo = audioCtx.createOscillator(), depth = audioCtx.createGain();
        env.gain.setValueAtTime(0.0001, t);
        env.gain.exponentialRampToValueAtTime(1, t + 0.01);
        env.gain.setValueAtTime(1, t + len - 0.04);
        env.gain.exponentialRampToValueAtTime(0.0001, t + len + 0.12);
        trem.gain.value = 0.5; depth.gain.value = 0.5;
        lfo.type = 'square'; lfo.frequency.value = 25;
        lfo.connect(depth).connect(trem.gain);
        [[1410, 0.5], [1770, 0.45], [2820, 0.2], [3540, 0.15]].forEach(([f, g]) => {
          const osc = audioCtx.createOscillator(), og = audioCtx.createGain();
          osc.type = 'triangle'; osc.frequency.value = f; og.gain.value = g;
          osc.connect(og).connect(trem);
          osc.start(t); osc.stop(t + len + 0.15);
        });
        trem.connect(env).connect(output());
        lfo.start(t); lfo.stop(t + len + 0.15);
      }
    });
    return (times - 1) * 1.5 + 1.1;
  }
  const beep = () => phoneRing(1);

  const clipsLen = (clips) => clips.reduce((n, c) => n + VOICE[c][1] + 0.04, 0);
  function playClips(clips) {
    withAudio(() => {
      let t = audioCtx.currentTime + 0.03;
      for (const c of clips) {
        const src = audioCtx.createBufferSource(), g = audioCtx.createGain();
        src.buffer = voiceBuf; g.gain.value = 1;
        src.connect(g).connect(output());
        src.start(t, VOICE[c][0], VOICE[c][1]);
        t += VOICE[c][1] + 0.04;
      }
    });
  }
  // 站名 → 要唸的語音片段。「節點 90」唸成「垃圾車到節點九零了」,其他站名唸「垃圾車到站了」。
  function stopClips(name, recycle) {
    const m = /^節點\s*(\d+)$/.exec(name);
    return m ? [recycle ? 'prefixR' : 'prefix', ...[...m[1]].map((d) => 'd' + d), 'suffix'] : [recycle ? 'genericR' : 'generic'];
  }

  let voiceReady = false;
  function speak(text, volume = 1) { // 預錄語音載不到時的備用:瀏覽器內建朗讀
    try {
      if (!('speechSynthesis' in window)) return;
      const u = new SpeechSynthesisUtterance(text);
      u.lang = 'zh-TW'; u.rate = 0.95; u.volume = volume;
      const v = speechSynthesis.getVoices().find((x) => /^zh[-_](TW|Hant)/i.test(x.lang));
      if (v) u.voice = v;
      speechSynthesis.speak(u);
    } catch { /* 不支援朗讀就只響鈴 */ }
  }
  function unlockVoice() {
    loadVoice();
    if (voiceReady) return;
    voiceReady = true;
    speak(' ', 0);
  }

  const alarmSay = []; // 目前跳出來、還沒按「知道了」的提醒:{ clips, text }
  function showAlarm(title, body, clips, text) {
    const box = $('#alarm');
    $('#alarm-list').insertAdjacentHTML('beforeend', `<li><b>${esc(title)}</b><span>${esc(body)}</span></li>`);
    box.hidden = false;
    alarmSay.push({ clips, text: text || title });
    clearTimeout(alarmTimer);
    loadVoice();
    audioDiag();
    // 電話鈴兩聲 → 唸出哪一站 → 停一下,一直重複到按下「知道了」
    const ring = () => {
      const ringLen = phoneRing(2);
      if (navigator.vibrate) navigator.vibrate([400, 200, 400, 500, 400, 200, 400]);
      alarmTimer = setTimeout(async () => {
        let len;
        if (!voiceBuf) { // 還沒載好就再載一次,最多等 3 秒
          await Promise.race([loadVoice(), new Promise((r) => setTimeout(r, 3000))]);
          if (!alarmSay.length) return; // 等的時候已經按了「知道了」
        }
        audioDiag();
        if (voiceBuf) {
          const clips = alarmSay.flatMap((x) => x.clips);
          playClips(clips); len = clipsLen(clips);
        } else {
          const t = alarmSay.map((x) => x.text).join('。');
          speak(t); len = 1 + t.length * 0.26;
        }
        alarmTimer = setTimeout(ring, (len + 0.7) * 1000);
      }, (ringLen + 0.15) * 1000);
    };
    ring();
  }
  $('#alarm-ok').addEventListener('click', () => {
    clearTimeout(alarmTimer);
    alarmSay.length = 0;
    try { if ('speechSynthesis' in window) speechSynthesis.cancel(); } catch { /* 忽略 */ }
    $('#alarm').hidden = true;
    $('#alarm-list').innerHTML = '';
  });

  async function systemNotify(title, body, tag) {
    try {
      if (!('Notification' in window) || Notification.permission !== 'granted') return;
      const reg = 'serviceWorker' in navigator ? await navigator.serviceWorker.getRegistration() : null;
      const opts = { body, tag, renotify: true, icon: 'icons/icon-192.png', badge: 'icons/icon-192.png' };
      if (reg && reg.showNotification) await reg.showNotification(title, opts); else new Notification(title, opts);
    } catch { /* 有些瀏覽器不支援,頁面上的提醒照樣會出現 */ }
  }

  function fireAlert(key, hit, car) {
    state.alertFired.keys.push(key);
    LS.set('gt.alertFired', state.alertFired);
    const recycle = car.kind === 'recycle';
    const title = `${recycle ? '回收車' : '垃圾車'}到 ${hit.st[1]} 了`;
    const body = `${hit.o.name}・表定 ${hit.st[0]}・${car.style} ${car.plate}・現在 ${twNow().hhmm}`;
    const t = withEta(key, body, stopClips(hit.st[1], recycle), title.replace(/\s+/g, ''));
    showAlarm(title, t.body, t.clips, t.say);
    systemNotify(title, body, key);
    renderAlerts();
  }

  async function syncWakeLock() {
    try {
      if (state.alerts.on && !document.hidden && 'wakeLock' in navigator) {
        if (!wakeLock) {
          wakeLock = await navigator.wakeLock.request('screen');
          wakeLock.addEventListener('release', () => { wakeLock = null; renderAlerts(); });
        }
      } else if (wakeLock) {
        const w = wakeLock; wakeLock = null; await w.release();
      }
    } catch { wakeLock = null; }
    renderAlerts();
  }

  function renderAlerts() {
    const on = state.alerts.on;
    $('#chk-alert').checked = on;
    const perm = 'Notification' in window ? Notification.permission : 'unsupported';
    $('#alert-status').textContent = !on ? '目前關閉。'
      : '已開啟。' + (wakeLock ? '螢幕會保持常亮。'
        : 'wakeLock' in navigator ? '請點一下畫面任何地方,螢幕才會保持常亮(每次重新開啟 App 後要點一次)。'
          : '這個瀏覽器無法保持螢幕常亮,請自己別讓螢幕關掉。')
        + (perm === 'granted' ? '' : perm === 'denied' ? '系統通知被封鎖,只會在頁面上響鈴。' : perm === 'unsupported' ? '這個瀏覽器不支援系統通知,只會在頁面上響鈴。' : '');
    const { day } = twNow();
    // 依路線、再依站點在路線上的順序排,新加的站才不會排到最後
    const orderOf = (key) => {
      const [oid, name] = key.split('|');
      const oi = OFFICIAL.findIndex((x) => x.id === oid);
      const si = oi < 0 ? -1 : (OFFICIAL[oi].stops || []).findIndex((st) => st[1] === name);
      return oi < 0 || si < 0 ? 1e9 : oi * 1e5 + si;
    };
    const items = state.alerts.keys.slice().sort((a, b) => orderOf(a) - orderOf(b)).map((key) => {
      const hit = alertStop(key);
      if (!hit) return `<li><span>${esc(key)}(資料裡找不到這個站)</span><button type="button" class="btn ghost" data-alert-del="${esc(key)}">移除</button></li>`;
      const today = officialDays(hit.o).includes(day);
      const stateText = !hasCoord(hit.st) ? '這個站沒有座標,無法判斷' : firedToday(key) ? '今天已提醒' : today ? '今天等待中' : '今天沒收運';
      return `<li><span><b>${esc(hit.st[1])}</b>・${esc(hit.o.name)}・表定 ${esc(hit.st[0])}<small>${stateText}</small></span>
        <button type="button" class="btn ghost" data-alert-del="${esc(key)}">移除</button></li>`;
    }).join('');
    $('#alert-list').innerHTML = items || '<li><span>還沒有指定站點。到「路線」分頁展開路線,按站點右邊的鈴鐺。</span></li>';
    const fired = state.alertFired.date === twDate() && state.alertFired.keys.length;
    $('#btn-alert-reset').hidden = !fired;
  }

  $('#chk-alert').addEventListener('change', async (e) => {
    state.alerts.on = e.target.checked;
    saveAlerts();
    if (state.alerts.on) {
      beep(); unlockVoice(); // 趁使用者點擊時啟用音訊與朗讀
      if ('Notification' in window && Notification.permission === 'default') {
        try { await Notification.requestPermission(); } catch { /* 忽略 */ }
      }
      for (const l of allLines()) { // 把有提醒的路線軌跡先載好、畫出來
        if (l.official && state.alerts.keys.some((k) => k.startsWith(l.official.id + '|'))) state.filters.shown[l.key] = true;
      }
      saveFilters();
      renderRoutes();
      renderStops();
    }
    await syncWakeLock();
    schedule();
  });
  // 把「大約幾分鐘後到家」加到提醒的文字與語音上(真的提醒和測試提醒共用)
  function withEta(key, body, clips, say) {
    const min = (CFG.alertEtaMinutes || {})[key];
    if (!min) return { body, clips, say };
    return {
      body: `大約 ${min} 分鐘後到家・${body}`,
      say: `${say},大約${min}分鐘後到家`,
      clips: [...clips, 'about', ...(min === 10 ? ['ten'] : [...String(min)].map((d) => 'd' + d)), 'minHome'],
    };
  }
  $('#btn-alert-test').addEventListener('click', () => {
    wakeAudio(); unlockVoice();
    // 測試提醒的內容跟真的一樣,包含預估到家時間(用節點 90 當例子)
    const t = withEta('wr-south|節點 90', '這是測試提醒。實際提醒長這樣,會一直響鈴並朗讀,直到你按「知道了」。',
      ['test', ...stopClips('節點 90')], '測試,垃圾車到節點90了');
    showAlarm('測試:垃圾車到 節點 90 了', t.body, t.clips, t.say);
    systemNotify('測試:垃圾車到 節點 90 了', '這是測試提醒。', 'test');
  });
  $('#btn-alert-reset').addEventListener('click', () => {
    state.alertFired = { date: twDate(), keys: [] };
    LS.set('gt.alertFired', state.alertFired);
    renderAlerts();
    toast('已重設,今天會再提醒一次。');
  });
  $('#alert-list').addEventListener('click', (e) => {
    const b = e.target.closest('[data-alert-del]');
    if (!b) return;
    state.alerts.keys = state.alerts.keys.filter((k) => k !== b.dataset.alertDel);
    saveAlerts();
    renderAlerts();
    renderRoutes();
  });
  // 重新整理頁面後音訊需要再一次使用者互動才能發聲
  document.addEventListener('pointerdown', () => {
    if (state.alerts.on) {
      wakeAudio();
      unlockVoice();
    }
    // iPhone 重新開啟 App 後,要有一次點擊才允許保持螢幕常亮
    if (state.alerts.on && !wakeLock) syncWakeLock();
  }, { passive: true });
  document.addEventListener('visibilitychange', syncWakeLock);
  syncWakeLock();
  if (state.alerts.on) loadVoice(); // 語音檔先載好,到站時才不用等

  /* ====================== 啟動 ====================== */

  setSheet('peek');
  render();
  refresh();
  loadRoutes();
  setInterval(() => { if (!document.hidden && !state.loading) { renderRoutes(); } }, 5 * 60e3);

  if ('serviceWorker' in navigator) {
    window.addEventListener('load', () => {
      navigator.serviceWorker.register('sw.js').catch((err) => console.warn('[垃圾車地圖] service worker 註冊失敗', err));
    });
  }
})();
