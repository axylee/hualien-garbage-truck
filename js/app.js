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
    tab: 'cars',
    openRoutes: new Set(),
    seenUnknownStates: new Set(),
    filters: Object.assign(
      { towns: {}, styles: {}, movingOnly: false, showStops: false },
      LS.get('gt.filters', {}),
    ),
  };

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
      raw,
    };
  }

  function stateInfo(car) {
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
    if (!route.points.length) return null;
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

  const stopLayer = L.layerGroup().addTo(map);
  const carLayer = L.layerGroup().addTo(map);
  const carMarkers = new Map();  // car.key -> marker
  const stopMarkers = new Map(); // point id -> marker
  let meMarker = null, meCircle = null;

  function syncZoomClass() {
    const z = map.getZoom();
    const el = map.getContainer();
    el.classList.toggle('z-lt-13', z < 13);
    el.classList.toggle('z-lt-15', z < 15);
  }
  map.on('zoomend', syncZoomClass);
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
    const dist = state.me && car.hasPos ? `<dt>距離我</dt><dd>直線 ${fmtDist(haversine(state.me, car))}</dd>` : '';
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

  function todaysRoutes() {
    const { day } = twNow();
    const out = [];
    let colorIdx = 0;
    for (const town of CFG.towns) {
      const entry = state.routes.get(town.id);
      if (!entry) continue;
      const byStart = entry.list.slice().sort((a, b) => a.start.localeCompare(b.start));
      for (const route of byStart) {
        if (runsToday(route, day) !== true) continue;
        out.push({ route, town, color: ROUTE_COLORS[colorIdx++ % ROUTE_COLORS.length] });
      }
    }
    return out;
  }

  function renderStops() {
    stopLayer.clearLayers();
    stopMarkers.clear();
    if (!state.filters.showStops) return;
    const { day, hhmm } = twNow();
    for (const { route, town, color } of todaysRoutes()) {
      if (!townOn(town.id)) continue;
      const track = state.tracks.get(route.id);
      if (Array.isArray(track) && track.length > 1) {
        L.polyline(track, { color, weight: 4, opacity: 0.55, interactive: false }).addTo(stopLayer);
      } else if (track === undefined) {
        loadTrack(route);
      }
      for (const p of route.points) {
        if (!Number.isFinite(p.lat) || !Number.isFinite(p.lng)) continue;
        const time = stopTime(p, day);
        if (!time) continue;
        const past = time < hhmm;
        const marker = L.circleMarker([p.lat, p.lng], {
          radius: 6, color, weight: 3, fillColor: '#fff', fillOpacity: 1, opacity: past ? 0.45 : 1,
        });
        marker.bindTooltip(time, { permanent: true, direction: 'right', offset: [7, 0], className: 'stop-tip', opacity: past ? 0.6 : 1 });
        marker.bindPopup(`<div class="pop"><h2>${esc(time)}</h2><div>${esc(shortStop(p.name, town))}</div>
          <dl><dt>路線</dt><dd>${esc(route.name)}</dd><dt>鄉鎮</dt><dd>${esc(town.name)}</dd><dt>車輛</dt><dd>${esc(route.plate || '未指定')}</dd></dl></div>`);
        marker.addTo(stopLayer);
        stopMarkers.set(p.id, marker);
      }
    }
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
    }
  }

  /* ====================== 清單與面板 ====================== */

  const el = {
    status: $('#status'), error: $('#error'), summary: $('#summary'),
    filters: $('#filters'), carList: $('#car-list'), routeList: $('#route-list'),
    refresh: $('#btn-refresh'), chkStops: $('#chk-stops'), panel: $('#panel'),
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

  function sortCars(cars) {
    const rank = (c) => (isMoving(c) ? 0 : freshness(c) === 'dead' ? 2 : 1);
    return cars.slice().sort((a, b) => {
      if (state.me) {
        const da = a.hasPos ? haversine(state.me, a) : Infinity;
        const db = b.hasPos ? haversine(state.me, b) : Infinity;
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
      const dist = state.me && car.hasPos ? `<span class="car-dist">${fmtDist(haversine(state.me, car))}</span>` : '<span></span>';
      return `<li><button type="button" class="car ${freshness(car) === 'dead' ? 'is-dead' : ''}" data-key="${esc(car.key)}">
        <span class="car-icon">${truckHtml(car, false)}</span>
        <span class="car-title">${esc(car.plate)} <small>${esc(car.style)}・${esc(car.town.name)}</small></span>
        ${dist}
        <span class="car-sub">${badgesHtml(car)}<span>${ago(car.time)}回報</span>${car.hasPos ? '' : '<span>無定位</span>'}</span>
        <span class="car-sub">${carRouteLines(car).map(esc).join(';')}</span>
      </button></li>`;
    }).join('');
  }

  function renderRoutes() {
    const { day, hhmm } = twNow();
    const today = todaysRoutes();
    let html = '';
    for (const town of CFG.towns) {
      const entry = state.routes.get(town.id);
      const err = state.routeErrors.get(town.id);
      html += `<h3 class="town-h">${esc(town.name)}・今日(${WEEKDAYS[day]})</h3>`;
      if (!entry) {
        html += `<p class="note">${err ? '班表載入失敗:' + esc(err) : '班表載入中…'}</p>`;
        continue;
      }
      const mine = today.filter((t) => t.town === town);
      const unknown = entry.list.filter((r) => runsToday(r, day) === null);
      if (!mine.length && !unknown.length) html += '<p class="note">今天沒有排定的收運路線。</p>';
      for (const { route, color } of mine) {
        const eta = etaText(route);
        const stops = route.points.map((p) => {
          const time = stopTime(p, day);
          if (!time) return '';
          return `<li><button type="button" class="stop ${time < hhmm ? 'past' : ''}" data-point="${esc(p.id)}"><time>${esc(time)}</time><span>${esc(shortStop(p.name, town))}</span></button></li>`;
        }).join('');
        html += `<details class="route" data-route="${esc(route.id)}" ${state.openRoutes.has(String(route.id)) ? 'open' : ''}>
          <summary style="--rc:${color}">
            <span class="route-dot"></span><span class="route-name">${esc(route.name)}</span><span class="route-time">${esc(timeRange(route))}</span>
            <span class="route-sub">${esc(route.plate || '未指定車輛')}・${route.points.length} 站${eta ? '・' + esc(eta) : ''}・點一下展開站點</span>
          </summary>
          <ul class="stops">${stops}</ul></details>`;
      }
      if (unknown.length) {
        html += '<p class="note">以下路線在系統裡沒有站點資料,無法判斷今天是否收運,請直接看地圖上的車輛位置:</p>';
        for (const r of unknown) {
          html += `<div class="route-plain"><div class="route-name">${esc(r.name)}</div>
            <div class="route-sub">${esc(timeRange(r))}${r.plate ? '・' + esc(r.plate) : ''}</div></div>`;
        }
      }
      html += `<p class="note">班表取得時間:${new Date(entry.at).toLocaleString('zh-TW', { timeZone: 'Asia/Taipei', hour12: false, month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })}${err ? '(更新失敗,顯示的是已儲存的班表)' : ''}</p>`;
    }
    el.routeList.innerHTML = html;
  }

  function renderStatus() {
    const failed = CFG.towns.filter((t) => state.carErrors.has(t.id));
    if (state.loading && !state.lastOk) el.status.textContent = '正在取得車輛位置…';
    else if (state.loading) el.status.textContent = `更新中…(上次 ${clock(state.lastOk)})`;
    else if (state.lastOk) el.status.textContent = `上次更新 ${clock(state.lastOk)}・每 ${CFG.refreshSeconds} 秒更新`;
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
    renderStatus();
    const moving = total.filter(isMoving).length;
    el.summary.textContent = total.length
      ? `共 ${total.length} 台・行駛中 ${moving} 台` + (cars.length !== total.length ? `・顯示 ${cars.length} 台` : '')
        + (state.me ? '・依距離排序' : '')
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
      state.cars.set(town.id, { list: cars.value.map((raw) => normCar(raw, town)), at: Date.now() });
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
    } finally {
      state.loading = false;
      render();
      schedule();
    }
  }

  function schedule() {
    clearTimeout(pollTimer);
    if (document.hidden) return; // 分頁在背景時暫停輪詢
    pollTimer = setTimeout(refresh, CFG.refreshSeconds * 1000);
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

  el.chkStops.checked = !!state.filters.showStops;
  el.chkStops.addEventListener('change', () => {
    state.filters.showStops = el.chkStops.checked;
    saveFilters();
    renderStops();
    if (state.filters.showStops && !todaysRoutes().length) toast('今天沒有含站點資料的收運路線。');
  });

  el.routeList.addEventListener('toggle', (e) => {
    const d = e.target.closest && e.target.closest('details.route');
    if (!d) return;
    if (d.open) state.openRoutes.add(d.dataset.route); else state.openRoutes.delete(d.dataset.route);
  }, true);
  el.routeList.addEventListener('click', (e) => {
    const b = e.target.closest('.stop');
    if (!b) return;
    if (!state.filters.showStops) {
      state.filters.showStops = true;
      el.chkStops.checked = true;
      saveFilters();
      renderStops();
    }
    const marker = stopMarkers.get(Number(b.dataset.point)) || stopMarkers.get(b.dataset.point);
    if (!marker) return;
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
