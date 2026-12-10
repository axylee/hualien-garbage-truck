# 瑞穗・萬榮垃圾車即時地圖

一張地圖同時顯示花蓮縣**瑞穗鄉**與**萬榮鄉**所有垃圾車、資源回收車的即時位置。
可安裝到手機主畫面的 PWA,純靜態檔案,沒有後端、沒有建置步驟。

## ⚠️ 資料來源與使用限制

- 資料來自「**樂圾通**」(弋揚科技 EUP)網頁版背後的**未公開介面**,不是官方開放資料。
- **僅供個人使用**。請勿大量抓取、轉散布或用於商業用途。
- 這個介面沒有任何保證,**可能隨時變更或失效**;失效時本站會顯示錯誤訊息。
- 車輛位置以清潔隊車機回報為準,可能延遲或中斷,實際收運請以清潔隊公告為主。
- 底圖可切換:內政部國土測繪中心(臺灣通用電子地圖、正射影像)、[OpenStreetMap](https://www.openstreetmap.org/copyright)、深色(電子地圖反相),皆免金鑰。要增減底圖請改 `js/config.js` 的 `baseMaps`。

## 功能

- 兩鄉所有車輛同時顯示;垃圾車(圓形「垃」)與資源回收車(方形「回」)圖示不同,並有文字標示
- 圖示上的箭頭依車頭方向旋轉;行駛中為實心加外圈動畫,熄火為空心
- 最後回報超過 5 分鐘標示「訊號延遲」,超過 1 小時變灰
- 「我的位置」:顯示到每台車的直線距離,清單依距離排序
- 「今日路線」:可在地圖上顯示今天有收運的路線站點、表定時間與路線軌跡
  (萬榮鄉的站點取自公所路線圖,見下方說明)。
  在「我家」勾選的路線即使今天沒收運也會以虛線顯示
- 篩選:鄉別、車種、只看行駛中
- 「我家」:輸入地址(或在地圖上點選)標出住家,清單改依離家距離排序;
  可勾選會到家的路線並自己填每天收什麼,做成一週收運表。這些資料只存在裝置上
- 有車行駛或在表定時段內每 30 秒更新,其餘時間放慢為每 2 分鐘;分頁在背景時暫停;可手動重新整理
- 更新失敗時保留上一次的位置並顯示錯誤訊息
- 離線時 App 外殼與路線班表仍可使用;即時位置一律走網路

## 官方收運項目與萬榮站點

[`js/official.js`](js/official.js) 是手動整理的靜態資料(2026-12-10 擷取,不會自動更新):

- **萬榮鄉各站的時間與位置**:來自萬榮鄉公所網站「垃圾清運(南區)/(北區)」的路線圖(每張是地圖截圖加節點時間表)。
  節點編號與時間由圖片判讀;座標是把截圖上的道路對齊國土測繪中心道路圖層後換算的。
  南區已用樂圾通的實際行車軌跡驗證(多數誤差 20 公尺內);北區沒有軌跡可比,邊緣站點可能偏差數十公尺。
  公所網站上的圖不完整(南區缺一部分節點,「北區特收路線1」圖檔失效)。
- **各路線星期幾收一般垃圾、廚餘、資源回收**:來自環境部「[全國垃圾車清運路線查詢網](https://hwms.moenv.gov.tw/dispPageBox/route/routeCP.aspx?ddsPageID=ROUTE)」。
- **萬榮鄉收什麼**(垃圾 一二四五六、回收 一四六、玻璃 二五):使用者提供的清運表。
- 萬榮鄉只列公所的四條路線(南區、北區、北區特收 1、北區特收 2);樂圾通的萬榮路線只用來取南區的行車軌跡。
- 與樂圾通路線的對應(`eupRouteIds`)是人工比對的。

## 新增其他鄉鎮

編輯 [`js/config.js`](js/config.js),在 `towns` 加一筆:

```js
{ id: 'guangfu', name: '光復鄉', custId: 1234567, teamId: 7654321 },
```

`custId` / `teamId` 的找法:用電腦瀏覽器打開樂圾通網頁版並選好清潔隊,
在開發者工具的 Network 分頁找 `Eup_Servlet_Nuser_SOAP` 的請求,
`Param` 裡的 `Cust_ID`、`Team_ID` 就是要填的數字。
必要時一併調整 `defaultBounds`(地圖預設視野)。

改完後把 [`sw.js`](sw.js) 最上面的 `VERSION` 加一號,已安裝的裝置才會清掉舊快取。

## 檔案結構

```
index.html            頁面
css/style.css         樣式(手機:底部面板;電腦:左側清單)
js/config.js          設定:鄉鎮、更新間隔、延遲門檻、已知的 UseState
js/app.js             主程式
sw.js                 service worker(離線外殼)
manifest.webmanifest  PWA 資訊
icons/                圖示(由 tools/make_icons.py 產生)
```

## 本機執行

```
python -m http.server 8765
```

然後打開 <http://localhost:8765/>。

## API 筆記

`POST https://customer-tw.eupfin.com/Eup_Servlet_Nuser_SOAP/Eup_Servlet_Nuser_SOAP`
`Content-Type: application/x-www-form-urlencoded`,Body 為 `Param=<URL 編碼的 JSON>`。
伺服器回應帶 `Access-Control-Allow-Origin: *`,所以瀏覽器可以直接呼叫。

| MethodName | 參數 | 用途 |
| --- | --- | --- |
| `GetCarStatusGarbage` | `Cust_ID`, `Team_ID` | 車輛即時位置 |
| `GetAllRouteBasicData` | `Cust_ID` | 路線、站點、表定時間 |
| `GetRemovalStatus` | `Cust_ID` | 各路線到下一站的預估時間(-1 = 未出勤) |
| `GetRoutePlanDetail` | `Route_ID` | 路線軌跡(座標要除以 1,000,000) |

`UseState` 目前只確認 `3` = 熄火;其他值會被當成「行駛中」顯示,並在瀏覽器 console 留下紀錄。
