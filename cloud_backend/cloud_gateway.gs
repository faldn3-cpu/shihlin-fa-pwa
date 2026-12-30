/**
 * 士林電機 FA 業務系統 - Google 雲端硬碟資料庫守門員 (cloud_gateway.gs)
 *
 * 【核心架構與資安職責】
 * 1. 介面與資料徹底切開：GitHub 僅負責呈現網頁畫面，所有真實商業資料集中存放於管理員的 Google 雲端硬碟。
 * 2. 官方通行證反查：每次請求強制透過 Google 官方伺服器核驗登入通行證 (Access Token)，杜絕網址偽造信箱越權存取。
 * 3. 15 人資料嚴格隔離：依白名單試算表對應業務姓名與角色；一般業務僅能讀寫本人名下獨立資料檔，主管與管理員始可總覽團隊。
 * 4. 排隊防撞車保護：所有寫入動作強制透過 LockService 排隊鎖定，並採用單號合併保留機制，防止多人同時存檔互相覆蓋。
 * 5. 零寫死機密規範：本檔案不含任何密碼、金鑰、私人信箱或私密試算表編號；設定值一律存放於 Apps Script「指令碼屬性」。
 *
 * 【管理員首次部署步驟】
 * 1. 於 Google 雲端硬碟建立新的 Google Apps Script 專案，貼上本檔案全部內容並儲存。
 * 2. 點擊左側齒輪「專案設定」->「指令碼屬性」，新增屬性：
 *    - ADMIN_EMAILS：管理員 Google 信箱（多位請用半形逗號分隔）
 *    - WHITELIST_SHEET_ID：（選填）既有業務白名單試算表 ID；若留空，系統會自動在雲端硬碟尋找或建立「報價系統業務白名單」
 *    - CLOUD_ROOT_FOLDER_NAME：（選填）預設為「士林FA業務系統_雲端資料庫」
 *    - INVENTORY_SHEET_ID：（選填）L廠庫存數量報表試算表 ID；若留空，系統會自動搜尋「L廠庫存數量報表」
 *    - REPORT_SHEET_ID：（選填）業務日報表_資料庫試算表 ID；若留空，系統會自動搜尋「業務日報表_資料庫」
 *    - CRM_SHEET_ID：（選填）客戶關係表單 (回覆) 試算表 ID；若留空，系統會自動搜尋「客戶關係表單 (回覆)」
 *    - OGSM_TEST_MODE：（選填）設為 true 時，日報與 CRM 寫入將導向「測試_」分頁，預設 false 寫入正式分頁
 * 3. 先在上方函式選單選擇「authorizeCloudPermissions」執行一次，完成 Google 雲端硬碟與外部驗證連線授權。
 * 4. 點擊右上角「部署」->「新增部署作業」-> 類型選「網頁應用程式」：
 *    - 執行身分：「我」
 *    - 誰可以存取：「所有人」（實際讀寫權限由本程式內部強制核驗 Google 登入通行證與白名單嚴格把關）
 * 5. 複製部署產生的網頁應用程式網址，貼入系統網頁「設定 -> 資料連線模式與雲端同步設定」即可啟用。
 */

var DEFAULT_CLOUD_ROOT_FOLDER = "士林FA業務系統_雲端資料庫";
var SUBFOLDER_SHARED_NAME = "00_系統共用主檔";
var SUBFOLDER_SALES_NAME = "01_業務個人隔離庫";
var SUBFOLDER_ATTACHMENTS_NAME = "報價附件圖檔";
var WHITELIST_DEFAULT_FILENAME = "報價系統業務白名單";
var REGIONAL_SHEET_NAMES = ["北區", "中區", "南區"];
var REGIONAL_SHEET_HEADERS = ["授權 Email", "業務姓名", "角色權限", "通路", "狀態", "異動日期", "職務"];
var VALID_CLOUD_DUTIES = ["業務", "主管", "助理", "其他"];
var INVENTORY_DEFAULT_FILENAME = "L廠庫存數量報表";
var SKU_MAP_DEFAULT_FILENAME = "料號對照表";
var REPORT_DEFAULT_FILENAME = "業務日報表_資料庫";
var CRM_DEFAULT_FILENAME = "客戶關係表單 (回覆)";
var CRM_DEFAULT_SHEET_NAME = "表單回應 1";
var OGSM_SHEET_HEADERS = [
  "項次", "日期", "星期", "客戶名稱", "客戶分類", "工作內容", "實際行程", "最後更新時間",
  "客戶所屬", "產業別", "通路商", "競爭通路", "行動方案", "是否為流失客戶取回",
  "推廣產品", "案件預計產出日期", "競爭品牌", "案件總金額", "依賴事項", "建議行動方案"
];

/**
 * 規格化人員職務分類，未填寫或不在白名單內時套用人員預設職務
 */
function normalizeCloudDuty(rawDuty, salesName) {
  var d = String(rawDuty || "").trim();
  for (var i = 0; i < VALID_CLOUD_DUTIES.length; i++) {
    if (d === VALID_CLOUD_DUTIES[i]) return d;
  }
  var n = String(salesName || "").trim();
  if (n === "曾維崧") return "主管";
  if (n === "黃綉雯") return "助理";
  if (n === "黃信友") return "其他";
  return "業務";
}
var EXPECTED_OAUTH_CLIENT_ID = "668571991428-ffjs6ud0apusi7akb0lmptae24qqtbto.apps.googleusercontent.com";
var DESKTOP_OAUTH_CLIENT_ID = "668571991428-to1c1mqe0j6lis2nti75j9liff41unh2.apps.googleusercontent.com";
var SESSION_TOKEN_PREFIX = "sfsess1.";
var SESSION_TOKEN_TTL_SECONDS = 28800; // 當日系統工作證最長效期（8 小時）
var SESSION_SECRET_PROP_KEY = "SESSION_HMAC_SECRET";
var PRODUCTS_VERSION_PROP_KEY = "PRODUCTS_MASTER_VERSION";
var PRICE_SNAPSHOTS_FILE_NAME = "products_price_snapshots.json";
var PRICE_SNAPSHOTS_VERSION_PROP_KEY = "PRODUCTS_PRICE_SNAPSHOTS_VERSION";

/**
 * 供管理員首次部署前手動執行一次，觸發 Google 官方權限授權視窗
 */
function authorizeCloudPermissions() {
  DriveApp.getRootFolder();
  SpreadsheetApp.getActiveSpreadsheet();
  UrlFetchApp.fetch("https://www.googleapis.com/oauth2/v3/userinfo", { muteHttpExceptions: true });
  Logger.log("[授權完成] 已取得雲端硬碟、試算表與官方身分驗證連線權限，請進行網頁應用程式部署。");
}

/**
 * 處理 GET 請求（相容原有 check_whitelist 檢查與狀態探測）
 */
function doGet(e) {
  try {
    e = e || { parameter: {} };
    var params = e.parameter || {};
    var action = String(params.action || "").trim();

    if (action === "check_whitelist") {
      var accessToken = String(params.oauth_token || params.access_token || "").trim();
      if (!accessToken) {
        return createJsonOutput({
          status: "rejected",
          allowed: false,
          code: 401,
          msg: "[存取遭拒] 缺少 Google 官方登入通行證，請先完成 Google 帳號登入。"
        });
      }
      var auth = verifyUserIdentity(accessToken);
      if (!auth.allowed) {
        return createJsonOutput({ status: "rejected", allowed: false, msg: auth.msg });
      }
      return createJsonOutput({
        status: "ok",
        allowed: true,
        name: auth.salesName,
        role: auth.role,
        is_admin: auth.role === "admin",
        is_manager: auth.role === "admin" || auth.role === "manager",
        msg: "身分與白名單驗證通過"
      });
    }

    return createJsonOutput({
      status: "ok",
      service: "Shihlin FA Cloud Gateway",
      mode: "active",
      msg: "雲端資料庫守門員運作正常，資料讀寫請透過加密 POST 通行證呼叫。"
    });
  } catch (err) {
    console.error("doGet error:", err);
    return createJsonOutput({
      status: "error",
      code: 500,
      msg: "雲端守門員查詢暫時發生異常，請稍後再試或聯絡系統管理員。"
    });
  }
}

/**
 * 處理 POST 請求（採用 text/plain JSON 封包避免跨網域預檢阻擋，強制核驗 Google Access Token）
 */
function doPost(e) {
  try {
    var rawBody = (e && e.postData && e.postData.contents) ? e.postData.contents : "{}";
    var req = JSON.parse(rawBody);
    var action = String(req.action || "").trim();
    var accessToken = String(req.access_token || "").trim();

    if (!accessToken) {
      return createJsonOutput({
        status: "error",
        code: 401,
        msg: "[存取遭拒] 缺少 Google 官方登入通行證，請重新登入系統。"
      });
    }

    var auth = verifyUserIdentity(accessToken);
    if (!auth.allowed) {
      return createJsonOutput({
        status: "error",
        code: auth.code === 401 ? 401 : 403,
        msg: auth.msg || "[存取受限] 您的 Google 帳號未獲授權或登入已逾時，請重新登入。"
      });
    }

    if (action === "ping_status") {
      // 僅在當下使用真實 Google 官方通行證驗證通過時，才允許核發 8 小時系統工作證（禁止拿舊工作證無限延長續發）
      var wantIssueSession = (req.issue_session === true || req.issue_session === "true") && auth.authSource === "google";
      var issuedSession = wantIssueSession ? issueSignedSessionToken_(auth) : null;

      if (req.fast_auth === true || req.fast_auth === "true") {
        var propsFast = PropertiesService.getScriptProperties();
        var fastRole = String(auth.role || "sales").trim().toLowerCase();
        var fastIsAdmin = fastRole === "admin";
        var fastIsManager = fastIsAdmin || fastRole === "manager";
        var fastRootName = String(propsFast.getProperty("CLOUD_ROOT_FOLDER_NAME") || DEFAULT_CLOUD_ROOT_FOLDER).trim() || DEFAULT_CLOUD_ROOT_FOLDER;
        return createJsonOutput({
          status: "ok",
          fast_auth: true,
          has_cloud_gateway: true,
          session_token: issuedSession ? issuedSession.token : "",
          session_expires_in: issuedSession ? issuedSession.expires_in : 0,
          user: {
            email: auth.email,
            sales_name: auth.salesName,
            role: fastIsAdmin ? "admin" : (fastIsManager ? "manager" : "sales"),
            is_admin: fastIsAdmin,
            is_manager: fastIsManager,
            region: auth.region || "北區"
          },
          cloud: {
            root_folder_name: fastRootName
          },
          msg: "身分與白名單快速驗證通過"
        });
      }

      var folders = ensureCloudFolderStructure({ checkProducts: true });
      var propsPing = PropertiesService.getScriptProperties();
      var existingPingSettings = readJsonFileInFolder(folders.sharedFolder, "system_settings.json", {});
      var liveRosterPing = readFullRosterFromRegionalSheets(propsPing);
      var pingSettings = buildSharedSettingsFromRoster(existingPingSettings, liveRosterPing);
      var pingScope = getUserAuthorizedScope(auth, pingSettings);
      return createJsonOutput({
        status: "ok",
        session_token: issuedSession ? issuedSession.token : "",
        session_expires_in: issuedSession ? issuedSession.expires_in : 0,
        user: {
          email: auth.email,
          sales_name: auth.salesName,
          role: pingScope.isAdmin ? "admin" : (pingScope.isManager ? "manager" : "sales"),
          is_admin: pingScope.isAdmin,
          is_manager: pingScope.isManager,
          region: pingScope.region
        },
        cloud: {
          root_folder_name: folders.rootName,
          has_shared_products: folders.hasProductsFile,
          whitelist_sheet_name: liveRosterPing.sheetName,
          whitelist_sheet_id_tail: liveRosterPing.sheetIdTail,
          server_time: Utilities.formatDate(new Date(), "Asia/Taipei", "yyyy-MM-dd HH:mm:ss")
        },
        msg: "雲端硬碟資料庫連線與身分驗證成功"
      });
    }

    if (action === "pull_user_workspace") {
      return handlePullWorkspace(auth, req);
    }

    if (action === "sync_sales_data") {
      return handleSyncSalesData(auth, req);
    }

    if (action === "admin_seed_shared_data") {
      return handleAdminSeedSharedData(auth, req);
    }

    if (action === "admin_upload_products_master") {
      return handleAdminUploadProductsMaster(auth, req);
    }

    if (action === "get_price_snapshots") {
      return handleGetPriceSnapshots(auth, req);
    }

    if (action === "admin_archive_price_snapshot") {
      return handleAdminArchivePriceSnapshot(auth, req);
    }

    if (action === "admin_delete_price_snapshot") {
      return handleAdminDeletePriceSnapshot(auth, req);
    }

    if (action === "admin_upload_forecast_base") {
      return handleAdminUploadForecastBase(auth, req);
    }

    if (action === "save_salespersons_roster") {
      return handleSaveSalespersonsRoster(auth, req);
    }

    if (action === "handover_sales_data") {
      return handleHandoverSalesData(auth, req);
    }

    if (action === "save_scoreboard_grids") {
      return handleSaveScoreboardGrids(auth, req);
    }

    if (action === "save_shihlin_weekly_stack") {
      return handleSaveShihlinWeeklyStack(auth, req);
    }

    if (action === "review_driver_request") {
      return handleReviewDriverRequest(auth, req);
    }

    if (action === "review_special_price_app") {
      return handleReviewSpecialPriceApp(auth, req);
    }

    if (action === "get_inventory") {
      return handleGetInventory(auth, req);
    }

    if (action === "get_sku_mapping") {
      return handleGetSkuMapping(auth, req);
    }

    if (action === "get_ogsm_daily_reports") {
      return handleGetOgsmDailyReports(auth, req);
    }

    if (action === "save_ogsm_daily_report") {
      return handleSaveOgsmDailyReport(auth, req);
    }

    if (action === "get_crm_cases") {
      return handleGetCrmCases(auth, req);
    }

    if (action === "sync_ogsm_to_crm") {
      return handleSyncOgsmToCrm(auth, req);
    }

    if (action === "update_ogsm_daily_report") {
      return handleUpdateOgsmDailyReport(auth, req);
    }

    if (action === "delete_ogsm_daily_report") {
      return handleDeleteOgsmDailyReport(auth, req);
    }

    if (action === "get_deleted_ogsm_daily_reports") {
      return handleGetDeletedOgsmDailyReports(auth, req);
    }

    if (action === "restore_ogsm_daily_report") {
      return handleRestoreOgsmDailyReport(auth, req);
    }

    if (action === "update_crm_case") {
      return handleUpdateCrmCase(auth, req);
    }

    if (action === "delete_crm_case") {
      return handleDeleteCrmCase(auth, req);
    }

    if (action === "restore_crm_case") {
      return handleRestoreCrmCase(auth, req);
    }

    if (action === "upload_quote_attachment") {
      return handleUploadQuoteAttachment(auth, req);
    }

    if (action === "get_quote_attachment") {
      return handleGetQuoteAttachment(auth, req);
    }

    return createJsonOutput({
      status: "error",
      code: 400,
      msg: "不支援的雲端操作指令：" + action
    });
  } catch (err) {
    console.error("doPost error:", err);
    return createJsonOutput({
      status: "error",
      code: 500,
      msg: "雲端守門員處理暫時發生異常，請稍後再試或聯絡系統管理員。"
    });
  }
}

/**
 * 將位元組陣列編碼為無結尾等號之 WebSafe Base64 字串
 */
function encodeBase64Url_(bytes) {
  return Utilities.base64EncodeWebSafe(bytes).replace(/=+$/g, "");
}

/**
 * 將 WebSafe Base64 字串解碼為 UTF-8 文字（格式錯誤時回傳空字串）
 */
function decodeBase64UrlToString_(b64url) {
  var s = String(b64url || "").trim();
  if (!s) return "";
  try {
    var padLen = (4 - (s.length % 4)) % 4;
    for (var i = 0; i < padLen; i++) {
      s += "=";
    }
    var decodedBytes = Utilities.base64DecodeWebSafe(s);
    return Utilities.newBlob(decodedBytes).getDataAsString("UTF-8");
  } catch (err) {
    return "";
  }
}

/**
 * 固定時間字串比對，防止簽章比對遭時間差推算
 */
function timingSafeEqualStr_(a, b) {
  var sa = String(a || "");
  var sb = String(b || "");
  if (sa.length !== sb.length || sa.length === 0) return false;
  var diff = 0;
  for (var i = 0; i < sa.length; i++) {
    diff |= (sa.charCodeAt(i) ^ sb.charCodeAt(i));
  }
  return diff === 0;
}

/**
 * 讀取或自動建立專屬於此守門員之防偽簽章密鑰（僅保存於 Apps Script 指令碼屬性，絕不寫死或輸出）
 */
function getOrCreateSessionHmacSecret_() {
  var props = PropertiesService.getScriptProperties();
  var existing = String(props.getProperty(SESSION_SECRET_PROP_KEY) || "").trim();
  if (existing.length >= 32) {
    return existing;
  }
  var lock = LockService.getScriptLock();
  var locked = false;
  try {
    locked = lock.tryLock(5000);
  } catch (lockErr) {
    locked = false;
  }
  try {
    existing = String(props.getProperty(SESSION_SECRET_PROP_KEY) || "").trim();
    if (existing.length >= 32) {
      return existing;
    }
    var entropySeed = [
      Utilities.getUuid(),
      Utilities.getUuid(),
      Utilities.getUuid(),
      Utilities.getUuid(),
      String(Date.now()),
      String(Math.random())
    ].join("|");
    var digestBytes = Utilities.computeDigest(
      Utilities.DigestAlgorithm.SHA_256,
      entropySeed,
      Utilities.Charset.UTF_8
    );
    var generatedSecret = encodeBase64Url_(digestBytes) + encodeBase64Url_(
      Utilities.computeDigest(
        Utilities.DigestAlgorithm.SHA_256,
        entropySeed + "|" + Utilities.getUuid(),
        Utilities.Charset.UTF_8
      )
    );
    props.setProperty(SESSION_SECRET_PROP_KEY, generatedSecret);
    return generatedSecret;
  } finally {
    if (locked) {
      try { lock.releaseLock(); } catch (e) {}
    }
  }
}

/**
 * 僅在剛通過 Google 官方帳號驗證時，簽發一張最長 8 小時有效之防偽系統工作證
 */
function issueSignedSessionToken_(auth) {
  if (!auth || !auth.allowed || auth.authSource !== "google" || !auth.email) {
    return null;
  }
  var nowSec = Math.floor(Date.now() / 1000);
  var expSec = nowSec + SESSION_TOKEN_TTL_SECONDS;
  var payload = {
    v: 1,
    email: String(auth.email).trim().toLowerCase(),
    iat: nowSec,
    exp: expSec,
    jti: Utilities.getUuid().replace(/-/g, "").slice(0, 12)
  };
  var payloadBytes = Utilities.newBlob(JSON.stringify(payload), "application/json").getBytes();
  var signingInput = SESSION_TOKEN_PREFIX + encodeBase64Url_(payloadBytes);
  var sigBytes = Utilities.computeHmacSha256Signature(
    signingInput,
    getOrCreateSessionHmacSecret_(),
    Utilities.Charset.UTF_8
  );
  return {
    token: signingInput + "." + encodeBase64Url_(sigBytes),
    expires_in: SESSION_TOKEN_TTL_SECONDS,
    expires_at_ms: expSec * 1000
  };
}

/**
 * 驗證 8 小時系統工作證簽章與效期，並即時反查白名單最新權限與停權狀態
 */
function verifySignedSessionToken_(sessionToken) {
  var raw = String(sessionToken || "").trim();
  if (raw.indexOf(SESSION_TOKEN_PREFIX) !== 0) {
    return {
      allowed: false,
      code: 401,
      msg: "[驗證失敗] 系統工作證格式無效，請重新使用 Google 帳號登入。"
    };
  }
  var parts = raw.split(".");
  if (parts.length !== 3 || parts[0] !== "sfsess1" || !parts[1] || !parts[2]) {
    return {
      allowed: false,
      code: 401,
      msg: "[驗證失敗] 系統工作證格式不完整，請重新使用 Google 帳號登入。"
    };
  }

  var signingInput = SESSION_TOKEN_PREFIX + parts[1];
  var expectedSigBytes = Utilities.computeHmacSha256Signature(
    signingInput,
    getOrCreateSessionHmacSecret_(),
    Utilities.Charset.UTF_8
  );
  var expectedSigB64 = encodeBase64Url_(expectedSigBytes);
  if (!timingSafeEqualStr_(parts[2], expectedSigB64)) {
    return {
      allowed: false,
      code: 401,
      msg: "[驗證失敗] 系統工作證簽章無效，請重新使用 Google 帳號登入。"
    };
  }

  var payloadJson = decodeBase64UrlToString_(parts[1]);
  if (!payloadJson) {
    return {
      allowed: false,
      code: 401,
      msg: "[驗證失敗] 系統工作證內容無法讀取，請重新使用 Google 帳號登入。"
    };
  }
  var payload = null;
  try {
    payload = JSON.parse(payloadJson);
  } catch (parseErr) {
    payload = null;
  }
  if (!payload || payload.v !== 1 || !payload.email) {
    return {
      allowed: false,
      code: 401,
      msg: "[驗證失敗] 系統工作證欄位無效，請重新使用 Google 帳號登入。"
    };
  }

  var iat = Number(payload.iat);
  var exp = Number(payload.exp);
  var nowSec = Math.floor(Date.now() / 1000);
  if (!isFinite(iat) || !isFinite(exp) || iat <= 0 || exp <= iat || (exp - iat) > SESSION_TOKEN_TTL_SECONDS || iat > (nowSec + 120)) {
    return {
      allowed: false,
      code: 401,
      msg: "[驗證失敗] 系統工作證效期異常，請重新使用 Google 帳號登入。"
    };
  }
  if (nowSec >= exp) {
    return {
      allowed: false,
      code: 401,
      msg: "[登入逾時] 當日系統工作證（8 小時）已到期，請重新使用 Google 帳號登入。"
    };
  }

  var cleanEmail = String(payload.email).trim().toLowerCase();
  var wlResult = lookupWhitelistByEmail(cleanEmail);
  if (wlResult && wlResult.allowed) {
    wlResult.authSource = "session";
    wlResult.sessionExpSec = exp;
  }
  return wlResult;
}

/**
 * 取得公司發行牌價表版本碼（僅檢查雲端檔案時間與大小，不打開大檔內容）
 */
function getProductsMasterVersion_(sharedFolder, forceRefresh) {
  var cache = CacheService.getScriptCache();
  if (!forceRefresh) {
    var cachedVer = cache.get("products_master_ver");
    if (cachedVer) {
      return cachedVer === "__NONE__" ? "" : cachedVer;
    }
  }
  var files = sharedFolder.getFilesByName("products_master.json");
  var ver = "";
  if (files.hasNext()) {
    var f = files.next();
    ver = "pm_" + String(f.getLastUpdated().getTime()) + "_" + String(f.getSize());
  }
  try {
    cache.put("products_master_ver", ver ? ver : "__NONE__", 300);
    if (ver) {
      PropertiesService.getScriptProperties().setProperty(PRODUCTS_VERSION_PROP_KEY, ver);
    }
  } catch (e) {}
  return ver;
}

/**
 * 取得歷年牌價年度快照檔版本碼（僅檢查時間與大小）
 */
function getPriceSnapshotsVersion_(sharedFolder, forceRefresh) {
  var cache = CacheService.getScriptCache();
  if (!forceRefresh) {
    var cachedVer = cache.get("price_snapshots_ver");
    if (cachedVer) {
      return cachedVer === "__NONE__" ? "" : cachedVer;
    }
  }
  var files = sharedFolder.getFilesByName(PRICE_SNAPSHOTS_FILE_NAME);
  var ver = "";
  if (files.hasNext()) {
    var f = files.next();
    ver = "ps_" + String(f.getLastUpdated().getTime()) + "_" + String(f.getSize());
  }
  try {
    cache.put("price_snapshots_ver", ver ? ver : "__NONE__", 300);
    if (ver) {
      PropertiesService.getScriptProperties().setProperty(PRICE_SNAPSHOTS_VERSION_PROP_KEY, ver);
    }
  } catch (e) {}
  return ver;
}

/**
 * 將產品陣列壓縮為精簡年度快照對照表：{ "MODEL_NO": [list_price, dealer_price] }
 */
function buildSlimPriceSnapshotItems_(productsArr) {
  var items = {};
  var count = 0;
  var arr = Array.isArray(productsArr) ? productsArr : [];
  for (var i = 0; i < arr.length; i++) {
    var p = arr[i];
    if (!p) continue;
    // 排除已標記為舊版未列新表的型號，避免混入新年度快照
    if (Number(p.is_discontinued) === 1 || String(p.stock_status || "").toUpperCase() === "DISCONTINUED") continue;
    var model = String(p.model_no || "").trim().toUpperCase();
    if (!model) continue;
    var lp = Number(p.list_price) || 0;
    var dp = Number(p.dealer_price) || 0;
    if (lp <= 0 && dp <= 0) continue;
    items[model] = [Math.round(lp), Math.round(dp)];
    count++;
  }
  return { items: items, count: count };
}

function normalizeSnapshotYear_(rawYear) {
  var y = String(rawYear || "").replace(/[^0-9]/g, "").slice(0, 4);
  var yn = parseInt(y, 10);
  if (!y || isNaN(yn) || yn < 2000 || yn > 2100) return "";
  return String(yn);
}

/**
 * 驗證登入通行證（支援 8 小時防偽系統工作證與 Google 官方 Access Token），並核對白名單角色
 */
function verifyUserIdentity(accessToken) {
  var rawToken = String(accessToken || "").trim();
  var cache = CacheService.getScriptCache();
  var whitelistRev = cache.get("whitelist_rev") || "0";
  var tokenHash = Utilities.base64EncodeWebSafe(
    Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, rawToken)
  ).slice(0, 32);

  if (rawToken.indexOf(SESSION_TOKEN_PREFIX) === 0) {
    var sessCacheKey = "sess_auth_v1_" + whitelistRev + "_" + tokenHash;
    var cachedSessStr = cache.get(sessCacheKey);
    if (cachedSessStr) {
      try {
        var cachedSess = JSON.parse(cachedSessStr);
        var nowCheckSec = Math.floor(Date.now() / 1000);
        if (cachedSess && cachedSess.allowed && cachedSess.sessionExpSec && nowCheckSec < Number(cachedSess.sessionExpSec)) {
          cachedSess.authSource = "session";
          return cachedSess;
        }
      } catch (e) {}
    }

    var sessResult = verifySignedSessionToken_(rawToken);
    if (sessResult && sessResult.allowed) {
      var remainingSec = Number(sessResult.sessionExpSec || 0) - Math.floor(Date.now() / 1000);
      if (remainingSec > 0) {
        cache.put(sessCacheKey, JSON.stringify(sessResult), Math.min(300, Math.max(1, remainingSec)));
      }
    }
    return sessResult;
  }

  var cacheKey = "auth_v3_" + whitelistRev + "_" + tokenHash;
  var cachedStr = cache.get(cacheKey);
  if (cachedStr) {
    try {
      var cachedGoogle = JSON.parse(cachedStr);
      if (cachedGoogle && cachedGoogle.allowed) {
        cachedGoogle.authSource = "google";
      }
      return cachedGoogle;
    } catch (e) {}
  }

  var resp = UrlFetchApp.fetch(
    "https://oauth2.googleapis.com/tokeninfo?access_token=" + encodeURIComponent(rawToken),
    {
      method: "get",
      muteHttpExceptions: true
    }
  );

  if (resp.getResponseCode() !== 200) {
    return {
      allowed: false,
      code: 401,
      msg: "[登入逾時] Google 通行證已過期或無效，請點擊右上角重新登入 Google 帳號。"
    };
  }

  var tokenInfo = JSON.parse(resp.getContentText("UTF-8") || "{}");
  var props = PropertiesService.getScriptProperties();
  var rawExpectedCids = String(props.getProperty("OAUTH_CLIENT_ID") || EXPECTED_OAUTH_CLIENT_ID || "").trim();
  var allowedClientIds = rawExpectedCids
    .split(",")
    .map(function(s) { return s.trim(); })
    .filter(function(s) { return s.length > 0; });
  var disableDesktopClient = String(props.getProperty("DISABLE_DESKTOP_OAUTH_CLIENT") || "").trim().toLowerCase() === "true";
  if (!disableDesktopClient && DESKTOP_OAUTH_CLIENT_ID && allowedClientIds.indexOf(DESKTOP_OAUTH_CLIENT_ID) === -1) {
    allowedClientIds.push(DESKTOP_OAUTH_CLIENT_ID);
  }
  if (allowedClientIds.length > 0) {
    var tokenAud = String(tokenInfo.aud || "").trim();
    var tokenAzp = String(tokenInfo.azp || "").trim();
    if (allowedClientIds.indexOf(tokenAud) === -1 && allowedClientIds.indexOf(tokenAzp) === -1) {
      return {
        allowed: false,
        code: 403,
        msg: "[驗證失敗] 登入通行證來源與本系統不相符，請透過正式系統頁面重新登入。"
      };
    }
  }

  var verifiedEmail = String(tokenInfo.email || "").trim().toLowerCase();
  var isEmailVerified = tokenInfo.email_verified !== false && String(tokenInfo.email_verified || "").toLowerCase() !== "false";
  if (!verifiedEmail || !isEmailVerified) {
    return {
      allowed: false,
      code: 403,
      msg: "[驗證失敗] 無法確認您的 Google 信箱有效性。"
    };
  }

  var wlResult = lookupWhitelistByEmail(verifiedEmail);
  if (wlResult.allowed) {
    wlResult.authSource = "google";
    // 快取驗證結果 5 分鐘（300 秒），大幅提升 15 人同時操作時的反應速度
    cache.put(cacheKey, JSON.stringify(wlResult), 300);
  }
  return wlResult;
}

/**
 * 查詢北區／中區／南區三張白名單試算表與指令碼屬性，回傳業務姓名、區域與角色 (admin / manager / sales)
 */
function lookupWhitelistByEmail(email) {
  if (!email) {
    return { allowed: false, msg: "未提供電子郵件帳號" };
  }
  var cleanEmail = String(email).trim().toLowerCase();
  var props = PropertiesService.getScriptProperties();
  var adminEmailsRaw = String(props.getProperty("ADMIN_EMAILS") || "").toLowerCase();
  var adminEmailList = adminEmailsRaw
    .split(",")
    .map(function(s) { return s.trim(); })
    .filter(function(s) { return s.length > 0; });

  var roster = readFullRosterFromRegionalSheets(props, { useCache: true });
  var rec = roster.byEmail[cleanEmail] || null;

  if (adminEmailList.indexOf(cleanEmail) !== -1) {
    return {
      allowed: true,
      email: cleanEmail,
      salesName: (rec && rec.salesName) ? rec.salesName : "系統管理員",
      role: "admin",
      region: (rec && rec.region) ? rec.region : "北區"
    };
  }

  if (!rec) {
    return {
      allowed: false,
      msg: "[存取受限] 您的帳號（" + cleanEmail + "）尚未加入 Google 白名單試算表（北區／中區／南區），請聯絡系統管理員或區域主管開通。"
    };
  }

  if (rec.disabled) {
    return {
      allowed: false,
      msg: "[帳號已停用] 您的系統存取權限已停用，若需恢復請聯絡所屬區域主管或系統管理員。"
    };
  }

  if (!rec.salesName) {
    return {
      allowed: false,
      msg: "[設定未完成] 您的信箱已在白名單中，但尚未填寫第 2 欄業務姓名，請聯絡管理員補齊。"
    };
  }

  return {
    allowed: true,
    email: cleanEmail,
    salesName: rec.salesName,
    role: rec.role,
    region: rec.region
  };
}

/**
 * 取得或自動建立「報價系統業務白名單」試算表
 */
function getOrCreateWhitelistSpreadsheet(props) {
  var sheetId = String(props.getProperty("WHITELIST_SHEET_ID") || "").trim();
  if (sheetId) {
    return SpreadsheetApp.openById(sheetId);
  }
  var files = DriveApp.getFilesByName(WHITELIST_DEFAULT_FILENAME);
  if (files.hasNext()) {
    var f = files.next();
    props.setProperty("WHITELIST_SHEET_ID", f.getId());
    return SpreadsheetApp.openById(f.getId());
  }
  var created = SpreadsheetApp.create(WHITELIST_DEFAULT_FILENAME);
  var firstSheet = created.getSheets()[0];
  firstSheet.setName("北區");
  firstSheet.appendRow(REGIONAL_SHEET_HEADERS);
  firstSheet.setFrozenRows(1);
  for (var ri = 1; ri < REGIONAL_SHEET_NAMES.length; ri++) {
    var rs = created.insertSheet(REGIONAL_SHEET_NAMES[ri]);
    rs.appendRow(REGIONAL_SHEET_HEADERS);
    rs.setFrozenRows(1);
  }
  props.setProperty("WHITELIST_SHEET_ID", created.getId());
  return created;
}

/**
 * 確保白名單試算表具備「北區」、「中區」、「南區」三個區域分頁與標準 6 欄標題
 * 若舊試算表原本只有第 1 張分頁（如「業務白名單」），會將其安全正名為「北區」並保留既有 A~C 欄資料。
 */
function ensureRegionalWhitelistSheets(props) {
  var ss = getOrCreateWhitelistSpreadsheet(props);
  var sheetsMap = {};
  var northSheet = ss.getSheetByName("北區");
  if (!northSheet) {
    northSheet = ss.getSheets()[0];
    northSheet.setName("北區");
  }
  sheetsMap["北區"] = northSheet;

  for (var i = 0; i < REGIONAL_SHEET_NAMES.length; i++) {
    var regName = REGIONAL_SHEET_NAMES[i];
    var sh = ss.getSheetByName(regName);
    if (!sh) {
      sh = ss.insertSheet(regName);
      sh.appendRow(REGIONAL_SHEET_HEADERS);
      sh.setFrozenRows(1);
    } else {
      var headerColCount = REGIONAL_SHEET_HEADERS.length;
      var lastCol = Math.max(sh.getLastColumn(), headerColCount);
      var headerVals = sh.getLastRow() >= 1 ? sh.getRange(1, 1, 1, lastCol).getValues()[0] : [];
      if (!headerVals[0] && !headerVals[1]) {
        sh.getRange(1, 1, 1, headerColCount).setValues([REGIONAL_SHEET_HEADERS]);
      } else {
        var needsHeaderPatch = false;
        var patched = [];
        for (var c = 0; c < headerColCount; c++) {
          var existingH = String(headerVals[c] || "").trim();
          if (!existingH) {
            patched.push(REGIONAL_SHEET_HEADERS[c]);
            needsHeaderPatch = true;
          } else {
            patched.push(existingH);
          }
        }
        if (needsHeaderPatch) {
          sh.getRange(1, 1, 1, headerColCount).setValues([patched]);
        }
      }
      if (sh.getFrozenRows() < 1) {
        sh.setFrozenRows(1);
      }
    }
    sheetsMap[regName] = sh;
  }

  return {
    ss: ss,
    sheets: sheetsMap
  };
}

/**
 * 即時從 Google 試算表「北區 / 中區 / 南區」三個分頁讀取真實人員名冊、停用名單與管理員保護列
 * 當傳入 { useCache: true } 時，會先讀取綁定 whitelist_rev 的 5 分鐘快取，並在快取未命中時走唯讀捷徑以加快登入驗證。
 */
function readFullRosterFromRegionalSheets(props, options) {
  options = options || {};
  var useCache = options.useCache === true;
  var scriptCache = null;
  var whitelistRev = "0";

  if (useCache) {
    try {
      scriptCache = CacheService.getScriptCache();
      whitelistRev = scriptCache.get("whitelist_rev") || "0";
      var cachedRosterStr = scriptCache.get("roster_v1_" + whitelistRev);
      if (cachedRosterStr) {
        var parsedRoster = JSON.parse(cachedRosterStr);
        if (parsedRoster && parsedRoster.byEmail) {
          return parsedRoster;
        }
      }
    } catch (cacheReadErr) {}
  }

  var adminEmailsRaw = String(props.getProperty("ADMIN_EMAILS") || "").toLowerCase();
  var adminEmailSet = {};
  adminEmailsRaw.split(",").forEach(function(s) {
    var clean = s.trim();
    if (clean) adminEmailSet[clean] = true;
  });

  var regPack = null;
  if (useCache) {
    // 唯讀捷徑：若三張區域工作表均已存在，略過表頭檢查與凍結列操作，大幅縮短 Sheets API 等待時間
    try {
      var fastSs = getOrCreateWhitelistSpreadsheet(props);
      var fastSheets = {};
      var allRegionsExist = true;
      for (var fi = 0; fi < REGIONAL_SHEET_NAMES.length; fi++) {
        var fReg = REGIONAL_SHEET_NAMES[fi];
        var fSh = fastSs.getSheetByName(fReg);
        if (!fSh) {
          allRegionsExist = false;
          break;
        }
        fastSheets[fReg] = fSh;
      }
      if (allRegionsExist) {
        regPack = { ss: fastSs, sheets: fastSheets };
      }
    } catch (fastErr) {}
  }
  if (!regPack) {
    regPack = ensureRegionalWhitelistSheets(props);
  }
  var active = [];
  var deactivated = [];
  var managerSales = [];
  var byEmail = {};
  var seenNames = {};
  var protectedAdminRowsByRegion = { "北區": [], "中區": [], "南區": [] };

  for (var ri = 0; ri < REGIONAL_SHEET_NAMES.length; ri++) {
    var regName = REGIONAL_SHEET_NAMES[ri];
    var sheet = regPack.sheets[regName];
    var data = sheet.getDataRange().getValues();
    for (var r = 1; r < data.length; r++) {
      var email = String(data[r][0] || "").trim().toLowerCase();
      var name = String(data[r][1] || "").trim();
      var roleRaw = String(data[r][2] || "").trim();
      var roleUpper = roleRaw.toUpperCase();
      var groupRaw = String(data[r][3] || "").trim();
      var group = (groupRaw === "直賣" || groupRaw === "經銷") ? groupRaw : "";
      var statusRaw = String(data[r][4] || "").trim();
      var statusUpper = statusRaw.toUpperCase();
      var dateRaw = data[r][5];
      var dutyRaw = data[r].length > 6 ? data[r][6] : "";
      var dateStr = "";
      if (dateRaw instanceof Date) {
        dateStr = Utilities.formatDate(dateRaw, "Asia/Taipei", "yyyy-MM-dd");
      } else {
        dateStr = String(dateRaw || "").trim();
      }

      if (!email && !name) continue;

      var duty = normalizeCloudDuty(dutyRaw, name || email);

      var isAdminRow = !!(
        adminEmailSet[email] ||
        roleUpper.indexOf("ADMIN") !== -1 ||
        roleUpper.indexOf("管理員") !== -1 ||
        name === "管理員"
      );
      var isDisabled = !isAdminRow && (
        roleUpper.indexOf("DISABLED") !== -1 ||
        roleUpper.indexOf("停用") !== -1 ||
        statusRaw === "停用" ||
        statusUpper === "DISABLED"
      );
      var isManager = !isDisabled && !isAdminRow && (
        roleUpper.indexOf("MANAGER") !== -1 ||
        roleUpper.indexOf("主管") !== -1
      );

      var effectiveRole = isAdminRow ? "admin" : (isManager ? "manager" : "sales");
      if (email) {
        byEmail[email] = {
          email: email,
          salesName: name,
          role: effectiveRole,
          region: regName,
          disabled: isDisabled,
          isAdminRow: isAdminRow
        };
      }

      if (isAdminRow) {
        protectedAdminRowsByRegion[regName].push([
          email,
          name || "系統管理員",
          roleRaw || "管理員",
          group,
          statusRaw || "在職",
          dateStr,
          String(dutyRaw || "").trim() || "主管"
        ]);
        continue;
      }

      var displayName = name || email;
      if (seenNames[displayName]) continue;
      seenNames[displayName] = true;

      if (isDisabled) {
        deactivated.push({
          id: displayName,
          name: displayName,
          group: group,
          duty: duty,
          region: regName,
          email: email,
          isManager: false,
          deactivated_at: dateStr
        });
      } else {
        active.push({
          id: displayName,
          name: displayName,
          group: group,
          duty: duty,
          region: regName,
          email: email,
          isManager: isManager
        });
        if (isManager && managerSales.indexOf(displayName) === -1) {
          managerSales.push(displayName);
        }
      }
    }
  }

  var rosterResult = {
    active: active,
    deactivated: deactivated,
    manager_sales: managerSales,
    protectedAdminRowsByRegion: protectedAdminRowsByRegion,
    byEmail: byEmail,
    sheetName: regPack.ss.getName(),
    sheetIdTail: String(regPack.ss.getId() || "").slice(-4),
    sheets: regPack.sheets
  };

  if (useCache && scriptCache) {
    try {
      var cacheableRoster = {
        active: active,
        deactivated: deactivated,
        manager_sales: managerSales,
        protectedAdminRowsByRegion: protectedAdminRowsByRegion,
        byEmail: byEmail,
        sheetName: rosterResult.sheetName,
        sheetIdTail: rosterResult.sheetIdTail
      };
      scriptCache.put("roster_v1_" + whitelistRev, JSON.stringify(cacheableRoster), 300);
    } catch (cacheWriteErr) {}
  }

  return rosterResult;
}

/**
 * 將即時讀取的 Google 試算表三區名單組合為共用設定物件
 */
function buildSharedSettingsFromRoster(existingSettings, roster) {
  var merged = {};
  if (existingSettings && typeof existingSettings === "object") {
    for (var k in existingSettings) {
      if (Object.prototype.hasOwnProperty.call(existingSettings, k)) {
        merged[k] = existingSettings[k];
      }
    }
  }
  merged.salespersons_order = roster.active;
  merged.deactivated_salespersons = roster.deactivated;
  merged.manager_sales = roster.manager_sales;
  merged.roster_source = "google_sheets_3_regions";
  merged.whitelist_sheet_name = roster.sheetName || WHITELIST_DEFAULT_FILENAME;
  merged.whitelist_sheet_id_tail = roster.sheetIdTail || "";
  return merged;
}

function tryGetValidFolderById_(folderId, expectedName) {
  if (!folderId) return null;
  try {
    var folder = DriveApp.getFolderById(folderId);
    if (folder && (!folder.isTrashed || !folder.isTrashed()) && folder.getName() === expectedName) {
      return folder;
    }
  } catch (e) {}
  return null;
}

/**
 * 確保 Google 雲端硬碟內的正式資料庫資料夾結構存在（優先使用快取之資料夾 ID 加速開啟）
 */
function ensureCloudFolderStructure(options) {
  options = options || {};
  var props = PropertiesService.getScriptProperties();
  var rootName = String(props.getProperty("CLOUD_ROOT_FOLDER_NAME") || DEFAULT_CLOUD_ROOT_FOLDER).trim();
  if (!rootName) rootName = DEFAULT_CLOUD_ROOT_FOLDER;

  var rootFolder = null;
  var sharedFolder = null;
  var salesFolder = null;

  var cachedRootName = String(props.getProperty("CLOUD_CACHED_ROOT_NAME") || "").trim();
  if (cachedRootName === rootName) {
    rootFolder = tryGetValidFolderById_(String(props.getProperty("CLOUD_ROOT_FOLDER_ID") || "").trim(), rootName);
    if (rootFolder) {
      sharedFolder = tryGetValidFolderById_(String(props.getProperty("CLOUD_SHARED_FOLDER_ID") || "").trim(), SUBFOLDER_SHARED_NAME);
      salesFolder = tryGetValidFolderById_(String(props.getProperty("CLOUD_SALES_FOLDER_ID") || "").trim(), SUBFOLDER_SALES_NAME);
    }
  }

  if (!rootFolder) {
    rootFolder = getOrCreateFolder(DriveApp.getRootFolder(), rootName);
  }
  if (!sharedFolder) {
    sharedFolder = getOrCreateFolder(rootFolder, SUBFOLDER_SHARED_NAME);
  }
  if (!salesFolder) {
    salesFolder = getOrCreateFolder(rootFolder, SUBFOLDER_SALES_NAME);
  }

  try {
    if (
      cachedRootName !== rootName ||
      props.getProperty("CLOUD_ROOT_FOLDER_ID") !== rootFolder.getId() ||
      props.getProperty("CLOUD_SHARED_FOLDER_ID") !== sharedFolder.getId() ||
      props.getProperty("CLOUD_SALES_FOLDER_ID") !== salesFolder.getId()
    ) {
      props.setProperties({
        CLOUD_CACHED_ROOT_NAME: rootName,
        CLOUD_ROOT_FOLDER_ID: rootFolder.getId(),
        CLOUD_SHARED_FOLDER_ID: sharedFolder.getId(),
        CLOUD_SALES_FOLDER_ID: salesFolder.getId()
      });
    }
  } catch (propErr) {}

  var hasProductsFile = options.checkProducts === true
    ? sharedFolder.getFilesByName("products_master.json").hasNext()
    : false;

  return {
    rootName: rootName,
    rootFolder: rootFolder,
    sharedFolder: sharedFolder,
    salesFolder: salesFolder,
    hasProductsFile: hasProductsFile
  };
}

function getOrCreateFolder(parentFolder, folderName) {
  var iter = parentFolder.getFoldersByName(folderName);
  if (iter.hasNext()) {
    return iter.next();
  }
  return parentFolder.createFolder(folderName);
}

/**
 * 清洗業務姓名以作為安全的雲端檔案名稱，防止路徑穿越字元
 */
function sanitizeSalesFileName(salesName) {
  var clean = String(salesName || "").replace(/[\\/:*?"<>|.\s]/g, "").trim();
  if (!clean) clean = "未命名業務";
  return "sales_data_" + clean + ".json";
}

/**
 * 建立空白的業務個人標準資料庫結構（100% 對齊 data_access.py 正規化欄位）
 */
function createEmptySalesBucket(salesName) {
  return {
    schema_version: 1,
    owner_sales: salesName,
    updated_at: new Date().toISOString(),
    customers: [],
    deactivated_customers: [],
    quotations: [],
    drafts: [],
    special_products: [],
    personal_price_history: {},
    daily_reports: [],
    opportunities: [],
    deals: [],
    special_price_apps: [],
    sales_forecasts: [],
    driver_metrics: [],
    driver_requests: [],
    quotation_prefs: {}
  };
}

function readJsonFileInFolder(folder, fileName, fallbackObj) {
  var files = folder.getFilesByName(fileName);
  if (!files.hasNext()) {
    return fallbackObj;
  }
  try {
    var content = files.next().getBlob().getDataAsString("UTF-8");
    if (!content) return fallbackObj;
    return JSON.parse(content);
  } catch (err) {
    return fallbackObj;
  }
}

function writeJsonFileInFolder(folder, fileName, dataObj) {
  var jsonStr = JSON.stringify(dataObj);
  var files = folder.getFilesByName(fileName);
  if (files.hasNext()) {
    var existingFile = files.next();
    existingFile.setContent(jsonStr);
    return existingFile.getId();
  }
  var newFile = folder.createFile(fileName, jsonStr, MimeType.PLAIN_TEXT);
  return newFile.getId();
}

/**
 * 標準化營運區域名稱（僅允許 北區 / 中區 / 南區，未指定一律預設北區）
 */
function normalizeCloudRegion(raw) {
  var r = String(raw || "").trim();
  if (r === "中區" || r.indexOf("中") === 0) return "中區";
  if (r === "南區" || r.indexOf("南") === 0) return "南區";
  return "北區";
}

function normalizeRosterEntry(item, fallbackRegion) {
  var obj = item && typeof item === "object" ? item : {};
  var name = String(obj.name || "").trim();
  var region = normalizeCloudRegion(obj.region || fallbackRegion || "北區");
  var group = String(obj.group || "").trim();
  if (group !== "直賣" && group !== "經銷") group = "";
  var duty = normalizeCloudDuty(obj.duty, name);
  var email = String(obj.email || "").trim().toLowerCase();
  var entry = {
    id: String(obj.id || name).trim() || name,
    name: name,
    group: group,
    duty: duty,
    region: region,
    isManager: !!obj.isManager,
    email: email
  };
  if (obj.deactivated_at) {
    entry.deactivated_at = String(obj.deactivated_at);
  }
  return entry;
}

/**
 * 計算呼叫者真實權限與所屬區域（嚴格落實選項 A：非管理員主管僅能管理本人所屬區域）
 */
function getUserAuthorizedScope(auth, sharedSettings) {
  var settings = sharedSettings && typeof sharedSettings === "object" ? sharedSettings : {};
  var mgrList = Array.isArray(settings.manager_sales) ? settings.manager_sales : [];
  var activeList = Array.isArray(settings.salespersons_order) ? settings.salespersons_order : [];
  var isAdmin = auth.role === "admin";
  var isManager = isAdmin || auth.role === "manager" || mgrList.indexOf(auth.salesName) !== -1;
  var region = "北區";
  for (var i = 0; i < activeList.length; i++) {
    if (activeList[i] && String(activeList[i].name || "").trim() === auth.salesName) {
      region = normalizeCloudRegion(activeList[i].region);
      break;
    }
  }
  return {
    isAdmin: isAdmin,
    isManager: isManager,
    region: region
  };
}

function getSalespersonRegionInSettings(salesName, sharedSettings) {
  var settings = sharedSettings && typeof sharedSettings === "object" ? sharedSettings : {};
  var target = String(salesName || "").trim();
  var activeList = Array.isArray(settings.salespersons_order) ? settings.salespersons_order : [];
  for (var i = 0; i < activeList.length; i++) {
    if (activeList[i] && String(activeList[i].name || "").trim() === target) {
      return normalizeCloudRegion(activeList[i].region);
    }
  }
  var deactList = Array.isArray(settings.deactivated_salespersons) ? settings.deactivated_salespersons : [];
  for (var j = 0; j < deactList.length; j++) {
    if (deactList[j] && String(deactList[j].name || "").trim() === target) {
      return normalizeCloudRegion(deactList[j].region);
    }
  }
  return "北區";
}

/**
 * 依呼叫者角色與所屬營運區域過濾戰情看板雙表格（防止一般業務在本機快取看見他人出貨明細，並修復中南區主管表格同步）
 */
function filterScoreboardGridsForScope(scoreboardGrids, scope, salesName) {
  if (!scoreboardGrids || typeof scoreboardGrids !== "object") {
    return null;
  }
  if (scope && scope.isAdmin) {
    return scoreboardGrids;
  }

  var userRegion = normalizeCloudRegion(scope && scope.region ? scope.region : "北區");
  var regMap = (scoreboardGrids.grids_by_region && typeof scoreboardGrids.grids_by_region === "object")
    ? scoreboardGrids.grids_by_region
    : null;
  var regPack = (regMap && regMap[userRegion] && typeof regMap[userRegion] === "object")
    ? regMap[userRegion]
    : null;

  var regTargets = [];
  var regShipments = [];
  var regAnnualTargets = null;
  var regShipmentsMeta = null;
  var regDailySummary = null;
  var regMonthlyPlan = null;
  if (regPack) {
    regTargets = Array.isArray(regPack.targets_grid) ? regPack.targets_grid : [];
    regShipments = Array.isArray(regPack.shipments_grid) ? regPack.shipments_grid : [];
    regAnnualTargets = (regPack.annual_product_targets && typeof regPack.annual_product_targets === "object") ? regPack.annual_product_targets : null;
    regShipmentsMeta = (regPack.shipments_meta && typeof regPack.shipments_meta === "object") ? regPack.shipments_meta : null;
    regDailySummary = (regPack.daily_actuals_summary && typeof regPack.daily_actuals_summary === "object") ? regPack.daily_actuals_summary : null;
    regMonthlyPlan = (regPack.monthly_shihlin_plan && typeof regPack.monthly_shihlin_plan === "object") ? regPack.monthly_shihlin_plan : null;
  } else if (userRegion === "北區") {
    regTargets = Array.isArray(scoreboardGrids.targets_grid) ? scoreboardGrids.targets_grid : [];
    regShipments = Array.isArray(scoreboardGrids.shipments_grid) ? scoreboardGrids.shipments_grid : [];
    regAnnualTargets = (scoreboardGrids.annual_product_targets && typeof scoreboardGrids.annual_product_targets === "object") ? scoreboardGrids.annual_product_targets : null;
    regShipmentsMeta = (scoreboardGrids.shipments_meta && typeof scoreboardGrids.shipments_meta === "object") ? scoreboardGrids.shipments_meta : null;
    regDailySummary = (scoreboardGrids.daily_actuals_summary && typeof scoreboardGrids.daily_actuals_summary === "object") ? scoreboardGrids.daily_actuals_summary : null;
    regMonthlyPlan = (scoreboardGrids.monthly_shihlin_plan && typeof scoreboardGrids.monthly_shihlin_plan === "object") ? scoreboardGrids.monthly_shihlin_plan : null;
  }

  var updatedAt = (regPack && regPack.updated_at) || scoreboardGrids.updated_at || "";
  var updatedBy = (regPack && regPack.updated_by) || scoreboardGrids.updated_by || "";

  if (scope && scope.isManager) {
    var regionGridsMap = {};
    regionGridsMap[userRegion] = {
      targets_grid: regTargets,
      shipments_grid: regShipments,
      annual_product_targets: regAnnualTargets,
      shipments_meta: regShipmentsMeta,
      daily_actuals_summary: regDailySummary,
      monthly_shihlin_plan: regMonthlyPlan,
      updated_at: updatedAt,
      updated_by: updatedBy
    };
    return {
      targets_grid: regTargets,
      shipments_grid: regShipments,
      annual_product_targets: regAnnualTargets,
      shipments_meta: regShipmentsMeta,
      daily_actuals_summary: regDailySummary,
      monthly_shihlin_plan: regMonthlyPlan,
      grids_by_region: regionGridsMap,
      updated_at: updatedAt,
      updated_by: updatedBy,
      scoped_region: userRegion
    };
  }

  function cellText(cell) {
    if (cell && typeof cell === "object" && cell.val !== undefined) {
      return String(cell.val || "").trim();
    }
    return String(cell || "").trim();
  }

  function rowText(row) {
    if (!Array.isArray(row)) return "";
    var parts = [];
    for (var i = 0; i < row.length; i++) {
      var t = cellText(row[i]);
      if (t) parts.push(t);
    }
    return parts.join(" ");
  }

  function normalizeOwnerBase(rawOwner) {
    var s = String(rawOwner || "").trim();
    if (!s) return "";
    var dashIdx = s.indexOf("-");
    if (dashIdx === -1) dashIdx = s.indexOf("－");
    if (dashIdx > 0) s = s.slice(0, dashIdx).trim();
    return s;
  }

  var cleanSales = String(salesName || "").trim();

  // 1. 過濾挑戰目標總表：保留表頭、轄區合計列、三大自製品彙總列，以及本人專屬目標列
  var filteredTargets = [];
  if (regTargets.length > 0) {
    var headerIdx = -1;
    var totalIdx = -1;
    for (var r = 0; r < regTargets.length; r++) {
      var txt = rowText(regTargets[r]);
      if (headerIdx === -1 && (txt.indexOf("營業員") !== -1 || (txt.indexOf("項次") !== -1 && txt.indexOf("目標") !== -1))) {
        headerIdx = r;
        continue;
      }
      if (totalIdx === -1 && r > headerIdx && (txt.indexOf("合計") !== -1 || txt.indexOf("總計") !== -1)) {
        totalIdx = r;
        break;
      }
    }
    for (var tr = 0; tr < regTargets.length; tr++) {
      var tRow = regTargets[tr];
      var tTxt = rowText(tRow);
      var isHeaderPart = (headerIdx >= 0) ? (tr <= headerIdx) : (tr === 0);
      var isSummaryPart = (totalIdx >= 0) ? (tr >= totalIdx) : (
        tTxt.indexOf("合計") !== -1 || tTxt.indexOf("總計") !== -1 ||
        tTxt.indexOf("自製品") !== -1 || tTxt.indexOf("LEB") !== -1 ||
        tTxt.indexOf("LNH") !== -1 || tTxt.indexOf("LPN") !== -1 ||
        tTxt.indexOf("LPB") !== -1 || tTxt.indexOf("PLC") !== -1
      );
      var isSelfRow = !!(cleanSales && tTxt.indexOf(cleanSales) !== -1);
      if (isHeaderPart || isSummaryPart || isSelfRow) {
        filteredTargets.push(tRow);
      }
    }
  }

  // 2. 過濾產品出貨明細表：支援標準 3 欄彙總表與樞紐表（跳過上方篩選列），僅保留表頭與本人名下資料列
  var filteredShipments = [];
  if (regShipments.length > 0) {
    var shipHeaderEnd = -1;
    for (var sr = 0; sr < Math.min(15, regShipments.length); sr++) {
      var sTxt = rowText(regShipments[sr]);
      if (sTxt.indexOf("營業員") !== -1 || sTxt.indexOf("產品別") !== -1 || sTxt.indexOf("出貨金額") !== -1) {
        shipHeaderEnd = sr;
      }
    }
    var currentOwner = "";
    for (var si = 0; si < regShipments.length; si++) {
      var sRow = regShipments[si];
      if (si <= shipHeaderEnd) {
        filteredShipments.push(sRow);
        continue;
      }
      var col0 = Array.isArray(sRow) ? cellText(sRow[0]) : "";
      if (col0) {
        currentOwner = col0;
      }
      var baseOwner = normalizeOwnerBase(currentOwner);
      if (cleanSales && baseOwner && (baseOwner === cleanSales || currentOwner.indexOf(cleanSales) !== -1)) {
        filteredShipments.push(sRow);
      }
    }
  }

  // 3. 過濾年度產品目標表：僅保留區域月均合計與本人該筆（完全濾除同事目標）
  var filteredAnnualTargets = null;
  if (regAnnualTargets) {
    var selfAnnual = {};
    if (cleanSales && regAnnualTargets.by_sales && typeof regAnnualTargets.by_sales === "object" && regAnnualTargets.by_sales[cleanSales]) {
      selfAnnual[cleanSales] = regAnnualTargets.by_sales[cleanSales];
    }
    filteredAnnualTargets = {
      updated_at: regAnnualTargets.updated_at || "",
      unit_label: regAnnualTargets.unit_label || "萬元/月",
      region_monthly: regAnnualTargets.region_monthly || null,
      by_sales: selfAnnual
    };
  }

  // 4. 過濾每日業績實績彙總：僅保留區域彙總數與本人該筆（完全濾除同事實績）
  var filteredDailySummary = null;
  if (regDailySummary) {
    var selfDaily = {};
    if (cleanSales && regDailySummary.by_sales && typeof regDailySummary.by_sales === "object" && regDailySummary.by_sales[cleanSales]) {
      selfDaily[cleanSales] = regDailySummary.by_sales[cleanSales];
    }
    filteredDailySummary = {
      ym: regDailySummary.ym || "",
      region: regDailySummary.region || userRegion,
      updated_at: regDailySummary.updated_at || "",
      region_total: regDailySummary.region_total || 0,
      region_leb: regDailySummary.region_leb || 0,
      region_lnh: regDailySummary.region_lnh || 0,
      region_plc: regDailySummary.region_plc || 0,
      by_sales: selfDaily
    };
  }

  // 5. 過濾士林品三階梯月挑戰與週堆疊：每個月份僅保留登入者本人，完全濾除同事資料
  var filteredMonthlyPlan = null;
  if (regMonthlyPlan) {
    filteredMonthlyPlan = {};
    for (var ymKey in regMonthlyPlan) {
      if (!Object.prototype.hasOwnProperty.call(regMonthlyPlan, ymKey)) continue;
      var ymPlan = regMonthlyPlan[ymKey];
      if (!ymPlan || typeof ymPlan !== "object") continue;
      var selfChal = {};
      var selfStack = {};
      if (cleanSales && ymPlan.challenge_by_sales && ymPlan.challenge_by_sales[cleanSales]) {
        selfChal[cleanSales] = ymPlan.challenge_by_sales[cleanSales];
      }
      if (cleanSales && ymPlan.stack_by_sales && ymPlan.stack_by_sales[cleanSales]) {
        selfStack[cleanSales] = ymPlan.stack_by_sales[cleanSales];
      }
      filteredMonthlyPlan[ymKey] = {
        challenge_by_sales: selfChal,
        stack_by_sales: selfStack,
        updated_at: ymPlan.updated_at || ""
      };
    }
  }

  return {
    targets_grid: filteredTargets,
    shipments_grid: filteredShipments,
    annual_product_targets: filteredAnnualTargets,
    shipments_meta: regShipmentsMeta,
    daily_actuals_summary: filteredDailySummary,
    monthly_shihlin_plan: filteredMonthlyPlan,
    updated_at: updatedAt,
    updated_by: updatedBy,
    scoped_region: userRegion,
    scoped_personal_only: true
  };
}

/**
 * 讀取工作區資料：回傳共用主檔（可選、支援版號比對免重抓）＋ 授權與分區範圍內之業務個人隔離資料（支援團隊背景補齊）
 */
function handlePullWorkspace(auth, req) {
  var folders = ensureCloudFolderStructure();
  var includeProducts = req.include_products === true;
  var teamOnly = req.team_only === true || req.team_only === "true";
  var excludeSales = String(req.exclude_sales || "").trim();
  var props = PropertiesService.getScriptProperties();
  var existingSettings = readJsonFileInFolder(folders.sharedFolder, "system_settings.json", {});
  var liveRoster = readFullRosterFromRegionalSheets(props, { useCache: true });
  var sharedSettings = buildSharedSettingsFromRoster(existingSettings, liveRoster);
  var scope = getUserAuthorizedScope(auth, sharedSettings);

  var reqTarget = String(req.target_sales || "").trim();
  var targetSales = auth.salesName;
  if (scope.isAdmin) {
    targetSales = reqTarget || auth.salesName;
  } else if (scope.isManager) {
    if (!reqTarget || reqTarget === "ALL") {
      targetSales = reqTarget === "ALL" ? "ALL" : auth.salesName;
    } else if (reqTarget === auth.salesName || getSalespersonRegionInSettings(reqTarget, sharedSettings) === scope.region) {
      targetSales = reqTarget;
    } else {
      return createJsonOutput({
        status: "error",
        code: 403,
        msg: "[跨區禁止] 所屬區域主管僅可存取「" + scope.region + "」轄區資料。"
      });
    }
  }

  // 若僅一般業務呼叫團隊背景補齊模式，立即安全回傳空集合（零外洩）
  if (teamOnly && !scope.isAdmin && !scope.isManager) {
    return createJsonOutput({
      status: "ok",
      user: {
        email: auth.email,
        sales_name: auth.salesName,
        role: "sales",
        region: scope.region
      },
      target_sales: targetSales,
      team_only: true,
      shared_settings: null,
      shared_products: null,
      products_version: "",
      products_unchanged: false,
      scoreboard_grids: null,
      forecast_base: null,
      sales_data_by_person: {},
      synced_at: new Date().toISOString()
    });
  }

  var sharedProducts = null;
  var productsVersion = "";
  var productsUnchanged = false;
  if (!teamOnly && includeProducts) {
    productsVersion = getProductsMasterVersion_(folders.sharedFolder, false);
    var knownProdVer = String(req.known_products_version || "").trim();
    if (productsVersion && knownProdVer && knownProdVer === productsVersion) {
      // 公司發行牌價表版本未異動時，直接通知前端沿用本機版本，略過讀取與傳輸大檔
      productsUnchanged = true;
    } else {
      var prodWrap = readJsonFileInFolder(folders.sharedFolder, "products_master.json", null);
      if (prodWrap && Array.isArray(prodWrap.products)) {
        sharedProducts = prodWrap.products;
        if (!productsVersion) {
          productsVersion = getProductsMasterVersion_(folders.sharedFolder, true);
        }
      }
    }
  }

  var allowedNamesForRegion = {};
  var allowedSafeFilesForRegion = {};
  if (!scope.isAdmin && scope.isManager && targetSales === "ALL") {
    allowedNamesForRegion[auth.salesName] = true;
    allowedSafeFilesForRegion[sanitizeSalesFileName(auth.salesName)] = true;
    var actArr = Array.isArray(sharedSettings.salespersons_order) ? sharedSettings.salespersons_order : [];
    for (var ai = 0; ai < actArr.length; ai++) {
      if (actArr[ai] && actArr[ai].name && normalizeCloudRegion(actArr[ai].region) === scope.region) {
        var actName = String(actArr[ai].name).trim();
        allowedNamesForRegion[actName] = true;
        allowedSafeFilesForRegion[sanitizeSalesFileName(actName)] = true;
      }
    }
    var deactArr = Array.isArray(sharedSettings.deactivated_salespersons) ? sharedSettings.deactivated_salespersons : [];
    for (var di = 0; di < deactArr.length; di++) {
      if (deactArr[di] && deactArr[di].name && normalizeCloudRegion(deactArr[di].region) === scope.region) {
        var deactName = String(deactArr[di].name).trim();
        allowedNamesForRegion[deactName] = true;
        allowedSafeFilesForRegion[sanitizeSalesFileName(deactName)] = true;
      }
    }
  }

  var excludeSafeFile = excludeSales ? sanitizeSalesFileName(excludeSales) : "";
  var salesDataByPerson = {};
  if ((scope.isAdmin || scope.isManager) && targetSales === "ALL") {
    var fileIter = folders.salesFolder.getFiles();
    while (fileIter.hasNext()) {
      var f = fileIter.next();
      var fName = f.getName();
      if (fName.indexOf("sales_data_") === 0 && fName.slice(-5) === ".json") {
        if (excludeSafeFile && fName === excludeSafeFile) continue;
        if (!scope.isAdmin && scope.isManager && !allowedSafeFilesForRegion[fName]) continue;
        try {
          var parsed = JSON.parse(f.getBlob().getDataAsString("UTF-8"));
          if (parsed && parsed.owner_sales) {
            if (excludeSales && parsed.owner_sales === excludeSales) continue;
            if (scope.isAdmin || allowedNamesForRegion[parsed.owner_sales]) {
              salesDataByPerson[parsed.owner_sales] = parsed;
            }
          }
        } catch (e) {}
      }
    }
  } else if (!teamOnly) {
    var safeFile = sanitizeSalesFileName(targetSales);
    var personalData = readJsonFileInFolder(
      folders.salesFolder,
      safeFile,
      createEmptySalesBucket(targetSales)
    );
    salesDataByPerson[targetSales] = personalData;
  }

  // 讀取戰情看板雙表格（挑戰目標總表與產品出貨明細表）與業績預測三表歸戶底數
  var scopedScoreboardGrids = null;
  if (!teamOnly) {
    var scoreboardGrids = readJsonFileInFolder(folders.sharedFolder, "scoreboard_grids.json", null);
    scopedScoreboardGrids = filterScoreboardGridsForScope(scoreboardGrids, scope, targetSales);
  }
  var fullForecastBase = readJsonFileInFolder(folders.sharedFolder, "erp_actuals_and_backlog.json", null);
  var scopedForecastBase = null;
  if (fullForecastBase && fullForecastBase.base_by_sales) {
    if (scope.isAdmin && targetSales === "ALL") {
      scopedForecastBase = fullForecastBase;
    } else if (scope.isManager && targetSales === "ALL") {
      var regionSlice = {};
      for (var sKey in fullForecastBase.base_by_sales) {
        if (Object.prototype.hasOwnProperty.call(fullForecastBase.base_by_sales, sKey)) {
          if (allowedNamesForRegion[sKey]) {
            regionSlice[sKey] = fullForecastBase.base_by_sales[sKey];
          }
        }
      }
      scopedForecastBase = {
        updated_at: fullForecastBase.updated_at || "",
        reference_month: fullForecastBase.reference_month || "",
        base_by_sales: regionSlice
      };
    } else {
      var singleSlice = {};
      if (fullForecastBase.base_by_sales[targetSales]) {
        singleSlice[targetSales] = fullForecastBase.base_by_sales[targetSales];
      }
      scopedForecastBase = {
        updated_at: fullForecastBase.updated_at || "",
        reference_month: fullForecastBase.reference_month || "",
        base_by_sales: singleSlice
      };
    }
  }

  var responseSettings = teamOnly ? null : sharedSettings;
  if (!teamOnly && !scope.isAdmin && !scope.isManager) {
    // 一般業務僅回傳公開姓名、通路與區域，遮蔽同仁個人電子郵件
    responseSettings = JSON.parse(JSON.stringify(sharedSettings || {}));
    if (Array.isArray(responseSettings.salespersons_order)) {
      responseSettings.salespersons_order = responseSettings.salespersons_order.map(function(item) {
        var copy = Object.assign({}, item || {});
        delete copy.email;
        return copy;
      });
    }
    if (Array.isArray(responseSettings.deactivated_salespersons)) {
      responseSettings.deactivated_salespersons = responseSettings.deactivated_salespersons.map(function(item) {
        var copy = Object.assign({}, item || {});
        delete copy.email;
        return copy;
      });
    }
  }

  return createJsonOutput({
    status: "ok",
    user: {
      email: auth.email,
      sales_name: auth.salesName,
      role: scope.isAdmin ? "admin" : (scope.isManager ? "manager" : "sales"),
      region: scope.region
    },
    target_sales: targetSales,
    team_only: teamOnly,
    shared_settings: responseSettings,
    shared_products: sharedProducts,
    products_version: productsVersion,
    products_unchanged: productsUnchanged,
    scoreboard_grids: scopedScoreboardGrids,
    forecast_base: scopedForecastBase,
    sales_data_by_person: salesDataByPerson,
    synced_at: new Date().toISOString()
  });
}

function padSeq3(n) {
  var s = String(parseInt(n, 10) || 1);
  while (s.length < 3) s = "0" + s;
  return s;
}

function padRev2(n) {
  var s = String(parseInt(n, 10) || 0);
  while (s.length < 2) s = "0" + s;
  return s;
}

/**
 * 透過共用中央發號帳本 (quote_seq_ledger.json) 確保跨業務同前綴單號絕對唯一不撞號
 * 帳本僅保存前綴最大序號與前綴序號歸屬業務名，不含任何客戶全名、產品或價格機密
 */
function ensureUniqueQuotesWithCentralLedger(sharedFolder, targetSales, quotesList) {
  var ledger = readJsonFileInFolder(sharedFolder, "quote_seq_ledger.json", {
    max_seq_by_prefix: {},
    seq_owners: {}
  });
  if (!ledger.max_seq_by_prefix) ledger.max_seq_by_prefix = {};
  if (!ledger.seq_owners) ledger.seq_owners = {};

  var ledgerChanged = false;
  var reassigned = [];

  for (var i = 0; i < quotesList.length; i++) {
    var q = quotesList[i];
    if (!q || !q.quote_no) continue;
    var prefix = String(q.prefix || "").trim();
    var seq = parseInt(q.sequence, 10) || 0;
    var rev = parseInt(q.revision, 10) || 0;
    if (!prefix || seq <= 0) continue;

    var seqKey = prefix + "-" + padSeq3(seq);
    var currentOwner = ledger.seq_owners[seqKey];

    if (!currentOwner) {
      // 尚未有人登記此流水號：登記給當前業務
      ledger.seq_owners[seqKey] = targetSales;
      var curMax = parseInt(ledger.max_seq_by_prefix[prefix], 10) || 0;
      if (seq > curMax) ledger.max_seq_by_prefix[prefix] = seq;
      ledgerChanged = true;
    } else if (currentOwner !== targetSales) {
      // 跨業務同前綴撞號：自動順延配發新流水號，保留各自業務機密與單號唯一性
      var nextSeq = (parseInt(ledger.max_seq_by_prefix[prefix], 10) || 0) + 1;
      while (ledger.seq_owners[prefix + "-" + padSeq3(nextSeq)] &&
             ledger.seq_owners[prefix + "-" + padSeq3(nextSeq)] !== targetSales) {
        nextSeq++;
      }
      var oldQuoteNo = String(q.quote_no);
      var newQuoteNo = prefix + "-" + padSeq3(nextSeq) + "-" + padRev2(rev);
      q.sequence = nextSeq;
      q.quote_no = newQuoteNo;
      if (Array.isArray(q.items)) {
        for (var m = 0; m < q.items.length; m++) {
          if (q.items[m]) q.items[m].quote_no = newQuoteNo;
        }
      }
      ledger.max_seq_by_prefix[prefix] = Math.max(
        parseInt(ledger.max_seq_by_prefix[prefix], 10) || 0,
        nextSeq
      );
      ledger.seq_owners[prefix + "-" + padSeq3(nextSeq)] = targetSales;
      ledgerChanged = true;
      reassigned.push({ old_quote_no: oldQuoteNo, new_quote_no: newQuoteNo, sequence: nextSeq });
    } else {
      var existMax = parseInt(ledger.max_seq_by_prefix[prefix], 10) || 0;
      if (seq > existMax) {
        ledger.max_seq_by_prefix[prefix] = seq;
        ledgerChanged = true;
      }
    }
  }

  if (ledgerChanged) {
    ledger.updated_at = new Date().toISOString();
    writeJsonFileInFolder(sharedFolder, "quote_seq_ledger.json", ledger);
  }
  return reassigned;
}

/**
 * 寫入業務個人資料檔（內建排隊號碼牌 LockService、中央單號防撞帳本與歷史版次保留保護）
 */
function handleSyncSalesData(auth, req) {
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(25000)) {
    return createJsonOutput({
      status: "error",
      code: 429,
      msg: "[系統忙碌] 目前正有其他同仁執行雲端存檔排隊中，請過 2 秒後再試一次。"
    });
  }

  try {
    var props = PropertiesService.getScriptProperties();
    var folders = ensureCloudFolderStructure();
    var existingSettings = readJsonFileInFolder(folders.sharedFolder, "system_settings.json", {});
    var liveRoster = readFullRosterFromRegionalSheets(props, { useCache: true });
    var liveSettings = buildSharedSettingsFromRoster(existingSettings, liveRoster);
    var scope = getUserAuthorizedScope(auth, liveSettings);

    var targetSales = String(req.target_sales || "").trim() || auth.salesName;
    if (!scope.isManager) {
      targetSales = auth.salesName;
    } else if (!scope.isAdmin && targetSales !== auth.salesName) {
      if (getSalespersonRegionInSettings(targetSales, liveSettings) !== scope.region) {
        return createJsonOutput({
          status: "error",
          code: 403,
          msg: "[跨區禁止] 區域主管僅可存取「" + scope.region + "」轄區資料。"
        });
      }
    }

    var safeFile = sanitizeSalesFileName(targetSales);
    var currentCloud = readJsonFileInFolder(
      folders.salesFolder,
      safeFile,
      createEmptySalesBucket(targetSales)
    );
    var incoming = req.payload || {};
    var reassignedQuotes = [];

    // 1. 報價單經中央發號帳本防撞檢查後，採用 quote_no 唯一單號合併（並安全清理滿 30 天到期之垃圾桶單據）
    var explicitDeletedQuotes = Array.isArray(req.explicit_deleted_quotes) ? req.explicit_deleted_quotes : [];
    var expiredQuoteNoSet = {};
    for (var dq = 0; dq < explicitDeletedQuotes.length; dq++) {
      var delQNo = String(explicitDeletedQuotes[dq] || "").trim();
      if (delQNo) expiredQuoteNoSet[delQNo] = true;
    }
    var isQuoteTrashExpired30Days = function(qObj) {
      if (!qObj || Number(qObj.is_deleted) !== 1) return false;
      var rawTs = String(qObj.deleted_at || "").trim();
      if (!rawTs) return false;
      var normalized = rawTs.indexOf("T") === -1 ? rawTs.replace(" ", "T") : rawTs;
      var parsedMs = Date.parse(normalized);
      if (!isFinite(parsedMs)) return false;
      var nowMs = new Date().getTime();
      if ((parsedMs - nowMs) > 86400000) return false;
      return (nowMs - parsedMs) >= 30 * 86400000;
    };

    if (Array.isArray(incoming.quotations)) {
      reassignedQuotes = ensureUniqueQuotesWithCentralLedger(
        folders.sharedFolder,
        targetSales,
        incoming.quotations
      );
      var quoteMap = {};
      var existingQuotes = Array.isArray(currentCloud.quotations) ? currentCloud.quotations : [];
      for (var i = 0; i < existingQuotes.length; i++) {
        var eq = existingQuotes[i];
        if (!eq || !eq.quote_no) continue;
        var eqNo = String(eq.quote_no).trim();
        // 僅在雲端仍標記為垃圾桶刪除狀態時才依到期名單移除，防止誤刪其他裝置已還原之單據
        if (Number(eq.is_deleted) === 1 && (expiredQuoteNoSet[eqNo] || isQuoteTrashExpired30Days(eq))) {
          continue;
        }
        quoteMap[eqNo] = eq;
      }
      for (var j = 0; j < incoming.quotations.length; j++) {
        var iq = incoming.quotations[j];
        if (!iq || !iq.quote_no) continue;
        var iqNo = String(iq.quote_no).trim();
        if (Number(iq.is_deleted) === 1 && (expiredQuoteNoSet[iqNo] || isQuoteTrashExpired30Days(iq))) {
          continue;
        }
        quoteMap[iqNo] = iq;
      }
      var mergedQuotes = [];
      for (var qKey in quoteMap) {
        if (Object.prototype.hasOwnProperty.call(quoteMap, qKey)) {
          mergedQuotes.push(quoteMap[qKey]);
        }
      }
      mergedQuotes.sort(function(a, b) {
        var idA = Number(a.id) || 0;
        var idB = Number(b.id) || 0;
        if (idA !== idB) return idB - idA;
        return String(b.quote_date || b.created_at || "").localeCompare(String(a.quote_date || a.created_at || ""));
      });
      currentCloud.quotations = mergedQuotes;
    }

    // 2. 客戶名單防雙分頁互蓋安全合併（僅在前端明確刪除或移入停用區時才自雲端移除）
    var explicitDeletedCustomers = Array.isArray(req.explicit_deleted_customers) ? req.explicit_deleted_customers : [];
    var deletedCustNameSet = {};
    for (var dc = 0; dc < explicitDeletedCustomers.length; dc++) {
      var delCustName = String(explicitDeletedCustomers[dc] || "").trim().toLowerCase();
      if (delCustName) deletedCustNameSet[delCustName] = true;
    }
    var deactivatedCustNameSet = {};
    if (Array.isArray(incoming.deactivated_customers)) {
      for (var dci = 0; dci < incoming.deactivated_customers.length; dci++) {
        var deactItem = incoming.deactivated_customers[dci];
        var deactName = String((deactItem && (deactItem.cust_name || deactItem.name)) || "").trim().toLowerCase();
        if (deactName) deactivatedCustNameSet[deactName] = true;
      }
    }

    var allowEmptyKeys = Array.isArray(req.allow_empty_keys) ? req.allow_empty_keys : [];
    var protectedEmptyKeys = [];
    if (Array.isArray(incoming.customers)) {
      var existingCustomers = Array.isArray(currentCloud.customers) ? currentCloud.customers : [];
      if (incoming.customers.length === 0 && existingCustomers.length > 0 && allowEmptyKeys.indexOf("customers") === -1) {
        protectedEmptyKeys.push("customers");
      } else {
        var mergedCustMap = {};
        var mergedCustomers = [];
        for (var ic = 0; ic < incoming.customers.length; ic++) {
          var incCust = incoming.customers[ic];
          if (!incCust || typeof incCust !== "object") continue;
          var incCustKey = String(incCust.name || "").trim().toLowerCase();
          if (!incCustKey) continue;
          if (!mergedCustMap[incCustKey]) {
            mergedCustMap[incCustKey] = true;
            mergedCustomers.push(incCust);
          }
        }
        for (var ec = 0; ec < existingCustomers.length; ec++) {
          var exCust = existingCustomers[ec];
          if (!exCust || typeof exCust !== "object") continue;
          var exCustKey = String(exCust.name || "").trim().toLowerCase();
          if (!exCustKey || mergedCustMap[exCustKey]) continue;
          if (deletedCustNameSet[exCustKey] || deactivatedCustNameSet[exCustKey]) continue;
          mergedCustMap[exCustKey] = true;
          mergedCustomers.push(exCust);
        }
        currentCloud.customers = mergedCustomers;
      }
    }

    // 3. 更新該業務名下其餘標準資料表陣列（內建防空白陣列洗白既有雲端資料保護鎖）
    var listKeys = [
      "deactivated_customers",
      "drafts",
      "special_products",
      "daily_reports",
      "opportunities",
      "deals",
      "sales_forecasts"
    ];
    if (scope.isAdmin || scope.isManager) {
      listKeys.push("special_price_apps", "driver_metrics", "driver_requests");
    }
    for (var k = 0; k < listKeys.length; k++) {
      var keyName = listKeys[k];
      if (Array.isArray(incoming[keyName])) {
        var existingArr = Array.isArray(currentCloud[keyName]) ? currentCloud[keyName] : [];
        if (incoming[keyName].length === 0 && existingArr.length > 0 && allowEmptyKeys.indexOf(keyName) === -1) {
          protectedEmptyKeys.push(keyName);
          continue;
        }
        currentCloud[keyName] = incoming[keyName];
      }
    }

    // 一般業務不可直接覆寫專案申請單審核狀態／主管審核紀錄／已通過單據，亦不可竄改領先指標目標或審核狀態
    if (!scope.isAdmin && !scope.isManager) {
      if (Array.isArray(incoming.special_price_apps)) {
        var existingSpApps = Array.isArray(currentCloud.special_price_apps) ? currentCloud.special_price_apps : [];
        if (incoming.special_price_apps.length === 0 && existingSpApps.length > 0 && allowEmptyKeys.indexOf("special_price_apps") === -1) {
          protectedEmptyKeys.push("special_price_apps");
        } else {
          var existingSpMap = {};
          for (var es = 0; es < existingSpApps.length; es++) {
            var eSp = existingSpApps[es];
            if (eSp && eSp.id !== undefined && eSp.id !== null) {
              existingSpMap[String(eSp.id)] = eSp;
            }
          }
          var allowedSalesStatuses = ["草稿", "審核中", "已取消"];
          var mergedSpApps = [];
          var seenSpIds = {};
          // 先強制保留雲端原本已通過核准之申請單（一般業務不可修改或刪除）
          for (var ap = 0; ap < existingSpApps.length; ap++) {
            var apObj = existingSpApps[ap];
            if (apObj && apObj.review_status === "已通過") {
              mergedSpApps.push(apObj);
              if (apObj.id !== undefined && apObj.id !== null) {
                seenSpIds[String(apObj.id)] = true;
              }
            }
          }
          var nowSpIso = new Date().toISOString();
          for (var is = 0; is < incoming.special_price_apps.length; is++) {
            var incSp = incoming.special_price_apps[is];
            if (!incSp || typeof incSp !== "object") continue;
            var spIdStr = (incSp.id !== undefined && incSp.id !== null) ? String(incSp.id) : "";
            if (spIdStr && seenSpIds[spIdStr]) {
              continue;
            }
            var prevSp = spIdStr ? (existingSpMap[spIdStr] || null) : null;
            if (prevSp && prevSp.review_status === "已通過") {
              continue;
            }
            var reqStatus = String(incSp.review_status || "草稿").trim();
            var safeStatus = allowedSalesStatuses.indexOf(reqStatus) !== -1
              ? reqStatus
              : (prevSp && prevSp.review_status ? prevSp.review_status : "草稿");
            var safeItems = Array.isArray(incSp.items)
              ? incSp.items.map(function(it, idx) {
                  var prevIt = (prevSp && Array.isArray(prevSp.items) && prevSp.items[idx]) ? prevSp.items[idx] : null;
                  return Object.assign({}, it || {}, {
                    approved_price: prevIt && prevIt.approved_price !== undefined ? prevIt.approved_price : ""
                  });
                })
              : [];
            var safeSp = Object.assign({}, incSp, {
              applicant_sales: targetSales,
              review_status: safeStatus,
              reviewer_name: prevSp ? String(prevSp.reviewer_name || "") : "",
              reviewer_comment: prevSp ? String(prevSp.reviewer_comment || "") : "",
              reviewed_at: prevSp ? String(prevSp.reviewed_at || "") : "",
              submitted_at: (safeStatus === "審核中")
                ? ((prevSp && prevSp.submitted_at) ? String(prevSp.submitted_at) : nowSpIso)
                : (prevSp && prevSp.submitted_at ? String(prevSp.submitted_at) : ""),
              items: safeItems
            });
            mergedSpApps.push(safeSp);
            if (spIdStr) seenSpIds[spIdStr] = true;
          }
          currentCloud.special_price_apps = mergedSpApps;
        }
      }
      if (Array.isArray(incoming.driver_metrics)) {
        var existingMetrics = Array.isArray(currentCloud.driver_metrics) ? currentCloud.driver_metrics : [];
        if (existingMetrics.length > 0) {
          var nextMetrics = existingMetrics.map(function(em) { return Object.assign({}, em); });
          for (var mi = 0; mi < incoming.driver_metrics.length; mi++) {
            var incM = incoming.driver_metrics[mi];
            if (!incM) continue;
            var matchedMetric = null;
            for (var ei = 0; ei < nextMetrics.length; ei++) {
              if ((incM.id && String(nextMetrics[ei].id) === String(incM.id)) ||
                  (incM.product_line && nextMetrics[ei].product_line === incM.product_line)) {
                matchedMetric = nextMetrics[ei];
                break;
              }
            }
            if (matchedMetric) {
              var newActual = Number(incM.actual_val);
              if (!isNaN(newActual) && newActual >= 0) {
                matchedMetric.actual_val = newActual;
                var tgtVal = Number(matchedMetric.target_val) || 0;
                var pct = tgtVal > 0 ? Math.round((newActual / tgtVal) * 1000) / 10 : 0;
                matchedMetric.rate_pct = pct;
                if (pct >= 100) {
                  matchedMetric.traffic_light = "green";
                  matchedMetric.light_text = "達標";
                  matchedMetric.bar_class = "bar-success";
                } else if (pct >= 80) {
                  matchedMetric.traffic_light = "yellow";
                  matchedMetric.light_text = "預警";
                  matchedMetric.bar_class = "bar-warning";
                } else {
                  matchedMetric.traffic_light = "red";
                  matchedMetric.light_text = "未達標";
                  matchedMetric.bar_class = "bar-danger";
                }
              }
            }
          }
          currentCloud.driver_metrics = nextMetrics;
        }
      }

      if (Array.isArray(incoming.driver_requests)) {
        var existingReqs = Array.isArray(currentCloud.driver_requests) ? currentCloud.driver_requests : [];
        var existingReqIds = {};
        for (var er = 0; er < existingReqs.length; er++) {
          if (existingReqs[er] && existingReqs[er].id !== undefined) {
            existingReqIds[String(existingReqs[er].id)] = true;
          }
        }
        var mergedReqs = existingReqs.slice();
        for (var ir = 0; ir < incoming.driver_requests.length; ir++) {
          var incR = incoming.driver_requests[ir];
          if (!incR || incR.id === undefined) continue;
          var rId = String(incR.id);
          if (!existingReqIds[rId]) {
            var safeReq = Object.assign({}, incR, {
              sales_name: targetSales,
              review_status: "待審核",
              reviewer_name: "",
              reviewer_comment: "",
              reviewed_at: ""
            });
            mergedReqs.push(safeReq);
            existingReqIds[rId] = true;
          }
        }
        currentCloud.driver_requests = mergedReqs;
      }
    }

    if (incoming.personal_price_history && typeof incoming.personal_price_history === "object" && !Array.isArray(incoming.personal_price_history)) {
      var prevHist = (currentCloud.personal_price_history && typeof currentCloud.personal_price_history === "object" && !Array.isArray(currentCloud.personal_price_history))
        ? Object.assign({}, currentCloud.personal_price_history)
        : {};
      var incomingHistKeys = Object.keys(incoming.personal_price_history);
      for (var hk = 0; hk < incomingHistKeys.length; hk++) {
        var mKey = String(incomingHistKeys[hk] || "").trim().toUpperCase();
        if (!mKey) continue;
        var incArr = incoming.personal_price_history[incomingHistKeys[hk]];
        if (!Array.isArray(incArr) || incArr.length === 0) continue;
        var oldArr = Array.isArray(prevHist[mKey]) ? prevHist[mKey].slice() : [];
        var seenYears = {};
        for (var oy = 0; oy < oldArr.length; oy++) {
          if (oldArr[oy] && oldArr[oy].year) seenYears[String(oldArr[oy].year)] = oy;
        }
        for (var iy = 0; iy < incArr.length; iy++) {
          var rec = incArr[iy];
          if (!rec || !rec.year) continue;
          var ry = String(rec.year);
          if (seenYears[ry] === undefined) {
            oldArr.push({
              year: ry,
              list_price: Number(rec.list_price) || 0,
              dealer_price: Number(rec.dealer_price) || 0,
              updated_at: String(rec.updated_at || new Date().toISOString())
            });
            seenYears[ry] = oldArr.length - 1;
          }
        }
        prevHist[mKey] = oldArr;
      }
      currentCloud.personal_price_history = prevHist;
    }

    if (targetSales === auth.salesName && incoming.quotation_prefs && typeof incoming.quotation_prefs === "object") {
      var prefKeys = [
        "supplier_info",
        "tax_rate",
        "round_digits",
        "round_mode",
        "customer_sort_mode",
        "quote_terms",
        "default_rows"
      ];
      var prevPrefs = (currentCloud.quotation_prefs && typeof currentCloud.quotation_prefs === "object")
        ? Object.assign({}, currentCloud.quotation_prefs)
        : {};
      for (var pk = 0; pk < prefKeys.length; pk++) {
        var prefKey = prefKeys[pk];
        if (!Object.prototype.hasOwnProperty.call(incoming.quotation_prefs, prefKey)) continue;
        var rawPrefVal = incoming.quotation_prefs[prefKey];
        if (rawPrefVal === undefined || rawPrefVal === null) continue;
        var strPrefVal = String(rawPrefVal).trim();
        if (strPrefVal === "") continue;
        prevPrefs[prefKey] = rawPrefVal;
      }
      currentCloud.quotation_prefs = prevPrefs;
    }

    currentCloud.owner_sales = targetSales;
    currentCloud.updated_at = new Date().toISOString();
    currentCloud.updated_by_email = auth.email;

    writeJsonFileInFolder(folders.salesFolder, safeFile, currentCloud);

    // 若管理員同步更新共用系統設定，一併寫入共用設定檔
    if (auth.role === "admin" && incoming.shared_settings && typeof incoming.shared_settings === "object") {
      var curSettings = readJsonFileInFolder(folders.sharedFolder, "system_settings.json", {});
      for (var sk in incoming.shared_settings) {
        if (Object.prototype.hasOwnProperty.call(incoming.shared_settings, sk)) {
          curSettings[sk] = incoming.shared_settings[sk];
        }
      }
      curSettings.updated_at = new Date().toISOString();
      writeJsonFileInFolder(folders.sharedFolder, "system_settings.json", curSettings);
    }

    return createJsonOutput({
      status: "ok",
      target_sales: targetSales,
      reassigned_quotes: reassignedQuotes,
      protected_empty_keys: protectedEmptyKeys,
      saved_at: currentCloud.updated_at,
      msg: "已安全同步儲存至 Google 雲端硬碟（" + folders.rootName + "）"
    });
  } finally {
    lock.releaseLock();
  }
}

/**
 * 管理員專用：初始化上傳標準產品牌價庫與業務基準資料至正式雲端資料庫資料夾
 */
function handleAdminSeedSharedData(auth, req) {
  if (auth.role !== "admin") {
    return createJsonOutput({
      status: "error",
      code: 403,
      msg: "[權限不足] 僅限系統管理員可執行共用基準資料初始化。"
    });
  }

  var lock = LockService.getScriptLock();
  if (!lock.tryLock(20000)) {
    return createJsonOutput({
      status: "error",
      code: 429,
      msg: "[系統忙碌] 雲端鎖定排隊中，請稍候再試。"
    });
  }

  try {
    var folders = ensureCloudFolderStructure();
    var prodCount = 0;
    if (Array.isArray(req.products) && req.products.length > 0) {
      prodCount = req.products.length;
      writeJsonFileInFolder(folders.sharedFolder, "products_master.json", {
        updated_at: new Date().toISOString(),
        updated_by: auth.email,
        count: prodCount,
        products: req.products
      });
      CacheService.getScriptCache().remove("products_master_ver");
      getProductsMasterVersion_(folders.sharedFolder, true);
    }

    if (req.shared_settings && typeof req.shared_settings === "object") {
      writeJsonFileInFolder(folders.sharedFolder, "system_settings.json", req.shared_settings);
    }

    var seededSalesCount = 0;
    if (req.sales_seed_map && typeof req.sales_seed_map === "object") {
      for (var sName in req.sales_seed_map) {
        if (Object.prototype.hasOwnProperty.call(req.sales_seed_map, sName)) {
          var sFile = sanitizeSalesFileName(sName);
          // 安全保護：若雲端已有該業務檔案且未勾選強制覆寫，僅在檔案不存在時建立初始副本
          var alreadyExists = folders.salesFolder.getFilesByName(sFile).hasNext();
          if (!alreadyExists || req.overwrite_existing === true) {
            var bucket = createEmptySalesBucket(sName);
            var src = req.sales_seed_map[sName] || {};
            if (Array.isArray(src.customers)) bucket.customers = src.customers;
            if (Array.isArray(src.quotations)) bucket.quotations = src.quotations;
            if (Array.isArray(src.drafts)) bucket.drafts = src.drafts;
            if (Array.isArray(src.special_products)) bucket.special_products = src.special_products;
            if (Array.isArray(src.daily_reports)) bucket.daily_reports = src.daily_reports;
            if (Array.isArray(src.deals)) bucket.deals = src.deals;
            writeJsonFileInFolder(folders.salesFolder, sFile, bucket);
            seededSalesCount++;
          }
        }
      }
    }

    return createJsonOutput({
      status: "ok",
      root_folder: folders.rootName,
      product_count: prodCount,
      seeded_sales_count: seededSalesCount,
      msg: "已完成正式雲端資料庫初始化（產品 " + prodCount + " 筆，業務個人庫 " + seededSalesCount + " 位）。"
    });
  } finally {
    lock.releaseLock();
  }
}

/**
 * 管理員／主管專用：上傳聚合後之 ERP 三表（發票實績、整年銷售、客戶注文殘）統計底數
 */
function handleAdminUploadForecastBase(auth, req) {
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(20000)) {
    return createJsonOutput({
      status: "error",
      code: 429,
      msg: "[系統忙碌] 雲端鎖定排隊中，請稍候再試。"
    });
  }

  try {
    var props = PropertiesService.getScriptProperties();
    var folders = ensureCloudFolderStructure();
    var existingSettings = readJsonFileInFolder(folders.sharedFolder, "system_settings.json", {});
    var liveRoster = readFullRosterFromRegionalSheets(props, { useCache: true });
    var liveSettings = buildSharedSettingsFromRoster(existingSettings, liveRoster);
    var scope = getUserAuthorizedScope(auth, liveSettings);

    if (!scope.isAdmin && !scope.isManager) {
      return createJsonOutput({
        status: "error",
        code: 403,
        msg: "[權限不足] 僅限主管或管理員可更新業績預測 ERP 實績與注文殘底數。"
      });
    }

    var baseObj = req.forecast_base || {};
    var incomingBySales = (baseObj.base_by_sales && typeof baseObj.base_by_sales === "object") ? baseObj.base_by_sales : {};
    var existingForecast = readJsonFileInFolder(folders.sharedFolder, "erp_actuals_and_backlog.json", null);
    var finalBySales = {};

    if (scope.isAdmin) {
      finalBySales = incomingBySales;
    } else {
      // 區域主管僅可更新本人轄區業務之 ERP 底數，保留其他區域原有資料
      if (existingForecast && existingForecast.base_by_sales && typeof existingForecast.base_by_sales === "object") {
        for (var exKey in existingForecast.base_by_sales) {
          if (Object.prototype.hasOwnProperty.call(existingForecast.base_by_sales, exKey)) {
            finalBySales[exKey] = existingForecast.base_by_sales[exKey];
          }
        }
      }
      for (var inKey in incomingBySales) {
        if (Object.prototype.hasOwnProperty.call(incomingBySales, inKey)) {
          if (getSalespersonRegionInSettings(inKey, liveSettings) === scope.region) {
            finalBySales[inKey] = incomingBySales[inKey];
          }
        }
      }
    }

    var toSave = {
      updated_at: new Date().toISOString(),
      updated_by: auth.email,
      reference_month: String(baseObj.reference_month || (existingForecast && existingForecast.reference_month) || ""),
      summary: scope.isAdmin ? (baseObj.summary || {}) : ((existingForecast && existingForecast.summary) || baseObj.summary || {}),
      base_by_sales: finalBySales
    };
    writeJsonFileInFolder(folders.sharedFolder, "erp_actuals_and_backlog.json", toSave);
    return createJsonOutput({
      status: "ok",
      updated_at: toSave.updated_at,
      msg: scope.isAdmin ? "已將 ERP 三表歸戶底數同步至雲端資料庫。" : ("已將「" + scope.region + "」轄區 ERP 三表歸戶底數同步至雲端資料庫。")
    });
  } finally {
    lock.releaseLock();
  }
}

/**
 * 管理員專用：批次匯入並更新全公司共用「公司發行牌價表」(products_master.json)
 */
function handleAdminUploadProductsMaster(auth, req) {
  if (auth.role !== "admin") {
    return createJsonOutput({
      status: "error",
      code: 403,
      msg: "[權限不足] 僅限系統管理員可更新全公司發行標準牌價表。"
    });
  }

  var products = req.products;
  if (!Array.isArray(products) || products.length === 0) {
    return createJsonOutput({
      status: "error",
      code: 400,
      msg: "[資料防呆] 禁止上傳空白的公司發行牌價表。"
    });
  }

  var lock = LockService.getScriptLock();
  if (!lock.tryLock(20000)) {
    return createJsonOutput({
      status: "error",
      code: 429,
      msg: "[系統忙碌] 雲端鎖定排隊中，請稍候再試。"
    });
  }

  try {
    var folders = ensureCloudFolderStructure();
    var nowIso = new Date().toISOString();
    var priceYear = normalizeSnapshotYear_(req.price_year || new Date().getFullYear());
    var archivedPrevYear = "";

    // 若管理員要求覆蓋前先自動封存現行版本，先寫入歷年牌價快照檔
    if (req.archive_previous_year) {
      var prevYearNorm = normalizeSnapshotYear_(req.archive_previous_year);
      if (prevYearNorm) {
        var existingMaster = readJsonFileInFolder(folders.sharedFolder, "products_master.json", null);
        if (existingMaster && Array.isArray(existingMaster.products) && existingMaster.products.length > 0) {
          var snapStorePrev = readJsonFileInFolder(folders.sharedFolder, PRICE_SNAPSHOTS_FILE_NAME, {
            current_year: prevYearNorm,
            updated_at: nowIso,
            snapshots: {}
          });
          if (!snapStorePrev.snapshots || typeof snapStorePrev.snapshots !== "object") snapStorePrev.snapshots = {};
          var slimPrev = buildSlimPriceSnapshotItems_(existingMaster.products);
          snapStorePrev.snapshots[prevYearNorm] = {
            year: prevYearNorm,
            label: prevYearNorm + "年度牌價",
            updated_at: nowIso,
            updated_by: auth.email,
            count: slimPrev.count,
            items: slimPrev.items
          };
          snapStorePrev.updated_at = nowIso;
          if (priceYear) snapStorePrev.current_year = priceYear;
          writeJsonFileInFolder(folders.sharedFolder, PRICE_SNAPSHOTS_FILE_NAME, snapStorePrev);
          CacheService.getScriptCache().remove("price_snapshots_ver");
          getPriceSnapshotsVersion_(folders.sharedFolder, true);
          archivedPrevYear = prevYearNorm;
        }
      }
    }

    writeJsonFileInFolder(folders.sharedFolder, "products_master.json", {
      updated_at: nowIso,
      updated_by: auth.email,
      price_year: priceYear,
      count: products.length,
      products: products
    });
    CacheService.getScriptCache().remove("products_master_ver");
    var refreshedProdVer = getProductsMasterVersion_(folders.sharedFolder, true);
    return createJsonOutput({
      status: "ok",
      root_folder: folders.rootName,
      product_count: products.length,
      price_year: priceYear,
      archived_previous_year: archivedPrevYear,
      products_version: refreshedProdVer,
      updated_at: nowIso,
      msg: "已將公司發行牌價表（共 " + products.length + " 筆）同步寫入正式雲端資料庫。" + (archivedPrevYear ? "（已自動封存 " + archivedPrevYear + " 年度牌價）" : "")
    });
  } finally {
    lock.releaseLock();
  }
}

/**
 * 所有已登入人員可讀取：歷年公司發行牌價年度快照（供年度漲跌對比與報價提醒）
 */
function handleGetPriceSnapshots(auth, req) {
  var folders = ensureCloudFolderStructure();
  var ver = getPriceSnapshotsVersion_(folders.sharedFolder, false);
  var knownVer = String(req.known_version || "").trim();
  if (ver && knownVer && knownVer === ver) {
    return createJsonOutput({
      status: "ok",
      unchanged: true,
      version: ver
    });
  }
  var snapStore = readJsonFileInFolder(folders.sharedFolder, PRICE_SNAPSHOTS_FILE_NAME, {
    current_year: "",
    updated_at: "",
    snapshots: {}
  });
  return createJsonOutput({
    status: "ok",
    unchanged: false,
    version: ver,
    current_year: String(snapStore.current_year || ""),
    updated_at: String(snapStore.updated_at || ""),
    snapshots: (snapStore.snapshots && typeof snapStore.snapshots === "object") ? snapStore.snapshots : {}
  });
}

/**
 * 管理員專用：封存現行或指定補匯入之歷年公司發行牌價年度快照
 */
function handleAdminArchivePriceSnapshot(auth, req) {
  if (auth.role !== "admin") {
    return createJsonOutput({
      status: "error",
      code: 403,
      msg: "[權限不足] 僅限系統管理員可封存或補匯入歷年牌價表。"
    });
  }
  var year = normalizeSnapshotYear_(req.year);
  if (!year) {
    return createJsonOutput({
      status: "error",
      code: 400,
      msg: "[資料防呆] 請輸入有效的四位數西元年度（例如 2026）。"
    });
  }
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(20000)) {
    return createJsonOutput({
      status: "error",
      code: 429,
      msg: "[系統忙碌] 雲端鎖定排隊中，請稍候再試。"
    });
  }
  try {
    var folders = ensureCloudFolderStructure();
    var nowIso = new Date().toISOString();
    var snapStore = readJsonFileInFolder(folders.sharedFolder, PRICE_SNAPSHOTS_FILE_NAME, {
      current_year: "",
      updated_at: nowIso,
      snapshots: {}
    });
    if (!snapStore.snapshots || typeof snapStore.snapshots !== "object") snapStore.snapshots = {};

    var itemsObj = {};
    var count = 0;
    if (req.items && typeof req.items === "object" && !Array.isArray(req.items)) {
      var rawKeys = Object.keys(req.items);
      for (var i = 0; i < rawKeys.length; i++) {
        var mk = String(rawKeys[i] || "").trim().toUpperCase();
        var pair = req.items[rawKeys[i]];
        if (!mk || !Array.isArray(pair) || pair.length < 2) continue;
        var lp = Math.round(Number(pair[0]) || 0);
        var dp = Math.round(Number(pair[1]) || 0);
        if (lp <= 0 && dp <= 0) continue;
        itemsObj[mk] = [lp, dp];
        count++;
      }
    } else if (Array.isArray(req.products) && req.products.length > 0) {
      var slim = buildSlimPriceSnapshotItems_(req.products);
      itemsObj = slim.items;
      count = slim.count;
    } else {
      var master = readJsonFileInFolder(folders.sharedFolder, "products_master.json", null);
      if (!master || !Array.isArray(master.products) || master.products.length === 0) {
        return createJsonOutput({
          status: "error",
          code: 400,
          msg: "[資料防呆] 雲端目前沒有可封存的公司發行牌價表。"
        });
      }
      var slimMaster = buildSlimPriceSnapshotItems_(master.products);
      itemsObj = slimMaster.items;
      count = slimMaster.count;
    }

    if (count === 0) {
      return createJsonOutput({
        status: "error",
        code: 400,
        msg: "[資料防呆] 無有效的牌價或經銷價資料可供封存。"
      });
    }

    snapStore.snapshots[year] = {
      year: year,
      label: String(req.label || (year + "年度牌價")).trim(),
      updated_at: nowIso,
      updated_by: auth.email,
      count: count,
      items: itemsObj
    };
    snapStore.updated_at = nowIso;
    if (req.set_as_current_year) {
      snapStore.current_year = year;
    }
    writeJsonFileInFolder(folders.sharedFolder, PRICE_SNAPSHOTS_FILE_NAME, snapStore);
    CacheService.getScriptCache().remove("price_snapshots_ver");
    var refreshedVer = getPriceSnapshotsVersion_(folders.sharedFolder, true);
    return createJsonOutput({
      status: "ok",
      year: year,
      count: count,
      version: refreshedVer,
      updated_at: nowIso,
      msg: "已封存 " + year + " 年度公司牌價快照（共 " + count + " 筆）。"
    });
  } finally {
    lock.releaseLock();
  }
}

/**
 * 管理員專用：刪除指定年度之公司牌價快照
 */
function handleAdminDeletePriceSnapshot(auth, req) {
  if (auth.role !== "admin") {
    return createJsonOutput({
      status: "error",
      code: 403,
      msg: "[權限不足] 僅限系統管理員可刪除歷年牌價快照。"
    });
  }
  var year = normalizeSnapshotYear_(req.year);
  if (!year) {
    return createJsonOutput({
      status: "error",
      code: 400,
      msg: "[資料防呆] 無效的年度參數。"
    });
  }
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(20000)) {
    return createJsonOutput({
      status: "error",
      code: 429,
      msg: "[系統忙碌] 雲端鎖定排隊中，請稍候再試。"
    });
  }
  try {
    var folders = ensureCloudFolderStructure();
    var nowIso = new Date().toISOString();
    var snapStore = readJsonFileInFolder(folders.sharedFolder, PRICE_SNAPSHOTS_FILE_NAME, {
      current_year: "",
      updated_at: nowIso,
      snapshots: {}
    });
    if (snapStore.snapshots && Object.prototype.hasOwnProperty.call(snapStore.snapshots, year)) {
      delete snapStore.snapshots[year];
      snapStore.updated_at = nowIso;
      writeJsonFileInFolder(folders.sharedFolder, PRICE_SNAPSHOTS_FILE_NAME, snapStore);
      CacheService.getScriptCache().remove("price_snapshots_ver");
    }
    var refreshedVer = getPriceSnapshotsVersion_(folders.sharedFolder, true);
    return createJsonOutput({
      status: "ok",
      year: year,
      version: refreshedVer,
      msg: "已刪除 " + year + " 年度牌價快照。"
    });
  } finally {
    lock.releaseLock();
  }
}

/**
 * 將特定區域的在職、停用與管理員保護列完整寫入對應的 Google 試算表分頁（第 2 列起覆寫並清除多餘舊列）
 */
function writeRegionSheetRows(sheet, protectedAdminRows, activeRows, deactivatedRows) {
  var todayStr = Utilities.formatDate(new Date(), "Asia/Taipei", "yyyy-MM-dd");
  var colCount = REGIONAL_SHEET_HEADERS.length;
  var rows = [];

  for (var p = 0; p < protectedAdminRows.length; p++) {
    var pa = protectedAdminRows[p];
    rows.push([
      pa[0] || "",
      pa[1] || "系統管理員",
      pa[2] || "管理員",
      pa[3] || "",
      pa[4] || "在職",
      pa[5] || todayStr,
      pa[6] || "主管"
    ]);
  }

  for (var i = 0; i < activeRows.length; i++) {
    var act = activeRows[i];
    rows.push([
      String(act.email || "").trim().toLowerCase(),
      String(act.name || "").trim(),
      act.isManager ? "主管" : "",
      act.group || "",
      "在職",
      todayStr,
      normalizeCloudDuty(act.duty, act.name)
    ]);
  }

  for (var j = 0; j < deactivatedRows.length; j++) {
    var deact = deactivatedRows[j];
    rows.push([
      String(deact.email || "").trim().toLowerCase(),
      String(deact.name || "").trim(),
      "停用",
      deact.group || "",
      "停用",
      deact.deactivated_at || todayStr,
      normalizeCloudDuty(deact.duty, deact.name)
    ]);
  }

  sheet.getRange(1, 1, 1, colCount).setValues([REGIONAL_SHEET_HEADERS]);
  if (sheet.getFrozenRows() < 1) {
    sheet.setFrozenRows(1);
  }

  var existingLastRow = sheet.getLastRow();
  if (rows.length > 0) {
    sheet.getRange(2, 1, rows.length, colCount).setValues(rows);
  }
  if (existingLastRow > rows.length + 1) {
    sheet.getRange(rows.length + 2, 1, existingLastRow - (rows.length + 1), Math.max(sheet.getLastColumn(), colCount)).clearContent();
  }
}

/**
 * 儲存業務人員分區名冊、停用名單與管理權限設定（直接雙向寫回 Google 白名單試算表「北區 / 中區 / 南區」分頁）
 */
function handleSaveSalespersonsRoster(auth, req) {
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(20000)) {
    return createJsonOutput({
      status: "error",
      code: 429,
      msg: "[系統忙碌] 雲端鎖定排隊中，請稍候再試。"
    });
  }

  try {
    var props = PropertiesService.getScriptProperties();
    var folders = ensureCloudFolderStructure();
    var existingSettings = readJsonFileInFolder(folders.sharedFolder, "system_settings.json", {});
    var liveRoster = readFullRosterFromRegionalSheets(props);
    var liveSettings = buildSharedSettingsFromRoster(existingSettings, liveRoster);
    var scope = getUserAuthorizedScope(auth, liveSettings);

    if (!scope.isAdmin && !scope.isManager) {
      return createJsonOutput({
        status: "error",
        code: 403,
        msg: "[權限不足] 僅限系統管理員或具數據管理權限之區域主管可維護人員名冊。"
      });
    }

    var incomingActiveRaw = Array.isArray(req.salespersons_order) ? req.salespersons_order : [];
    var incomingDeactRaw = Array.isArray(req.deactivated_salespersons) ? req.deactivated_salespersons : [];
    var incomingMgrRaw = Array.isArray(req.manager_sales) ? req.manager_sales : [];

    var seenNames = {};

    if (scope.isAdmin) {
      var reqMgrMap = {};
      for (var m = 0; m < incomingMgrRaw.length; m++) {
        var mName = String(incomingMgrRaw[m] || "").trim();
        if (mName) reqMgrMap[mName] = true;
      }

      var activeByRegion = { "北區": [], "中區": [], "南區": [] };
      var deactByRegion = { "北區": [], "中區": [], "南區": [] };
      var totalActiveCount = 0;

      for (var i = 0; i < incomingActiveRaw.length; i++) {
        var normAct = normalizeRosterEntry(incomingActiveRaw[i], "北區");
        if (!normAct.name || seenNames[normAct.name]) continue;
        seenNames[normAct.name] = true;
        normAct.isManager = !!(normAct.isManager || reqMgrMap[normAct.name]);
        activeByRegion[normAct.region].push(normAct);
        totalActiveCount++;
      }

      if (totalActiveCount === 0) {
        return createJsonOutput({
          status: "error",
          code: 400,
          msg: "[資料防呆] 全系統至少需保留一名在職業務人員。"
        });
      }

      for (var j = 0; j < incomingDeactRaw.length; j++) {
        var normDeact = normalizeRosterEntry(incomingDeactRaw[j], "北區");
        if (!normDeact.name || seenNames[normDeact.name]) continue;
        seenNames[normDeact.name] = true;
        normDeact.isManager = false;
        if (!normDeact.deactivated_at) {
          normDeact.deactivated_at = Utilities.formatDate(new Date(), "Asia/Taipei", "yyyy-MM-dd");
        }
        deactByRegion[normDeact.region].push(normDeact);
      }

      for (var rIdx = 0; rIdx < REGIONAL_SHEET_NAMES.length; rIdx++) {
        var regKey = REGIONAL_SHEET_NAMES[rIdx];
        writeRegionSheetRows(
          liveRoster.sheets[regKey],
          liveRoster.protectedAdminRowsByRegion[regKey] || [],
          activeByRegion[regKey],
          deactByRegion[regKey]
        );
      }
    } else {
      // 嚴格落實選項 A：非管理員主管強制鎖定在自己所屬區域分頁，絕不碰另外兩區與主管權限
      var myRegion = scope.region;
      var existingMgrMap = {};
      for (var em = 0; em < liveRoster.manager_sales.length; em++) {
        existingMgrMap[String(liveRoster.manager_sales[em] || "").trim()] = true;
      }

      var myActive = [];
      for (var a = 0; a < incomingActiveRaw.length; a++) {
        var rawAct = incomingActiveRaw[a];
        if (!rawAct || !rawAct.name) continue;
        if (rawAct.region && normalizeCloudRegion(rawAct.region) !== myRegion) continue;
        var normMyAct = normalizeRosterEntry(rawAct, myRegion);
        normMyAct.region = myRegion;
        if (!normMyAct.name || seenNames[normMyAct.name]) continue;
        seenNames[normMyAct.name] = true;
        normMyAct.isManager = !!existingMgrMap[normMyAct.name];
        myActive.push(normMyAct);
      }

      if (myActive.length === 0) {
        return createJsonOutput({
          status: "error",
          code: 400,
          msg: "[資料防呆] 「" + myRegion + "」至少需保留一名在職業務人員。"
        });
      }

      var myDeact = [];
      for (var d = 0; d < incomingDeactRaw.length; d++) {
        var rawDeact = incomingDeactRaw[d];
        if (!rawDeact || !rawDeact.name) continue;
        if (rawDeact.region && normalizeCloudRegion(rawDeact.region) !== myRegion) continue;
        var normMyDeact = normalizeRosterEntry(rawDeact, myRegion);
        normMyDeact.region = myRegion;
        if (!normMyDeact.name || seenNames[normMyDeact.name]) continue;
        if (existingMgrMap[normMyDeact.name]) {
          return createJsonOutput({
            status: "error",
            code: 403,
            msg: "[權限受限] 區域主管不可停用具數據管理權限之人員（" + normMyDeact.name + "），請聯絡系統管理員處理。"
          });
        }
        seenNames[normMyDeact.name] = true;
        normMyDeact.isManager = false;
        if (!normMyDeact.deactivated_at) {
          normMyDeact.deactivated_at = Utilities.formatDate(new Date(), "Asia/Taipei", "yyyy-MM-dd");
        }
        myDeact.push(normMyDeact);
      }

      writeRegionSheetRows(
        liveRoster.sheets[myRegion],
        liveRoster.protectedAdminRowsByRegion[myRegion] || [],
        myActive,
        myDeact
      );
    }

    // 遞增白名單快取版號，並重讀剛寫完的 Google 試算表作為唯一真相回傳給前端
    CacheService.getScriptCache().put("whitelist_rev", String(Date.now()), 21600);
    var freshRoster = readFullRosterFromRegionalSheets(props);
    var updatedSettings = buildSharedSettingsFromRoster(existingSettings, freshRoster);
    updatedSettings.updated_at = new Date().toISOString();
    updatedSettings.updated_by = auth.salesName;

    writeJsonFileInFolder(folders.sharedFolder, "system_settings.json", updatedSettings);

    return createJsonOutput({
      status: "ok",
      msg: "已直接寫回 Google 試算表（北／中／南區分頁）並同步更新登入白名單。",
      shared_settings: updatedSettings
    });
  } finally {
    lock.releaseLock();
  }
}

/**
 * 業務資料交接（支援離職整批交接 & 在職指定客戶交接；做法 3：可勾選移出原業務正常名單並保留來源歷史報價）
 */
function handleHandoverSalesData(auth, req) {
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(20000)) {
    return createJsonOutput({
      status: "error",
      code: 429,
      msg: "[系統忙碌] 雲端鎖定排隊中，請稍候再試。"
    });
  }

  try {
    var props = PropertiesService.getScriptProperties();
    var folders = ensureCloudFolderStructure();
    var existingSettings = readJsonFileInFolder(folders.sharedFolder, "system_settings.json", {});
    var liveRoster = readFullRosterFromRegionalSheets(props, { useCache: true });
    var sharedSettings = buildSharedSettingsFromRoster(existingSettings, liveRoster);
    var scope = getUserAuthorizedScope(auth, sharedSettings);

    if (!scope.isAdmin && !scope.isManager) {
      return createJsonOutput({
        status: "error",
        code: 403,
        msg: "[權限不足] 僅限系統管理員或授權區域主管可執行資料交接。"
      });
    }

    var sourceSales = String(req.source_sales || "").trim();
    var targetSales = String(req.target_sales || "").trim();
    if (!sourceSales || !targetSales || sourceSales === targetSales) {
      return createJsonOutput({
        status: "error",
        code: 400,
        msg: "[參數錯誤] 請選擇不同的移交來源業務與接手目標業務。"
      });
    }

    var activeList = Array.isArray(sharedSettings.salespersons_order) ? sharedSettings.salespersons_order : [];
    var targetIsActive = false;
    for (var ti = 0; ti < activeList.length; ti++) {
      if (activeList[ti] && String(activeList[ti].name || "").trim() === targetSales) {
        targetIsActive = true;
        break;
      }
    }
    if (activeList.length > 0 && !targetIsActive) {
      return createJsonOutput({
        status: "error",
        code: 400,
        msg: "[防呆攔截] 接手目標業務必須是在職人員（不可交接給停用人員）。"
      });
    }

    if (!scope.isAdmin) {
      var srcReg = getSalespersonRegionInSettings(sourceSales, sharedSettings);
      var dstReg = getSalespersonRegionInSettings(targetSales, sharedSettings);
      if (srcReg !== scope.region || dstReg !== scope.region) {
        return createJsonOutput({
          status: "error",
          code: 403,
          msg: "[跨區禁止] 區域主管僅可於「" + scope.region + "」轄區內部執行資料交接。"
        });
      }
    }

    var mode = req.mode === "customers" ? "customers" : "all";
    var selectedNames = Array.isArray(req.selected_customer_names)
      ? req.selected_customer_names.map(function(s) { return String(s || "").trim(); }).filter(function(s) { return s.length > 0; })
      : [];
    if (mode === "customers" && selectedNames.length === 0) {
      return createJsonOutput({
        status: "error",
        code: 400,
        msg: "[資料防呆] 請至少勾選一筆要交接的客戶名稱。"
      });
    }

    var selectedSet = {};
    for (var si = 0; si < selectedNames.length; si++) {
      selectedSet[selectedNames[si].toLowerCase()] = true;
    }

    function matchesCustomer(nameVal) {
      if (mode === "all") return true;
      var clean = String(nameVal || "").trim().toLowerCase();
      return clean ? !!selectedSet[clean] : false;
    }

    var includeCustomers = req.include_customers !== false;
    var includeQuotations = req.include_quotations !== false;
    var includeDealsReports = req.include_deals_and_reports !== false;
    var includeSpecialProducts = (mode === "all") && (req.include_special_products !== false);
    var deactivateSourceCustomers = !!req.deactivate_source_customers;

    var sourceFile = sanitizeSalesFileName(sourceSales);
    var targetFile = sanitizeSalesFileName(targetSales);
    var sourceBucket = readJsonFileInFolder(folders.salesFolder, sourceFile, createEmptySalesBucket(sourceSales));
    var targetBucket = readJsonFileInFolder(folders.salesFolder, targetFile, createEmptySalesBucket(targetSales));
    var nowIso = new Date().toISOString();

    var cntCust = 0;
    var cntQuotes = 0;
    var cntDeals = 0;
    var cntReports = 0;
    var cntProducts = 0;
    var deactivatedOnSourceCount = 0;
    var transferredCustKeys = {};

    // 1. 交接客戶名冊（絕不覆蓋接手人既有同名客戶，自動跳過重複）
    if (includeCustomers) {
      if (!Array.isArray(targetBucket.customers)) targetBucket.customers = [];
      var targetCustMap = {};
      for (var tc = 0; tc < targetBucket.customers.length; tc++) {
        var existingC = targetBucket.customers[tc];
        if (existingC && existingC.name) {
          targetCustMap[String(existingC.name).trim().toLowerCase()] = true;
        }
      }
      var srcCustomers = Array.isArray(sourceBucket.customers) ? sourceBucket.customers : [];
      for (var sc = 0; sc < srcCustomers.length; sc++) {
        var cObj = srcCustomers[sc];
        if (!cObj || !cObj.name) continue;
        var cKey = String(cObj.name).trim().toLowerCase();
        if (!matchesCustomer(cObj.name)) continue;
        transferredCustKeys[cKey] = true;
        if (targetCustMap[cKey]) continue;
        var clonedCust = JSON.parse(JSON.stringify(cObj));
        clonedCust.sales_name = targetSales;
        clonedCust.handover_from = sourceSales;
        clonedCust.handover_at = nowIso;
        clonedCust._modified = true;
        targetCustMap[cKey] = true;
        targetBucket.customers.push(clonedCust);
        cntCust++;
      }
    } else if (mode === "customers") {
      transferredCustKeys = selectedSet;
    }

    // 2. 交接歷史報價單（依 quote_no 去重，保留原單號與明細供接手人參考與另開新版）
    if (includeQuotations) {
      if (!Array.isArray(targetBucket.quotations)) targetBucket.quotations = [];
      var targetQuoteNos = {};
      for (var tq = 0; tq < targetBucket.quotations.length; tq++) {
        var eq = targetBucket.quotations[tq];
        if (eq && eq.quote_no) targetQuoteNos[String(eq.quote_no).trim()] = true;
      }
      var srcQuotes = Array.isArray(sourceBucket.quotations) ? sourceBucket.quotations : [];
      for (var sq = 0; sq < srcQuotes.length; sq++) {
        var qObj = srcQuotes[sq];
        if (!qObj || Number(qObj.is_deleted) === 1) continue;
        if (!matchesCustomer(qObj.customer_name || qObj.customer)) continue;
        var qNo = String(qObj.quote_no || "").trim();
        if (qNo && targetQuoteNos[qNo]) continue;
        var clonedQuote = JSON.parse(JSON.stringify(qObj));
        clonedQuote.sales_name = targetSales;
        clonedQuote.handover_from = sourceSales;
        clonedQuote.handover_at = nowIso;
        clonedQuote._modified = true;
        if (qNo) targetQuoteNos[qNo] = true;
        targetBucket.quotations.push(clonedQuote);
        cntQuotes++;
      }
    }

    // 3. 交接案件與業務日報
    if (includeDealsReports) {
      if (!Array.isArray(targetBucket.deals)) targetBucket.deals = [];
      var targetDealTags = {};
      for (var td = 0; td < targetBucket.deals.length; td++) {
        var dItem = targetBucket.deals[td];
        if (dItem && dItem.handover_source_key) targetDealTags[dItem.handover_source_key] = true;
      }
      var srcDeals = Array.isArray(sourceBucket.deals) ? sourceBucket.deals : [];
      for (var sd = 0; sd < srcDeals.length; sd++) {
        var sdObj = srcDeals[sd];
        if (!sdObj) continue;
        if (!matchesCustomer(sdObj.customer_name || sdObj.end_user_name || sdObj.customer)) continue;
        var dTag = sourceSales + "::deal::" + String(sdObj.id || sd);
        if (targetDealTags[dTag]) continue;
        var clonedDeal = JSON.parse(JSON.stringify(sdObj));
        clonedDeal.sales_name = targetSales;
        clonedDeal.handover_from = sourceSales;
        clonedDeal.handover_at = nowIso;
        clonedDeal.handover_source_key = dTag;
        targetDealTags[dTag] = true;
        targetBucket.deals.push(clonedDeal);
        cntDeals++;
      }

      if (!Array.isArray(targetBucket.daily_reports)) targetBucket.daily_reports = [];
      var targetRepTags = {};
      for (var tr = 0; tr < targetBucket.daily_reports.length; tr++) {
        var rItem = targetBucket.daily_reports[tr];
        if (rItem && rItem.handover_source_key) targetRepTags[rItem.handover_source_key] = true;
      }
      var srcReports = Array.isArray(sourceBucket.daily_reports) ? sourceBucket.daily_reports : [];
      for (var sr = 0; sr < srcReports.length; sr++) {
        var srObj = srcReports[sr];
        if (!srObj) continue;
        if (!matchesCustomer(srObj.customer || srObj.customer_name)) continue;
        var rTag = sourceSales + "::rep::" + String(srObj.id || sr);
        if (targetRepTags[rTag]) continue;
        var clonedRep = JSON.parse(JSON.stringify(srObj));
        clonedRep.sales_name = targetSales;
        clonedRep.handover_from = sourceSales;
        clonedRep.handover_at = nowIso;
        clonedRep.handover_source_key = rTag;
        targetRepTags[rTag] = true;
        targetBucket.daily_reports.push(clonedRep);
        cntReports++;
      }
    }

    // 4. 個人牌價表（僅整批交接模式）
    if (includeSpecialProducts) {
      if (!Array.isArray(targetBucket.special_products)) targetBucket.special_products = [];
      var targetSpModels = {};
      for (var tsp = 0; tsp < targetBucket.special_products.length; tsp++) {
        var sp = targetBucket.special_products[tsp];
        if (sp && sp.model_no) targetSpModels[String(sp.model_no).trim().toUpperCase()] = true;
      }
      var srcSps = Array.isArray(sourceBucket.special_products) ? sourceBucket.special_products : [];
      for (var ssp = 0; ssp < srcSps.length; ssp++) {
        var spObj = srcSps[ssp];
        if (!spObj || !spObj.model_no) continue;
        var spKey = String(spObj.model_no).trim().toUpperCase();
        if (targetSpModels[spKey]) continue;
        var clonedSp = JSON.parse(JSON.stringify(spObj));
        clonedSp.sales_name = targetSales;
        clonedSp.handover_from = sourceSales;
        targetSpModels[spKey] = true;
        targetBucket.special_products.push(clonedSp);
        cntProducts++;
      }
    }

    // 5. 做法 3：若勾選「交接後移出原業務正常名單」，僅將客戶移至來源業務之停用區，歷史報價與案件全部保留不刪除
    if (deactivateSourceCustomers && Array.isArray(sourceBucket.customers)) {
      if (!Array.isArray(sourceBucket.deactivated_customers)) sourceBucket.deactivated_customers = [];
      var existingSrcDeact = {};
      for (var dc = 0; dc < sourceBucket.deactivated_customers.length; dc++) {
        var dcItem = sourceBucket.deactivated_customers[dc];
        if (dcItem && dcItem.name) existingSrcDeact[String(dcItem.name).trim().toLowerCase()] = true;
      }
      var keptSrcCustomers = [];
      for (var kc = 0; kc < sourceBucket.customers.length; kc++) {
        var kcObj = sourceBucket.customers[kc];
        var kcKey = kcObj && kcObj.name ? String(kcObj.name).trim().toLowerCase() : "";
        if (kcKey && (mode === "all" || transferredCustKeys[kcKey] || selectedSet[kcKey])) {
          if (!existingSrcDeact[kcKey]) {
            var movedDeact = JSON.parse(JSON.stringify(kcObj));
            movedDeact.deactivated_at = nowIso.slice(0, 10);
            movedDeact.deactivated_reason = "已交接予 " + targetSales;
            sourceBucket.deactivated_customers.push(movedDeact);
            existingSrcDeact[kcKey] = true;
          }
          deactivatedOnSourceCount++;
        } else {
          keptSrcCustomers.push(kcObj);
        }
      }
      sourceBucket.customers = keptSrcCustomers;
      sourceBucket.updated_at = nowIso;
      writeJsonFileInFolder(folders.salesFolder, sourceFile, sourceBucket);
    }

    targetBucket.updated_at = nowIso;
    writeJsonFileInFolder(folders.salesFolder, targetFile, targetBucket);

    return createJsonOutput({
      status: "ok",
      msg: "資料交接完成：已將 " + sourceSales + " 資料移轉至 " + targetSales + "。",
      summary: {
        source_sales: sourceSales,
        target_sales: targetSales,
        mode: mode,
        customers: cntCust,
        quotations: cntQuotes,
        deals: cntDeals,
        daily_reports: cntReports,
        special_products: cntProducts,
        deactivated_on_source: deactivatedOnSourceCount
      }
    });
  } finally {
    lock.releaseLock();
  }
}

/**
 * 管理員／主管專用：儲存業績數據資料庫「挑戰目標總表」與「產品出貨明細表」至雲端共用資料夾
 */
function handleSaveScoreboardGrids(auth, req) {
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(20000)) {
    return createJsonOutput({
      status: "error",
      code: 429,
      msg: "[系統忙碌] 雲端鎖定排隊中，請稍候再試。"
    });
  }

  try {
    var props = PropertiesService.getScriptProperties();
    var folders = ensureCloudFolderStructure();
    var existingSettings = readJsonFileInFolder(folders.sharedFolder, "system_settings.json", {});
    var liveRoster = readFullRosterFromRegionalSheets(props, { useCache: true });
    var liveSettings = buildSharedSettingsFromRoster(existingSettings, liveRoster);
    var scope = getUserAuthorizedScope(auth, liveSettings);

    if (!scope.isAdmin && !scope.isManager) {
      return createJsonOutput({
        status: "error",
        code: 403,
        msg: "[權限不足] 僅限系統管理員或具數據管理權限之主管可更新目標總表與出貨明細表。"
      });
    }

    var existingGrids = readJsonFileInFolder(folders.sharedFolder, "scoreboard_grids.json", {}) || {};
    var nextGridsByRegion = (existingGrids.grids_by_region && typeof existingGrids.grids_by_region === "object")
      ? existingGrids.grids_by_region
      : {};
    var targetRegion = (scope.isAdmin && req.region) ? normalizeCloudRegion(req.region) : scope.region;
    var prevPack = (nextGridsByRegion[targetRegion] && typeof nextGridsByRegion[targetRegion] === "object")
      ? nextGridsByRegion[targetRegion]
      : {};
    var incTargets = Array.isArray(req.targets_grid)
      ? req.targets_grid
      : (Array.isArray(prevPack.targets_grid) ? prevPack.targets_grid : ((targetRegion === "北區" && Array.isArray(existingGrids.targets_grid)) ? existingGrids.targets_grid : []));
    var incShipments = Array.isArray(req.shipments_grid)
      ? req.shipments_grid
      : (Array.isArray(prevPack.shipments_grid) ? prevPack.shipments_grid : ((targetRegion === "北區" && Array.isArray(existingGrids.shipments_grid)) ? existingGrids.shipments_grid : []));
    var incAnnualTargets = (req.annual_product_targets !== undefined)
      ? req.annual_product_targets
      : (prevPack.annual_product_targets !== undefined ? prevPack.annual_product_targets : (targetRegion === "北區" ? (existingGrids.annual_product_targets || null) : null));
    var incShipmentsMeta = (req.shipments_meta !== undefined)
      ? req.shipments_meta
      : (prevPack.shipments_meta !== undefined ? prevPack.shipments_meta : (targetRegion === "北區" ? (existingGrids.shipments_meta || null) : null));
    var incDailySummary = (req.daily_actuals_summary !== undefined)
      ? req.daily_actuals_summary
      : (prevPack.daily_actuals_summary !== undefined ? prevPack.daily_actuals_summary : (targetRegion === "北區" ? (existingGrids.daily_actuals_summary || null) : null));
    var incMonthlyPlan = (req.monthly_shihlin_plan !== undefined)
      ? req.monthly_shihlin_plan
      : (prevPack.monthly_shihlin_plan !== undefined ? prevPack.monthly_shihlin_plan : (targetRegion === "北區" ? (existingGrids.monthly_shihlin_plan || null) : null));
    var nowIsoGrid = new Date().toISOString();

    nextGridsByRegion[targetRegion] = {
      targets_grid: incTargets,
      shipments_grid: incShipments,
      annual_product_targets: incAnnualTargets,
      shipments_meta: incShipmentsMeta,
      daily_actuals_summary: incDailySummary,
      monthly_shihlin_plan: incMonthlyPlan,
      updated_at: nowIsoGrid,
      updated_by: auth.salesName
    };

    var toSave = {
      targets_grid: (targetRegion === "北區") ? incTargets : (Array.isArray(existingGrids.targets_grid) ? existingGrids.targets_grid : []),
      shipments_grid: (targetRegion === "北區") ? incShipments : (Array.isArray(existingGrids.shipments_grid) ? existingGrids.shipments_grid : []),
      annual_product_targets: (targetRegion === "北區") ? incAnnualTargets : (existingGrids.annual_product_targets || null),
      shipments_meta: (targetRegion === "北區") ? incShipmentsMeta : (existingGrids.shipments_meta || null),
      daily_actuals_summary: (targetRegion === "北區") ? incDailySummary : (existingGrids.daily_actuals_summary || null),
      monthly_shihlin_plan: (targetRegion === "北區") ? incMonthlyPlan : (existingGrids.monthly_shihlin_plan || null),
      grids_by_region: nextGridsByRegion,
      updated_at: nowIsoGrid,
      updated_by: auth.salesName
    };

    writeJsonFileInFolder(folders.sharedFolder, "scoreboard_grids.json", toSave);
    return createJsonOutput({
      status: "ok",
      msg: scope.isAdmin ? "已將目標與實績資料寫入 Google 雲端硬碟。" : ("已將「" + targetRegion + "」目標與實績資料寫入 Google 雲端硬碟。"),
      scoreboard_grids: filterScoreboardGridsForScope(toSave, scope, auth.salesName)
    });
  } finally {
    lock.releaseLock();
  }
}

/**
 * 業務個人（或轄區主管）填報「每週士林品堆疊業績」：強制單筆合併寫入，嚴禁跨人竄改與覆蓋他人資料
 */
function handleSaveShihlinWeeklyStack(auth, req) {
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(20000)) {
    return createJsonOutput({
      status: "error",
      code: 429,
      msg: "[系統忙碌] 雲端鎖定排隊中，請稍候再試。"
    });
  }

  try {
    var props = PropertiesService.getScriptProperties();
    var folders = ensureCloudFolderStructure();
    var existingSettings = readJsonFileInFolder(folders.sharedFolder, "system_settings.json", {});
    var liveRoster = readFullRosterFromRegionalSheets(props, { useCache: true });
    var liveSettings = buildSharedSettingsFromRoster(existingSettings, liveRoster);
    var scope = getUserAuthorizedScope(auth, liveSettings);

    var targetSales = String(req.target_sales || "").trim() || auth.salesName;
    if (!scope.isAdmin && !scope.isManager) {
      targetSales = auth.salesName;
    } else if (!scope.isAdmin && targetSales !== auth.salesName) {
      if (getSalespersonRegionInSettings(targetSales, liveSettings) !== scope.region) {
        return createJsonOutput({
          status: "error",
          code: 403,
          msg: "[跨區禁止] 區域主管僅可替「" + scope.region + "」轄區業務填報堆疊。"
        });
      }
    }

    var ym = String(req.ym || "").trim();
    if (!/^\d{4}-\d{2}$/.test(ym)) {
      return createJsonOutput({
        status: "error",
        code: 400,
        msg: "月份格式不正確，應為 YYYY-MM。"
      });
    }

    function clampStackVal(v) {
      var n = parseFloat(v);
      if (!isFinite(n) || n < 0) n = 0;
      if (n > 999999) n = 999999;
      return Math.round(n * 100) / 100;
    }

    var stackObj = (req.stack && typeof req.stack === "object") ? req.stack : {};
    var lebVal = clampStackVal(stackObj.leb);
    var lnhVal = clampStackVal(stackObj.lnh);
    var plcVal = clampStackVal(stackObj.plc);
    var totalVal = Math.round((lebVal + lnhVal + plcVal) * 100) / 100;
    var nowIso = new Date().toISOString();

    var savedEntry = {
      leb: lebVal,
      lnh: lnhVal,
      plc: plcVal,
      total: totalVal,
      updated_at: nowIso,
      updated_by: auth.salesName
    };

    var targetRegion = getSalespersonRegionInSettings(targetSales, liveSettings) || scope.region || "北區";
    var existingGrids = readJsonFileInFolder(folders.sharedFolder, "scoreboard_grids.json", {}) || {};
    var nextGridsByRegion = (existingGrids.grids_by_region && typeof existingGrids.grids_by_region === "object")
      ? existingGrids.grids_by_region
      : {};
    var regPack = (nextGridsByRegion[targetRegion] && typeof nextGridsByRegion[targetRegion] === "object")
      ? nextGridsByRegion[targetRegion]
      : {
          targets_grid: (targetRegion === "北區" && Array.isArray(existingGrids.targets_grid)) ? existingGrids.targets_grid : [],
          shipments_grid: (targetRegion === "北區" && Array.isArray(existingGrids.shipments_grid)) ? existingGrids.shipments_grid : []
        };

    var regPlan = (regPack.monthly_shihlin_plan && typeof regPack.monthly_shihlin_plan === "object")
      ? regPack.monthly_shihlin_plan
      : ((targetRegion === "北區" && existingGrids.monthly_shihlin_plan && typeof existingGrids.monthly_shihlin_plan === "object") ? existingGrids.monthly_shihlin_plan : {});
    var ymPack = (regPlan[ym] && typeof regPlan[ym] === "object") ? regPlan[ym] : {};
    if (!ymPack.challenge_by_sales || typeof ymPack.challenge_by_sales !== "object") {
      ymPack.challenge_by_sales = {};
    }
    if (!ymPack.stack_by_sales || typeof ymPack.stack_by_sales !== "object") {
      ymPack.stack_by_sales = {};
    }
    ymPack.stack_by_sales[targetSales] = savedEntry;
    ymPack.updated_at = nowIso;
    regPlan[ym] = ymPack;
    regPack.monthly_shihlin_plan = regPlan;
    nextGridsByRegion[targetRegion] = regPack;

    var toSave = Object.assign({}, existingGrids, {
      grids_by_region: nextGridsByRegion,
      updated_at: nowIso,
      updated_by: auth.salesName
    });
    if (targetRegion === "北區") {
      toSave.monthly_shihlin_plan = regPlan;
    }

    writeJsonFileInFolder(folders.sharedFolder, "scoreboard_grids.json", toSave);
    return createJsonOutput({
      status: "ok",
      msg: "已儲存本週士林品堆疊業績並同步雲端。",
      ym: ym,
      target_sales: targetSales,
      stack: savedEntry,
      scoreboard_grids: filterScoreboardGridsForScope(toSave, scope, auth.salesName)
    });
  } finally {
    lock.releaseLock();
  }
}

/**
 * 主管／管理員專用：核准或駁回同仁之領先指標變更申請，直接寫入該同仁雲端檔案
 */
function handleReviewDriverRequest(auth, req) {
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(20000)) {
    return createJsonOutput({
      status: "error",
      code: 429,
      msg: "[系統忙碌] 雲端鎖定排隊中，請稍候再試。"
    });
  }

  try {
    var props = PropertiesService.getScriptProperties();
    var folders = ensureCloudFolderStructure();
    var existingSettings = readJsonFileInFolder(folders.sharedFolder, "system_settings.json", {});
    var liveRoster = readFullRosterFromRegionalSheets(props, { useCache: true });
    var liveSettings = buildSharedSettingsFromRoster(existingSettings, liveRoster);
    var scope = getUserAuthorizedScope(auth, liveSettings);

    if (!scope.isAdmin && !scope.isManager) {
      return createJsonOutput({
        status: "error",
        code: 403,
        msg: "[權限不足] 僅限系統管理員或授權區域主管可審核領先指標變更申請。"
      });
    }

    var targetSales = String(req.target_sales || "").trim();
    var requestId = String(req.request_id || "").trim();
    var decision = String(req.decision || req.review_action || "").trim();
    var comment = String(req.comment || "").trim();

    if (!targetSales || !requestId || (decision !== "approve" && decision !== "reject")) {
      return createJsonOutput({
        status: "error",
        code: 400,
        msg: "[參數錯誤] 缺少申請業務姓名、申請單編號或審核動作。"
      });
    }

    if (!scope.isAdmin && getSalespersonRegionInSettings(targetSales, liveSettings) !== scope.region) {
      return createJsonOutput({
        status: "error",
        code: 403,
        msg: "[跨區禁止] 區域主管僅可審核所屬區域（「" + scope.region + "」）同仁之領先指標申請。"
      });
    }

    var targetFile = sanitizeSalesFileName(targetSales);
    var targetBucket = readJsonFileInFolder(folders.salesFolder, targetFile, createEmptySalesBucket(targetSales));
    if (!Array.isArray(targetBucket.driver_requests)) targetBucket.driver_requests = [];
    if (!Array.isArray(targetBucket.driver_metrics)) targetBucket.driver_metrics = [];

    var matchedReq = null;
    for (var i = 0; i < targetBucket.driver_requests.length; i++) {
      if (targetBucket.driver_requests[i] && String(targetBucket.driver_requests[i].id) === requestId) {
        matchedReq = targetBucket.driver_requests[i];
        break;
      }
    }

    if (!matchedReq) {
      return createJsonOutput({
        status: "error",
        code: 404,
        msg: "雲端檔案找不到對應的領先指標變更申請單，可能已處理或被刪除。"
      });
    }

    var nowIso = new Date().toISOString();
    var todayStr = Utilities.formatDate(new Date(), "Asia/Taipei", "yyyy-MM-dd");
    matchedReq.review_status = decision === "approve" ? "已核准" : "已駁回";
    matchedReq.reviewer_name = auth.salesName;
    matchedReq.reviewer_comment = comment ? ("[" + auth.salesName + "] " + comment) : ("[" + auth.salesName + "] 審核完成");
    matchedReq.reviewed_at = nowIso;

    if (decision === "approve") {
      var updatedLine = false;
      for (var j = 0; j < targetBucket.driver_metrics.length; j++) {
        var dm = targetBucket.driver_metrics[j];
        if (dm && dm.product_line === matchedReq.product_line) {
          dm.driver_name = matchedReq.new_driver_name;
          dm.target_val = Number(matchedReq.new_target_val) || 0;
          dm.actual_val = 0;
          dm.unit = matchedReq.new_unit || dm.unit || "場";
          dm.start_date = todayStr;
          dm.days_active = 0;
          dm.weeks_active = 0;
          dm.can_change = false;
          dm.days_remaining = 28;
          dm.rate_pct = 0;
          dm.traffic_light = "red";
          dm.light_text = "未達標";
          dm.bar_class = "bar-danger";
          updatedLine = true;
          break;
        }
      }
      if (!updatedLine) {
        targetBucket.driver_metrics.push({
          id: Date.now(),
          sales_name: targetSales,
          product_line: matchedReq.product_line,
          driver_name: matchedReq.new_driver_name,
          target_val: Number(matchedReq.new_target_val) || 0,
          actual_val: 0,
          unit: matchedReq.new_unit || "場",
          period_type: "月",
          start_date: todayStr,
          days_active: 0,
          weeks_active: 0,
          can_change: false,
          days_remaining: 28,
          rate_pct: 0,
          traffic_light: "red",
          light_text: "未達標",
          bar_class: "bar-danger"
        });
      }
    }

    targetBucket.updated_at = nowIso;
    writeJsonFileInFolder(folders.salesFolder, targetFile, targetBucket);

    return createJsonOutput({
      status: "ok",
      msg: decision === "approve" ? "申請已核准！新領先指標已寫入雲端並正式生效。" : "已駁回申請並寫入雲端紀錄。",
      target_sales: targetSales,
      driver_metrics: targetBucket.driver_metrics,
      driver_requests: targetBucket.driver_requests
    });
  } finally {
    lock.releaseLock();
  }
}

/**
 * 主管／管理員專用：核准通過或退回同仁之士林FA專案申請單，並可填入專案單編號與各品項決裁價格
 */
function handleReviewSpecialPriceApp(auth, req) {
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(20000)) {
    return createJsonOutput({
      status: "error",
      code: 429,
      msg: "[系統忙碌] 雲端鎖定排隊中，請稍候再試。"
    });
  }

  try {
    var props = PropertiesService.getScriptProperties();
    var folders = ensureCloudFolderStructure();
    var existingSettings = readJsonFileInFolder(folders.sharedFolder, "system_settings.json", {});
    var liveRoster = readFullRosterFromRegionalSheets(props, { useCache: true });
    var liveSettings = buildSharedSettingsFromRoster(existingSettings, liveRoster);
    var scope = getUserAuthorizedScope(auth, liveSettings);

    if (!scope.isAdmin && !scope.isManager) {
      return createJsonOutput({
        status: "error",
        code: 403,
        msg: "[權限不足] 僅限系統管理員或授權區域主管可審核專案申請單。"
      });
    }

    var targetSales = String(req.target_sales || "").trim();
    var appId = String(req.app_id || "").trim();
    var decision = String(req.decision || "").trim();
    var comment = String(req.reviewer_comment || "").trim();

    if (!targetSales || !appId || (decision !== "approve" && decision !== "reject" && decision !== "pending")) {
      return createJsonOutput({
        status: "error",
        code: 400,
        msg: "[參數錯誤] 缺少申請業務姓名、專案單 ID 或有效審核動作。"
      });
    }

    if (!scope.isAdmin && getSalespersonRegionInSettings(targetSales, liveSettings) !== scope.region) {
      return createJsonOutput({
        status: "error",
        code: 403,
        msg: "[跨區禁止] 區域主管僅可審核所屬區域（「" + scope.region + "」）同仁之專案申請單。"
      });
    }

    var targetFile = sanitizeSalesFileName(targetSales);
    var targetBucket = readJsonFileInFolder(folders.salesFolder, targetFile, createEmptySalesBucket(targetSales));
    if (!Array.isArray(targetBucket.special_price_apps)) targetBucket.special_price_apps = [];

    var matched = null;
    for (var i = 0; i < targetBucket.special_price_apps.length; i++) {
      var item = targetBucket.special_price_apps[i];
      if (item && String(item.id) === appId) {
        matched = item;
        break;
      }
    }

    if (!matched) {
      return createJsonOutput({
        status: "error",
        code: 404,
        msg: "雲端檔案找不到對應的專案申請單紀錄，可能已被刪除或尚未同步。"
      });
    }

    var nowIso = new Date().toISOString();
    var statusLabel = "審核中";
    if (decision === "approve") statusLabel = "已通過";
    else if (decision === "reject") statusLabel = "已退回";

    matched.review_status = statusLabel;
    matched.reviewer_name = auth.salesName;
    matched.reviewer_comment = comment;
    matched.reviewed_at = nowIso;

    if (req.doc_no !== undefined) {
      matched.doc_no = String(req.doc_no || "").trim();
    }
    if (req.conclusion !== undefined) {
      matched.conclusion = String(req.conclusion || "").trim();
    }
    if (Array.isArray(req.approved_prices) && Array.isArray(matched.items)) {
      for (var pIdx = 0; pIdx < matched.items.length && pIdx < req.approved_prices.length; pIdx++) {
        var rawAp = req.approved_prices[pIdx];
        if (rawAp === "" || rawAp === null || rawAp === undefined) {
          matched.items[pIdx].approved_price = "";
        } else {
          var numAp = Number(rawAp);
          if (!isNaN(numAp) && isFinite(numAp) && numAp >= 0) {
            matched.items[pIdx].approved_price = numAp;
          }
        }
      }
    }

    targetBucket.updated_at = nowIso;
    writeJsonFileInFolder(folders.salesFolder, targetFile, targetBucket);

    return createJsonOutput({
      status: "ok",
      msg: decision === "approve" ? "已核准通過專案申請單並寫入雲端。" : (decision === "reject" ? "已退回專案申請單並通知業務修正。" : "已將專案單狀態更新為審核中。"),
      target_sales: targetSales,
      updated_app: matched,
      special_price_apps: targetBucket.special_price_apps
    });
  } finally {
    lock.releaseLock();
  }
}

// ============================================================================
// 跨系統串接模組：L廠成品倉庫存 (FG-LSMM)、業務日報 OGSM 與 CRM 商機雙向同步
// ============================================================================

/**
 * 讀取指令碼屬性設定之試算表，未填寫則依檔名於雲端硬碟自動查找並快取 ID（絕不將 ID 寫死於程式碼）
 */
function openConfiguredSpreadsheetByPropOrName(props, propKey, defaultFileName) {
  var configuredId = String(props.getProperty(propKey) || "").trim();
  if (configuredId) {
    try {
      return { ss: SpreadsheetApp.openById(configuredId), fileId: configuredId };
    } catch (openErr) {
      throw new Error("無法開啟指定試算表（" + defaultFileName + "），請確認權限或檢查指令碼屬性設定。");
    }
  }
  var files = DriveApp.getFilesByName(defaultFileName);
  if (files.hasNext()) {
    var f = files.next();
    var fid = f.getId();
    try {
      props.setProperty(propKey, fid);
    } catch (e) {}
    return { ss: SpreadsheetApp.openById(fid), fileId: fid };
  }
  throw new Error("在雲端硬碟找不到名為「" + defaultFileName + "」的試算表，請確認管理員帳號具存取權限。");
}

/**
 * 防止試算表公式注入：若文字以 = + - @ 或控制字元開頭，於最前方補單引號確保純文字存放
 */
function sanitizeSheetCellValue(val) {
  if (val === null || val === undefined) return "";
  var s = String(val);
  var trimmed = s.replace(/^\s+/, "");
  if (trimmed && ["=", "+", "-", "@", "\t", "\r"].indexOf(trimmed.charAt(0)) !== -1) {
    return "'" + s;
  }
  return s;
}

/**
 * 庫存比對專用型號／料號純化（忽略含中文字之備註括號，保留機能碼與小數點）
 */
function normalizeInventoryKeyGas(text) {
  if (!text) return "";
  var t = String(text).replace(/（/g, "(").replace(/）/g, ")").trim();
  t = t.replace(/[\(（][^\)）]*[\u4e00-\u9fa5]+[^\)）]*[\)）]/g, "").trim();
  t = t.replace(/[\(（][^\)）]*[\u4e00-\u9fa5]+.*$/g, "").trim();
  t = t.replace(/[^a-zA-Z0-9.]/g, "").toUpperCase();
  return t;
}

function isCustomOrOrderSpecGas(text) {
  if (!text) return false;
  return /專用|客製|特定|致茂|盛隆|玖鼎|請改訂|停產|加工|保密|替代|樣品|廢止|訂購品/.test(String(text));
}

function extractLnmPureModelGas(text) {
  if (!text) return "";
  var s = String(text).trim();
  var spaceIdx = s.indexOf(" ");
  var parenMatch = s.match(/[\(（]/);
  var parenIdx = parenMatch ? parenMatch.index : -1;
  var cutIdx = -1;
  if (spaceIdx !== -1 && parenIdx !== -1) {
    cutIdx = Math.min(spaceIdx, parenIdx);
  } else if (spaceIdx !== -1) {
    cutIdx = spaceIdx;
  } else if (parenIdx !== -1) {
    cutIdx = parenIdx;
  }
  if (cutIdx > 0) {
    var pure = s.slice(0, cutIdx).trim();
    if (pure && pure !== s) return pure;
  }
  return "";
}

function getInverterSeriesAndStdFlagGas(specText, skuText) {
  var specUpper = String(specText || "").trim().toUpperCase();
  var skuUpper = String(skuText || "").trim().toUpperCase();
  var seriesList = ["SS2", "SA3", "SF3", "SE3", "SC3", "SL3"];
  var matched = "";
  for (var i = 0; i < seriesList.length; i++) {
    var s = seriesList[i];
    if (specUpper.indexOf(s) === 0 || skuUpper.indexOf("LNK" + s) === 0) {
      matched = s;
      break;
    }
  }
  if (!matched) return { series: "", isStandard: false };
  var mClean = specUpper.replace(/[\(（].*?[\)）]/g, "").trim();
  var afterK = "";
  var kIdx = mClean.lastIndexOf("K");
  if (kIdx !== -1) {
    afterK = mClean.slice(kIdx + 1).replace(/[-\/\s]/g, "").trim();
  }
  var isStd = (afterK === "" || afterK === "T" || afterK === "F" || afterK === "G" || afterK === "S");
  return { series: matched, isStandard: isStd };
}

function getInverterSuffixRankGas(skuUpper, series, isStandard) {
  if (!isStandard || !series) return 0;
  var s = String(skuUpper || "").trim().toUpperCase();
  if (series === "SS2") {
    if (s.slice(-3) === "K28") return 0;
    if (s.slice(-2) === "KT" || s.slice(-1) === "K") return 1;
    return 2;
  }
  if (s.slice(-1) === "K" && s.slice(-2) !== "KT" && s.slice(-3) !== "K28") return 0;
  if (s.slice(-2) === "KT" || s.slice(-3) === "K28") return 1;
  return 2;
}

function compareInventoryCandidatesGas(a, b) {
  var customA = isCustomOrOrderSpecGas(a.sp) ? 1 : 0;
  var customB = isCustomOrOrderSpecGas(b.sp) ? 1 : 0;
  if (customA !== customB) return customA - customB;

  var infoA = getInverterSeriesAndStdFlagGas(a.sp, a.s);
  var infoB = getInverterSeriesAndStdFlagGas(b.sp, b.s);
  var rankA = getInverterSuffixRankGas(a.s, infoA.series, infoA.isStandard);
  var rankB = getInverterSuffixRankGas(b.s, infoB.series, infoB.isStandard);
  if (rankA !== rankB) return rankA - rankB;

  if ((b.q || 0) !== (a.q || 0)) return (b.q || 0) - (a.q || 0);
  return String(a.sp || "").length - String(b.sp || "").length;
}

function formatTwYmdDashGas(val) {
  if (!val) return "";
  if (val instanceof Date) {
    return Utilities.formatDate(val, "Asia/Taipei", "yyyy-MM-dd");
  }
  var s = String(val || "").trim();
  if (!s) return "";
  var m = s.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})/);
  if (m) {
    var mm = m[2].length === 1 ? "0" + m[2] : m[2];
    var dd = m[3].length === 1 ? "0" + m[3] : m[3];
    return m[1] + "-" + mm + "-" + dd;
  }
  var d = new Date(s);
  if (!isNaN(d.getTime())) {
    return Utilities.formatDate(d, "Asia/Taipei", "yyyy-MM-dd");
  }
  return s;
}

function formatTwCrmVisitDateGas(val) {
  if (!val) return "";
  var ymd = formatTwYmdDashGas(val);
  var parts = ymd.split("-");
  if (parts.length === 3) {
    return parts[0] + "/" + parseInt(parts[1], 10) + "/" + parseInt(parts[2], 10);
  }
  return String(val || "").trim();
}

function formatTwDateTimeGas(val) {
  if (!val) return "";
  if (val instanceof Date) {
    return Utilities.formatDate(val, "Asia/Taipei", "yyyy-MM-dd HH:mm:ss");
  }
  var s = String(val || "").trim();
  if (!s) return "";
  return s;
}

function formatTwCrmTimestampGas(dt) {
  var d = dt instanceof Date ? dt : new Date();
  var str = Utilities.formatDate(d, "Asia/Taipei", "yyyy/M/d HH:mm:ss");
  var parts = str.split(" ");
  var hms = (parts[1] || "00:00:00").split(":");
  var hr = parseInt(hms[0], 10);
  var ampm = hr < 12 ? "上午" : "下午";
  var h12 = hr % 12;
  if (h12 === 0) h12 = 12;
  return parts[0] + " " + ampm + " " + h12 + ":" + hms[1] + ":" + hms[2];
}

function getTwWeekdayLabelGas(ymdStr) {
  var ymd = formatTwYmdDashGas(ymdStr);
  var m = ymd.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return "";
  var d = new Date(parseInt(m[1], 10), parseInt(m[2], 10) - 1, parseInt(m[3], 10));
  var map = ["(日)", "(一)", "(二)", "(三)", "(四)", "(五)", "(六)"];
  return map[d.getDay()] || "";
}

function isOgsmTestModeEnabled(props) {
  var flag = String(props.getProperty("OGSM_TEST_MODE") || "").trim().toLowerCase();
  return flag === "true" || flag === "1";
}

/**
 * 嚴格計算跨試算表讀寫授權範圍（一般業務僅限本人，區域主管限所屬區域）
 */
function resolveAuthorizedSalesScopeForExternalSheets(auth, req, allowWriteOther) {
  var props = PropertiesService.getScriptProperties();
  var folders = ensureCloudFolderStructure();
  var existingSettings = readJsonFileInFolder(folders.sharedFolder, "system_settings.json", {});
  var liveRoster = readFullRosterFromRegionalSheets(props, { useCache: true });
  var sharedSettings = buildSharedSettingsFromRoster(existingSettings, liveRoster);
  var scope = getUserAuthorizedScope(auth, sharedSettings);

  var reqTarget = String((req && req.target_sales) || "").trim();
  if (!scope.isAdmin && !scope.isManager) {
    if (reqTarget && reqTarget !== auth.salesName) {
      return {
        ok: false,
        code: 403,
        msg: "[存取遭拒] 一般業務僅可存取本人名下的日報與商機資料。"
      };
    }
    var selfSet = {};
    selfSet[auth.salesName] = true;
    return { ok: true, targetSales: auth.salesName, allowedNamesMap: selfSet, scope: scope };
  }

  if (scope.isManager && !scope.isAdmin && reqTarget && reqTarget !== "ALL" && reqTarget !== auth.salesName) {
    if (getSalespersonRegionInSettings(reqTarget, sharedSettings) !== scope.region) {
      return {
        ok: false,
        code: 403,
        msg: "[跨區禁止] 區域主管僅可存取「" + scope.region + "」轄區資料。"
      };
    }
  }

  var resolvedTarget = reqTarget || auth.salesName;
  if (allowWriteOther && resolvedTarget === "ALL") {
    resolvedTarget = auth.salesName;
  }

  var allowedNamesMap = {};
  if (resolvedTarget === "ALL") {
    if (scope.isAdmin) {
      allowedNamesMap["*"] = true;
    } else {
      allowedNamesMap[auth.salesName] = true;
      var actArr = Array.isArray(sharedSettings.salespersons_order) ? sharedSettings.salespersons_order : [];
      for (var i = 0; i < actArr.length; i++) {
        if (actArr[i] && actArr[i].name && normalizeCloudRegion(actArr[i].region) === scope.region) {
          allowedNamesMap[String(actArr[i].name).trim()] = true;
        }
      }
      var deactArr = Array.isArray(sharedSettings.deactivated_salespersons) ? sharedSettings.deactivated_salespersons : [];
      for (var j = 0; j < deactArr.length; j++) {
        if (deactArr[j] && deactArr[j].name && normalizeCloudRegion(deactArr[j].region) === scope.region) {
          allowedNamesMap[String(deactArr[j].name).trim()] = true;
        }
      }
    }
  } else {
    allowedNamesMap[resolvedTarget] = true;
  }

  return {
    ok: true,
    targetSales: resolvedTarget,
    allowedNamesMap: allowedNamesMap,
    scope: scope,
    sharedSettings: sharedSettings
  };
}

function findOgsmUserSheet(ss, salesName, isTestMode, createIfMissing) {
  var cleanName = String(salesName || "").trim();
  if (!cleanName) throw new Error("未提供業務姓名");
  var sheets = ss.getSheets();
  var targetSheet = null;

  if (isTestMode) {
    for (var i = 0; i < sheets.length; i++) {
      var sn = sheets[i].getName();
      if (sn.indexOf("測試_") === 0 && (sn === "測試_" + cleanName || sn.indexOf(cleanName) !== -1)) {
        targetSheet = sheets[i];
        break;
      }
    }
    if (!targetSheet && createIfMissing) {
      targetSheet = ss.insertSheet("測試_" + cleanName);
      targetSheet.appendRow(OGSM_SHEET_HEADERS);
      targetSheet.setFrozenRows(1);
    }
    return targetSheet;
  }

  for (var i = 0; i < sheets.length; i++) {
    var snMain = sheets[i].getName();
    if (snMain.indexOf("測試_") !== 0 && snMain === cleanName) {
      targetSheet = sheets[i];
      break;
    }
  }
  if (!targetSheet) {
    for (var j = 0; j < sheets.length; j++) {
      var snSub = sheets[j].getName();
      if (snSub.indexOf("測試_") !== 0 && snSub.slice(-cleanName.length) === cleanName) {
        targetSheet = sheets[j];
        break;
      }
    }
  }
  if (!targetSheet && createIfMissing) {
    targetSheet = ss.insertSheet(cleanName);
    targetSheet.appendRow(OGSM_SHEET_HEADERS);
    targetSheet.setFrozenRows(1);
  }
  return targetSheet;
}

function ensureOgsmSheetHeaders(sheet) {
  if (!sheet) return;
  var lastCol = sheet.getLastColumn();
  if (lastCol < OGSM_SHEET_HEADERS.length) {
    var startCol = lastCol + 1;
    var missingHeaders = OGSM_SHEET_HEADERS.slice(startCol - 1);
    if (missingHeaders.length > 0) {
      sheet.getRange(1, startCol, 1, missingHeaders.length).setValues([missingHeaders]);
    }
  }
}

/**
 * 唯讀抓取《L廠庫存數量報表》成品倉 (FG-LSMM) 即時可用庫存
 */
function handleGetInventory(auth, req) {
  var cache = CacheService.getScriptCache();
  var cacheKey = "inventory_fg_lsmm_v2";
  var forceRefresh = req && (req.force_refresh === true || req.force_refresh === "true");
  if (!forceRefresh) {
    var cached = cache.get(cacheKey);
    if (cached) {
      try {
        var parsedCache = JSON.parse(cached);
        parsedCache.from_cache = true;
        return createJsonOutput(parsedCache);
      } catch (e) {}
    }
  }

  var props = PropertiesService.getScriptProperties();
  var opened = openConfiguredSpreadsheetByPropOrName(props, "INVENTORY_SHEET_ID", INVENTORY_DEFAULT_FILENAME);
  var sheet = opened.ss.getSheets()[0];
  var data = sheet.getDataRange().getValues();
  if (!data || data.length === 0) {
    return createJsonOutput({
      status: "ok",
      count: 0,
      updated_at_display: "",
      updated_at_iso: "",
      by_sku: {},
      by_spec: {}
    });
  }

  var header = data[0];
  var colSku = -1;
  var colSpec = -1;
  var colWh = -1;
  var colQty = -1;
  for (var c = 0; c < header.length; c++) {
    var hText = String(header[c] || "").trim();
    if (colSku === -1 && hText.indexOf("料號") !== -1) colSku = c;
    else if (colSpec === -1 && hText.indexOf("規格") !== -1) colSpec = c;
    else if (colWh === -1 && hText.indexOf("倉庫") !== -1 && hText.indexOf("摘要") === -1) colWh = c;
    else if (colQty === -1 && hText.indexOf("可用") !== -1) colQty = c;
  }
  if (colSku === -1 && header.length >= 2) colSku = 1;
  if (colSpec === -1 && header.length >= 4) colSpec = 3;
  if (colWh === -1 && header.length >= 5) colWh = 4;
  if (colQty === -1 && header.length >= 10) colQty = 9;

  var bySku = {};
  var specCandidates = {};
  var rowCount = 0;

  var registerCandidate = function(normKey, candKey, qtyInt, sku, spec) {
    if (!normKey) return;
    if (!specCandidates[normKey]) specCandidates[normKey] = {};
    if (!specCandidates[normKey][candKey]) {
      specCandidates[normKey][candKey] = { q: qtyInt, s: sku, sp: spec };
    } else {
      specCandidates[normKey][candKey].q += qtyInt;
    }
  };

  for (var r = 1; r < data.length; r++) {
    var row = data[r];
    var whVal = String((colWh >= 0 ? row[colWh] : "") || "").trim().toUpperCase();
    var whFallback = String(row[4] || "").trim().toUpperCase();
    if (whVal.indexOf("FG-LSMM") === -1 && whFallback.indexOf("FG-LSMM") === -1) {
      continue;
    }

    var sku = String((colSku >= 0 ? row[colSku] : "") || "").trim();
    var spec = String((colSpec >= 0 ? row[colSpec] : "") || "").trim();
    var rawQty = colQty >= 0 ? row[colQty] : 0;
    var qtyNum = parseFloat(String(rawQty || "0").replace(/,/g, "").trim());
    if (isNaN(qtyNum) || !isFinite(qtyNum)) qtyNum = 0;
    var qtyInt = Math.round(qtyNum);

    if (!sku && !spec) continue;
    rowCount += 1;

    var normSku = normalizeInventoryKeyGas(sku);
    var normSpec = normalizeInventoryKeyGas(spec);
    if (normSku) {
      if (!bySku[normSku]) {
        bySku[normSku] = { q: qtyInt, s: sku, sp: spec };
      } else {
        bySku[normSku].q += qtyInt;
      }
    }

    var candKey = normSku || ("_NOSKU_" + r);
    registerCandidate(normSpec, candKey, qtyInt, sku, spec);

    if (sku.toUpperCase().indexOf("LNM") === 0) {
      var pureLnm = extractLnmPureModelGas(spec);
      if (pureLnm) {
        registerCandidate(normalizeInventoryKeyGas(pureLnm), candKey, qtyInt, sku, pureLnm);
      }
    }
  }

  var bySpec = {};
  for (var nk in specCandidates) {
    if (!Object.prototype.hasOwnProperty.call(specCandidates, nk)) continue;
    var bucket = specCandidates[nk];
    var list = [];
    for (var ck in bucket) {
      if (Object.prototype.hasOwnProperty.call(bucket, ck)) {
        list.push(bucket[ck]);
      }
    }
    if (list.length > 0) {
      list.sort(compareInventoryCandidatesGas);
      bySpec[nk] = list[0];
    }
  }

  var updatedAtDisplay = "";
  var updatedAtIso = "";
  try {
    var driveFile = DriveApp.getFileById(opened.fileId);
    var modDt = driveFile.getLastUpdated();
    updatedAtDisplay = Utilities.formatDate(modDt, "Asia/Taipei", "MM/dd HH:mm");
    updatedAtIso = modDt.toISOString();
  } catch (dtErr) {
    var nowDt = new Date();
    updatedAtDisplay = Utilities.formatDate(nowDt, "Asia/Taipei", "MM/dd HH:mm");
    updatedAtIso = nowDt.toISOString();
  }

  var result = {
    status: "ok",
    count: rowCount,
    updated_at_display: updatedAtDisplay,
    updated_at_iso: updatedAtIso,
    by_sku: bySku,
    by_spec: bySpec,
    from_cache: false
  };

  try {
    var serialized = JSON.stringify(result);
    if (serialized.length < 95000) {
      cache.put(cacheKey, serialized, 300);
    }
  } catch (cacheErr) {}

  return createJsonOutput(result);
}

/**
 * 唯讀開啟指定名稱之 Google 試算表（強制只選 Google 試算表格式，避免誤抓同名 .xlsx 舊檔）
 */
function openConfiguredGoogleSheetOnlyByPropOrName(props, propKey, defaultFileName) {
  var configuredId = String(props.getProperty(propKey) || "").trim();
  if (configuredId) {
    try {
      return { ss: SpreadsheetApp.openById(configuredId), fileId: configuredId };
    } catch (openErr) {
      throw new Error("無法開啟指定試算表（" + defaultFileName + "），請確認權限或檢查指令碼屬性設定。");
    }
  }
  var files = DriveApp.getFilesByName(defaultFileName);
  while (files.hasNext()) {
    var f = files.next();
    if (f.getMimeType && f.getMimeType() === MimeType.GOOGLE_SHEETS) {
      var fid = f.getId();
      try {
        props.setProperty(propKey, fid);
      } catch (e) {}
      return { ss: SpreadsheetApp.openById(fid), fileId: fid };
    }
  }
  throw new Error("在雲端硬碟找不到 Google 試算表格式的「" + defaultFileName + "」，請確認已另存為 Google 試算表並具備讀取權限。");
}

/**
 * 唯讀抓取《料號對照表》（含 0 庫存備用料號），供網頁版報價單顯示與複製料號
 */
function handleGetSkuMapping(auth, req) {
  var props = PropertiesService.getScriptProperties();
  var opened = openConfiguredGoogleSheetOnlyByPropOrName(props, "SKU_MAP_SHEET_ID", SKU_MAP_DEFAULT_FILENAME);
  var sheet = opened.ss.getSheets()[0];
  var data = sheet.getDataRange().getValues();
  if (!data || data.length <= 1) {
    return createJsonOutput({
      status: "ok",
      count: 0,
      updated_at_iso: "",
      items: []
    });
  }

  var header = data[0];
  var colSku = -1;
  var colSpec = -1;
  for (var c = 0; c < header.length; c++) {
    var hText = String(header[c] || "").trim();
    if (colSku === -1 && hText.indexOf("料號") !== -1) colSku = c;
    else if (colSpec === -1 && (hText.indexOf("摘要") !== -1 || hText.indexOf("規格") !== -1 || hText.indexOf("型號") !== -1)) colSpec = c;
  }
  if (colSku === -1) colSku = 0;
  if (colSpec === -1) colSpec = 1;

  var maxRows = Math.min(data.length, 35000);
  var items = [];
  for (var r = 1; r < maxRows; r++) {
    var row = data[r];
    if (!row) continue;
    var sku = String(row[colSku] || "").trim().toUpperCase();
    var spec = String(row[colSpec] || "").trim();
    if (!sku || !spec) continue;
    items.push([sku, spec]);
  }

  var updatedAtIso = "";
  try {
    var driveFile = DriveApp.getFileById(opened.fileId);
    updatedAtIso = driveFile.getLastUpdated().toISOString();
  } catch (e) {
    updatedAtIso = new Date().toISOString();
  }

  return createJsonOutput({
    status: "ok",
    count: items.length,
    updated_at_iso: updatedAtIso,
    items: items
  });
}

function readSingleOgsmSheetRecords_(sheet, salesName, limit, filterYm) {
  if (!sheet) return [];
  var data = sheet.getDataRange().getValues();
  var records = [];

  for (var r = data.length - 1; r >= 1; r--) {
    var row = data[r];
    var ymd = formatTwYmdDashGas(row[1]);
    var clientName = String(row[3] || "").trim();
    if (!ymd && !clientName) continue;
    if (filterYm && ymd.indexOf(filterYm) !== 0) continue;

    var amtRaw = row[17];
    var amtWan = parseFloat(String(amtRaw || "0").replace(/,/g, "").trim());
    if (isNaN(amtWan) || !isFinite(amtWan) || amtWan < 0) amtWan = 0;

    var actionPlan = String(row[12] || "").trim();
    records.push({
      source: "google_ogsm_sheet",
      cloud_row_index: r + 1,
      item_no: row[0] || r,
      report_date: ymd,
      weekday: String(row[2] || "").trim() || getTwWeekdayLabelGas(ymd),
      sales_name: salesName,
      customer_name: clientName,
      client_type: String(row[4] || "").trim(),
      visit_type: actionPlan || "實地拜訪",
      content_summary: String(row[5] || "").trim(),
      actual_result: String(row[6] || "").trim(),
      updated_at: formatTwDateTimeGas(row[7]),
      client_owner: String(row[8] || "").trim() || salesName,
      industry_type: String(row[9] || "").trim(),
      channel: String(row[10] || "").trim(),
      comp_channel: String(row[11] || "").trim(),
      action_plan: actionPlan,
      is_lost_retrieved: String(row[13] || "").trim(),
      product_series: String(row[14] || "").trim(),
      expected_month: String(row[15] || "").trim(),
      comp_brand: String(row[16] || "").trim(),
      estimated_amount_wan: amtWan,
      dependencies: String(row[18] || "").trim(),
      action_suggestion: String(row[19] || "").trim()
    });
    if (records.length >= limit) break;
  }
  return records;
}

/**
 * 唯讀讀取《業務日報表_資料庫》OGSM 日報資料（嚴格依登入身分與轄區隔離，主管可傳 ALL 彙整轄區全員）
 */
function handleGetOgsmDailyReports(auth, req) {
  var scopeRes = resolveAuthorizedSalesScopeForExternalSheets(auth, req, false);
  if (!scopeRes.ok) {
    return createJsonOutput({ status: "error", code: scopeRes.code, msg: scopeRes.msg });
  }

  var props = PropertiesService.getScriptProperties();
  var isTestMode = isOgsmTestModeEnabled(props);
  var opened = openConfiguredSpreadsheetByPropOrName(props, "REPORT_SHEET_ID", REPORT_DEFAULT_FILENAME);
  var limit = Math.min(Math.max(parseInt((req && req.limit) || "300", 10) || 300, 10), 800);
  var filterYm = String((req && req.year_month) || "").trim();

  if (scopeRes.targetSales === "ALL") {
    var allowedMap = scopeRes.allowedNamesMap || {};
    var targetNames = [];
    var seenNames = {};
    var pushTargetName = function (rawName) {
      var n = String(rawName || "").trim();
      if (!n || seenNames[n]) return;
      seenNames[n] = true;
      targetNames.push(n);
    };

    if (allowedMap["*"] === true) {
      var reqRegion = String((req && req.region) || "").trim();
      var normReqRegion = reqRegion ? normalizeCloudRegion(reqRegion) : "";
      var shared = scopeRes.sharedSettings || {};
      var actList = Array.isArray(shared.salespersons_order) ? shared.salespersons_order : [];
      for (var i = 0; i < actList.length; i++) {
        var item = actList[i];
        if (!item || !item.name) continue;
        if (normReqRegion && normalizeCloudRegion(item.region) !== normReqRegion) continue;
        pushTargetName(item.name);
      }
      if (!normReqRegion || normalizeCloudRegion((scopeRes.scope && scopeRes.scope.region) || "") === normReqRegion) {
        pushTargetName(auth.salesName);
      }
    } else {
      var keys = Object.keys(allowedMap);
      for (var k = 0; k < keys.length; k++) {
        var kn = keys[k];
        if (kn && kn !== "*" && allowedMap[kn]) {
          pushTargetName(kn);
        }
      }
    }

    var perSalesLimit = Math.min(80, Math.max(20, Math.floor(limit / Math.max(1, targetNames.length))));
    var allRecords = [];
    var recordsBySales = {};

    for (var t = 0; t < targetNames.length; t++) {
      var memberName = targetNames[t];
      var memberSheet = findOgsmUserSheet(opened.ss, memberName, isTestMode, false);
      var memberRecs = readSingleOgsmSheetRecords_(memberSheet, memberName, perSalesLimit, filterYm);
      recordsBySales[memberName] = memberRecs;
      for (var m = 0; m < memberRecs.length; m++) {
        allRecords.push(memberRecs[m]);
      }
    }

    allRecords.sort(function (a, b) {
      var cmp = String(b.report_date || "").localeCompare(String(a.report_date || ""));
      if (cmp !== 0) return cmp;
      return (Number(b.cloud_row_index) || 0) - (Number(a.cloud_row_index) || 0);
    });
    if (allRecords.length > 800) {
      allRecords = allRecords.slice(0, 800);
    }

    return createJsonOutput({
      status: "ok",
      sales_name: "ALL",
      multi_sales: true,
      is_test_mode: isTestMode,
      count: allRecords.length,
      records: allRecords,
      records_by_sales: recordsBySales
    });
  }

  var targetSales = scopeRes.targetSales;
  var sheet = findOgsmUserSheet(opened.ss, targetSales, isTestMode, false);

  if (!sheet) {
    return createJsonOutput({
      status: "ok",
      sales_name: targetSales,
      is_test_mode: isTestMode,
      records: [],
      count: 0
    });
  }

  var records = readSingleOgsmSheetRecords_(sheet, targetSales, limit, filterYm);

  return createJsonOutput({
    status: "ok",
    sales_name: targetSales,
    sheet_name: sheet.getName(),
    is_test_mode: isTestMode,
    count: records.length,
    records: records
  });
}

/**
 * 雙向寫回《業務日報表_資料庫》（採排隊鎖定、防重複送出、防公式注入、僅附加至最末列）
 */
function handleSaveOgsmDailyReport(auth, req) {
  var scopeRes = resolveAuthorizedSalesScopeForExternalSheets(auth, req, true);
  if (!scopeRes.ok) {
    return createJsonOutput({ status: "error", code: scopeRes.code, msg: scopeRes.msg });
  }

  var targetSales = scopeRes.targetSales;
  var reportDate = formatTwYmdDashGas(req.report_date || req.date || "");
  var customerName = String(req.customer_name || req.client_name || "").trim();
  if (!reportDate || !customerName) {
    return createJsonOutput({
      status: "error",
      code: 400,
      msg: "[資料防呆] 寫入雲端日報時，「拜訪日期」與「客戶名稱」不可空白。"
    });
  }

  var clientType = String(req.client_type || req.client_nature || "").trim();
  var contentSummary = String(req.content_summary || req.content || "").trim();
  var actualResult = String(req.actual_result || req.result || contentSummary).trim();
  var clientOwner = String(req.client_owner || targetSales).trim();
  var industryType = String(req.industry_type || req.industry || "").trim();
  var channel = String(req.channel || "").trim();
  var compChannel = String(req.comp_channel || "").trim();
  var actionPlan = String(req.action_plan || req.visit_type || "實地拜訪").trim();
  var isLostRetrieved = String(req.is_lost_retrieved || "").trim();
  if (isLostRetrieved === "無" || isLostRetrieved === "否") isLostRetrieved = "";
  var productSeries = String(req.product_series || req.promoted_products || "").trim();
  var expectedMonth = String(req.expected_month || req.est_quarter || "").trim();
  var compBrand = String(req.comp_brand || req.competing_brand || "").trim();
  var rawAmtWan = req.estimated_amount_wan !== undefined ? req.estimated_amount_wan : (req.est_scale_wan !== undefined ? req.est_scale_wan : 0);
  var amtWan = parseFloat(String(rawAmtWan || "0").replace(/,/g, "").trim());
  if (isNaN(amtWan) || !isFinite(amtWan) || amtWan < 0) amtWan = 0;
  var dependencies = String(req.dependencies || "").trim();

  var lock = LockService.getScriptLock();
  if (!lock.tryLock(15000)) {
    return createJsonOutput({
      status: "error",
      code: 429,
      msg: "[系統忙碌] 雲端日報寫入排隊中，請稍候再試。"
    });
  }

  try {
    var props = PropertiesService.getScriptProperties();
    var isTestMode = isOgsmTestModeEnabled(props);
    var opened = openConfiguredSpreadsheetByPropOrName(props, "REPORT_SHEET_ID", REPORT_DEFAULT_FILENAME);
    var sheet = findOgsmUserSheet(opened.ss, targetSales, isTestMode, true);
    if (sheet.getLastRow() === 0) {
      ensureOgsmSheetHeaders(sheet);
    }

    var rowMeta = findLastValidOgsmDataRowGas_(sheet);
    var lastRow = rowMeta.lastValidRow;
    if (lastRow > 1) {
      var checkCount = Math.min(10, lastRow - 1);
      var recentRows = sheet.getRange(lastRow - checkCount + 1, 1, checkCount, 8).getValues();
      var nowMs = new Date().getTime();
      for (var i = recentRows.length - 1; i >= 0; i--) {
        var rr = recentRows[i];
        var rrDate = formatTwYmdDashGas(rr[1]);
        var rrCust = String(rr[3] || "").replace(/^'/, "").trim();
        var rrCont = String(rr[5] || "").replace(/^'/, "").trim();
        var rrRes = String(rr[6] || "").replace(/^'/, "").trim();
        var rrTimeMs = rr[7] instanceof Date ? rr[7].getTime() : new Date(String(rr[7] || "").replace(/^'/, "").replace(/-/g, "/")).getTime();
        if (rrDate === reportDate && rrCust === customerName && rrCont === contentSummary && rrRes === actualResult) {
          if (!isNaN(rrTimeMs) && Math.abs(nowMs - rrTimeMs) <= 60000) {
            return createJsonOutput({
              status: "ok",
              deduplicated: true,
              row_index: lastRow - checkCount + 1 + i,
              sheet_name: sheet.getName(),
              is_test_mode: isTestMode,
              msg: "雲端日報已存在相同紀錄，已自動略過重複寫入。"
            });
          }
        }
      }
    }

    var weekday = getTwWeekdayLabelGas(reportDate);
    var updatedAt = Utilities.formatDate(new Date(), "Asia/Taipei", "yyyy-MM-dd HH:mm:ss");
    var itemIndex = rowMeta.nextItemNo;
    var targetRow = Math.max(2, lastRow + 1);

    var newRow = [
      itemIndex,
      toOgsmPlainTextStringGas_(reportDate),
      weekday,
      sanitizeSheetCellValue(customerName),
      sanitizeSheetCellValue(clientType),
      sanitizeSheetCellValue(contentSummary),
      sanitizeSheetCellValue(actualResult),
      toOgsmPlainTextStringGas_(updatedAt),
      sanitizeSheetCellValue(clientOwner),
      sanitizeSheetCellValue(industryType),
      sanitizeSheetCellValue(channel),
      sanitizeSheetCellValue(compChannel),
      sanitizeSheetCellValue(actionPlan),
      sanitizeSheetCellValue(isLostRetrieved),
      sanitizeSheetCellValue(productSeries),
      expectedMonth ? toOgsmPlainTextStringGas_(expectedMonth) : "",
      sanitizeSheetCellValue(compBrand),
      amtWan,
      sanitizeSheetCellValue(dependencies),
      ""
    ];

    writeOgsmRowCompatibleGas_(sheet, targetRow, newRow);

    return createJsonOutput({
      status: "ok",
      deduplicated: false,
      row_index: targetRow,
      sheet_name: sheet.getName(),
      is_test_mode: isTestMode,
      updated_at: updatedAt,
      msg: "已成功同步寫回 Google 業務日報表"
    });
  } finally {
    lock.releaseLock();
  }
}

function formatCrmShortCustomerNameGas(rawName) {
  var clean = String(rawName || "").replace(/^'/, "").replace(/\s+/g, " ").trim();
  if (!clean) return "";
  return Array.from(clean).slice(0, 4).join("");
}

function isCrmStatusVoidedGas(rawStatus) {
  var s = String(rawStatus || "").replace(/^'/, "").trim();
  return s.indexOf("[已作廢]") === 0;
}

function extractOriginalStatusFromVoidedGas(rawStatus) {
  var s = String(rawStatus || "").replace(/^'/, "").trim();
  var idx = s.indexOf("| 原狀態:");
  if (idx === -1) return "";
  return s.slice(idx + 5).trim();
}

function toOgsmPlainTextStringGas_(val) {
  var s = String(val === null || val === undefined ? "" : val).replace(/^'+/, "").trim();
  if (!s) return "";
  return "'" + s;
}

function findLastValidOgsmDataRowGas_(sheet) {
  if (!sheet) return { lastValidRow: 0, nextItemNo: 1 };
  var maxRow = sheet.getLastRow();
  if (maxRow < 1) return { lastValidRow: 0, nextItemNo: 1 };
  var vals = sheet.getRange(1, 1, maxRow, 4).getValues();
  var lastValidRow = 1;
  for (var r = vals.length - 1; r >= 1; r--) {
    var bStr = formatTwYmdDashGas(vals[r][1]) || String(vals[r][1] || "").replace(/^'+/, "").trim();
    var dStr = String(vals[r][3] || "").replace(/^'+/, "").trim();
    if (bStr || dStr) {
      lastValidRow = r + 1;
      break;
    }
  }
  var nextItemNo = 1;
  if (lastValidRow >= 2) {
    var prevNo = parseInt(String(vals[lastValidRow - 1][0] || "").replace(/^'+/, "").trim(), 10);
    nextItemNo = (!isNaN(prevNo) && isFinite(prevNo) && prevNo > 0) ? (prevNo + 1) : lastValidRow;
  }
  return { lastValidRow: lastValidRow, nextItemNo: nextItemNo };
}

function getOgsmTrashDriveFileNameGas_(salesName, isTestMode) {
  var cleanSales = String(salesName || "").replace(/[\\/:*?"<>|\s]+/g, "_").trim();
  return (isTestMode ? "ogsm_trash_test_" : "ogsm_trash_") + cleanSales + ".json";
}

function writeOgsmRowCompatibleGas_(sheet, targetRow, row20) {
  if (!sheet || targetRow < 1) return;
  var existingCols = sheet.getLastColumn();
  var writeLen = existingCols >= 8 ? Math.min(row20.length, existingCols) : row20.length;
  var sliced = row20.slice(0, writeLen);
  sheet.getRange(targetRow, 1, 1, writeLen).setValues([sliced]);
}

function findMatchingOgsmRowGas_(sheet, expectedRowIndex, origDate, origCust, origUpdatedAt) {
  if (!sheet) return 0;
  var lastRow = sheet.getLastRow();
  if (lastRow < 2) return 0;
  var normDate = formatTwYmdDashGas(origDate);
  var normCust = String(origCust || "").replace(/^'/, "").trim();
  var normUpdated = String(origUpdatedAt || "").trim();

  var isMatch = function (rowArr, strictUpdated) {
    var rDate = formatTwYmdDashGas(rowArr[1]);
    var rCust = String(rowArr[3] || "").replace(/^'/, "").trim();
    if (normDate && rDate !== normDate) return false;
    if (normCust && rCust !== normCust) return false;
    if (strictUpdated && normUpdated) {
      var rUpd = formatTwDateTimeGas(rowArr[7]);
      if (rUpd && rUpd !== normUpdated) return false;
    }
    return true;
  };

  if (expectedRowIndex >= 2 && expectedRowIndex <= lastRow) {
    var targetRow = sheet.getRange(expectedRowIndex, 1, 1, 20).getValues()[0];
    if (isMatch(targetRow, false)) return expectedRowIndex;
  }

  var allRows = sheet.getRange(2, 1, lastRow - 1, 20).getValues();
  if (normUpdated) {
    for (var i = allRows.length - 1; i >= 0; i--) {
      if (isMatch(allRows[i], true)) return i + 2;
    }
  }
  for (var j = allRows.length - 1; j >= 0; j--) {
    if (isMatch(allRows[j], false)) return j + 2;
  }
  return 0;
}

function findMatchingCrmRowGas_(sheet, expectedRowIndex, ownerSales, origCust, origCreatedAt) {
  if (!sheet) return 0;
  var lastRow = sheet.getLastRow();
  if (lastRow < 2) return 0;
  var cleanOwner = String(ownerSales || "").trim();
  var normCust = String(origCust || "").replace(/^'/, "").trim();
  var shortCust = formatCrmShortCustomerNameGas(normCust);
  var normCreated = String(origCreatedAt || "").trim();

  var isMatch = function (rowArr, strictCreated) {
    var rUser = String(rowArr[1] || "").replace(/^'/, "").trim();
    var rClient = String(rowArr[2] || "").replace(/^'/, "").trim();
    var rOwner = String(rowArr[17] || "").replace(/^'/, "").trim();
    if (rUser !== cleanOwner && rOwner !== cleanOwner) return false;
    if (normCust) {
      var rShort = formatCrmShortCustomerNameGas(rClient);
      if (rClient !== normCust && rShort !== shortCust) return false;
    }
    if (strictCreated && normCreated) {
      var rCr = formatTwDateTimeGas(rowArr[0]);
      if (rCr && rCr !== normCreated) return false;
    }
    return true;
  };

  if (expectedRowIndex >= 2 && expectedRowIndex <= lastRow) {
    var rowData = sheet.getRange(expectedRowIndex, 1, 1, 20).getValues()[0];
    if (isMatch(rowData, false)) return expectedRowIndex;
  }

  var allData = sheet.getRange(2, 1, lastRow - 1, 20).getValues();
  if (normCreated) {
    for (var i = allData.length - 1; i >= 0; i--) {
      if (isMatch(allData[i], true)) return i + 2;
    }
  }
  for (var j = allData.length - 1; j >= 0; j--) {
    if (isMatch(allData[j], false)) return j + 2;
  }
  return 0;
}

/**
 * 唯讀讀取《客戶關係表單 (回覆)》CRM 商機案件（嚴格依登入者／區域主管隔離，自動隱藏已作廢紀錄）
 */
function handleGetCrmCases(auth, req) {
  var scopeRes = resolveAuthorizedSalesScopeForExternalSheets(auth, req, false);
  if (!scopeRes.ok) {
    return createJsonOutput({ status: "error", code: scopeRes.code, msg: scopeRes.msg });
  }

  var props = PropertiesService.getScriptProperties();
  var isTestMode = isOgsmTestModeEnabled(props);
  var opened = openConfiguredSpreadsheetByPropOrName(props, "CRM_SHEET_ID", CRM_DEFAULT_FILENAME);
  var sheetName = isTestMode ? "測試_CRM表單回應" : CRM_DEFAULT_SHEET_NAME;
  var sheet = opened.ss.getSheetByName(sheetName);
  if (!sheet && !isTestMode) {
    sheet = opened.ss.getSheets()[0];
  }
  if (!sheet) {
    return createJsonOutput({
      status: "ok",
      is_test_mode: isTestMode,
      count: 0,
      cases: []
    });
  }

  var data = sheet.getDataRange().getValues();
  var allowedMap = scopeRes.allowedNamesMap;
  var allowAll = allowedMap["*"] === true;
  var onlyDeleted = Boolean(req && (req.only_deleted === true || req.only_deleted === "true"));
  var filterClient = String((req && req.client_name) || "").trim().toLowerCase();
  var filterKw = String((req && req.keyword) || "").trim().toLowerCase();
  var filterStart = onlyDeleted ? "" : formatTwYmdDashGas((req && req.start_date) || "");
  var filterEnd = onlyDeleted ? "" : formatTwYmdDashGas((req && req.end_date) || "");
  var limit = Math.min(Math.max(parseInt((req && req.limit) || "200", 10) || 200, 10), 500);

  var cases = [];
  for (var r = data.length - 1; r >= 1; r--) {
    var row = data[r];
    var cUser = String(row[1] || "").trim();
    var cClient = String(row[2] || "").trim();
    var cOwner = String(row[17] || "").trim();
    var followStatus = String(row[18] || "").replace(/^'/, "").trim();
    var isVoided = isCrmStatusVoidedGas(followStatus);
    if (!cClient && !cUser) continue;

    if (onlyDeleted) {
      if (!isVoided) continue;
      if (cUser !== auth.salesName && cOwner !== auth.salesName) continue;
    } else {
      if (isVoided) continue;
      if (!allowAll && !allowedMap[cUser] && !allowedMap[cOwner]) {
        continue;
      }
    }

    var cCreatedAt = formatTwDateTimeGas(row[0]);
    var cVisitDate = formatTwYmdDashGas(row[9]) || String(row[9] || "").trim();
    var refYmd = formatTwYmdDashGas(cVisitDate) || (cCreatedAt ? cCreatedAt.slice(0, 10) : "");
    if ((filterStart || filterEnd) && refYmd) {
      if (filterStart && refYmd < filterStart) continue;
      if (filterEnd && refYmd > filterEnd) continue;
    }

    if (filterClient) {
      var lc = cClient.toLowerCase();
      if (lc.indexOf(filterClient) === -1 && filterClient.indexOf(lc) === -1) {
        continue;
      }
    }

    var cPurpose = String(row[11] || "").trim();
    var cProducts = String(row[10] || "").trim();
    var cStatus = String(row[15] || "").trim();
    if (filterKw) {
      var hay = (cClient + " " + cPurpose + " " + cProducts + " " + cStatus + " " + cUser).toLowerCase();
      if (hay.indexOf(filterKw) === -1) continue;
    }

    var amtWan = parseFloat(String(row[13] || "0").replace(/,/g, "").trim());
    if (isNaN(amtWan) || !isFinite(amtWan) || amtWan < 0) amtWan = 0;

    cases.push({
      source: "google_crm_sheet",
      row_index: r + 1,
      created_at: cCreatedAt,
      sales_name: cUser,
      customer_name: cClient,
      channel: String(row[3] || "").trim(),
      comp_channel: String(row[4] || "").trim(),
      action_plan: String(row[5] || "").trim(),
      client_nature: String(row[6] || "").trim(),
      is_lost_retrieved: String(row[7] || "").trim(),
      industry_type: String(row[8] || "").trim(),
      visit_date: cVisitDate,
      product_series: cProducts,
      project_name: cPurpose,
      expected_month: String(row[12] || "").trim(),
      est_amount_wan: amtWan,
      est_amount: Math.round(amtWan * 10000),
      dependencies: String(row[14] || "").trim(),
      status_description: cStatus,
      comp_brand: String(row[16] || "").trim(),
      client_owner: cOwner,
      follow_up_status: String(row[18] || "").trim(),
      product_subcategory: String(row[21] || "").trim(),
      is_kpi_case: String(row[22] || "").trim(),
      is_closed_order: String(row[23] || "").trim(),
      is_new_client: String(row[24] || "").trim()
    });
    if (cases.length >= limit) break;
  }

  return createJsonOutput({
    status: "ok",
    sheet_name: sheet.getName(),
    is_test_mode: isTestMode,
    start_date: filterStart,
    end_date: filterEnd,
    count: cases.length,
    cases: cases
  });
}

/**
 * 雙向寫回《客戶關係表單 (回覆)》（採排隊鎖定、防重複送出、防公式注入、僅附加至最末列）
 */
function handleSyncOgsmToCrm(auth, req) {
  var scopeRes = resolveAuthorizedSalesScopeForExternalSheets(auth, req, true);
  if (!scopeRes.ok) {
    return createJsonOutput({ status: "error", code: scopeRes.code, msg: scopeRes.msg });
  }

  var userName = scopeRes.targetSales;
  var rawClientName = String(req.customer_name || req.client_name || "").trim();
  var clientName = formatCrmShortCustomerNameGas(rawClientName);
  if (!userName || !clientName) {
    return createJsonOutput({
      status: "error",
      code: 400,
      msg: "[資料防呆] 寫入 CRM 表單時，「業務姓名」與「客戶名稱」為必填欄位。"
    });
  }

  var clientOwner = String(req.client_owner || userName).trim();
  var visitDate = formatTwCrmVisitDateGas(req.visit_date || req.report_date || req.date || new Date());
  var channel = String(req.channel || "直販").trim();
  var rawCompChannel = String(req.comp_channel || "").trim();
  var compChannel = (rawCompChannel === "無" || rawCompChannel === "none") ? "" : rawCompChannel;
  var actionPlan = String(req.action_plan || "出差到客戶端拜訪").trim();
  var clientNature = String(req.client_nature || req.client_type || "").trim();
  var rawLost = String(req.is_lost_retrieved || "").trim();
  var isLostRetrieved = (rawLost === "無" || rawLost === "none" || rawLost === "否") ? "" : rawLost;
  var industryType = String(req.industry_type || req.industry || "").trim();
  var promotedProducts = String(req.promoted_products || req.product_series || "").trim();
  var purposeOrProject = String(req.purpose_or_project || req.project_name || req.content_summary || "").trim();
  var expectedMonth = String(req.expected_month || req.est_quarter || "").trim();
  var rawAmtWan = req.estimated_amount_wan !== undefined ? req.estimated_amount_wan : (req.est_scale_wan !== undefined ? req.est_scale_wan : 0);
  var amtWan = parseFloat(String(rawAmtWan || "0").replace(/,/g, "").trim());
  if (isNaN(amtWan) || !isFinite(amtWan) || amtWan < 0) amtWan = 0;
  var dependencies = String(req.dependencies || "").trim();
  var statusDescription = String(req.status_description || req.actual_result || req.content_summary || "").trim();
  var competingBrand = String(req.comp_brand || req.competing_brand || "").trim();
  var isKpiStr = (req.is_kpi_case === true || req.is_kpi_case === "是" || req.is_kpi_case === "1") ? "是" : "否";

  var lock = LockService.getScriptLock();
  if (!lock.tryLock(15000)) {
    return createJsonOutput({
      status: "error",
      code: 429,
      msg: "[系統忙碌] CRM 商機寫入排隊中，請稍候再試。"
    });
  }

  try {
    var props = PropertiesService.getScriptProperties();
    var isTestMode = isOgsmTestModeEnabled(props);
    var opened = openConfiguredSpreadsheetByPropOrName(props, "CRM_SHEET_ID", CRM_DEFAULT_FILENAME);
    var sheet = isTestMode ? opened.ss.getSheetByName("測試_CRM表單回應") : opened.ss.getSheetByName(CRM_DEFAULT_SHEET_NAME);
    if (!sheet && isTestMode) {
      var prodSheet = opened.ss.getSheetByName(CRM_DEFAULT_SHEET_NAME) || opened.ss.getSheets()[0];
      sheet = opened.ss.insertSheet("測試_CRM表單回應");
      var srcHeaders = prodSheet.getLastRow() >= 1 ? prodSheet.getRange(1, 1, 1, Math.max(26, prodSheet.getLastColumn())).getValues()[0] : [];
      if (srcHeaders.length > 0) {
        sheet.appendRow(srcHeaders);
        sheet.setFrozenRows(1);
      }
    } else if (!sheet) {
      sheet = opened.ss.getSheets()[0];
    }

    var lastRow = sheet.getLastRow();
    if (lastRow > 1) {
      var checkCount = Math.min(10, lastRow - 1);
      var recentRows = sheet.getRange(lastRow - checkCount + 1, 1, checkCount, 12).getValues();
      var nowMs = new Date().getTime();
      for (var i = recentRows.length - 1; i >= 0; i--) {
        var rr = recentRows[i];
        var rrUser = String(rr[1] || "").replace(/^'/, "").trim();
        var rrCust = String(rr[2] || "").replace(/^'/, "").trim();
        var rrVisit = formatTwCrmVisitDateGas(rr[9]);
        var rrProj = String(rr[11] || "").replace(/^'/, "").trim();
        var rrTimeMs = rr[0] instanceof Date ? rr[0].getTime() : NaN;
        if (rrUser === userName && rrCust === clientName && rrVisit === visitDate && rrProj === purposeOrProject) {
          if (isNaN(rrTimeMs) || Math.abs(nowMs - rrTimeMs) <= 60000) {
            return createJsonOutput({
              status: "ok",
              deduplicated: true,
              row_index: lastRow - checkCount + 1 + i,
              sheet_name: sheet.getName(),
              is_test_mode: isTestMode,
              msg: "CRM 表單已存在相同商機紀錄，已自動略過重複寫入。"
            });
          }
        }
      }
    }

    var timestampStr = formatTwCrmTimestampGas(new Date());
    var maxCols = Math.max(sheet.getLastColumn(), 26);
    var newRow = [];
    for (var k = 0; k < maxCols; k++) newRow.push("");

    newRow[0] = timestampStr;
    newRow[1] = sanitizeSheetCellValue(userName);
    newRow[2] = sanitizeSheetCellValue(clientName);
    newRow[3] = sanitizeSheetCellValue(channel);
    newRow[4] = sanitizeSheetCellValue(compChannel);
    newRow[5] = sanitizeSheetCellValue(actionPlan);
    newRow[6] = sanitizeSheetCellValue(clientNature);
    newRow[7] = sanitizeSheetCellValue(isLostRetrieved);
    newRow[8] = sanitizeSheetCellValue(industryType);
    newRow[9] = visitDate;
    newRow[10] = sanitizeSheetCellValue(promotedProducts);
    newRow[11] = sanitizeSheetCellValue(purposeOrProject);
    newRow[12] = sanitizeSheetCellValue(expectedMonth);
    newRow[13] = amtWan;
    newRow[14] = sanitizeSheetCellValue(dependencies);
    newRow[15] = sanitizeSheetCellValue(statusDescription);
    newRow[16] = sanitizeSheetCellValue(competingBrand);
    newRow[17] = sanitizeSheetCellValue(clientOwner);
    newRow[18] = sanitizeSheetCellValue(req.follow_up_status || "");
    newRow[19] = sanitizeSheetCellValue(req.no_contact_reason || "");
    newRow[20] = sanitizeSheetCellValue(req.reassigned_info || "");
    newRow[21] = sanitizeSheetCellValue(req.product_subcategory || "");
    newRow[22] = isKpiStr;
    newRow[23] = sanitizeSheetCellValue(req.is_closed_order || "");
    newRow[24] = sanitizeSheetCellValue(req.is_new_client || "");
    newRow[25] = sanitizeSheetCellValue(statusDescription);

    sheet.appendRow(newRow);

    return createJsonOutput({
      status: "ok",
      deduplicated: false,
      mode: "insert",
      row_index: sheet.getLastRow(),
      sheet_name: sheet.getName(),
      is_test_mode: isTestMode,
      msg: "已成功同步新增至客戶關係表單 (CRM)"
    });
  } finally {
    lock.releaseLock();
  }
}

/**
 * 修改個人《業務日報表_資料庫》指定列（嚴格限本人操作，背景自動核對原日期與原客戶名防位移）
 */
function handleUpdateOgsmDailyReport(auth, req) {
  var reqSales = String((req && req.target_sales) || "").trim();
  if (reqSales && reqSales !== auth.salesName) {
    return createJsonOutput({
      status: "error",
      code: 403,
      msg: "[權限拒絕] 僅限業務本人修改自己的日報紀錄。"
    });
  }

  var targetSales = auth.salesName;
  var expectedRow = parseInt((req && req.cloud_row_index) || "0", 10) || 0;
  var origDate = (req && (req.orig_report_date || req.report_date)) || "";
  var origCust = (req && (req.orig_customer_name || req.customer_name)) || "";
  var origUpdatedAt = (req && req.orig_updated_at) || "";

  var reportDate = formatTwYmdDashGas(req.report_date || req.date || "");
  var customerName = String(req.customer_name || req.client_name || "").trim();
  if (!reportDate || !customerName) {
    return createJsonOutput({
      status: "error",
      code: 400,
      msg: "[資料防呆] 修改日報時，「拜訪日期」與「客戶名稱」不可空白。"
    });
  }

  var lock = LockService.getScriptLock();
  if (!lock.tryLock(15000)) {
    return createJsonOutput({ status: "error", code: 429, msg: "[系統忙碌] 雲端日報寫入排隊中，請稍候再試。" });
  }

  try {
    var props = PropertiesService.getScriptProperties();
    var isTestMode = isOgsmTestModeEnabled(props);
    var opened = openConfiguredSpreadsheetByPropOrName(props, "REPORT_SHEET_ID", REPORT_DEFAULT_FILENAME);
    var sheet = findOgsmUserSheet(opened.ss, targetSales, isTestMode, false);
    if (!sheet) {
      return createJsonOutput({ status: "error", code: 404, msg: "找不到您的雲端日報分頁，請先重新整理。" });
    }

    var matchedRow = findMatchingOgsmRowGas_(sheet, expectedRow, origDate, origCust, origUpdatedAt);
    if (!matchedRow) {
      return createJsonOutput({
        status: "error",
        code: 409,
        msg: "該筆日報在試算表中的位置已異動或不存在，請先點擊「重新整理」後再修改。"
      });
    }

    var readCols = Math.min(20, Math.max(8, sheet.getLastColumn()));
    var existingRaw = sheet.getRange(matchedRow, 1, 1, readCols).getValues()[0];
    var existing = existingRaw.slice(0, 20);
    while (existing.length < 20) existing.push("");
    var weekday = getTwWeekdayLabelGas(reportDate);
    var updatedAt = Utilities.formatDate(new Date(), "Asia/Taipei", "yyyy-MM-dd HH:mm:ss");
    var clientType = String(req.client_type || "").trim();
    var contentSummary = String(req.content_summary || "").trim();
    var actualResult = String(req.actual_result || contentSummary).trim();
    var clientOwner = String(req.client_owner || existing[8] || targetSales).trim();
    var industryType = String(req.industry_type !== undefined ? req.industry_type : (existing[9] || "")).trim();
    var channel = String(req.channel !== undefined ? req.channel : (existing[10] || "")).trim();
    var compChannel = String(req.comp_channel !== undefined ? req.comp_channel : (existing[11] || "")).trim();
    var actionPlan = String(req.action_plan || req.visit_type || existing[12] || "實地拜訪").trim();
    var isLostRetrieved = String(req.is_lost_retrieved !== undefined ? req.is_lost_retrieved : (existing[13] || "")).trim();
    if (isLostRetrieved === "無" || isLostRetrieved === "否") isLostRetrieved = "";
    var productSeries = String(req.product_series !== undefined ? req.product_series : (existing[14] || "")).trim();
    var expectedMonth = String(req.expected_month !== undefined ? req.expected_month : (existing[15] || "")).trim();
    var compBrand = String(req.comp_brand !== undefined ? req.comp_brand : (existing[16] || "")).trim();
    var amtWan = existing[17];
    if (req.estimated_amount_wan !== undefined && req.estimated_amount_wan !== "") {
      var parsedAmt = parseFloat(String(req.estimated_amount_wan).replace(/,/g, "").trim());
      amtWan = (!isNaN(parsedAmt) && isFinite(parsedAmt) && parsedAmt >= 0) ? parsedAmt : 0;
    }
    var dependencies = String(req.dependencies !== undefined ? req.dependencies : (existing[18] || "")).trim();

    var updatedRow = [
      existing[0] || (matchedRow - 1),
      toOgsmPlainTextStringGas_(reportDate),
      weekday,
      sanitizeSheetCellValue(customerName),
      sanitizeSheetCellValue(clientType),
      sanitizeSheetCellValue(contentSummary),
      sanitizeSheetCellValue(actualResult),
      toOgsmPlainTextStringGas_(updatedAt),
      sanitizeSheetCellValue(clientOwner),
      sanitizeSheetCellValue(industryType),
      sanitizeSheetCellValue(channel),
      sanitizeSheetCellValue(compChannel),
      sanitizeSheetCellValue(actionPlan),
      sanitizeSheetCellValue(isLostRetrieved),
      sanitizeSheetCellValue(productSeries),
      expectedMonth ? toOgsmPlainTextStringGas_(expectedMonth) : "",
      sanitizeSheetCellValue(compBrand),
      amtWan,
      sanitizeSheetCellValue(dependencies),
      existing[19] || ""
    ];

    writeOgsmRowCompatibleGas_(sheet, matchedRow, updatedRow);

    return createJsonOutput({
      status: "ok",
      mode: "update",
      row_index: matchedRow,
      sheet_name: sheet.getName(),
      is_test_mode: isTestMode,
      updated_at: updatedAt,
      msg: "已成功更新 Google 業務日報表"
    });
  } finally {
    lock.releaseLock();
  }
}

/**
 * 刪除個人《業務日報表_資料庫》指定列（改備份至本系統 Google 硬碟個人 JSON 隔離檔，絕不污染共用日報活頁簿）
 */
function handleDeleteOgsmDailyReport(auth, req) {
  var reqSales = String((req && req.target_sales) || "").trim();
  if (reqSales && reqSales !== auth.salesName) {
    return createJsonOutput({
      status: "error",
      code: 403,
      msg: "[權限拒絕] 僅限業務本人刪除自己的日報紀錄。"
    });
  }

  var targetSales = auth.salesName;
  var expectedRow = parseInt((req && req.cloud_row_index) || "0", 10) || 0;
  var origDate = (req && (req.orig_report_date || req.report_date)) || "";
  var origCust = (req && (req.orig_customer_name || req.customer_name)) || "";
  var origUpdatedAt = (req && req.orig_updated_at) || "";

  var lock = LockService.getScriptLock();
  if (!lock.tryLock(15000)) {
    return createJsonOutput({ status: "error", code: 429, msg: "[系統忙碌] 雲端日報刪除排隊中，請稍候再試。" });
  }

  try {
    var props = PropertiesService.getScriptProperties();
    var isTestMode = isOgsmTestModeEnabled(props);
    var opened = openConfiguredSpreadsheetByPropOrName(props, "REPORT_SHEET_ID", REPORT_DEFAULT_FILENAME);
    var sheet = findOgsmUserSheet(opened.ss, targetSales, isTestMode, false);
    if (!sheet) {
      return createJsonOutput({ status: "error", code: 404, msg: "找不到您的雲端日報分頁。" });
    }

    var matchedRow = findMatchingOgsmRowGas_(sheet, expectedRow, origDate, origCust, origUpdatedAt);
    if (!matchedRow) {
      return createJsonOutput({
        status: "error",
        code: 409,
        msg: "該筆日報在試算表中的位置已異動或已被刪除，請先點擊「重新整理」。"
      });
    }

    var readCols = Math.min(20, Math.max(8, sheet.getLastColumn()));
    var rowRaw = sheet.getRange(matchedRow, 1, 1, readCols).getValues()[0];
    var normRow20 = rowRaw.slice(0, 20);
    while (normRow20.length < 20) normRow20.push("");
    var deletedAt = Utilities.formatDate(new Date(), "Asia/Taipei", "yyyy-MM-dd HH:mm:ss");
    normRow20[1] = formatTwYmdDashGas(normRow20[1]) || String(normRow20[1] || "").replace(/^'+/, "");
    normRow20[7] = formatTwDateTimeGas(normRow20[7]) || String(normRow20[7] || "").replace(/^'+/, "");
    for (var ci = 0; ci < 20; ci++) {
      if (typeof normRow20[ci] === "string") {
        normRow20[ci] = normRow20[ci].replace(/^'+/, "");
      }
    }

    var folders = ensureCloudFolderStructure();
    var trashFileName = getOgsmTrashDriveFileNameGas_(targetSales, isTestMode);
    var trashList = readJsonFileInFolder(folders.salesFolder, trashFileName, []);
    if (!Array.isArray(trashList)) trashList = [];

    var trashId = "ogsm_" + new Date().getTime() + "_" + matchedRow;
    trashList.unshift({
      trash_id: trashId,
      deleted_at: deletedAt,
      sales_name: targetSales,
      source_sheet: sheet.getName(),
      orig_row_index: matchedRow,
      restored: false,
      restored_at: "",
      row20: normRow20
    });
    if (trashList.length > 200) {
      trashList = trashList.slice(0, 200);
    }
    writeJsonFileInFolder(folders.salesFolder, trashFileName, trashList);

    sheet.deleteRow(matchedRow);

    return createJsonOutput({
      status: "ok",
      mode: "delete",
      row_index: matchedRow,
      trash_id: trashId,
      backup_location: trashFileName,
      deleted_at: deletedAt,
      is_test_mode: isTestMode,
      msg: "已備份並刪除該筆雲端日報（可隨時於刪除還原救回）"
    });
  } finally {
    lock.releaseLock();
  }
}

/**
 * 查詢屬於登入者本人的可還原日報清單（優先讀取雲端硬碟個人 JSON 備份，並唯讀向下相容舊備份分頁）
 */
function handleGetDeletedOgsmDailyReports(auth, req) {
  var props = PropertiesService.getScriptProperties();
  var isTestMode = isOgsmTestModeEnabled(props);
  var records = [];

  var folders = ensureCloudFolderStructure();
  var trashFileName = getOgsmTrashDriveFileNameGas_(auth.salesName, isTestMode);
  var driveList = readJsonFileInFolder(folders.salesFolder, trashFileName, []);
  if (Array.isArray(driveList)) {
    for (var di = 0; di < driveList.length; di++) {
      var item = driveList[di];
      if (!item || item.restored) continue;
      var row20 = Array.isArray(item.row20) ? item.row20 : [];
      var dYmd = formatTwYmdDashGas(row20[1]);
      var dCust = String(row20[3] || "").replace(/^'+/, "").trim();
      if (!dYmd && !dCust) continue;
      records.push({
        source: "google_ogsm_trash_drive",
        trash_id: String(item.trash_id || ""),
        trash_row_index: 0,
        deleted_at: String(item.deleted_at || "").trim(),
        sales_name: auth.salesName,
        source_sheet: String(item.source_sheet || "").trim(),
        orig_row_index: Number(item.orig_row_index) || 0,
        report_date: dYmd,
        weekday: String(row20[2] || "").replace(/^'+/, "").trim(),
        customer_name: dCust,
        client_type: String(row20[4] || "").replace(/^'+/, "").trim(),
        content_summary: String(row20[5] || "").replace(/^'+/, "").trim(),
        actual_result: String(row20[6] || "").replace(/^'+/, "").trim(),
        updated_at: formatTwDateTimeGas(row20[7]),
        visit_type: String(row20[12] || "").replace(/^'+/, "").trim() || "實地拜訪",
        product_series: String(row20[14] || "").replace(/^'+/, "").trim(),
        expected_month: String(row20[15] || "").replace(/^'+/, "").trim()
      });
      if (records.length >= 100) break;
    }
  }

  // 唯讀向下相容：若先前曾建立舊版試算表隱藏備份分頁且尚未清除，一併讀出供還原，絕不新建
  if (records.length < 100) {
    try {
      var opened = openConfiguredSpreadsheetByPropOrName(props, "REPORT_SHEET_ID", REPORT_DEFAULT_FILENAME);
      var legacySheetName = isTestMode ? "測試_日報刪除備份" : "日報刪除備份";
      var backupSheet = opened.ss.getSheetByName(legacySheetName);
      if (backupSheet && backupSheet.getLastRow() >= 2) {
        var data = backupSheet.getDataRange().getValues();
        for (var r = data.length - 1; r >= 1; r--) {
          var row = data[r];
          var owner = String(row[1] || "").replace(/^'+/, "").trim();
          var restoreState = String(row[4] || "").replace(/^'+/, "").trim();
          if (owner !== auth.salesName) continue;
          if (restoreState.indexOf("已還原") === 0) continue;

          var ymd = formatTwYmdDashGas(row[6]);
          var cust = String(row[8] || "").replace(/^'+/, "").trim();
          if (!ymd && !cust) continue;

          records.push({
            source: "google_ogsm_trash",
            trash_id: "",
            trash_row_index: r + 1,
            deleted_at: formatTwDateTimeGas(row[0]),
            sales_name: auth.salesName,
            source_sheet: String(row[2] || "").replace(/^'+/, "").trim(),
            orig_row_index: Number(row[3]) || 0,
            report_date: ymd,
            weekday: String(row[7] || "").replace(/^'+/, "").trim(),
            customer_name: cust,
            client_type: String(row[9] || "").replace(/^'+/, "").trim(),
            content_summary: String(row[10] || "").replace(/^'+/, "").trim(),
            actual_result: String(row[11] || "").replace(/^'+/, "").trim(),
            updated_at: formatTwDateTimeGas(row[12]),
            visit_type: String(row[17] || "").replace(/^'+/, "").trim() || "實地拜訪",
            product_series: String(row[19] || "").replace(/^'+/, "").trim(),
            expected_month: String(row[20] || "").replace(/^'+/, "").trim()
          });
          if (records.length >= 100) break;
        }
      }
    } catch (legacyErr) {}
  }

  return createJsonOutput({
    status: "ok",
    is_test_mode: isTestMode,
    count: records.length,
    records: records
  });
}

/**
 * 一鍵還原已刪除之本人日報回個人《業務日報表_資料庫》（支援雲端硬碟 JSON 與舊備份分頁）
 */
function handleRestoreOgsmDailyReport(auth, req) {
  var trashId = String((req && req.trash_id) || "").trim();
  var trashRowIndex = parseInt((req && req.trash_row_index) || "0", 10) || 0;
  var origDate = formatTwYmdDashGas((req && req.report_date) || "");
  var origCust = String((req && req.customer_name) || "").trim();
  if (!trashId && trashRowIndex < 2) {
    return createJsonOutput({ status: "error", code: 400, msg: "無效的還原識別參數。" });
  }

  var lock = LockService.getScriptLock();
  if (!lock.tryLock(15000)) {
    return createJsonOutput({ status: "error", code: 429, msg: "[系統忙碌] 雲端日報還原排隊中，請稍候再試。" });
  }

  try {
    var props = PropertiesService.getScriptProperties();
    var isTestMode = isOgsmTestModeEnabled(props);
    var opened = openConfiguredSpreadsheetByPropOrName(props, "REPORT_SHEET_ID", REPORT_DEFAULT_FILENAME);
    var nowStr = Utilities.formatDate(new Date(), "Asia/Taipei", "yyyy-MM-dd HH:mm:ss");

    if (trashId) {
      var folders = ensureCloudFolderStructure();
      var trashFileName = getOgsmTrashDriveFileNameGas_(auth.salesName, isTestMode);
      var trashList = readJsonFileInFolder(folders.salesFolder, trashFileName, []);
      if (!Array.isArray(trashList)) trashList = [];

      var foundIdx = -1;
      for (var ti = 0; ti < trashList.length; ti++) {
        if (trashList[ti] && String(trashList[ti].trash_id || "") === trashId) {
          foundIdx = ti;
          break;
        }
      }
      if (foundIdx === -1) {
        return createJsonOutput({ status: "error", code: 404, msg: "找不到該筆雲端硬碟備份紀錄。" });
      }
      var targetItem = trashList[foundIdx];
      if (targetItem.restored) {
        return createJsonOutput({ status: "ok", already_restored: true, msg: "該筆日報先前已還原。" });
      }

      var rawRow20 = Array.isArray(targetItem.row20) ? targetItem.row20.slice(0, 20) : [];
      while (rawRow20.length < 20) rawRow20.push("");
      var bDateDrive = formatTwYmdDashGas(rawRow20[1]) || origDate;
      var userSheetDrive = findOgsmUserSheet(opened.ss, auth.salesName, isTestMode, true);
      if (userSheetDrive.getLastRow() === 0) {
        ensureOgsmSheetHeaders(userSheetDrive);
      }
      var driveRowMeta = findLastValidOgsmDataRowGas_(userSheetDrive);
      var driveTargetRow = Math.max(2, driveRowMeta.lastValidRow + 1);
      rawRow20[0] = driveRowMeta.nextItemNo;
      rawRow20[1] = toOgsmPlainTextStringGas_(bDateDrive);
      rawRow20[2] = String(rawRow20[2] || "").replace(/^'+/, "").trim() || getTwWeekdayLabelGas(bDateDrive);
      rawRow20[7] = toOgsmPlainTextStringGas_(nowStr);
      for (var dci = 3; dci < 20; dci++) {
        if (dci === 7 || dci === 17) continue;
        if (dci === 15) {
          var dExp = String(rawRow20[15] || "").replace(/^'+/, "").trim();
          rawRow20[15] = dExp ? toOgsmPlainTextStringGas_(dExp) : "";
          continue;
        }
        rawRow20[dci] = sanitizeSheetCellValue(String(rawRow20[dci] || "").replace(/^'+/, ""));
      }
      writeOgsmRowCompatibleGas_(userSheetDrive, driveTargetRow, rawRow20);

      targetItem.restored = true;
      targetItem.restored_at = nowStr;
      writeJsonFileInFolder(folders.salesFolder, trashFileName, trashList);

      return createJsonOutput({
        status: "ok",
        mode: "restore",
        restored_row_index: driveTargetRow,
        sheet_name: userSheetDrive.getName(),
        is_test_mode: isTestMode,
        msg: "已成功還原該筆日報至您的雲端日報表"
      });
    }

    var sheetName = isTestMode ? "測試_日報刪除備份" : "日報刪除備份";
    var backupSheet = opened.ss.getSheetByName(sheetName);
    if (!backupSheet || trashRowIndex > backupSheet.getLastRow()) {
      return createJsonOutput({ status: "error", code: 404, msg: "找不到該筆備份紀錄。" });
    }

    var backupRow = backupSheet.getRange(trashRowIndex, 1, 1, 25).getValues()[0];
    var owner = String(backupRow[1] || "").replace(/^'+/, "").trim();
    var restoreState = String(backupRow[4] || "").replace(/^'+/, "").trim();
    var bDate = formatTwYmdDashGas(backupRow[6]);
    var bCust = String(backupRow[8] || "").replace(/^'+/, "").trim();

    if (owner !== auth.salesName) {
      return createJsonOutput({ status: "error", code: 403, msg: "[權限拒絕] 僅限還原自己的日報備份紀錄。" });
    }
    if (restoreState.indexOf("已還原") === 0) {
      return createJsonOutput({ status: "ok", already_restored: true, msg: "該筆日報先前已還原。" });
    }
    if ((origDate && bDate !== origDate) || (origCust && bCust !== origCust)) {
      return createJsonOutput({ status: "error", code: 409, msg: "備份列位置與資料不符，請重新整理還原清單。" });
    }

    var userSheet = findOgsmUserSheet(opened.ss, auth.salesName, isTestMode, true);
    if (userSheet.getLastRow() === 0) {
      ensureOgsmSheetHeaders(userSheet);
    }
    var rowMeta = findLastValidOgsmDataRowGas_(userSheet);
    var targetRow = Math.max(2, rowMeta.lastValidRow + 1);
    var restoredCols = backupRow.slice(5, 25);
    restoredCols[0] = rowMeta.nextItemNo;
    restoredCols[1] = toOgsmPlainTextStringGas_(bDate || formatTwYmdDashGas(restoredCols[1]));
    restoredCols[2] = String(restoredCols[2] || "").replace(/^'+/, "").trim() || getTwWeekdayLabelGas(bDate);
    restoredCols[7] = toOgsmPlainTextStringGas_(nowStr);
    for (var ci = 3; ci < 20; ci++) {
      if (ci === 7 || ci === 17) continue;
      if (ci === 15) {
        var expM = String(restoredCols[15] || "").replace(/^'+/, "").trim();
        restoredCols[15] = expM ? toOgsmPlainTextStringGas_(expM) : "";
        continue;
      }
      restoredCols[ci] = sanitizeSheetCellValue(String(restoredCols[ci] || "").replace(/^'+/, ""));
    }
    writeOgsmRowCompatibleGas_(userSheet, targetRow, restoredCols);

    backupSheet.getRange(trashRowIndex, 5).setValue("已還原 " + nowStr);

    return createJsonOutput({
      status: "ok",
      mode: "restore",
      restored_row_index: targetRow,
      sheet_name: userSheet.getName(),
      is_test_mode: isTestMode,
      msg: "已成功還原該筆日報至您的雲端日報表"
    });
  } finally {
    lock.releaseLock();
  }
}

/**
 * 原地更新《客戶關係表單 (回覆)》本人案件欄位（客戶名稱強制前四字）
 */
function handleUpdateCrmCase(auth, req) {
  var expectedRow = parseInt((req && req.row_index) || "0", 10) || 0;
  var origCust = String((req && (req.orig_customer_name || req.customer_name)) || "").trim();
  var origCreatedAt = String((req && req.orig_created_at) || "").trim();
  var newCustName = formatCrmShortCustomerNameGas(req.customer_name || "");
  var newProjectName = String(req.project_name || "").trim();
  if (!newCustName || !newProjectName) {
    return createJsonOutput({
      status: "error",
      code: 400,
      msg: "[資料防呆] 修改 CRM 案件時，「客戶名稱」與「專案名稱」不可空白。"
    });
  }

  var lock = LockService.getScriptLock();
  if (!lock.tryLock(15000)) {
    return createJsonOutput({ status: "error", code: 429, msg: "[系統忙碌] CRM 案件更新排隊中，請稍候再試。" });
  }

  try {
    var props = PropertiesService.getScriptProperties();
    var isTestMode = isOgsmTestModeEnabled(props);
    var opened = openConfiguredSpreadsheetByPropOrName(props, "CRM_SHEET_ID", CRM_DEFAULT_FILENAME);
    var sheetName = isTestMode ? "測試_CRM表單回應" : CRM_DEFAULT_SHEET_NAME;
    var sheet = opened.ss.getSheetByName(sheetName);
    if (!sheet && !isTestMode) sheet = opened.ss.getSheets()[0];
    if (!sheet) {
      return createJsonOutput({ status: "error", code: 404, msg: "找不到雲端 CRM 表單分頁。" });
    }

    var matchedRow = findMatchingCrmRowGas_(sheet, expectedRow, auth.salesName, origCust, origCreatedAt);
    if (!matchedRow) {
      return createJsonOutput({
        status: "error",
        code: 403,
        msg: "[無法更新] 僅限業務本人修改自己的 CRM 案件，或該列位置已異動請先重新整理。"
      });
    }

    var amtWan = parseFloat(String((req.est_amount_wan !== undefined ? req.est_amount_wan : "0") || "0").replace(/,/g, "").trim());
    if (isNaN(amtWan) || !isFinite(amtWan) || amtWan < 0) amtWan = 0;
    var visitDate = formatTwCrmVisitDateGas(req.visit_date || "");
    var expectedMonth = String(req.expected_month || "").trim();
    var statusDesc = String(req.status_description || "").trim();
    var compBrand = String(req.comp_brand || "").trim();

    sheet.getRange(matchedRow, 3).setValue(sanitizeSheetCellValue(newCustName));
    if (visitDate) sheet.getRange(matchedRow, 10).setValue(visitDate);
    sheet.getRange(matchedRow, 12).setValue(sanitizeSheetCellValue(newProjectName));
    sheet.getRange(matchedRow, 13).setValue(sanitizeSheetCellValue(expectedMonth));
    sheet.getRange(matchedRow, 14).setValue(amtWan);
    sheet.getRange(matchedRow, 16).setValue(sanitizeSheetCellValue(statusDesc));
    sheet.getRange(matchedRow, 17).setValue(sanitizeSheetCellValue(compBrand));
    if (sheet.getLastColumn() >= 26) {
      sheet.getRange(matchedRow, 26).setValue(sanitizeSheetCellValue(statusDesc));
    }

    return createJsonOutput({
      status: "ok",
      mode: "update",
      row_index: matchedRow,
      customer_name: newCustName,
      visit_date: visitDate,
      is_test_mode: isTestMode,
      msg: "已成功更新雲端 CRM 案件"
    });
  } finally {
    lock.releaseLock();
  }
}

/**
 * 軟刪除（作廢）《客戶關係表單 (回覆)》本人案件：不刪整列，僅於追蹤狀態標記 [已作廢]
 */
function handleDeleteCrmCase(auth, req) {
  var expectedRow = parseInt((req && req.row_index) || "0", 10) || 0;
  var origCust = String((req && (req.orig_customer_name || req.customer_name)) || "").trim();
  var origCreatedAt = String((req && req.orig_created_at) || "").trim();

  var lock = LockService.getScriptLock();
  if (!lock.tryLock(15000)) {
    return createJsonOutput({ status: "error", code: 429, msg: "[系統忙碌] CRM 案件作廢排隊中，請稍候再試。" });
  }

  try {
    var props = PropertiesService.getScriptProperties();
    var isTestMode = isOgsmTestModeEnabled(props);
    var opened = openConfiguredSpreadsheetByPropOrName(props, "CRM_SHEET_ID", CRM_DEFAULT_FILENAME);
    var sheetName = isTestMode ? "測試_CRM表單回應" : CRM_DEFAULT_SHEET_NAME;
    var sheet = opened.ss.getSheetByName(sheetName);
    if (!sheet && !isTestMode) sheet = opened.ss.getSheets()[0];
    if (!sheet) {
      return createJsonOutput({ status: "error", code: 404, msg: "找不到雲端 CRM 表單分頁。" });
    }

    var matchedRow = findMatchingCrmRowGas_(sheet, expectedRow, auth.salesName, origCust, origCreatedAt);
    if (!matchedRow) {
      return createJsonOutput({
        status: "error",
        code: 403,
        msg: "[無法刪除] 僅限業務本人作廢自己的 CRM 案件，或該列位置已異動請先重新整理。"
      });
    }

    var curStatus = String(sheet.getRange(matchedRow, 19).getValue() || "").replace(/^'/, "").trim();
    if (!isCrmStatusVoidedGas(curStatus)) {
      var nowStr = Utilities.formatDate(new Date(), "Asia/Taipei", "yyyy-MM-dd HH:mm");
      var voidText = "[已作廢] " + nowStr + " " + auth.salesName + (curStatus ? " | 原狀態:" + curStatus : "");
      sheet.getRange(matchedRow, 19).setValue(sanitizeSheetCellValue(voidText));
    }

    return createJsonOutput({
      status: "ok",
      mode: "void",
      row_index: matchedRow,
      is_test_mode: isTestMode,
      msg: "已標記作廢該筆 CRM 案件（不影響試算表列號，可隨時於刪除還原救回）"
    });
  } finally {
    lock.releaseLock();
  }
}

/**
 * 還原《客戶關係表單 (回覆)》已作廢的本人案件
 */
function handleRestoreCrmCase(auth, req) {
  var expectedRow = parseInt((req && req.row_index) || "0", 10) || 0;
  var origCust = String((req && (req.orig_customer_name || req.customer_name)) || "").trim();
  var origCreatedAt = String((req && req.orig_created_at) || "").trim();

  var lock = LockService.getScriptLock();
  if (!lock.tryLock(15000)) {
    return createJsonOutput({ status: "error", code: 429, msg: "[系統忙碌] CRM 案件還原排隊中，請稍候再試。" });
  }

  try {
    var props = PropertiesService.getScriptProperties();
    var isTestMode = isOgsmTestModeEnabled(props);
    var opened = openConfiguredSpreadsheetByPropOrName(props, "CRM_SHEET_ID", CRM_DEFAULT_FILENAME);
    var sheetName = isTestMode ? "測試_CRM表單回應" : CRM_DEFAULT_SHEET_NAME;
    var sheet = opened.ss.getSheetByName(sheetName);
    if (!sheet && !isTestMode) sheet = opened.ss.getSheets()[0];
    if (!sheet) {
      return createJsonOutput({ status: "error", code: 404, msg: "找不到雲端 CRM 表單分頁。" });
    }

    var matchedRow = findMatchingCrmRowGas_(sheet, expectedRow, auth.salesName, origCust, origCreatedAt);
    if (!matchedRow) {
      return createJsonOutput({
        status: "error",
        code: 403,
        msg: "[無法還原] 僅限業務本人還原自己的 CRM 案件，或該列位置已異動請先重新整理。"
      });
    }

    var curStatus = String(sheet.getRange(matchedRow, 19).getValue() || "").replace(/^'/, "").trim();
    var restoredStatus = isCrmStatusVoidedGas(curStatus)
      ? extractOriginalStatusFromVoidedGas(curStatus)
      : curStatus;
    sheet.getRange(matchedRow, 19).setValue(sanitizeSheetCellValue(restoredStatus));

    return createJsonOutput({
      status: "ok",
      mode: "restore",
      row_index: matchedRow,
      is_test_mode: isTestMode,
      msg: "已成功還原該筆 CRM 案件"
    });
  } finally {
    lock.releaseLock();
  }
}

function createJsonOutput(obj) {
  return ContentService
    .createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

/**
 * 清洗業務姓名作為資料夾名稱（移除路徑穿越與系統禁止字元）
 */
function sanitizeSalesFolderName(salesName) {
  var clean = String(salesName || "").replace(/[\\/:*?"<>|\r\n\t]/g, "").trim();
  return clean || "未分類";
}

/**
 * 取得或建立業務專屬的報價附件圖檔子資料夾：
 * 01_業務個人隔離庫 / 報價附件圖檔 / <業務姓名> /
 */
function getSalesAttachmentsFolder(folders, targetSales) {
  var attachRoot = getOrCreateFolder(folders.salesFolder, SUBFOLDER_ATTACHMENTS_NAME);
  var safeSalesFolder = sanitizeSalesFolderName(targetSales);
  return getOrCreateFolder(attachRoot, safeSalesFolder);
}

/**
 * 核對呼叫者對指定業務附件資料夾的存取權限（一般業務限本人、主管限同區、管理員全區）
 */
function authorizeAttachmentScope_(auth, req, folders) {
  var props = PropertiesService.getScriptProperties();
  var existingSettings = readJsonFileInFolder(folders.sharedFolder, "system_settings.json", {});
  var liveRoster = readFullRosterFromRegionalSheets(props, { useCache: true });
  var liveSettings = buildSharedSettingsFromRoster(existingSettings, liveRoster);
  var scope = getUserAuthorizedScope(auth, liveSettings);

  var targetSales = String(req.target_sales || "").trim() || auth.salesName;
  if (!scope.isManager) {
    targetSales = auth.salesName;
  } else if (!scope.isAdmin && targetSales !== auth.salesName) {
    if (getSalespersonRegionInSettings(targetSales, liveSettings) !== scope.region) {
      return {
        ok: false,
        response: createJsonOutput({
          status: "error",
          code: 403,
          msg: "[跨區禁止] 區域主管僅可存取「" + scope.region + "」轄區資料。"
        })
      };
    }
  }
  return { ok: true, targetSales: targetSales };
}

/**
 * 上傳報價單產品外觀圖至業務專屬 Google 硬碟子資料夾（維持私人受限權限，不公開分享）
 */
function handleUploadQuoteAttachment(auth, req) {
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(20000)) {
    return createJsonOutput({
      status: "error",
      code: 429,
      msg: "[系統忙碌] 目前正有其他上傳排隊中，請稍後再試一次。"
    });
  }

  try {
    var folders = ensureCloudFolderStructure();
    var authCheck = authorizeAttachmentScope_(auth, req, folders);
    if (!authCheck.ok) {
      return authCheck.response;
    }

    var mimeType = String(req.mime_type || "").trim().toLowerCase();
    var extMap = {
      "image/jpeg": "jpg",
      "image/png": "png",
      "image/webp": "webp"
    };
    var ext = extMap[mimeType];
    if (!ext) {
      return createJsonOutput({
        status: "error",
        code: 400,
        msg: "不支援的圖片格式，僅接受 JPG、PNG、WEBP。"
      });
    }

    var rawBase64 = String(req.base64_data || "").trim();
    if (rawBase64.indexOf("base64,") !== -1) {
      rawBase64 = rawBase64.split("base64,")[1];
    }
    if (!rawBase64) {
      return createJsonOutput({
        status: "error",
        code: 400,
        msg: "圖片內容不可為空白。"
      });
    }

    var bytes = Utilities.base64Decode(rawBase64);
    if (!bytes || bytes.length <= 0 || bytes.length > 2 * 1024 * 1024) {
      return createJsonOutput({
        status: "error",
        code: 400,
        msg: "單張圖片大小須介於 1 位元組至 2MB 之間。"
      });
    }

    var safeQuoteNo = String(req.quote_no || "QUOTE").replace(/[\\/:*?"<>|\r\n\t]/g, "_").trim() || "QUOTE";
    var idxNum = parseInt(req.index, 10);
    var idxPad = (isNaN(idxNum) || idxNum < 1) ? "01" : (idxNum < 10 ? "0" + idxNum : String(idxNum));
    var rawOrigName = String(req.file_name || "image").replace(/[\\/:*?"<>|\r\n\t]/g, "").trim();
    var safeOrigBase = rawOrigName.replace(/\.[^.]+$/, "").slice(0, 40) || "image";
    var finalName = safeQuoteNo + "_" + idxPad + "_" + safeOrigBase + "." + ext;

    var salesAttachFolder = getSalesAttachmentsFolder(folders, authCheck.targetSales);
    var blob = Utilities.newBlob(bytes, mimeType, finalName);
    var createdFile = salesAttachFolder.createFile(blob);

    return createJsonOutput({
      status: "ok",
      file_id: createdFile.getId(),
      file_name: createdFile.getName(),
      mime_type: mimeType,
      size_bytes: bytes.length,
      owner_sales: authCheck.targetSales
    });
  } catch (err) {
    console.error("handleUploadQuoteAttachment error:", err);
    return createJsonOutput({
      status: "error",
      code: 500,
      msg: "雲端圖片上傳失敗，請稍後再試。"
    });
  } finally {
    lock.releaseLock();
  }
}

/**
 * 讀取報價單產品外觀圖（強制驗證目標檔案之直接父資料夾屬於授權業務之報價附件資料夾）
 */
function handleGetQuoteAttachment(auth, req) {
  try {
    var folders = ensureCloudFolderStructure();
    var authCheck = authorizeAttachmentScope_(auth, req, folders);
    if (!authCheck.ok) {
      return authCheck.response;
    }

    var fileId = String(req.file_id || "").trim();
    if (!fileId) {
      return createJsonOutput({
        status: "error",
        code: 400,
        msg: "缺少檔案編號參數。"
      });
    }

    var salesAttachFolder = getSalesAttachmentsFolder(folders, authCheck.targetSales);
    var expectedFolderId = salesAttachFolder.getId();

    var file = null;
    try {
      file = DriveApp.getFileById(fileId);
    } catch (e) {
      file = null;
    }
    if (!file || file.isTrashed()) {
      return createJsonOutput({
        status: "error",
        code: 404,
        msg: "找不到指定的雲端圖片檔案。"
      });
    }

    var isInsideSalesAttachFolder = false;
    var parents = file.getParents();
    while (parents.hasNext()) {
      var p = parents.next();
      if (p && p.getId() === expectedFolderId) {
        isInsideSalesAttachFolder = true;
        break;
      }
    }
    if (!isInsideSalesAttachFolder) {
      return createJsonOutput({
        status: "error",
        code: 403,
        msg: "[權限拒絕] 該檔案不屬於指定業務之報價附件圖檔資料夾。"
      });
    }

    var mimeType = String(file.getMimeType() || "").toLowerCase();
    if (mimeType.indexOf("image/") !== 0 || mimeType === "image/svg+xml") {
      return createJsonOutput({
        status: "error",
        code: 400,
        msg: "不允許讀取非一般圖片格式之檔案。"
      });
    }
    if (file.getSize() > 5 * 1024 * 1024) {
      return createJsonOutput({
        status: "error",
        code: 400,
        msg: "檔案超過讀取大小上限。"
      });
    }

    var blob = file.getBlob();
    var b64 = Utilities.base64Encode(blob.getBytes());
    return createJsonOutput({
      status: "ok",
      file_id: fileId,
      file_name: file.getName(),
      mime_type: mimeType,
      data_url: "data:" + mimeType + ";base64," + b64
    });
  } catch (err) {
    console.error("handleGetQuoteAttachment error:", err);
    return createJsonOutput({
      status: "error",
      code: 500,
      msg: "讀取雲端圖片失敗，請稍後再試。"
    });
  }
}
