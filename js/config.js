/*
 * 設定檔 —— 要新增其他鄉鎮,在 towns 陣列加一筆即可。
 *
 * custId / teamId 的找法:用瀏覽器打開樂圾通網頁版,選好清潔隊後,
 * 在開發者工具的 Network 分頁找 Eup_Servlet_Nuser_SOAP 的請求,
 * Param 裡的 Cust_ID、Team_ID 就是要填的數字。
 */
window.APP_CONFIG = {
  // 樂圾通(弋揚科技)網頁版背後的介面,未公開,可能隨時失效
  apiUrl: 'https://customer-tw.eupfin.com/Eup_Servlet_Nuser_SOAP/Eup_Servlet_Nuser_SOAP',

  // 鄉鎮清單
  towns: [
    { id: 'ruisui',  name: '瑞穗鄉', custId: 5034294, teamId: 5032874 },
    { id: 'wanrong', name: '萬榮鄉', custId: 5034293, teamId: 5032873 },
  ],

  // 地圖預設視野 [[南, 西], [北, 東]]:瑞穗市區 ~ 萬榮紅葉、馬遠
  defaultBounds: [[23.45, 121.30], [23.66, 121.44]],

  // 可切換的底圖(都不需要金鑰)。url 是 Leaflet 的圖磚網址樣板;
  // overlayUrl(選填)是疊在底圖上的透明圖層;className(選填)可套 CSS 濾鏡。
  // 國土測繪中心圖層代碼:EMAP 電子地圖(含等高線)、EMAP6 無等高線含門牌、EMAP16 無等高線無門牌、EMAP2 透明道路路名、PHOTO2 正射影像。
  baseMaps: [
    {
      id: 'emap', name: '電子地圖', note: '國土測繪中心,含門牌、無等高線',
      url: 'https://wmts.nlsc.gov.tw/wmts/EMAP6/default/GoogleMapsCompatible/{z}/{y}/{x}', // EMAP6 = 臺灣通用電子地圖(無等高線),有門牌
      attribution: '&copy; <a href="https://maps.nlsc.gov.tw/">內政部國土測繪中心</a>',
    },
    {
      id: 'photo', name: '航照圖', note: '國土測繪中心正射影像+道路路名',
      url: 'https://wmts.nlsc.gov.tw/wmts/PHOTO2/default/GoogleMapsCompatible/{z}/{y}/{x}',
      overlayUrl: 'https://wmts.nlsc.gov.tw/wmts/EMAP2/default/GoogleMapsCompatible/{z}/{y}/{x}', // 透明的道路與路名層,疊在影像上
      attribution: '&copy; <a href="https://maps.nlsc.gov.tw/">內政部國土測繪中心</a>',
    },
    {
      id: 'osm', name: 'OpenStreetMap', note: '開放街圖',
      url: 'https://tile.openstreetmap.org/{z}/{x}/{y}.png',
      attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> 貢獻者',
    },
    {
      // 沒有免金鑰的深色圖磚可用,所以拿電子地圖用 CSS 反相(樣式在 style.css 的 .tiles-dark)
      id: 'dark', name: '深色', note: '深色電子地圖+道路',
      url: 'https://wmts.nlsc.gov.tw/wmts/EMAP6/default/GoogleMapsCompatible/{z}/{y}/{x}', // EMAP6 = 不含等高線的電子地圖
      attribution: '&copy; <a href="https://maps.nlsc.gov.tw/">內政部國土測繪中心</a>',
      className: 'tiles-dark',
      overlayUrl: 'https://wmts.nlsc.gov.tw/wmts/ROAD/default/GoogleMapsCompatible/{z}/{y}/{x}', // 淺色道路線,疊上去才看得清楚
      overlayOpacity: 0.3,
    },
  ],
  defaultBaseMap: 'emap',

  // 地址查詢時,沒寫縣市的地址會自動加上這個前綴
  geocodePrefix: '花蓮縣',

  // 到站提醒:預設要提醒的站(路線代碼|站名,路線代碼見 js/official.js)。使用者可以在介面上增減。
  defaultAlerts: ['wr-south|節點 84', 'wr-south|節點 90', 'wr-south|節點 91', 'wr-south|節點 95'],
  // 後來才加進預設的站:已經在用的裝置也要補上(每個代號只補一次,之後使用者移除就不會再加回來)
  addedAlerts: { '2026-12-16': ['wr-south|節點 84'] },
  // 提醒時顯示、唸出「大約幾分鐘後到家」(整數分鐘)。數字是 2026-12-11~15 實測:
  // 最先經過的車從進入這一站的範圍,到進入家門口那一站範圍的時間。
  alertEtaMinutes: { 'wr-south|節點 84': 10, 'wr-south|節點 90': 4, 'wr-south|節點 91': 3, 'wr-south|節點 95': 2 },
  alertRadiusMeters: 80,    // 車子的行進路徑離站點多近算「經過」
  alertBeforeMinutes: 45,   // 只在表定時間前這麼久 ~ 後這麼久之間判斷
  alertAfterMinutes: 90,

  // 樂圾通的資料實測:引擎發動的車每 15 秒回報一次,熄火的車每 10 分鐘一次。比這更密只會拿到重複的資料。
  idleRefreshSeconds: 600, // 不在任何路線的表定時段內時(即使有車發動),放慢到這個間隔
  pollBeforeMinutes: 45, // 表定第一站前幾分鐘開始用正常頻率
  pollAfterMinutes: 60,  // 表定最後一站後幾分鐘才放慢
  refreshSeconds: 15,   // 即時位置更新間隔
  requestTimeoutSeconds: 15,
  staleMinutes: 5,       // 最後回報超過這個時間 → 標示「訊號延遲」
  deadMinutes: 60,       // 最後回報超過這個時間 → 圖示變灰
  routeCacheHours: 6,    // 路線班表多久重新抓一次(離線時會一直沿用舊的)

  // 車輛狀態的判斷(2026-12-10 收運時段實測):
  // - UseState 不論行駛或停車都回傳 3,不能用。
  // - Log_Warm 是十六進位的狀態碼:行駛中/發動的車是 0040081,停在車庫的是 0040001。
  //   所以用 0x80 這個位元當「引擎發動」。這是從資料推測的,不是官方文件。
  engineOnMask: 0x80,
  movingMeters: 15,      // 兩次更新之間移動超過這個距離就算「行駛中」

  // Log_Warm 無法判讀時的後備:已知的 UseState 值。
  useStates: {
    3: { label: '熄火', moving: false },
  },
};
