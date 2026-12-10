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

  refreshSeconds: 30,    // 即時位置更新間隔
  requestTimeoutSeconds: 15,
  staleMinutes: 5,       // 最後回報超過這個時間 → 標示「訊號延遲」
  deadMinutes: 60,       // 最後回報超過這個時間 → 圖示變灰
  routeCacheHours: 6,    // 路線班表多久重新抓一次(離線時會一直沿用舊的)

  // 已知的 UseState 值。沒列在這裡的值會被當成「行駛中」顯示,並在 console 記錄。
  useStates: {
    3: { label: '熄火', moving: false },
  },
};
