# -*- coding: utf-8 -*-
"""
士林電機 FA 業務戰情與報價系統 - 核心資料存取唯一窗口 (data_access.py)

【架構職責】
1. 集中管理所有資料庫連線、查詢與異動，前端與計算層絕不直接寫 SQL。
2. 100% 採用參數化查詢 (Parameterized Query)，杜絕 SQL 注入攻擊。
3. 嚴格實作三段式單號生成 (Prefix-Sequence-Revision) 與禁止覆寫舊單 (Append-Only)。
4. 落實多人資料隔離：客戶主檔、歷史報價單、手機草稿、個人特殊品皆依業務姓名完全獨立分開。
5. 落實方案 A：共通標準牌價表與業務個人特殊品牌價表雙層架構；當特殊品正式發行於標準牌價表時，自動以公司標準品取代並將個人特殊品封存留紀錄。
6. 預留環境變數切換機制，未來直升公司 SQL Server Express 時，僅需更動本檔連線引擎。
"""

import base64
import hashlib
import hmac
import json
import math
import os
import re
import secrets
import shutil
import sqlite3
from datetime import datetime, date, timedelta
from pathlib import Path
from typing import List, Dict, Any, Optional, Tuple

# 資料庫預設本機路徑 (採用 pathlib 跨平台路徑處理)
PROJECT_DIR = Path(__file__).resolve().parent
DEFAULT_DB_FILE = PROJECT_DIR / "quotation_system.db"
LEGACY_APP_DIR = PROJECT_DIR / "之前做的應用程式跟網頁" / "_QuotationApp"
CENTRALIZED_LOCAL_STORE_DIR = PROJECT_DIR / "Backups" / "Centralized_Cloud_Store"
DEFAULT_BUILTIN_SEED_PATH = PROJECT_DIR / "web" / "data" / "encrypted_seed_db.json"
LEGACY_PLAIN_SEED_PATH = PROJECT_DIR / "web" / "data" / "builtin_seed_db.json"
VAULT_ENV_FILE = PROJECT_DIR / ".env"
VAULT_PBKDF2_ITERATIONS = 100000
# 網頁前端靜態資料包專用自動解鎖金鑰（由環境變數 SHIHLIN_WEB_SEED_AUTO_KEY 注入，禁止寫死）
WEB_SEED_AUTO_KEY = os.getenv("SHIHLIN_WEB_SEED_AUTO_KEY", "")

# 業務人員名單（完全由系統資料庫或 Google 白名單取得，禁止前端或程式碼寫死）
DEFAULT_SALESPERSON_NAMES: List[str] = []


def get_connection(db_path: Optional[Path] = None) -> sqlite3.Connection:
    """取得資料庫連線，並開啟欄位字典映射與外鍵約束"""
    path = db_path or DEFAULT_DB_FILE
    conn = sqlite3.connect(str(path))
    conn.row_factory = sqlite3.Row  # 允許透過欄位名稱字典存取
    conn.execute("PRAGMA foreign_keys = ON;")  # 開啟外鍵完整性檢查
    return conn


def _ensure_column(cursor: sqlite3.Cursor, table_name: str, col_name: str, col_def: str) -> None:
    """安全檢查並為既有資料表補齊欄位 (向後相容升級)"""
    cols = [r[1] for r in cursor.execute(f"PRAGMA table_info({table_name})").fetchall()]
    if col_name not in cols:
        cursor.execute(f"ALTER TABLE {table_name} ADD COLUMN {col_name} {col_def};")


def _migrate_customer_master_unique_constraint(conn: sqlite3.Connection, db_path: Optional[Path] = None) -> None:
    """
    安全升級 customer_master 唯一性限制：
    從舊版「全公司名稱唯一 UNIQUE(name)」轉換為「同業務名下公司名稱唯一 UNIQUE(owner_sales, name)」。
    轉換前會自動備份實體資料庫檔案，並以 TRANSACTION 完整保留原有客戶 ID 與聯絡人關聯。
    """
    cursor = conn.cursor()
    row = cursor.execute(
        "SELECT sql FROM sqlite_master WHERE type='table' AND name='customer_master'"
    ).fetchone()
    if not row or not row[0]:
        return

    create_sql = row[0]
    normalized_sql = re.sub(r'\s+', ' ', create_sql).upper()
    has_composite_unique = "UNIQUE(OWNER_SALES, NAME)" in normalized_sql or "UNIQUE (OWNER_SALES, NAME)" in normalized_sql
    has_legacy_name_unique = "NAME TEXT UNIQUE" in normalized_sql

    if has_composite_unique and not has_legacy_name_unique:
        return

    target_db = Path(db_path) if db_path else DEFAULT_DB_FILE
    if target_db.exists() and str(target_db) != ":memory:":
        backup_dir = PROJECT_DIR / "Backups"
        backup_dir.mkdir(parents=True, exist_ok=True)
        ts = datetime.now().strftime("%Y%m%d_%H%M%S")
        backup_file = backup_dir / f"{target_db.stem}_before_cust_unique_upgrade_{ts}{target_db.suffix}"
        if not backup_file.exists():
            shutil.copy2(target_db, backup_file)

    conn.commit()
    conn.execute("PRAGMA foreign_keys = OFF;")
    try:
        conn.execute("BEGIN TRANSACTION;")
        cursor.execute("""
        CREATE TABLE customer_master_new (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            name TEXT NOT NULL,
            owner_sales TEXT NOT NULL DEFAULT '曾維崧',
            tax_id TEXT,
            default_contact TEXT,
            phone TEXT,
            fax TEXT,
            address TEXT,
            payment_terms TEXT DEFAULT '月結30天',
            status TEXT DEFAULT 'active',
            default_discount REAL DEFAULT 1.0,
            is_favorite INTEGER DEFAULT 0,
            UNIQUE(owner_sales, name)
        );
        """)
        cursor.execute("""
        INSERT INTO customer_master_new (
            id, name, owner_sales, tax_id, default_contact, phone, fax,
            address, payment_terms, status, default_discount, is_favorite
        )
        SELECT
            id,
            name,
            COALESCE(NULLIF(TRIM(owner_sales), ''), '曾維崧'),
            tax_id,
            default_contact,
            phone,
            fax,
            address,
            payment_terms,
            COALESCE(status, 'active'),
            COALESCE(default_discount, 1.0),
            COALESCE(is_favorite, 0)
        FROM customer_master;
        """)
        cursor.execute("DROP TABLE customer_master;")
        cursor.execute("ALTER TABLE customer_master_new RENAME TO customer_master;")

        # 同步保留 sqlite_sequence 的最大編號，避免新增 ID 碰撞
        max_row = cursor.execute("SELECT COALESCE(MAX(id), 0) FROM customer_master").fetchone()
        max_id = int(max_row[0]) if max_row else 0
        seq_exists = cursor.execute("SELECT 1 FROM sqlite_sequence WHERE name='customer_master'").fetchone()
        if seq_exists:
            cursor.execute("UPDATE sqlite_sequence SET seq = ? WHERE name='customer_master'", (max_id,))
        else:
            cursor.execute("INSERT INTO sqlite_sequence (name, seq) VALUES ('customer_master', ?)", (max_id,))

        conn.commit()
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.execute("PRAGMA foreign_keys = ON;")


def normalize_model_key(text: str) -> str:
    """
    產品型號純化比對鍵：
    1. 去除括號內含中文字之備註（如 (訂購品)、(客製品)）
    2. 去除連字號、斜線與空白，保留英數與小數點並轉小寫
    """
    if not text:
        return ""
    t = str(text).strip()
    t = re.sub(r'[\(（][^\)）]*[\u4e00-\u9fa5]+[^\)）]*[\)）]', '', t)
    t = re.sub(r'[\(（][^\)）]*[\u4e00-\u9fa5]+.*$', '', t)
    t = re.sub(r'[^a-zA-Z0-9.]', '', t)
    return t.lower()


def init_database(db_path: Optional[Path] = None, seed_demo: bool = False) -> None:
    """
    初始化系統正規化資料表
    相容現階段 SQLite，結構直接符合未來 SQL Server Express 規格
    """
    conn = get_connection(db_path)
    cursor = conn.cursor()

    try:
        # 1. 業務每日日報表 (OGSM 行動層)
        cursor.execute("""
        CREATE TABLE IF NOT EXISTS daily_report (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            report_date TEXT NOT NULL,
            sales_name TEXT NOT NULL,
            customer_id INTEGER,
            customer_name TEXT NOT NULL,
            contact_name TEXT,
            visit_type TEXT NOT NULL,
            content_summary TEXT NOT NULL,
            manager_task_id INTEGER,
            created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
        );
        """)

        # 2. CRM 客戶商機表 (機會層)
        cursor.execute("""
        CREATE TABLE IF NOT EXISTS crm_opportunity (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            daily_report_id INTEGER,
            customer_id INTEGER,
            customer_name TEXT NOT NULL,
            industry_type TEXT,
            product_series TEXT,
            est_quarter TEXT,
            est_scale REAL DEFAULT 0.0,
            status TEXT NOT NULL DEFAULT '挖掘中',
            created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
            FOREIGN KEY (daily_report_id) REFERENCES daily_report(id)
        );
        """)

        # 3. Deal 專案案件表 (標案層)
        cursor.execute("""
        CREATE TABLE IF NOT EXISTS deal_case (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            opportunity_id INTEGER,
            customer_id INTEGER,
            customer_name TEXT NOT NULL,
            project_name TEXT NOT NULL,
            project_type TEXT NOT NULL DEFAULT '一次性專案',
            comp_brand TEXT,
            comp_channel TEXT,
            est_deal_date TEXT,
            est_amount REAL DEFAULT 0.0,
            stage TEXT NOT NULL DEFAULT '初訪開拓',
            win_loss_reason TEXT,
            created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
            FOREIGN KEY (opportunity_id) REFERENCES crm_opportunity(id)
        );
        """)

        # 4. 報價單表頭檔 (三段式單號，Append-Only 禁止 UPDATE 覆寫，綁定 sales_name 獨立隔離)
        cursor.execute("""
        CREATE TABLE IF NOT EXISTS quotation_header (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            quote_no TEXT UNIQUE NOT NULL,
            prefix TEXT NOT NULL,
            sequence INTEGER NOT NULL,
            revision INTEGER NOT NULL DEFAULT 0,
            sales_name TEXT NOT NULL DEFAULT '曾維崧',
            deal_id INTEGER,
            quote_date TEXT NOT NULL,
            valid_date TEXT NOT NULL,
            customer_name TEXT NOT NULL,
            tax_id TEXT,
            contact_name TEXT,
            phone TEXT,
            fax TEXT,
            delivery_address TEXT,
            payment_terms TEXT,
            project_name TEXT NOT NULL DEFAULT '',
            project_type TEXT NOT NULL DEFAULT '一次性專案',
            subtotal REAL NOT NULL DEFAULT 0.0,
            tax_rate REAL NOT NULL DEFAULT 5.0,
            tax_amount REAL NOT NULL DEFAULT 0.0,
            grand_total REAL NOT NULL DEFAULT 0.0,
            status TEXT NOT NULL DEFAULT '追蹤中',
            is_latest INTEGER NOT NULL DEFAULT 1,
            is_won INTEGER NOT NULL DEFAULT 0,
            won_amount REAL NOT NULL DEFAULT 0.0,
            won_date TEXT,
            is_lost INTEGER NOT NULL DEFAULT 0,
            is_ignored INTEGER NOT NULL DEFAULT 0,
            lost_reason TEXT,
            lost_memo TEXT,
            source_type TEXT NOT NULL DEFAULT 'PC_DIRECT',
            is_deleted INTEGER NOT NULL DEFAULT 0,
            deleted_at TEXT,
            created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
            updated_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
            FOREIGN KEY (deal_id) REFERENCES deal_case(id)
        );
        """)
        _ensure_column(cursor, "quotation_header", "sales_name", "TEXT NOT NULL DEFAULT '曾維崧'")
        _ensure_column(cursor, "quotation_header", "is_latest", "INTEGER NOT NULL DEFAULT 1")
        _ensure_column(cursor, "quotation_header", "is_won", "INTEGER NOT NULL DEFAULT 0")
        _ensure_column(cursor, "quotation_header", "won_amount", "REAL NOT NULL DEFAULT 0.0")
        _ensure_column(cursor, "quotation_header", "won_date", "TEXT")
        _ensure_column(cursor, "quotation_header", "is_lost", "INTEGER NOT NULL DEFAULT 0")
        _ensure_column(cursor, "quotation_header", "is_ignored", "INTEGER NOT NULL DEFAULT 0")
        _ensure_column(cursor, "quotation_header", "lost_reason", "TEXT")
        _ensure_column(cursor, "quotation_header", "lost_memo", "TEXT")
        _ensure_column(cursor, "quotation_header", "source_type", "TEXT NOT NULL DEFAULT 'PC_DIRECT'")

        # 5. 報價單明細列檔
        cursor.execute("""
        CREATE TABLE IF NOT EXISTS quotation_item (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            header_id INTEGER NOT NULL,
            quote_no TEXT NOT NULL,
            item_index INTEGER NOT NULL,
            model_no TEXT NOT NULL,
            spec TEXT,
            dealer_price REAL NOT NULL DEFAULT 0.0,
            discount_pct REAL,
            expected_price REAL,
            final_unit_price REAL NOT NULL DEFAULT 0.0,
            quantity REAL NOT NULL DEFAULT 1.0,
            row_subtotal REAL NOT NULL DEFAULT 0.0,
            note_lead_time TEXT,
            is_won INTEGER NOT NULL DEFAULT 0,
            is_lost INTEGER NOT NULL DEFAULT 0,
            item_status TEXT DEFAULT 'pending',
            lost_reason TEXT,
            FOREIGN KEY (header_id) REFERENCES quotation_header(id) ON DELETE CASCADE
        );
        """)
        _ensure_column(cursor, "quotation_item", "is_won", "INTEGER NOT NULL DEFAULT 0")
        _ensure_column(cursor, "quotation_item", "is_lost", "INTEGER NOT NULL DEFAULT 0")
        _ensure_column(cursor, "quotation_item", "item_status", "TEXT DEFAULT 'pending'")
        _ensure_column(cursor, "quotation_item", "lost_reason", "TEXT")

        # 6. 專案售價申請單表
        cursor.execute("""
        CREATE TABLE IF NOT EXISTS special_price_application (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            deal_id INTEGER,
            quotation_id INTEGER,
            quote_no TEXT NOT NULL,
            applicant_sales TEXT NOT NULL,
            apply_date TEXT NOT NULL,
            apply_reason TEXT NOT NULL,
            comp_price_info TEXT,
            target_subtotal REAL NOT NULL DEFAULT 0.0,
            est_margin_pct REAL,
            review_status TEXT NOT NULL DEFAULT '待主管審核',
            review_comment TEXT,
            created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
            FOREIGN KEY (deal_id) REFERENCES deal_case(id),
            FOREIGN KEY (quotation_id) REFERENCES quotation_header(id)
        );
        """)

        # 7. 客戶主檔 (綁定 owner_sales，同業務不可重複、不同業務可各自建同名公司)
        cursor.execute("""
        CREATE TABLE IF NOT EXISTS customer_master (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            name TEXT NOT NULL,
            owner_sales TEXT NOT NULL DEFAULT '曾維崧',
            tax_id TEXT,
            default_contact TEXT,
            phone TEXT,
            fax TEXT,
            address TEXT,
            payment_terms TEXT DEFAULT '月結30天',
            status TEXT DEFAULT 'active',
            default_discount REAL DEFAULT 1.0,
            is_favorite INTEGER DEFAULT 0,
            custom_quote_prefix TEXT DEFAULT '',
            UNIQUE(owner_sales, name)
        );
        """)
        _ensure_column(cursor, "customer_master", "owner_sales", "TEXT NOT NULL DEFAULT '曾維崧'")
        _ensure_column(cursor, "customer_master", "status", "TEXT DEFAULT 'active'")
        _ensure_column(cursor, "customer_master", "default_discount", "REAL DEFAULT 1.0")
        _ensure_column(cursor, "customer_master", "is_favorite", "INTEGER DEFAULT 0")
        _ensure_column(cursor, "customer_master", "custom_quote_prefix", "TEXT DEFAULT ''")
        _migrate_customer_master_unique_constraint(conn, db_path)

        # 7b. 客戶聯絡人表 (支援同一客戶多位聯絡窗口)
        cursor.execute("""
        CREATE TABLE IF NOT EXISTS contact_master (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            customer_id INTEGER NOT NULL,
            owner_sales TEXT NOT NULL DEFAULT '曾維崧',
            name TEXT NOT NULL,
            email TEXT DEFAULT '',
            mobile TEXT DEFAULT '',
            FOREIGN KEY (customer_id) REFERENCES customer_master(id) ON DELETE CASCADE
        );
        """)

        # 7c. 客戶與聯絡人停用區資料表 (計時 30 天後自動永久移除，嚴格依 owner_sales 隔離)
        cursor.execute("""
        CREATE TABLE IF NOT EXISTS deactivated_customer_archive (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            owner_sales TEXT NOT NULL DEFAULT '曾維崧',
            original_customer_id INTEGER,
            cust_name TEXT NOT NULL,
            tax_id TEXT DEFAULT '',
            phone TEXT DEFAULT '',
            fax TEXT DEFAULT '',
            address TEXT DEFAULT '',
            payment_terms TEXT DEFAULT '月結 30 天電匯',
            is_favorite INTEGER DEFAULT 0,
            contact_name TEXT DEFAULT '',
            contact_mobile TEXT DEFAULT '',
            contact_email TEXT DEFAULT '',
            item_type TEXT NOT NULL DEFAULT 'contact',
            deactivated_at TEXT NOT NULL
        );
        """)

        # 8. 共通標準牌價表 (全體業務共用之公開標準產品庫)
        cursor.execute("""
        CREATE TABLE IF NOT EXISTS product_master (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            model_no TEXT UNIQUE NOT NULL,
            spec TEXT NOT NULL,
            list_price REAL NOT NULL DEFAULT 0.0,
            dealer_price REAL NOT NULL DEFAULT 0.0,
            stock_qty INTEGER NOT NULL DEFAULT 0,
            sku TEXT DEFAULT '',
            category TEXT DEFAULT '',
            is_order_item INTEGER NOT NULL DEFAULT 0,
            stock_status TEXT DEFAULT 'IN_STOCK'
        );
        """)
        _ensure_column(cursor, "product_master", "sku", "TEXT DEFAULT ''")
        _ensure_column(cursor, "product_master", "category", "TEXT DEFAULT ''")
        _ensure_column(cursor, "product_master", "is_order_item", "INTEGER NOT NULL DEFAULT 0")
        _ensure_column(cursor, "product_master", "stock_status", "TEXT DEFAULT 'IN_STOCK'")

        # 8b. 業務個人特殊品牌價表 (非公開資料，各業務獨立；方案 A：轉標準品時自動封存留紀錄)
        cursor.execute("""
        CREATE TABLE IF NOT EXISTS personal_special_product (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            owner_sales TEXT NOT NULL,
            model_no TEXT NOT NULL,
            spec TEXT NOT NULL DEFAULT '',
            list_price REAL NOT NULL DEFAULT 0.0,
            dealer_price REAL NOT NULL DEFAULT 0.0,
            stock_qty INTEGER NOT NULL DEFAULT 0,
            note TEXT DEFAULT '',
            is_archived INTEGER NOT NULL DEFAULT 0,
            archived_at TEXT,
            archived_standard_price REAL,
            archived_note TEXT DEFAULT '',
            is_order_item INTEGER NOT NULL DEFAULT 0,
            is_deactivated INTEGER NOT NULL DEFAULT 0,
            deactivated_at TEXT,
            created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
            UNIQUE(owner_sales, model_no)
        );
        """)
        _ensure_column(cursor, "personal_special_product", "is_order_item", "INTEGER NOT NULL DEFAULT 0")
        _ensure_column(cursor, "personal_special_product", "is_deactivated", "INTEGER NOT NULL DEFAULT 0")
        _ensure_column(cursor, "personal_special_product", "deactivated_at", "TEXT")

        # 8c. 手機報價草稿資料表 (手機端送出直接入庫，不經雲端硬碟，回電腦桌直接載入)
        cursor.execute("""
        CREATE TABLE IF NOT EXISTS quotation_draft (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            sales_name TEXT NOT NULL DEFAULT '曾維崧',
            customer_id INTEGER,
            customer_name TEXT NOT NULL,
            tax_id TEXT DEFAULT '',
            contact_name TEXT DEFAULT '',
            phone TEXT DEFAULT '',
            fax TEXT DEFAULT '',
            delivery_address TEXT DEFAULT '',
            payment_terms TEXT DEFAULT '月結 30 天電匯',
            project_name TEXT DEFAULT '',
            project_type TEXT DEFAULT '一次性專案',
            deal_id INTEGER,
            crm_links_json TEXT DEFAULT '[]',
            items_json TEXT NOT NULL DEFAULT '[]',
            subtotal REAL NOT NULL DEFAULT 0.0,
            item_count INTEGER NOT NULL DEFAULT 0,
            status TEXT NOT NULL DEFAULT 'pending',
            created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
            updated_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
        );
        """)

        # 9. 主管指派任務表
        cursor.execute("""
        CREATE TABLE IF NOT EXISTS manager_task (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            title TEXT NOT NULL,
            target_customer TEXT,
            assigned_sales TEXT NOT NULL,
            deadline TEXT,
            status TEXT NOT NULL DEFAULT '待執行',
            created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
        );
        """)

        # 10. 產業客戶攻略錦囊表
        cursor.execute("""
        CREATE TABLE IF NOT EXISTS industry_strategy (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            industry_name TEXT UNIQUE NOT NULL,
            pain_points TEXT NOT NULL,
            main_products TEXT NOT NULL,
            competitor_defense TEXT NOT NULL
        );
        """)

        # 11. 戰情計分板指標設定檔 (成果 vs 驅動指標)
        cursor.execute("""
        CREATE TABLE IF NOT EXISTS scoreboard_metric (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            sales_name TEXT NOT NULL,
            metric_type TEXT NOT NULL,
            metric_name TEXT NOT NULL,
            target_val REAL NOT NULL,
            actual_val REAL NOT NULL DEFAULT 0.0,
            unit TEXT DEFAULT '',
            week_idx INTEGER DEFAULT 1,
            lamp_status TEXT DEFAULT '綠燈',
            updated_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
        );
        """)

        # 12. 系統全域設定檔 (捨入位數、捨入方式、稅率、庫存更新時間)
        cursor.execute("""
        CREATE TABLE IF NOT EXISTS system_settings (
            setting_key TEXT PRIMARY KEY,
            setting_val TEXT NOT NULL
        );
        """)

        # 14. 產品線領先指標 (驅動目標) 表
        cursor.execute("""
        CREATE TABLE IF NOT EXISTS lead_driver_metric (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            sales_name TEXT NOT NULL,
            product_line TEXT NOT NULL,
            driver_name TEXT NOT NULL,
            target_val REAL NOT NULL,
            actual_val REAL NOT NULL DEFAULT 0.0,
            unit TEXT NOT NULL,
            period_type TEXT NOT NULL DEFAULT '週',
            start_date TEXT NOT NULL,
            end_date TEXT,
            status TEXT NOT NULL DEFAULT 'active',
            created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
        );
        """)

        # 15. 驅動目標更換申請表 (防呆審核與策略覆盤)
        cursor.execute("""
        CREATE TABLE IF NOT EXISTS driver_change_request (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            driver_id INTEGER NOT NULL,
            sales_name TEXT NOT NULL,
            product_line TEXT NOT NULL,
            old_driver_name TEXT NOT NULL,
            new_driver_name TEXT NOT NULL,
            new_target_val REAL NOT NULL,
            new_unit TEXT NOT NULL,
            change_reason TEXT NOT NULL,
            apply_date TEXT NOT NULL,
            review_status TEXT NOT NULL DEFAULT '待審核',
            reviewer_comment TEXT,
            reviewed_at TEXT,
            created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
            FOREIGN KEY (driver_id) REFERENCES lead_driver_metric(id)
        );
        """)

        # 建立常用核心索引 (加速查詢與業務隔離過濾)
        cursor.execute("CREATE INDEX IF NOT EXISTS idx_quote_prefix_seq ON quotation_header (prefix, sequence);")
        cursor.execute("CREATE INDEX IF NOT EXISTS idx_quote_customer ON quotation_header (customer_name);")
        cursor.execute("CREATE INDEX IF NOT EXISTS idx_quote_sales ON quotation_header (sales_name, is_deleted);")
        cursor.execute("CREATE INDEX IF NOT EXISTS idx_quote_status_del ON quotation_header (status, is_deleted);")
        cursor.execute("CREATE INDEX IF NOT EXISTS idx_item_quote_no ON quotation_item (quote_no);")
        cursor.execute("CREATE INDEX IF NOT EXISTS idx_cust_owner ON customer_master (owner_sales, name);")
        cursor.execute("CREATE INDEX IF NOT EXISTS idx_deactivated_cust_owner ON deactivated_customer_archive (owner_sales);")
        cursor.execute("CREATE INDEX IF NOT EXISTS idx_spec_prod_owner ON personal_special_product (owner_sales, is_archived);")
        cursor.execute("CREATE INDEX IF NOT EXISTS idx_draft_sales ON quotation_draft (sales_name, status);")
        cursor.execute("CREATE INDEX IF NOT EXISTS idx_daily_sales_date ON daily_report (sales_name, report_date);")
        cursor.execute("CREATE INDEX IF NOT EXISTS idx_driver_sales_status ON lead_driver_metric (sales_name, status);")
        cursor.execute("CREATE INDEX IF NOT EXISTS idx_driver_req_sales_status ON driver_change_request (sales_name, review_status);")

        # 寫入預設財務計算設定 (百位數 / 無條件捨去 / 5% 稅率)；不植入任何寫死假客戶、產品或人員資料
        cursor.execute("INSERT OR IGNORE INTO system_settings (setting_key, setting_val) VALUES ('round_digits', '2');")
        cursor.execute("INSERT OR IGNORE INTO system_settings (setting_key, setting_val) VALUES ('round_mode', '無條件捨去');")
        cursor.execute("INSERT OR IGNORE INTO system_settings (setting_key, setting_val) VALUES ('tax_rate', '5.0');")

        conn.commit()
    finally:
        conn.close()


# ==============================================================================
# 方案 A：特殊品轉公司標準品自動取代與封存機制
# ==============================================================================

def sync_special_to_standard_archive(
    conn: Optional[sqlite3.Connection] = None,
    force_model: Optional[str] = None,
) -> int:
    """
    【方案 A 特殊品與標準品並存／轉標準品檢查機制】
    1. 若指定 force_model（從 promote_special_to_standard 呼叫），將該型號之個人特殊品正式轉入封存留紀錄。
    2. 一般檢查時，僅針對「型號相同且經銷價完全一致」之冗餘個人特殊品進行封存；
       若同型號但業務設定了「不同價格」，則兩筆並存（個人特殊品優先置頂並標示來源）。
    """
    own_conn = False
    if conn is None:
        conn = get_connection()
        own_conn = True

    try:
        cursor = conn.cursor()
        active_specials = cursor.execute("""
        SELECT id, owner_sales, model_no, dealer_price
        FROM personal_special_product
        WHERE is_archived = 0 AND COALESCE(is_deactivated, 0) = 0
        """).fetchall()

        if not active_specials:
            return 0

        archived_count = 0
        now_str = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
        today_str = datetime.now().strftime("%Y/%m/%d")
        force_clean = force_model.strip().upper() if force_model else None

        for sp in active_specials:
            sp_model = str(sp["model_no"]).strip()
            if force_clean is not None and sp_model.upper() != force_clean:
                continue

            std_row = cursor.execute("""
            SELECT model_no, dealer_price
            FROM product_master
            WHERE UPPER(TRIM(model_no)) = UPPER(?)
            LIMIT 1
            """, (sp_model,)).fetchone()

            if std_row:
                sp_price_f = float(sp["dealer_price"] or 0.0)
                std_price_f = float(std_row["dealer_price"] or 0.0)
                # 一般檢查模式下，同型號不同價格允許與標準品並存，不強制封存
                if force_clean is None and abs(sp_price_f - std_price_f) >= 0.01:
                    continue

                old_p = int(round(sp_price_f))
                std_p = int(round(std_price_f))
                note_msg = (
                    f"此型號已於 {today_str} 正式發行於公司發行牌價表"
                    f"（原個人牌價 ${old_p:,} -> 現公司標準價 ${std_p:,}），系統已自動改用標準品並封存此紀錄。"
                )
                cursor.execute("""
                UPDATE personal_special_product
                SET is_archived = 1,
                    archived_at = ?,
                    archived_standard_price = ?,
                    archived_note = ?
                WHERE id = ?
                """, (now_str, std_price_f, note_msg, sp["id"]))
                archived_count += 1

        if archived_count > 0 and own_conn:
            conn.commit()
        return archived_count
    finally:
        if own_conn:
            conn.close()


def get_personal_special_products(sales_name: str, include_archived: bool = True) -> List[Dict[str, Any]]:
    """取得特定業務員個人的特殊品經銷牌價表（嚴格依業務姓名隔離，排除停用區項目）"""
    conn = get_connection()
    try:
        sync_special_to_standard_archive(conn)
        conn.commit()
        sales_clean = (sales_name or "曾維崧").strip()
        if include_archived:
            rows = conn.execute("""
            SELECT * FROM personal_special_product
            WHERE owner_sales = ? AND COALESCE(is_deactivated, 0) = 0
            ORDER BY is_archived ASC, id DESC
            """, (sales_clean,)).fetchall()
        else:
            rows = conn.execute("""
            SELECT * FROM personal_special_product
            WHERE owner_sales = ? AND is_archived = 0 AND COALESCE(is_deactivated, 0) = 0
            ORDER BY id DESC
            """, (sales_clean,)).fetchall()
        return [dict(r) for r in rows]
    finally:
        conn.close()


def save_personal_special_product(data: Dict[str, Any]) -> Tuple[bool, str, int]:
    """
    新增或更新業務個人的特殊品經銷牌價
    支援同型號不同價格與公司共通標準品並存；若存在於標準品但價格不同時，保留個人特殊品供優先選用。
    """
    owner_sales = str(data.get("owner_sales") or "曾維崧").strip()
    model_no = str(data.get("model_no") or "").strip()
    if not model_no:
        return False, "產品型號不得為空白", 0

    spec = str(data.get("spec") or model_no).strip()
    dealer_price = float(data.get("dealer_price") or 0.0)
    list_price = float(data.get("list_price") or dealer_price)
    stock_qty = int(data.get("stock_qty") or 0)
    is_order_item = 1 if int(data.get("is_order_item") or 0) > 0 else 0
    note = str(data.get("note") or "").strip()

    conn = get_connection()
    try:
        cursor = conn.cursor()
        cursor.execute("""
        INSERT INTO personal_special_product (
            owner_sales, model_no, spec, list_price, dealer_price, stock_qty, note,
            is_order_item, is_archived, is_deactivated, deactivated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, 0, NULL)
        ON CONFLICT(owner_sales, model_no) DO UPDATE SET
            spec = excluded.spec,
            list_price = excluded.list_price,
            dealer_price = excluded.dealer_price,
            stock_qty = excluded.stock_qty,
            note = excluded.note,
            is_order_item = excluded.is_order_item,
            is_archived = 0,
            archived_at = NULL,
            archived_standard_price = NULL,
            archived_note = '',
            is_deactivated = 0,
            deactivated_at = NULL
        """, (owner_sales, model_no, spec, list_price, dealer_price, stock_qty, note, is_order_item))

        row = cursor.execute("""
        SELECT id FROM personal_special_product WHERE owner_sales = ? AND model_no = ?
        """, (owner_sales, model_no)).fetchone()
        item_id = int(row["id"]) if row else 0

        archived_cnt = sync_special_to_standard_archive(conn)
        conn.commit()

        if archived_cnt > 0:
            return (
                True,
                f"型號「{model_no}」與公司發行牌價表價格相同，已自動以標準品取代。",
                item_id,
            )
        return True, f"已儲存個人牌價表「{model_no}」", item_id
    finally:
        conn.close()


def delete_personal_special_product(item_id: int, sales_name: str) -> bool:
    """刪除業務個人的特殊品項目（防呆驗證 owner_sales 確保只能刪自己的）"""
    conn = get_connection()
    try:
        res = conn.execute("""
        DELETE FROM personal_special_product WHERE id = ? AND owner_sales = ?
        """, (item_id, sales_name.strip()))
        conn.commit()
        return res.rowcount > 0
    finally:
        conn.close()


def promote_special_to_standard(item_id: int, standard_dealer_price: Optional[float] = None) -> Tuple[bool, str]:
    """
    【方案 A 特殊品正式轉為公司標準品發行】
    將指定的特殊品正式寫入共通標準牌價表 (product_master)，
    並將該型號之個人特殊品轉為封存留紀錄！
    """
    conn = get_connection()
    try:
        cursor = conn.cursor()
        sp = cursor.execute("SELECT * FROM personal_special_product WHERE id = ?", (item_id,)).fetchone()
        if not sp:
            return False, "找不到該筆個人牌價表紀錄"

        model_no = str(sp["model_no"]).strip()
        spec = str(sp["spec"] or model_no).strip()
        final_std_price = float(standard_dealer_price) if standard_dealer_price is not None else float(sp["dealer_price"] or 0.0)
        list_price = float(sp["list_price"] or final_std_price)
        stock_qty = int(sp["stock_qty"] or 0)

        cursor.execute("""
        INSERT INTO product_master (model_no, spec, list_price, dealer_price, stock_qty, is_order_item)
        VALUES (?, ?, ?, ?, ?, 0)
        ON CONFLICT(model_no) DO UPDATE SET
            spec = excluded.spec,
            list_price = excluded.list_price,
            dealer_price = excluded.dealer_price,
            stock_qty = excluded.stock_qty
        """, (model_no, spec, list_price, final_std_price, stock_qty))

        archived_cnt = sync_special_to_standard_archive(conn, force_model=model_no)
        conn.commit()
        return (
            True,
            f"型號「{model_no}」已正式轉為公司發行牌價表（標準經銷價 ${int(round(final_std_price)):,}），並封存 {archived_cnt} 筆個人牌價表紀錄。",
        )
    finally:
        conn.close()


# ==============================================================================
# 客戶與產品基礎主檔存取 (支援業務隔離與雙層牌價合併搜尋)
# ==============================================================================

def get_customers(keyword: str = "", sales_name: Optional[str] = None) -> List[Dict[str, Any]]:
    """
    查詢客戶主檔 (支援關鍵字比對與業務姓名嚴格隔離)
    若有傳入 sales_name，則只回傳該業務名下之客戶與聯絡人清單
    """
    conn = get_connection()
    try:
        sql = "SELECT * FROM customer_master WHERE 1=1"
        params: List[Any] = []

        if sales_name:
            sql += " AND owner_sales = ?"
            params.append(sales_name.strip())

        if keyword:
            like_kw = f"%{keyword.strip()}%"
            sql += " AND (name LIKE ? OR tax_id LIKE ? OR default_contact LIKE ? OR phone LIKE ?)"
            params.extend([like_kw, like_kw, like_kw, like_kw])

        sql += " ORDER BY is_favorite DESC, name ASC"
        rows = conn.execute(sql, params).fetchall()

        # 讀取聯絡人清單並附加於各客戶字典中
        contact_rows = conn.execute("SELECT * FROM contact_master ORDER BY id ASC").fetchall()
        contacts_by_cid: Dict[int, List[Dict[str, Any]]] = {}
        for cr in contact_rows:
            cid = cr["customer_id"]
            contacts_by_cid.setdefault(cid, []).append(dict(cr))

        result = []
        for r in rows:
            d = dict(r)
            c_list = contacts_by_cid.get(d["id"], [])
            if not d.get("default_contact") and c_list:
                d["default_contact"] = c_list[0].get("name", "")
            d["contacts"] = c_list
            result.append(d)
        return result
    finally:
        conn.close()


def save_customer(data: Dict[str, Any]) -> int:
    """新增或更新業務個人所屬之客戶主檔 (同業務不可重複、不同業務可各自建同名公司)"""
    conn = get_connection()
    try:
        cursor = conn.cursor()
        name = str(data["name"]).strip()
        owner_sales = str(data.get("owner_sales") or "曾維崧").strip()
        tax_id = str(data.get("tax_id") or "").strip()
        default_contact = str(data.get("default_contact") or "").strip()
        phone = str(data.get("phone") or "").strip()
        fax = str(data.get("fax") or "").strip()
        address = str(data.get("address") or "").strip()
        payment_terms = str(data.get("payment_terms") or "月結 30 天電匯").strip()

        cursor.execute("""
        INSERT INTO customer_master (
            name, owner_sales, tax_id, default_contact, phone, fax, address, payment_terms
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(owner_sales, name) DO UPDATE SET
            tax_id = excluded.tax_id,
            default_contact = excluded.default_contact,
            phone = excluded.phone,
            fax = excluded.fax,
            address = excluded.address,
            payment_terms = excluded.payment_terms
        """, (name, owner_sales, tax_id, default_contact, phone, fax, address, payment_terms))
        conn.commit()
        row = cursor.execute(
            "SELECT id FROM customer_master WHERE owner_sales = ? AND name = ?",
            (owner_sales, name)
        ).fetchone()
        return int(row["id"]) if row else 0
    finally:
        conn.close()


def save_quotation_customer(data: Dict[str, Any]) -> Tuple[bool, str, int]:
    """
    報價管理系統專用：新增或更新客戶主檔與多筆聯絡人清單
    支援：
    1. 同業務名下公司名稱不可重複，不同業務可各自建立同名公司且互不覆蓋
    2. 儲存/更新公司基本資料與常用客戶標記 (is_favorite)
    3. 新增/更新聯絡人 (contact_master)
    4. copy_as_new_contact=True 時，直接於同一家公司下新增另一位聯絡窗口
    """
    name = str(data.get("name") or "").strip()
    if not name:
        return False, "公司名稱不得為空白", 0

    owner_sales = str(data.get("owner_sales") or "曾維崧").strip()
    tax_id = str(data.get("tax_id") or "").strip()
    contact_name = str(data.get("contact_name") or data.get("default_contact") or "").strip()
    contact_email = str(data.get("contact_email") or "").strip()
    contact_mobile = str(data.get("contact_mobile") or "").strip()
    phone = str(data.get("phone") or "").strip()
    fax = str(data.get("fax") or "").strip()
    address = str(data.get("address") or "").strip()
    payment_terms = str(data.get("payment_terms") or "月結 30 天電匯").strip()
    status = str(data.get("status") or "active").strip()
    is_favorite = 1 if data.get("is_favorite") else 0
    has_custom_prefix = ("custom_quote_prefix" in data and data.get("custom_quote_prefix") is not None)
    custom_quote_prefix = str(data.get("custom_quote_prefix") or "").strip().replace("-", "_") if has_custom_prefix else ""
    copy_as_new_contact = bool(data.get("copy_as_new_contact"))
    raw_contact_idx = data.get("contact_index")
    contact_idx: Optional[int] = None
    if raw_contact_idx is not None and not isinstance(raw_contact_idx, bool):
        try:
            parsed_idx = int(raw_contact_idx)
            if parsed_idx >= 0:
                contact_idx = parsed_idx
        except (TypeError, ValueError):
            contact_idx = None

    conn = get_connection()
    try:
        cursor = conn.cursor()
        cursor.execute("""
        INSERT INTO customer_master (
            name, owner_sales, tax_id, default_contact, phone, fax,
            address, payment_terms, status, is_favorite, custom_quote_prefix
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(owner_sales, name) DO UPDATE SET
            tax_id = excluded.tax_id,
            default_contact = CASE WHEN excluded.default_contact != '' THEN excluded.default_contact ELSE customer_master.default_contact END,
            phone = excluded.phone,
            fax = excluded.fax,
            address = excluded.address,
            payment_terms = excluded.payment_terms,
            status = excluded.status,
            is_favorite = excluded.is_favorite,
            custom_quote_prefix = CASE WHEN ? = 1 THEN excluded.custom_quote_prefix ELSE customer_master.custom_quote_prefix END
        """, (
            name, owner_sales, tax_id, contact_name, phone, fax,
            address, payment_terms, status, is_favorite, custom_quote_prefix,
            1 if has_custom_prefix else 0
        ))

        row = cursor.execute(
            "SELECT id FROM customer_master WHERE owner_sales = ? AND name = ?",
            (owner_sales, name)
        ).fetchone()
        cid = int(row["id"]) if row else 0

        if cid and contact_name:
            # 取得該客戶目前依建立順序排列的聯絡人，支援依序號原地修改特定聯絡人列
            ct_rows = cursor.execute(
                "SELECT id FROM contact_master WHERE customer_id = ? ORDER BY id ASC",
                (cid,)
            ).fetchall()
            if not copy_as_new_contact and contact_idx is not None and 0 <= contact_idx < len(ct_rows):
                target_ct_id = ct_rows[contact_idx]["id"]
                cursor.execute("""
                UPDATE contact_master
                SET name = ?, email = ?, mobile = ?, owner_sales = ?
                WHERE id = ?
                """, (contact_name, contact_email, contact_mobile, owner_sales, target_ct_id))
            else:
                existing_ct = cursor.execute("""
                SELECT id FROM contact_master WHERE customer_id = ? AND name = ?
                """, (cid, contact_name)).fetchone()
                if existing_ct:
                    cursor.execute("""
                    UPDATE contact_master
                    SET email = ?, mobile = ?, owner_sales = ?
                    WHERE id = ?
                    """, (contact_email, contact_mobile, owner_sales, existing_ct["id"]))
                else:
                    if not copy_as_new_contact and data.get("replace_primary_contact"):
                        cursor.execute("DELETE FROM contact_master WHERE customer_id = ?", (cid,))
                    cursor.execute("""
                    INSERT INTO contact_master (customer_id, owner_sales, name, email, mobile)
                    VALUES (?, ?, ?, ?, ?)
                    """, (cid, owner_sales, contact_name, contact_email, contact_mobile))

            # 確保主檔的預設聯絡人與首位聯絡人保持同步
            first_ct = cursor.execute(
                "SELECT name FROM contact_master WHERE customer_id = ? ORDER BY id ASC LIMIT 1",
                (cid,)
            ).fetchone()
            if first_ct and first_ct["name"]:
                cursor.execute(
                    "UPDATE customer_master SET default_contact = ? WHERE id = ?",
                    (first_ct["name"], cid)
                )

        conn.commit()
        if copy_as_new_contact:
            return True, f"已新增「{name}」聯絡人「{contact_name}」", cid
        return True, f"已儲存客戶「{name}」", cid
    finally:
        conn.close()


def delete_quotation_customer(
    customer_id: int,
    sales_name: Optional[str] = None,
    contact_index: Optional[int] = None,
) -> bool:
    """刪除指定客戶或該客戶之單一聯絡人 (依業務員隔離防呆)"""
    safe_contact_idx: Optional[int] = None
    if contact_index is not None:
        if isinstance(contact_index, bool):
            return False
        try:
            safe_contact_idx = int(contact_index)
        except (TypeError, ValueError):
            return False
        if safe_contact_idx < 0:
            return False

    conn = get_connection()
    try:
        cursor = conn.cursor()
        if sales_name:
            row = cursor.execute(
                "SELECT id FROM customer_master WHERE id = ? AND owner_sales = ?",
                (customer_id, sales_name.strip())
            ).fetchone()
            if not row:
                return False

        if safe_contact_idx is not None:
            ct_rows = cursor.execute(
                "SELECT id, name FROM contact_master WHERE customer_id = ? ORDER BY id ASC",
                (customer_id,)
            ).fetchall()
            # 當同公司有 2 位以上聯絡人時，只刪除指定序號的那 1 筆聯絡人並保留公司
            if len(ct_rows) > 1:
                if safe_contact_idx >= len(ct_rows):
                    return False
                target_ct_id = ct_rows[safe_contact_idx]["id"]
                res = cursor.execute("DELETE FROM contact_master WHERE id = ?", (target_ct_id,))
                first_ct = cursor.execute(
                    "SELECT name FROM contact_master WHERE customer_id = ? ORDER BY id ASC LIMIT 1",
                    (customer_id,)
                ).fetchone()
                next_default = first_ct["name"] if (first_ct and first_ct["name"]) else ""
                cursor.execute(
                    "UPDATE customer_master SET default_contact = ? WHERE id = ?",
                    (next_default, customer_id)
                )
                conn.commit()
                return res.rowcount > 0
            if safe_contact_idx != 0:
                return False

        cursor.execute("DELETE FROM contact_master WHERE customer_id = ?", (customer_id,))
        res = cursor.execute("DELETE FROM customer_master WHERE id = ?", (customer_id,))
        conn.commit()
        return res.rowcount > 0
    finally:
        conn.close()


def _calc_deactivated_days_and_repair(raw_ts: Optional[str]) -> Tuple[bool, str, int, bool]:
    """
    檢驗停用區時間戳記並計算剩餘天數（計時 30 天自動刪除機制）。
    若時間戳記缺失、格式異常或屬於未來時間，自動補正為當前時間並安全保留完整 30 天。
    回傳：(是否需要寫回補正時間, 有效 ISO 時間字串, 剩餘天數, 是否已滿 30 天到期應清除)
    """
    now = datetime.now()
    now_iso = now.isoformat(timespec="seconds")
    ts_str = str(raw_ts or "").strip()
    if not ts_str:
        return True, now_iso, 30, False

    parsed_dt: Optional[datetime] = None
    for fmt in ("%Y-%m-%dT%H:%M:%S", "%Y-%m-%d %H:%M:%S", "%Y-%m-%d"):
        try:
            parsed_dt = datetime.strptime(ts_str[:19], fmt)
            break
        except ValueError:
            continue
    if parsed_dt is None:
        try:
            parsed_dt = datetime.fromisoformat(ts_str.replace("Z", ""))
        except ValueError:
            parsed_dt = None

    if parsed_dt is None:
        return True, now_iso, 30, False

    # 若為未來時間戳記（異常超過 1 天），自動補正為當前時間並保留 30 天防誤刪
    if (parsed_dt - now).total_seconds() > 86400:
        return True, now_iso, 30, False

    elapsed_days = (now - parsed_dt).total_seconds() / 86400.0
    if elapsed_days < 0:
        elapsed_days = 0.0
    if elapsed_days >= 30.0:
        return False, parsed_dt.isoformat(timespec="seconds"), 0, True

    remaining = max(1, int(math.ceil(30.0 - elapsed_days)))
    return False, parsed_dt.isoformat(timespec="seconds"), remaining, False


def get_deactivated_customers(sales_name: str, db_path: Optional[Path] = None) -> List[Dict[str, Any]]:
    """取得特定業務員停用區內的客戶／聯絡人清單（自動清除滿 30 天項目與補正異常日期）"""
    sales_clean = (sales_name or "曾維崧").strip()
    conn = get_connection(db_path)
    try:
        rows = conn.execute(
            "SELECT * FROM deactivated_customer_archive WHERE owner_sales = ? ORDER BY id DESC",
            (sales_clean,)
        ).fetchall()
        results: List[Dict[str, Any]] = []
        dirty = False
        for r in rows:
            item = dict(r)
            repaired, safe_ts, rem_days, expired = _calc_deactivated_days_and_repair(item.get("deactivated_at"))
            if expired:
                conn.execute("DELETE FROM deactivated_customer_archive WHERE id = ? AND owner_sales = ?", (item["id"], sales_clean))
                dirty = True
                continue
            if repaired:
                conn.execute(
                    "UPDATE deactivated_customer_archive SET deactivated_at = ? WHERE id = ? AND owner_sales = ?",
                    (safe_ts, item["id"], sales_clean)
                )
                item["deactivated_at"] = safe_ts
                dirty = True
            item["remaining_days"] = rem_days
            item["deactivated_date_str"] = safe_ts[:10]
            results.append(item)
        if dirty:
            conn.commit()
        return results
    finally:
        conn.close()


def deactivate_quotation_customer(
    customer_id: int,
    sales_name: Optional[str] = None,
    contact_index: Optional[int] = None,
    db_path: Optional[Path] = None,
) -> Tuple[bool, str]:
    """將客戶或單一聯絡人移入停用區（依 owner_sales 隔離，計時 30 天自動刪除）"""
    safe_contact_idx: Optional[int] = None
    if contact_index is not None:
        if isinstance(contact_index, bool):
            return False, "聯絡人序號參數錯誤"
        try:
            safe_contact_idx = int(contact_index)
        except (TypeError, ValueError):
            return False, "聯絡人序號參數錯誤"
        if safe_contact_idx < 0:
            return False, "聯絡人序號參數錯誤"

    sales_clean = (sales_name or "曾維崧").strip()
    now_iso = datetime.now().isoformat(timespec="seconds")
    conn = get_connection(db_path)
    try:
        cursor = conn.cursor()
        cust = cursor.execute(
            "SELECT * FROM customer_master WHERE id = ? AND owner_sales = ?",
            (customer_id, sales_clean)
        ).fetchone()
        if not cust:
            return False, "找不到指定的客戶或無權限操作"

        ct_rows = cursor.execute(
            "SELECT * FROM contact_master WHERE customer_id = ? ORDER BY id ASC",
            (customer_id,)
        ).fetchall()

        if safe_contact_idx is not None and len(ct_rows) > 1:
            if safe_contact_idx >= len(ct_rows):
                return False, "聯絡人序號超出範圍"
            target_ct = ct_rows[safe_contact_idx]
            ct_name = str(target_ct["name"] or "")
            cursor.execute("""
            INSERT INTO deactivated_customer_archive (
                owner_sales, original_customer_id, cust_name, tax_id, phone, fax, address,
                payment_terms, is_favorite, contact_name, contact_mobile, contact_email,
                item_type, deactivated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'contact', ?)
            """, (
                sales_clean, customer_id, cust["name"], cust["tax_id"] or "", cust["phone"] or "",
                cust["fax"] or "", cust["address"] or "", cust["payment_terms"] or "月結 30 天電匯",
                int(cust["is_favorite"] or 0), ct_name, target_ct["mobile"] or "", target_ct["email"] or "",
                now_iso
            ))
            cursor.execute("DELETE FROM contact_master WHERE id = ?", (target_ct["id"],))
            first_ct = cursor.execute(
                "SELECT name FROM contact_master WHERE customer_id = ? ORDER BY id ASC LIMIT 1",
                (customer_id,)
            ).fetchone()
            next_default = first_ct["name"] if (first_ct and first_ct["name"]) else ""
            cursor.execute("UPDATE customer_master SET default_contact = ? WHERE id = ?", (next_default, customer_id))
            conn.commit()
            return True, f"已將「{cust['name']}」聯絡人「{ct_name or '未命名'}」移至停用區"

        if safe_contact_idx is not None and len(ct_rows) == 1 and safe_contact_idx != 0:
            return False, "聯絡人序號超出範圍"

        target_ct = ct_rows[0] if ct_rows else None
        cursor.execute("""
        INSERT INTO deactivated_customer_archive (
            owner_sales, original_customer_id, cust_name, tax_id, phone, fax, address,
            payment_terms, is_favorite, contact_name, contact_mobile, contact_email,
            item_type, deactivated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'company', ?)
        """, (
            sales_clean, customer_id, cust["name"], cust["tax_id"] or "", cust["phone"] or "",
            cust["fax"] or "", cust["address"] or "", cust["payment_terms"] or "月結 30 天電匯",
            int(cust["is_favorite"] or 0),
            (target_ct["name"] if target_ct else (cust["default_contact"] or "")),
            (target_ct["mobile"] if target_ct else ""),
            (target_ct["email"] if target_ct else ""),
            now_iso
        ))
        cursor.execute("DELETE FROM contact_master WHERE customer_id = ?", (customer_id,))
        cursor.execute("DELETE FROM customer_master WHERE id = ?", (customer_id,))
        conn.commit()
        return True, f"已將客戶「{cust['name']}」移至停用區"
    finally:
        conn.close()


def restore_deactivated_customer(archive_id: int, sales_name: str, db_path: Optional[Path] = None) -> Tuple[bool, str]:
    """從停用區還原客戶或聯絡人至該業務名下"""
    sales_clean = (sales_name or "曾維崧").strip()
    conn = get_connection(db_path)
    try:
        item = conn.execute(
            "SELECT * FROM deactivated_customer_archive WHERE id = ? AND owner_sales = ?",
            (archive_id, sales_clean)
        ).fetchone()
        if not item:
            return False, "停用區找不到此筆客戶紀錄"

        ok, msg, _ = save_quotation_customer({
            "owner_sales": sales_clean,
            "name": item["cust_name"],
            "tax_id": item["tax_id"] or "",
            "phone": item["phone"] or "",
            "fax": item["fax"] or "",
            "address": item["address"] or "",
            "payment_terms": item["payment_terms"] or "月結 30 天電匯",
            "is_favorite": bool(item["is_favorite"]),
            "contact_name": item["contact_name"] or "",
            "contact_mobile": item["contact_mobile"] or "",
            "contact_email": item["contact_email"] or "",
            "copy_as_new_contact": True,
        })
        if not ok:
            return False, msg

        conn.execute("DELETE FROM deactivated_customer_archive WHERE id = ? AND owner_sales = ?", (archive_id, sales_clean))
        conn.commit()
        return True, f"已還原客戶「{item['cust_name']}」"
    finally:
        conn.close()


def permanently_delete_deactivated_customer(archive_id: int, sales_name: str, db_path: Optional[Path] = None) -> bool:
    """從停用區永久刪除客戶或聯絡人（依 owner_sales 驗證）"""
    sales_clean = (sales_name or "曾維崧").strip()
    conn = get_connection(db_path)
    try:
        res = conn.execute(
            "DELETE FROM deactivated_customer_archive WHERE id = ? AND owner_sales = ?",
            (archive_id, sales_clean)
        )
        conn.commit()
        return res.rowcount > 0
    finally:
        conn.close()


def get_deactivated_special_products(sales_name: str, db_path: Optional[Path] = None) -> List[Dict[str, Any]]:
    """取得特定業務員停用區內的個人特殊品清單（自動清除滿 30 天項目與補正異常日期）"""
    sales_clean = (sales_name or "曾維崧").strip()
    conn = get_connection(db_path)
    try:
        rows = conn.execute(
            "SELECT * FROM personal_special_product WHERE owner_sales = ? AND COALESCE(is_deactivated, 0) = 1 ORDER BY id DESC",
            (sales_clean,)
        ).fetchall()
        results: List[Dict[str, Any]] = []
        dirty = False
        for r in rows:
            item = dict(r)
            repaired, safe_ts, rem_days, expired = _calc_deactivated_days_and_repair(item.get("deactivated_at"))
            if expired:
                conn.execute("DELETE FROM personal_special_product WHERE id = ? AND owner_sales = ?", (item["id"], sales_clean))
                dirty = True
                continue
            if repaired:
                conn.execute(
                    "UPDATE personal_special_product SET deactivated_at = ? WHERE id = ? AND owner_sales = ?",
                    (safe_ts, item["id"], sales_clean)
                )
                item["deactivated_at"] = safe_ts
                dirty = True
            item["remaining_days"] = rem_days
            item["deactivated_date_str"] = safe_ts[:10]
            results.append(item)
        if dirty:
            conn.commit()
        return results
    finally:
        conn.close()


def deactivate_personal_special_product(item_id: int, sales_name: str, db_path: Optional[Path] = None) -> Tuple[bool, str]:
    """將個人特殊品移至停用區（依 owner_sales 隔離，計時 30 天自動刪除）"""
    sales_clean = (sales_name or "曾維崧").strip()
    now_iso = datetime.now().isoformat(timespec="seconds")
    conn = get_connection(db_path)
    try:
        row = conn.execute(
            "SELECT id, model_no FROM personal_special_product WHERE id = ? AND owner_sales = ?",
            (item_id, sales_clean)
        ).fetchone()
        if not row:
            return False, "找不到該筆個人牌價表項目或無權限操作"
        conn.execute(
            "UPDATE personal_special_product SET is_deactivated = 1, deactivated_at = ? WHERE id = ? AND owner_sales = ?",
            (now_iso, item_id, sales_clean)
        )
        conn.commit()
        return True, f"已將「{row['model_no']}」移至停用區"
    finally:
        conn.close()


def restore_deactivated_special_product(item_id: int, sales_name: str, db_path: Optional[Path] = None) -> Tuple[bool, str]:
    """從停用區還原個人牌價表"""
    sales_clean = (sales_name or "曾維崧").strip()
    conn = get_connection(db_path)
    try:
        row = conn.execute(
            "SELECT id, model_no FROM personal_special_product WHERE id = ? AND owner_sales = ? AND COALESCE(is_deactivated, 0) = 1",
            (item_id, sales_clean)
        ).fetchone()
        if not row:
            return False, "停用區找不到此筆個人牌價表項目"
        conn.execute(
            "UPDATE personal_special_product SET is_deactivated = 0, deactivated_at = NULL WHERE id = ? AND owner_sales = ?",
            (item_id, sales_clean)
        )
        conn.commit()
        return True, f"已還原個人牌價表「{row['model_no']}」"
    finally:
        conn.close()


def permanently_delete_deactivated_special_product(item_id: int, sales_name: str, db_path: Optional[Path] = None) -> bool:
    """從停用區永久刪除個人特殊品（依 owner_sales 驗證）"""
    sales_clean = (sales_name or "曾維崧").strip()
    conn = get_connection(db_path)
    try:
        res = conn.execute(
            "DELETE FROM personal_special_product WHERE id = ? AND owner_sales = ? AND COALESCE(is_deactivated, 0) = 1",
            (item_id, sales_clean)
        )
        conn.commit()
        return res.rowcount > 0
    finally:
        conn.close()


def search_products(query: str = "", limit: int = 80, sales_name: Optional[str] = None) -> List[Dict[str, Any]]:
    """
    搜尋產品牌價庫 (同時涵蓋：1. 該業務未封存之個人特殊品 + 2. 全公司共通標準牌價表)
    搜尋前自動執行方案 A 檢查，確保已轉標準品之型號不會重複出現
    """
    conn = get_connection()
    try:
        sync_special_to_standard_archive(conn)
        conn.commit()

        results: List[Dict[str, Any]] = []
        q_clean = (query or "").strip()
        like_q = f"%{q_clean}%"

        # 1. 先查詢該業務員生效中的「個人特殊品」(排除停用區與封存，置頂優先)
        target_sales = (sales_name or "曾維崧").strip()
        if q_clean:
            sp_rows = conn.execute("""
            SELECT * FROM personal_special_product
            WHERE owner_sales = ? AND is_archived = 0 AND COALESCE(is_deactivated, 0) = 0
              AND (model_no LIKE ? OR spec LIKE ? OR note LIKE ?)
            ORDER BY model_no ASC LIMIT ?
            """, (target_sales, like_q, like_q, like_q, limit)).fetchall()
        else:
            sp_rows = conn.execute("""
            SELECT * FROM personal_special_product
            WHERE owner_sales = ? AND is_archived = 0 AND COALESCE(is_deactivated, 0) = 0
            ORDER BY model_no ASC LIMIT ?
            """, (target_sales, limit)).fetchall()

        for sp in sp_rows:
            d = dict(sp)
            d["is_special"] = 1
            d["source_label"] = "個人牌價表"
            d["is_order_item"] = int(d.get("is_order_item") or 0)
            results.append(d)

        # 2. 再查詢全公司「公司發行牌價表」（整庫載入快取時不因個人牌價數量截斷標準牌價）
        rem_limit = limit if (not q_clean and limit >= 1000) else max(10, limit - len(results))
        if q_clean:
            std_rows = conn.execute("""
            SELECT * FROM product_master
            WHERE model_no LIKE ? OR spec LIKE ? OR sku LIKE ?
            ORDER BY
                CASE WHEN UPPER(model_no) = UPPER(?) THEN 0
                     WHEN UPPER(model_no) LIKE UPPER(?) THEN 1
                     ELSE 2 END,
                model_no ASC
            LIMIT ?
            """, (like_q, like_q, like_q, q_clean, f"{q_clean}%", rem_limit)).fetchall()
        else:
            std_rows = conn.execute("""
            SELECT * FROM product_master
            ORDER BY stock_qty DESC, model_no ASC LIMIT ?
            """, (rem_limit,)).fetchall()

        for st in std_rows:
            d = dict(st)
            d["is_special"] = 0
            d["source_label"] = "公司發行牌價表"
            results.append(d)

        return results
    finally:
        conn.close()


# ==============================================================================
# 報價單財務捨入與系統設定存取
# ==============================================================================

DEFAULT_QUOTE_TERMS = """1. 交貨期限：收到正式訂單後 7~14 個工作天內交貨（特殊訂製品依雙方確認交期為準）。
2. 交貨地點：貴公司指定之台灣本島廠區（一樓平面卸貨）。
3. 付款條件：依報價單表頭所載之付款方式辦理。
4. 保固期限：自交貨日起正常使用下保固壹年（消耗性零件及天災、人為操作不當除外）。
5. 驗收標準：依原廠出廠標準規格書驗收，貨到 7 日內若無書面異議視為驗收合格。
6. 本報價單不含現場安裝配線、試車及教育訓練費用（除明細另有註明外）。
7. 本報價單有效期限如表頭所示，逾期或原物料劇烈波動時本公司保留重新報價之權利。
8. 訂單確認後請簽名蓋章回傳，即視同正式買賣契約成立。"""


def get_quotation_finance_settings() -> Dict[str, Any]:
    """讀取報價單財務設定（稅率、捨入位數、捨入方式、客戶排序、庫存更新時間、報價條款）"""
    conn = get_connection()
    try:
        rows = conn.execute("SELECT setting_key, setting_val FROM system_settings").fetchall()
        kv = {r["setting_key"]: r["setting_val"] for r in rows}

        raw_digit = int(kv.get("round_digits", "2"))
        if raw_digit in (0, 1, 2, 3):
            round_factor = 10 ** raw_digit
        else:
            round_factor = raw_digit if raw_digit in (1, 10, 100, 1000) else 100

        digit_label_map = {1: "個位數", 10: "十位數", 100: "百位數", 1000: "千位數"}
        round_mode = kv.get("round_mode", "無條件捨去")
        if round_mode.upper() == "FLOOR":
            round_mode = "無條件捨去"
        elif round_mode.upper() in ("CEIL", "CEILING"):
            round_mode = "無條件進位"
        elif round_mode.upper() == "ROUND":
            round_mode = "四捨五入"

        quote_terms = kv.get("quote_terms", "").strip()
        if not quote_terms:
            quote_terms = DEFAULT_QUOTE_TERMS

        return {
            "tax_rate": float(kv.get("tax_rate", "5.0")),
            "round_digits": raw_digit,
            "round_factor": round_factor,
            "round_digit_label": digit_label_map.get(round_factor, "百位數"),
            "round_mode": round_mode,
            "customer_sort_mode": kv.get("customer_sort_mode", "依筆畫/字母排序"),
            "round_summary_text": f"捨入：{digit_label_map.get(round_factor, '百位數')} / {round_mode}",
            "stock_updated_at": kv.get("stock_updated_at", "10/15 10:12"),
            "quote_terms": quote_terms,
        }
    finally:
        conn.close()


def save_quotation_finance_settings(data: Dict[str, Any]) -> Dict[str, Any]:
    """儲存報價單財務設定（稅率、捨入位數、捨入方式、客戶排序、報價條款）"""
    conn = get_connection()
    try:
        cursor = conn.cursor()
        if "tax_rate" in data and data["tax_rate"] is not None:
            cursor.execute(
                "INSERT OR REPLACE INTO system_settings (setting_key, setting_val) VALUES ('tax_rate', ?);",
                (str(float(data["tax_rate"])),)
            )
        if "round_digits" in data and data["round_digits"] is not None:
            cursor.execute(
                "INSERT OR REPLACE INTO system_settings (setting_key, setting_val) VALUES ('round_digits', ?);",
                (str(int(data["round_digits"])),)
            )
        if "round_mode" in data and data["round_mode"] is not None:
            cursor.execute(
                "INSERT OR REPLACE INTO system_settings (setting_key, setting_val) VALUES ('round_mode', ?);",
                (str(data["round_mode"]).strip(),)
            )
        if "customer_sort_mode" in data and data["customer_sort_mode"] is not None:
            cursor.execute(
                "INSERT OR REPLACE INTO system_settings (setting_key, setting_val) VALUES ('customer_sort_mode', ?);",
                (str(data["customer_sort_mode"]).strip(),)
            )
        if "quote_terms" in data and data["quote_terms"] is not None:
            cursor.execute(
                "INSERT OR REPLACE INTO system_settings (setting_key, setting_val) VALUES ('quote_terms', ?);",
                (str(data["quote_terms"]).strip(),)
            )
        conn.commit()
    finally:
        conn.close()
    return get_quotation_finance_settings()


def get_supplier_info(sales_name: str = "曾維崧") -> Dict[str, Any]:
    """讀取業務員專屬之供應商/報價簽名檔資訊 (對標 _QuotationApp supplier.json)"""
    target_sales = (sales_name or "曾維崧").strip()
    default_supplier = {
        "company": "士林電機廠股份有限公司",
        "tax": "11039306",
        "sales": target_sales,
        "phone": "03-590-5200",
        "fax": "03-590-2167",
        "mobile": "",
        "line": "",
        "email": "",
        "address": "新竹縣新豐鄉中崙村七鄰234號",
        "custom1": "",
        "custom2": "",
    }
    conn = get_connection()
    try:
        key = f"supplier_info_{target_sales}"
        row = conn.execute("SELECT setting_val FROM system_settings WHERE setting_key = ?", (key,)).fetchone()
        if row and row["setting_val"]:
            try:
                saved = json.loads(row["setting_val"])
                if isinstance(saved, dict):
                    default_supplier.update(saved)
            except Exception:
                pass
        return default_supplier
    finally:
        conn.close()


def save_supplier_info(sales_name: str, data: Dict[str, Any]) -> Dict[str, Any]:
    """儲存業務員專屬之供應商/報價簽名檔資訊"""
    target_sales = (sales_name or data.get("sales") or "曾維崧").strip()
    current = get_supplier_info(target_sales)
    for k in ("company", "tax", "sales", "phone", "fax", "mobile", "line", "email", "address", "custom1", "custom2"):
        if k in data and data[k] is not None:
            current[k] = str(data[k]).strip()

    conn = get_connection()
    try:
        key = f"supplier_info_{target_sales}"
        conn.execute(
            "INSERT OR REPLACE INTO system_settings (setting_key, setting_val) VALUES (?, ?);",
            (key, json.dumps(current, ensure_ascii=False))
        )
        conn.commit()
        return current
    finally:
        conn.close()


# ==============================================================================
# 業務日報 (OGSM 行動層) 存取函式
# ==============================================================================

def save_daily_report(report: Dict[str, Any]) -> int:
    """儲存一筆業務日報 (單一寫入點，參數化查詢)"""
    conn = get_connection()
    try:
        cursor = conn.cursor()
        cursor.execute("""
        INSERT INTO daily_report (
            report_date, sales_name, customer_id, customer_name,
            contact_name, visit_type, content_summary, manager_task_id
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?);
        """, (
            report.get("report_date", str(date.today())),
            report["sales_name"],
            report.get("customer_id"),
            report["customer_name"],
            report.get("contact_name", ""),
            report.get("visit_type", "實地拜訪"),
            report["content_summary"],
            report.get("manager_task_id")
        ))
        conn.commit()
        return int(cursor.lastrowid or 0)
    finally:
        conn.close()


def get_daily_reports(start_date: Optional[str] = None, end_date: Optional[str] = None, sales_name: Optional[str] = None) -> List[Dict[str, Any]]:
    """查詢日報清單 (支援日期區間與業務姓名篩選)"""
    conn = get_connection()
    try:
        sql = "SELECT * FROM daily_report WHERE 1=1"
        params: List[Any] = []
        if start_date:
            sql += " AND report_date >= ?"
            params.append(start_date)
        if end_date:
            sql += " AND report_date <= ?"
            params.append(end_date)
        if sales_name:
            sql += " AND sales_name = ?"
            params.append(sales_name)
        sql += " ORDER BY report_date DESC, id DESC"
        rows = conn.execute(sql, params).fetchall()
        return [dict(r) for r in rows]
    finally:
        conn.close()


# ==============================================================================
# CRM 商機 (機會層) 與 Deal 案件 (標案層) 存取
# ==============================================================================

def save_crm_opportunity(opp: Dict[str, Any]) -> int:
    """新增或更新 CRM 商機"""
    conn = get_connection()
    try:
        cursor = conn.cursor()
        cursor.execute("""
        INSERT INTO crm_opportunity (
            daily_report_id, customer_id, customer_name, industry_type,
            product_series, est_quarter, est_scale, status
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?);
        """, (
            opp.get("daily_report_id"),
            opp.get("customer_id"),
            opp["customer_name"],
            opp.get("industry_type", "自動化設備產業"),
            opp.get("product_series", "士林品"),
            opp.get("est_quarter", "Q3"),
            float(opp.get("est_scale", 0.0)),
            opp.get("status", "挖掘中")
        ))
        conn.commit()
        return int(cursor.lastrowid or 0)
    finally:
        conn.close()


def get_crm_opportunities(
    sales_name: Optional[str] = None,
    db_path: Optional[Path] = None,
) -> List[Dict[str, Any]]:
    """讀取 CRM 商機清單（集中於 data_access.py 單一窗口，支援依業務人員過濾）"""
    conn = get_connection(db_path)
    try:
        sql = (
            "SELECT o.*, COALESCE(NULLIF(TRIM(dr.sales_name), ''), cm.owner_sales, '') AS owner_sales "
            "FROM crm_opportunity o "
            "LEFT JOIN daily_report dr ON o.daily_report_id = dr.id "
            "LEFT JOIN customer_master cm ON o.customer_id = cm.id "
        )
        params: List[Any] = []
        clean_sales = (sales_name or "").strip()
        if clean_sales:
            sql += "WHERE COALESCE(NULLIF(TRIM(dr.sales_name), ''), cm.owner_sales, '') = ? "
            params.append(clean_sales)
        sql += "ORDER BY o.id DESC"
        rows = conn.execute(sql, params).fetchall()
        return [dict(r) for r in rows]
    finally:
        conn.close()


def save_deal_case(deal: Dict[str, Any]) -> int:
    """由商機正式建立或直接新增 Deal 專案案件"""
    conn = get_connection()
    try:
        cursor = conn.cursor()
        cursor.execute("""
        INSERT INTO deal_case (
            opportunity_id, customer_id, customer_name, project_name,
            project_type, comp_brand, comp_channel, est_deal_date,
            est_amount, stage, win_loss_reason
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?);
        """, (
            deal.get("opportunity_id"),
            deal.get("customer_id"),
            deal["customer_name"],
            deal["project_name"],
            deal.get("project_type", "一次性專案"),
            deal.get("comp_brand", "台達"),
            deal.get("comp_channel", "經銷商"),
            deal.get("est_deal_date", str(date.today())),
            float(deal.get("est_amount", 0.0)),
            deal.get("stage", "初訪開拓"),
            deal.get("win_loss_reason", "")
        ))
        conn.commit()
        return int(cursor.lastrowid or 0)
    finally:
        conn.close()


def get_deal_cases(stage: Optional[str] = None) -> List[Dict[str, Any]]:
    """取得所有進行中或特定階段之 Deal 案件"""
    conn = get_connection()
    try:
        if stage:
            rows = conn.execute("SELECT * FROM deal_case WHERE stage = ? ORDER BY id DESC", (stage,)).fetchall()
        else:
            rows = conn.execute("SELECT * FROM deal_case ORDER BY id DESC").fetchall()
        return [dict(r) for r in rows]
    finally:
        conn.close()


# ==============================================================================
# 三段式報價單編號生成、Append-Only 存取與業務完全隔離
# ==============================================================================

class DuplicateQuotationNoError(ValueError):
    """手動輸入單號與有效舊單重複時拋出，附帶維持原前綴的最新可用建議單號。"""

    def __init__(
        self,
        existing_quote_no: str,
        prefix: str,
        suggested_sequence: int,
        suggested_revision: int = 0,
    ):
        self.existing_quote_no = str(existing_quote_no or "")
        self.prefix = str(prefix or "")
        self.suggested_sequence = int(suggested_sequence)
        self.suggested_revision = int(suggested_revision)
        self.suggested_quote_no = (
            f"{self.prefix}-{self.suggested_sequence:03d}-{self.suggested_revision:02d}"
        )
        super().__init__(
            f"單號「{self.existing_quote_no}」已存在，建議維持原前綴改用「{self.suggested_quote_no}」"
        )


def generate_next_quote_no(prefix: str, sequence: Optional[int] = None) -> Tuple[str, int, int]:
    """
    嚴格生成三段式編號 [Prefix]-[Sequence]-[Revision]
    1. 新增報價 (sequence=None)：取該 Prefix 下的最大 sequence + 1，revision 固定為 0
    2. 修改既有單 (給定 sequence)：取該 Prefix+Sequence 下的最大 revision + 1
    回傳值：(完整單號, sequence, revision)
    """
    conn = get_connection()
    try:
        prefix_clean = prefix.strip()
        if sequence is None:
            row = conn.execute("""
            SELECT MAX(sequence) AS max_seq FROM quotation_header WHERE prefix = ?
            """, (prefix_clean,)).fetchone()
            max_seq = row["max_seq"] if (row and row["max_seq"] is not None) else 0
            new_seq = max_seq + 1
            new_rev = 0
        else:
            row = conn.execute("""
            SELECT MAX(revision) AS max_rev FROM quotation_header WHERE prefix = ? AND sequence = ?
            """, (prefix_clean, sequence)).fetchone()
            max_rev = row["max_rev"] if (row and row["max_rev"] is not None) else 0
            new_seq = sequence
            new_rev = max_rev + 1

        quote_no = f"{prefix_clean}-{new_seq:03d}-{new_rev:02d}"
        return quote_no, new_seq, new_rev
    finally:
        conn.close()


def save_quotation(header: Dict[str, Any], items: List[Dict[str, Any]]) -> str:
    """
    儲存報價單（預設 Append-Only 安全進版，並綁定 sales_name）：
    - save_mode="overwrite" 且提供 base_quote_no：僅在明確授權且屬於本人之未刪除原單時更新表頭與明細（保留原狀態與成交紀錄）
    - save_mode="revise" 且提供 base_quote_no：依原單前綴與流水號自動取最大版次 + 1 另存新版次
    - manual_mode=True：採用手填流水號與版次，遇有效重複單號拋出 DuplicateQuotationNoError
    回傳值：實際存入之唯一報價單號 quote_no
    """
    conn = get_connection()
    try:
        cursor = conn.cursor()
        sales_name = str(header.get("sales_name") or "曾維崧").strip()
        is_manual = bool(header.get("manual_mode"))
        save_mode = str(header.get("save_mode") or "").strip().lower()
        base_quote_no = str(header.get("base_quote_no") or "").strip()

        # 分支一：使用者明確選擇「儲存(覆蓋原單)」
        if save_mode == "overwrite" and base_quote_no:
            existing_row = cursor.execute(
                "SELECT id, quote_no, sales_name FROM quotation_header WHERE quote_no = ? AND COALESCE(is_deleted, 0) = 0",
                (base_quote_no,),
            ).fetchone()
            if not existing_row:
                raise ValueError(f"找不到可覆蓋的原報價單「{base_quote_no}」（可能已移至垃圾桶）")
            if str(existing_row["sales_name"] or "").strip() != sales_name:
                raise PermissionError("[權限不足] 僅可覆蓋本人建立之報價單")

            header_id = existing_row["id"]
            # 僅更新可編輯表頭與明細，強制保留原單號、版次、狀態與成交／失注紀錄
            cursor.execute("""
            UPDATE quotation_header SET
                quote_date = ?, valid_date = ?, customer_name = ?, tax_id = ?,
                contact_name = ?, phone = ?, fax = ?, delivery_address = ?,
                payment_terms = ?, project_name = ?, project_type = ?,
                subtotal = ?, tax_rate = ?, tax_amount = ?, grand_total = ?,
                updated_at = datetime('now', 'localtime')
            WHERE id = ?
            """, (
                header.get("quote_date", str(date.today())),
                header.get("valid_date", str(date.today())),
                header["customer_name"],
                header.get("tax_id", ""),
                header.get("contact_name", ""),
                header.get("phone", ""),
                header.get("fax", ""),
                header.get("delivery_address", ""),
                header.get("payment_terms", ""),
                header.get("project_name", ""),
                header.get("project_type", "一次性專案"),
                float(header.get("subtotal", 0.0)),
                float(header.get("tax_rate", 5.0)),
                float(header.get("tax_amount", 0.0)),
                float(header.get("grand_total", 0.0)),
                header_id,
            ))
            cursor.execute("DELETE FROM quotation_item WHERE header_id = ?", (header_id,))
            for idx, itm in enumerate(items, start=1):
                cursor.execute("""
                INSERT INTO quotation_item (
                    header_id, quote_no, item_index, model_no, spec, dealer_price,
                    discount_pct, expected_price, final_unit_price, quantity,
                    row_subtotal, note_lead_time
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?);
                """, (
                    header_id, existing_row["quote_no"], idx,
                    itm["model_no"],
                    itm.get("spec", ""),
                    float(itm.get("dealer_price", 0.0)),
                    float(itm["discount_pct"]) if itm.get("discount_pct") is not None else None,
                    float(itm["expected_price"]) if itm.get("expected_price") is not None else None,
                    float(itm.get("final_unit_price", 0.0)),
                    float(itm.get("quantity", 1.0)),
                    float(itm.get("row_subtotal", 0.0)),
                    itm.get("note_lead_time", "")
                ))
            conn.commit()
            return existing_row["quote_no"]

        # 分支二：使用者選擇「儲存並進版」
        if save_mode == "revise" and base_quote_no:
            existing_row = cursor.execute(
                "SELECT prefix, sequence, sales_name FROM quotation_header WHERE quote_no = ? AND COALESCE(is_deleted, 0) = 0",
                (base_quote_no,),
            ).fetchone()
            if not existing_row:
                raise ValueError(f"找不到可進版的原報價單「{base_quote_no}」（可能已移至垃圾桶）")
            if str(existing_row["sales_name"] or "").strip() != sales_name:
                raise PermissionError("[權限不足] 僅可進版修改本人建立之報價單")
            prefix = str(existing_row["prefix"]).strip()
            quote_no, seq, rev = generate_next_quote_no(prefix, sequence=int(existing_row["sequence"]))
        elif is_manual:
            prefix = str(header.get("prefix") or "").strip().replace("-", "_")
            if not prefix:
                raise ValueError("自行輸入模式下，單號前綴不可為空白")
            raw_seq = header.get("sequence")
            if raw_seq is None or str(raw_seq).strip() == "":
                raise ValueError("自行輸入模式下，流水號不可為空白")
            try:
                seq = int(raw_seq)
            except (TypeError, ValueError):
                raise ValueError("自行輸入模式下，流水號必須為正整數")
            if seq <= 0 or seq > 999:
                raise ValueError("自行輸入模式下，流水號須介於 1 至 999 之間")

            raw_rev = header.get("revision")
            if raw_rev is None or str(raw_rev).strip() == "":
                rev = 0
            else:
                try:
                    rev = int(raw_rev)
                except (TypeError, ValueError):
                    raise ValueError("自行輸入模式下，版次必須為 0 以上整數")
                if rev < 0:
                    raise ValueError("自行輸入模式下，版次不可小於 0")

            quote_no = f"{prefix}-{seq:03d}-{rev:02d}"
            dup_row = cursor.execute(
                "SELECT quote_no FROM quotation_header WHERE quote_no = ? AND COALESCE(is_deleted, 0) = 0",
                (quote_no,),
            ).fetchone()
            if dup_row:
                max_row = cursor.execute(
                    "SELECT COALESCE(MAX(sequence), 0) AS max_seq FROM quotation_header WHERE prefix = ? AND COALESCE(is_deleted, 0) = 0",
                    (prefix,),
                ).fetchone()
                suggested_seq = (int(max_row["max_seq"]) if max_row else 0) + 1
                while suggested_seq <= 999:
                    cand_no = f"{prefix}-{suggested_seq:03d}-00"
                    cand_dup = cursor.execute(
                        "SELECT quote_no FROM quotation_header WHERE quote_no = ? AND COALESCE(is_deleted, 0) = 0",
                        (cand_no,),
                    ).fetchone()
                    if not cand_dup:
                        break
                    suggested_seq += 1
                if suggested_seq > 999:
                    raise ValueError(f"前綴「{prefix}」流水號已達上限 (999)，無法建議新單號")
                raise DuplicateQuotationNoError(
                    existing_quote_no=quote_no,
                    prefix=prefix,
                    suggested_sequence=suggested_seq,
                    suggested_revision=0,
                )

            # 若同單號僅存在於垃圾桶，先清除殘留紀錄讓出單號位置
            deleted_rows = cursor.execute(
                "SELECT id FROM quotation_header WHERE quote_no = ? AND COALESCE(is_deleted, 0) = 1",
                (quote_no,),
            ).fetchall()
            for drow in deleted_rows:
                cursor.execute("DELETE FROM quotation_item WHERE header_id = ?", (drow["id"],))
                cursor.execute("DELETE FROM quotation_header WHERE id = ?", (drow["id"],))
        else:
            prefix = str(header["prefix"]).strip()
            req_seq = header.get("sequence")
            if req_seq is not None:
                quote_no, seq, rev = generate_next_quote_no(prefix, sequence=req_seq)
            else:
                quote_no, seq, rev = generate_next_quote_no(prefix)

        # 將同 prefix + sequence 舊版標記 is_latest = 0 (不改動舊版內容與金額)
        cursor.execute("""
        UPDATE quotation_header SET is_latest = 0 WHERE prefix = ? AND sequence = ?
        """, (prefix, seq))

        cursor.execute("""
        INSERT INTO quotation_header (
            quote_no, prefix, sequence, revision, sales_name, deal_id, quote_date, valid_date,
            customer_name, tax_id, contact_name, phone, fax, delivery_address,
            payment_terms, project_name, project_type, subtotal, tax_rate,
            tax_amount, grand_total, status, is_latest, is_deleted
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 0);
        """, (
            quote_no, prefix, seq, rev, sales_name,
            header.get("deal_id"),
            header.get("quote_date", str(date.today())),
            header.get("valid_date", str(date.today())),
            header["customer_name"],
            header.get("tax_id", ""),
            header.get("contact_name", ""),
            header.get("phone", ""),
            header.get("fax", ""),
            header.get("delivery_address", ""),
            header.get("payment_terms", ""),
            header.get("project_name", ""),
            header.get("project_type", "一次性專案"),
            float(header.get("subtotal", 0.0)),
            float(header.get("tax_rate", 5.0)),
            float(header.get("tax_amount", 0.0)),
            float(header.get("grand_total", 0.0)),
            header.get("status", "追蹤中")
        ))
        header_id = cursor.lastrowid

        for idx, itm in enumerate(items, start=1):
            cursor.execute("""
            INSERT INTO quotation_item (
                header_id, quote_no, item_index, model_no, spec, dealer_price,
                discount_pct, expected_price, final_unit_price, quantity,
                row_subtotal, note_lead_time
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?);
            """, (
                header_id, quote_no, idx,
                itm["model_no"],
                itm.get("spec", ""),
                float(itm.get("dealer_price", 0.0)),
                float(itm["discount_pct"]) if itm.get("discount_pct") is not None else None,
                float(itm["expected_price"]) if itm.get("expected_price") is not None else None,
                float(itm.get("final_unit_price", 0.0)),
                float(itm.get("quantity", 1.0)),
                float(itm.get("row_subtotal", 0.0)),
                itm.get("note_lead_time", "")
            ))

        conn.commit()
        return quote_no
    finally:
        conn.close()


def get_quotation(quote_no: str) -> Optional[Dict[str, Any]]:
    """依三段式單號完整讀取報價單 (含表頭與明細清單)"""
    conn = get_connection()
    try:
        h_row = conn.execute("SELECT * FROM quotation_header WHERE quote_no = ?", (quote_no,)).fetchone()
        if not h_row:
            return None
        header_dict = dict(h_row)
        i_rows = conn.execute("SELECT * FROM quotation_item WHERE header_id = ? ORDER BY item_index ASC", (header_dict["id"],)).fetchall()
        if not i_rows:
            i_rows = conn.execute("SELECT * FROM quotation_item WHERE quote_no = ? ORDER BY item_index ASC", (quote_no,)).fetchall()
        header_dict["items"] = [dict(r) for r in i_rows]
        return header_dict
    finally:
        conn.close()


def list_quotations(
    keyword: str = "",
    status: str = "ALL",
    include_deleted: bool = False,
    sales_name: Optional[str] = None,
    limit: int = 200
) -> List[Dict[str, Any]]:
    """查詢報價單清單 (支援業務員完全隔離、關鍵字檢索、狀態篩選與垃圾桶過濾)"""
    conn = get_connection()
    try:
        sql = "SELECT * FROM quotation_header WHERE 1=1"
        params: List[Any] = []

        if sales_name:
            sql += " AND sales_name = ?"
            params.append(sales_name.strip())

        if not include_deleted:
            sql += " AND is_deleted = 0"
        else:
            sql += " AND is_deleted = 1"

        if status and status != "ALL":
            sql += " AND status = ?"
            params.append(status)

        if keyword:
            like_kw = f"%{keyword.strip()}%"
            sql += " AND (quote_no LIKE ? OR customer_name LIKE ? OR project_name LIKE ? OR contact_name LIKE ?)"
            params.extend([like_kw, like_kw, like_kw, like_kw])

        sql += " ORDER BY quote_date DESC, id DESC LIMIT ?"
        params.append(limit)
        rows = conn.execute(sql, params).fetchall()
        return [dict(r) for r in rows]
    finally:
        conn.close()


def analyze_historical_prices(
    model_keyword: str = "",
    customer_keyword: str = "",
    sales_name: Optional[str] = None,
    limit: int = 100
) -> List[Dict[str, Any]]:
    """查詢歷史單價與折讓紀錄（依業務員 sales_name 完全獨立隔離）"""
    conn = get_connection()
    try:
        sql = """
        SELECT
            i.model_no,
            i.spec,
            i.dealer_price,
            i.discount_pct,
            i.final_unit_price,
            i.quantity,
            i.row_subtotal,
            i.note_lead_time,
            h.quote_no,
            h.quote_date,
            h.customer_name,
            h.project_name,
            h.status,
            h.sales_name
        FROM quotation_item i
        JOIN quotation_header h ON i.header_id = h.id
        WHERE h.is_deleted = 0
          AND i.model_no != '[小計]'
        """
        params: List[Any] = []

        if sales_name:
            sql += " AND h.sales_name = ?"
            params.append(sales_name.strip())

        if model_keyword:
            like_m = f"%{model_keyword.strip()}%"
            sql += " AND (i.model_no LIKE ? OR i.spec LIKE ?)"
            params.extend([like_m, like_m])

        if customer_keyword:
            like_c = f"%{customer_keyword.strip()}%"
            sql += " AND h.customer_name LIKE ?"
            params.append(like_c)

        sql += " ORDER BY h.quote_date DESC, h.id DESC LIMIT ?"
        params.append(limit)
        rows = conn.execute(sql, params).fetchall()
        return [dict(r) for r in rows]
    finally:
        conn.close()


def soft_delete_quotation(quote_no: str) -> bool:
    """軟刪除報價單 (移至垃圾桶，保留 30 天防手滑緩衝期)"""
    conn = get_connection()
    try:
        now_str = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
        res = conn.execute("""
        UPDATE quotation_header SET is_deleted = 1, deleted_at = ? WHERE quote_no = ?
        """, (now_str, quote_no))
        conn.commit()
        return res.rowcount > 0
    finally:
        conn.close()


def restore_quotation(quote_no: str) -> bool:
    """自垃圾桶一鍵復原報價單"""
    conn = get_connection()
    try:
        res = conn.execute("""
        UPDATE quotation_header SET is_deleted = 0, deleted_at = NULL WHERE quote_no = ?
        """, (quote_no,))
        conn.commit()
        return res.rowcount > 0
    finally:
        conn.close()


def update_quotation_status(quote_no: str, status_data: Dict[str, Any]) -> Tuple[bool, str]:
    """
    更新報價單追蹤狀態（對標 _QuotationApp 報價單管理頁）：
    支援：追蹤中 / 已成交 (won_amount, won_date) / 已失注 (lost_reason, lost_memo) / 不跟進
    """
    conn = get_connection()
    try:
        row = conn.execute("SELECT id, subtotal, grand_total FROM quotation_header WHERE quote_no = ?", (quote_no,)).fetchone()
        if not row:
            return False, f"找不到報價單號：{quote_no}"

        raw_status = str(status_data.get("status") or "追蹤中").strip()
        is_won = 0
        is_lost = 0
        is_ignored = 0
        won_amount = float(status_data.get("won_amount") or 0.0)
        won_date = status_data.get("won_date")
        lost_reason = status_data.get("lost_reason")
        lost_memo = status_data.get("lost_memo")

        if raw_status == "已成交":
            is_won = 1
            if won_amount <= 0:
                won_amount = float(row["subtotal"] or row["grand_total"] or 0.0)
            if not won_date:
                won_date = str(date.today())
        elif raw_status in ("已失注", "未成交"):
            raw_status = "已失注"
            is_lost = 1
        elif raw_status in ("不跟進", "不計入"):
            raw_status = "不跟進"
            is_ignored = 1
        else:
            raw_status = "追蹤中"

        conn.execute("""
        UPDATE quotation_header
        SET status = ?, is_won = ?, won_amount = ?, won_date = ?,
            is_lost = ?, is_ignored = ?, lost_reason = ?, lost_memo = ?
        WHERE quote_no = ?
        """, (
            raw_status, is_won, won_amount, won_date,
            is_lost, is_ignored, lost_reason, lost_memo, quote_no
        ))
        conn.commit()
        return True, f"報價單【{quote_no}】狀態已更新為「{raw_status}」！"
    finally:
        conn.close()


def get_quotation_dashboard_stats(
    sales_name: Optional[str] = None,
    latest_only: bool = True
) -> Dict[str, Any]:
    """
    報價管理系統【大數據分析】統計引擎 (對標 _QuotationApp gui_dashboard.py)
    計算：
    1. 有效報價總額 (未稅 subtotal)、已成交金額、追蹤中金額、已失注金額、成交率 (件數/金額)
    2. 客戶報價與成交貢獻排行榜 (Top 15)
    3. 專案屬性分佈 (一次性專案 / 年度合約 / 例行補貨 等)
    """
    conn = get_connection()
    try:
        sql = "SELECT * FROM quotation_header WHERE is_deleted = 0"
        params: List[Any] = []
        if sales_name:
            sql += " AND sales_name = ?"
            params.append(sales_name.strip())
        if latest_only:
            sql += " AND is_latest = 1"

        rows = conn.execute(sql, params).fetchall()

        total_count = 0
        ignored_count = 0
        won_count = 0
        lost_count = 0
        pending_count = 0

        total_quoted_amount = 0.0
        won_amount_sum = 0.0
        lost_amount_sum = 0.0
        pending_amount_sum = 0.0

        cust_stats: Dict[str, Dict[str, Any]] = {}
        proj_stats: Dict[str, Dict[str, Any]] = {}

        for r in rows:
            status_str = str(r["status"] or "追蹤中")
            is_ign = int(r["is_ignored"] or 0) == 1 or status_str in ("不跟進", "不計入")
            if is_ign:
                ignored_count += 1
                continue

            sub = float(r["subtotal"] or 0.0)
            w_amt = float(r["won_amount"] or 0.0)
            is_w = int(r["is_won"] or 0) == 1 or status_str == "已成交"
            is_l = int(r["is_lost"] or 0) == 1 or status_str in ("已失注", "未成交")

            total_count += 1
            total_quoted_amount += sub

            c_name = str(r["customer_name"] or "未命名客戶").strip()
            if c_name not in cust_stats:
                cust_stats[c_name] = {
                    "customer_name": c_name,
                    "quote_count": 0,
                    "won_count": 0,
                    "total_quoted": 0.0,
                    "won_amount": 0.0,
                    "pending_amount": 0.0,
                }
            cs = cust_stats[c_name]
            cs["quote_count"] += 1
            cs["total_quoted"] += sub

            p_type = str(r["project_type"] or "一次性專案").strip()
            if p_type not in proj_stats:
                proj_stats[p_type] = {
                    "project_type": p_type,
                    "quote_count": 0,
                    "total_quoted": 0.0,
                    "won_amount": 0.0,
                }
            ps = proj_stats[p_type]
            ps["quote_count"] += 1
            ps["total_quoted"] += sub

            if is_w:
                actual_won = w_amt if w_amt > 0 else sub
                won_count += 1
                won_amount_sum += actual_won
                cs["won_count"] += 1
                cs["won_amount"] += actual_won
                ps["won_amount"] += actual_won
            elif is_l:
                lost_count += 1
                lost_amount_sum += sub
            else:
                pending_count += 1
                pending_amount_sum += sub
                cs["pending_amount"] += sub

        win_rate_count = round((won_count / total_count * 100.0), 1) if total_count > 0 else 0.0
        win_rate_amount = round((won_amount_sum / total_quoted_amount * 100.0), 1) if total_quoted_amount > 0 else 0.0

        top_customers = sorted(
            cust_stats.values(),
            key=lambda x: (x["won_amount"], x["total_quoted"]),
            reverse=True
        )[:15]
        for tc in top_customers:
            tc["win_rate_pct"] = round((tc["won_count"] / tc["quote_count"] * 100.0), 1) if tc["quote_count"] > 0 else 0.0

        project_types = sorted(proj_stats.values(), key=lambda x: x["total_quoted"], reverse=True)

        return {
            "sales_name": sales_name or "全體",
            "total_count": total_count,
            "ignored_count": ignored_count,
            "won_count": won_count,
            "lost_count": lost_count,
            "pending_count": pending_count,
            "total_quoted_amount": round(total_quoted_amount, 0),
            "won_amount": round(won_amount_sum, 0),
            "lost_amount": round(lost_amount_sum, 0),
            "pending_amount": round(pending_amount_sum, 0),
            "win_rate_count_pct": win_rate_count,
            "win_rate_amount_pct": win_rate_amount,
            "top_customers": top_customers,
            "project_types": project_types,
        }
    finally:
        conn.close()


# ==============================================================================
# 手機報價草稿匣存取 (手機端送出直接存入資料庫，回到電腦桌直接載入)
# ==============================================================================

def save_quotation_draft(draft_data: Dict[str, Any]) -> int:
    """將手機端或暫存報價草稿直接存入資料庫 quotation_draft 表 (依 sales_name 隔離)"""
    conn = get_connection()
    try:
        cursor = conn.cursor()
        sales_name = str(draft_data.get("sales_name") or "曾維崧").strip()
        customer_name = str(draft_data.get("customer_name") or "未命名客戶").strip()
        items_list = draft_data.get("items", [])
        if isinstance(items_list, str):
            items_json = items_list
            try:
                parsed = json.loads(items_list)
                item_count = len(parsed) if isinstance(parsed, list) else 0
            except Exception:
                item_count = 0
        else:
            items_json = json.dumps(items_list, ensure_ascii=False)
            item_count = len(items_list)

        crm_links = draft_data.get("crm_links", [])
        crm_links_json = crm_links if isinstance(crm_links, str) else json.dumps(crm_links, ensure_ascii=False)

        cursor.execute("""
        INSERT INTO quotation_draft (
            sales_name, customer_id, customer_name, tax_id, contact_name,
            phone, fax, delivery_address, payment_terms, project_name,
            project_type, deal_id, crm_links_json, items_json, subtotal, item_count, status
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending');
        """, (
            sales_name,
            draft_data.get("customer_id"),
            customer_name,
            str(draft_data.get("tax_id") or ""),
            str(draft_data.get("contact_name") or ""),
            str(draft_data.get("phone") or ""),
            str(draft_data.get("fax") or ""),
            str(draft_data.get("delivery_address") or ""),
            str(draft_data.get("payment_terms") or "月結 30 天電匯"),
            str(draft_data.get("project_name") or ""),
            str(draft_data.get("project_type") or "一次性專案"),
            draft_data.get("deal_id"),
            crm_links_json,
            items_json,
            float(draft_data.get("subtotal") or 0.0),
            item_count,
        ))
        conn.commit()
        return int(cursor.lastrowid or 0)
    finally:
        conn.close()


def get_quotation_drafts(sales_name: Optional[str] = None) -> List[Dict[str, Any]]:
    """讀取該業務員的手機報價草稿匣清單"""
    conn = get_connection()
    try:
        sql = "SELECT * FROM quotation_draft WHERE status = 'pending'"
        params: List[Any] = []
        if sales_name:
            sql += " AND sales_name = ?"
            params.append(sales_name.strip())
        sql += " ORDER BY id DESC"
        rows = conn.execute(sql, params).fetchall()
        result = []
        for r in rows:
            d = dict(r)
            try:
                d["items"] = json.loads(d.get("items_json") or "[]")
            except Exception:
                d["items"] = []
            try:
                d["crm_links"] = json.loads(d.get("crm_links_json") or "[]")
            except Exception:
                d["crm_links"] = []
            result.append(d)
        return result
    finally:
        conn.close()


def delete_quotation_draft(draft_id: int, sales_name: Optional[str] = None) -> bool:
    """刪除單筆手機報價草稿"""
    conn = get_connection()
    try:
        if sales_name:
            res = conn.execute("DELETE FROM quotation_draft WHERE id = ? AND sales_name = ?", (draft_id, sales_name.strip()))
        else:
            res = conn.execute("DELETE FROM quotation_draft WHERE id = ?", (draft_id,))
        conn.commit()
        return res.rowcount > 0
    finally:
        conn.close()


def clear_quotation_drafts(sales_name: str) -> int:
    """清空特定業務員的所有手機報價草稿"""
    conn = get_connection()
    try:
        res = conn.execute("DELETE FROM quotation_draft WHERE sales_name = ?", (sales_name.strip(),))
        conn.commit()
        return res.rowcount
    finally:
        conn.close()


# ==============================================================================
# 舊版 _QuotationApp 真實資料無痛遷移整合引擎
# ==============================================================================

def migrate_from_legacy_quotation_app(
    db_path: Optional[Path] = None,
    legacy_dir: Optional[Path] = None,
    default_owner: str = "曾維崧"
) -> Dict[str, Any]:
    """
    將 `之前做的應用程式跟網頁/_QuotationApp` 內的真實資料安全合併至本系統資料庫：
    1. 53 筆客戶與 53 筆聯絡人 -> 歸屬 default_owner ('曾維崧')
    2. 9,975 筆產品 + L 廠庫存快取 (stock_cache_fg_*.json) -> 寫入共通標準牌價表 product_master
    3. 742 筆歷史報價單與 4,623 筆明細 -> 歸屬 default_owner ('曾維崧')
    4. 系統設定 (百位數 / 無條件捨去 / 庫存更新時間) -> 寫入 system_settings
    5. 100% 保留現有的日報、商機、案件與領先指標資料
    """
    init_database(db_path)
    src_dir = legacy_dir or LEGACY_APP_DIR
    old_db_path = src_dir / "quotation_system.db"
    if not old_db_path.exists():
        return {"status": "skipped", "reason": f"找不到舊資料庫: {old_db_path}"}

    # 1. 讀取 L 廠最新庫存快取與更新時間
    stock_map: Dict[str, Tuple[int, str]] = {}
    stock_updated_label = "10/15 10:12"
    backups_dir = src_dir / "Backups"
    if backups_dir.exists():
        meta_file = backups_dir / "stock_meta.json"
        if meta_file.exists():
            try:
                meta_obj = json.loads(meta_file.read_text(encoding="utf-8"))
                raw_date = str(meta_obj.get("sheet_mod_date") or "")
                # 將 "2026/10/15 AM 10 : 12" 簡化為清爽格式或保留
                m = re.search(r'\d{4}/(\d{1,2}/\d{1,2})\s+(?:AM|PM)?\s*(\d{1,2})\s*:\s*(\d{2})', raw_date)
                if m:
                    stock_updated_label = f"{m.group(1)} {int(m.group(2)):02d}:{m.group(3)}"
                elif raw_date:
                    stock_updated_label = raw_date
            except Exception:
                pass

        cache_files = sorted(backups_dir.glob("stock_cache_fg_*.json"), reverse=True)
        if cache_files:
            try:
                stock_list = json.loads(cache_files[0].read_text(encoding="utf-8"))
                for item in stock_list:
                    spec_str = str(item.get("spec") or "")
                    sku_str = str(item.get("sku") or "")
                    qty_val = int(item.get("avail_qty") or 0)
                    n_key = normalize_model_key(spec_str)
                    if n_key:
                        prev_qty, prev_sku = stock_map.get(n_key, (0, ""))
                        stock_map[n_key] = (prev_qty + qty_val, sku_str or prev_sku)
            except Exception:
                pass

    # 2. 讀取報價單條款 terms.txt
    quote_terms_text = ""
    terms_file = src_dir / "terms.txt"
    if terms_file.exists():
        try:
            quote_terms_text = terms_file.read_text(encoding="utf-8").strip()
        except Exception:
            pass

    conn = get_connection(db_path)
    old_conn = sqlite3.connect(str(old_db_path))
    old_conn.row_factory = sqlite3.Row

    try:
        cursor = conn.cursor()
        old_cur = old_conn.cursor()

        # 更新系統設定
        cursor.execute("INSERT OR REPLACE INTO system_settings (setting_key, setting_val) VALUES ('round_digits', '2');")
        cursor.execute("INSERT OR REPLACE INTO system_settings (setting_key, setting_val) VALUES ('round_mode', '無條件捨去');")
        cursor.execute("INSERT OR REPLACE INTO system_settings (setting_key, setting_val) VALUES ('tax_rate', '5.0');")
        cursor.execute("INSERT OR REPLACE INTO system_settings (setting_key, setting_val) VALUES ('stock_updated_at', ?);", (stock_updated_label,))
        if quote_terms_text:
            cursor.execute("INSERT OR REPLACE INTO system_settings (setting_key, setting_val) VALUES ('quote_terms', ?);", (quote_terms_text,))

        # 3. 匯入客戶與聯絡人 (合併 customer_master、contact_master 與歷史報價單快照中的客戶與窗口)
        old_contacts = old_cur.execute("SELECT * FROM contact_master").fetchall()
        contacts_by_old_cid: Dict[int, List[Dict[str, Any]]] = {}
        for oc in old_contacts:
            contacts_by_old_cid.setdefault(oc["customer_id"], []).append(dict(oc))

        old_customers = old_cur.execute("SELECT * FROM customer_master").fetchall()
        # 依公司名稱歸戶，避免舊庫同公司多筆紀錄互相覆蓋聯絡人
        grouped_customers: Dict[str, Dict[str, Any]] = {}
        for c in old_customers:
            c_name = str(c["name"] or "").strip()
            if not c_name:
                continue
            if c_name not in grouped_customers:
                grouped_customers[c_name] = {
                    "name": c_name,
                    "tax_id": c["tax_id"] or "",
                    "phone": c["phone"] or "",
                    "fax": c["fax"] or "",
                    "address": c["address"] or "",
                    "payment_terms": c["payment_terms"] or "月結 30 天電匯",
                    "status": c["status"] or "active",
                    "default_discount": float(c["default_discount"] if c["default_discount"] is not None else 1.0),
                    "is_favorite": int(c["is_favorite"] or 0),
                    "contacts": [],
                }
            else:
                g = grouped_customers[c_name]
                if not g["tax_id"] and c["tax_id"]:
                    g["tax_id"] = c["tax_id"]
                if not g["phone"] and c["phone"]:
                    g["phone"] = c["phone"]
                if not g["fax"] and c["fax"]:
                    g["fax"] = c["fax"]
                if not g["address"] and c["address"]:
                    g["address"] = c["address"]
                if c["is_favorite"]:
                    g["is_favorite"] = 1

            c_contacts = contacts_by_old_cid.get(c["id"], [])
            if c["contact_name"]:
                c_contacts = [{"name": c["contact_name"], "email": c["contact_email"] or "", "mobile": c["contact_mobile"] or ""}] + c_contacts
            for ct in c_contacts:
                ct_name = str(ct.get("name") or "").strip()
                if ct_name and ct_name.lower() != "nan":
                    existing_names = {x["name"] for x in grouped_customers[c_name]["contacts"]}
                    if ct_name not in existing_names:
                        grouped_customers[c_name]["contacts"].append({
                            "name": ct_name,
                            "email": str(ct.get("email") or "").replace("nan", "").strip(),
                            "mobile": str(ct.get("mobile") or "").replace("nan", "").strip(),
                        })

        # 同時從歷史報價單快照補齊曾報價過之客戶與聯絡窗口
        qh_snapshots = old_cur.execute("""
        SELECT customer_name_snapshot, customer_tax_id_snapshot, contact_name_snapshot,
               customer_phone_snapshot, customer_fax_snapshot, customer_address_snapshot,
               payment_terms_snapshot
        FROM quotation_header
        WHERE customer_name_snapshot IS NOT NULL AND TRIM(customer_name_snapshot) != ''
        ORDER BY id DESC
        """).fetchall()
        for snap in qh_snapshots:
            c_name = str(snap["customer_name_snapshot"] or "").strip()
            if not c_name:
                continue
            if c_name not in grouped_customers:
                grouped_customers[c_name] = {
                    "name": c_name,
                    "tax_id": str(snap["customer_tax_id_snapshot"] or "").strip(),
                    "phone": str(snap["customer_phone_snapshot"] or "").strip(),
                    "fax": str(snap["customer_fax_snapshot"] or "").strip(),
                    "address": str(snap["customer_address_snapshot"] or "").strip(),
                    "payment_terms": str(snap["payment_terms_snapshot"] or "月結 30 天電匯").strip(),
                    "status": "active",
                    "default_discount": 1.0,
                    "is_favorite": 0,
                    "contacts": [],
                }
            else:
                g = grouped_customers[c_name]
                if not g["tax_id"] and snap["customer_tax_id_snapshot"]:
                    g["tax_id"] = str(snap["customer_tax_id_snapshot"]).strip()
                if not g["phone"] and snap["customer_phone_snapshot"]:
                    g["phone"] = str(snap["customer_phone_snapshot"]).strip()
                if not g["fax"] and snap["customer_fax_snapshot"]:
                    g["fax"] = str(snap["customer_fax_snapshot"]).strip()
                if not g["address"] and snap["customer_address_snapshot"]:
                    g["address"] = str(snap["customer_address_snapshot"]).strip()

            snap_contact = str(snap["contact_name_snapshot"] or "").strip()
            if snap_contact and snap_contact.lower() != "nan":
                existing_names = {x["name"] for x in grouped_customers[c_name]["contacts"]}
                if snap_contact not in existing_names:
                    grouped_customers[c_name]["contacts"].append({
                        "name": snap_contact,
                        "email": "",
                        "mobile": "",
                    })

        imported_customers = 0
        imported_contacts = 0

        for c_name, g in grouped_customers.items():
            first_contact = g["contacts"][0]["name"] if g["contacts"] else ""
            cursor.execute("""
            INSERT INTO customer_master (
                name, owner_sales, tax_id, default_contact, phone, fax,
                address, payment_terms, status, default_discount, is_favorite
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(owner_sales, name) DO UPDATE SET
                tax_id = CASE WHEN excluded.tax_id != '' THEN excluded.tax_id ELSE customer_master.tax_id END,
                default_contact = CASE WHEN excluded.default_contact != '' THEN excluded.default_contact ELSE customer_master.default_contact END,
                phone = CASE WHEN excluded.phone != '' THEN excluded.phone ELSE customer_master.phone END,
                fax = CASE WHEN excluded.fax != '' THEN excluded.fax ELSE customer_master.fax END,
                address = CASE WHEN excluded.address != '' THEN excluded.address ELSE customer_master.address END,
                payment_terms = CASE WHEN excluded.payment_terms != '' THEN excluded.payment_terms ELSE customer_master.payment_terms END,
                status = COALESCE(excluded.status, 'active'),
                default_discount = COALESCE(excluded.default_discount, 1.0),
                is_favorite = CASE WHEN excluded.is_favorite > customer_master.is_favorite THEN excluded.is_favorite ELSE customer_master.is_favorite END
            """, (
                c_name,
                default_owner,
                g["tax_id"],
                first_contact,
                g["phone"],
                g["fax"],
                g["address"],
                g["payment_terms"],
                g["status"],
                g["default_discount"],
                g["is_favorite"],
            ))
            imported_customers += 1

            new_c_row = cursor.execute(
                "SELECT id FROM customer_master WHERE owner_sales = ? AND name = ?",
                (default_owner, c_name)
            ).fetchone()
            if new_c_row and g["contacts"]:
                new_cid = new_c_row["id"]
                cursor.execute("DELETE FROM contact_master WHERE customer_id = ?", (new_cid,))
                for ct in g["contacts"]:
                    cursor.execute("""
                    INSERT INTO contact_master (customer_id, owner_sales, name, email, mobile)
                    VALUES (?, ?, ?, ?, ?)
                    """, (new_cid, default_owner, ct["name"], ct["email"], ct["mobile"]))
                    imported_contacts += 1

        # 4. 匯入共通標準牌價表 (9,975 筆產品 + 庫存數量與 SKU)
        old_products = old_cur.execute("SELECT * FROM product_master").fetchall()
        imported_products = 0
        for p in old_products:
            m_no = str(p["model_no"]).strip()
            n_key = normalize_model_key(m_no)
            stk_qty, sku_code = stock_map.get(n_key, (int(p["stock_snapshot"] or 0), ""))
            cursor.execute("""
            INSERT INTO product_master (
                model_no, spec, list_price, dealer_price, stock_qty,
                sku, category, is_order_item, stock_status
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(model_no) DO UPDATE SET
                spec = excluded.spec,
                list_price = excluded.list_price,
                dealer_price = excluded.dealer_price,
                stock_qty = excluded.stock_qty,
                sku = CASE WHEN excluded.sku != '' THEN excluded.sku ELSE product_master.sku END,
                category = COALESCE(excluded.category, product_master.category),
                is_order_item = excluded.is_order_item,
                stock_status = excluded.stock_status
            """, (
                m_no,
                p["spec"] or m_no,
                float(p["list_price"] or 0.0),
                float(p["dealer_price"] or 0.0),
                stk_qty,
                sku_code,
                p["category"] or "",
                int(p["is_order_item"] or 0),
                p["stock_status"] or "IN_STOCK",
            ))
            imported_products += 1

        # 5. 匯入 742 筆歷史報價單與 4,623 筆明細 (歸屬 default_owner)
        old_headers = old_cur.execute("SELECT * FROM quotation_header ORDER BY id ASC").fetchall()
        old_items = old_cur.execute("SELECT * FROM quotation_item ORDER BY header_id ASC, row_index ASC, id ASC").fetchall()
        items_by_old_hid: Dict[int, List[Dict[str, Any]]] = {}
        for it in old_items:
            items_by_old_hid.setdefault(it["header_id"], []).append(dict(it))

        imported_quotes = 0
        imported_items = 0

        for h in old_headers:
            q_no = str(h["full_quotation_id"]).strip()
            existing_q = cursor.execute("SELECT id FROM quotation_header WHERE quote_no = ?", (q_no,)).fetchone()
            if existing_q:
                continue

            prefix_str = str(h["prefix"] or q_no).strip()
            try:
                seq_int = int(str(h["seq_no"] or "1").strip())
            except Exception:
                seq_int = 1
            try:
                rev_int = int(str(h["revision"] or "0").strip())
            except Exception:
                rev_int = 0

            q_date = str(h["quotation_date"] or "")[:10] or str(date.today())
            v_date = str(h["valid_until"] or "")[:10] or q_date

            if h["is_won"]:
                status_str = "已成交"
            elif h["is_lost"]:
                status_str = "已失注"
            elif h["is_ignored"]:
                status_str = "不跟進"
            else:
                status_str = "追蹤中"

            cursor.execute("""
            INSERT INTO quotation_header (
                quote_no, prefix, sequence, revision, sales_name, deal_id,
                quote_date, valid_date, customer_name, tax_id, contact_name,
                phone, fax, delivery_address, payment_terms, project_name,
                project_type, subtotal, tax_rate, tax_amount, grand_total,
                status, is_latest, is_won, won_amount, won_date,
                is_lost, is_ignored, lost_reason, lost_memo, source_type,
                is_deleted, deleted_at, created_at
            ) VALUES (?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 5.0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?);
            """, (
                q_no,
                prefix_str,
                seq_int,
                rev_int,
                default_owner,
                q_date,
                v_date,
                str(h["customer_name_snapshot"] or "未命名客戶"),
                str(h["customer_tax_id_snapshot"] or ""),
                str(h["contact_name_snapshot"] or ""),
                str(h["customer_phone_snapshot"] or ""),
                str(h["customer_fax_snapshot"] or ""),
                str(h["customer_address_snapshot"] or ""),
                str(h["payment_terms_snapshot"] or ""),
                str(h["project_name"] or ""),
                str(h["project_type"] or "一次性專案"),
                float(h["subtotal_amount"] or 0.0),
                float(h["tax_amount"] or 0.0),
                float(h["total_amount"] or 0.0),
                status_str,
                int(h["is_latest"] if h["is_latest"] is not None else 1),
                int(h["is_won"] or 0),
                float(h["won_amount"] or 0.0),
                str(h["won_date"] or "") if h["won_date"] else None,
                int(h["is_lost"] or 0),
                int(h["is_ignored"] or 0),
                h["lost_reason"],
                h["lost_memo"],
                str(h["source_type"] or "PC_DIRECT"),
                int(h["is_deleted"] or 0),
                str(h["deleted_at"] or "") if h["deleted_at"] else None,
                str(h["created_at"] or datetime.now().strftime("%Y-%m-%d %H:%M:%S")),
            ))
            new_hid = cursor.lastrowid
            imported_quotes += 1

            h_items = items_by_old_hid.get(h["id"], [])
            for idx, itm in enumerate(h_items, start=1):
                cursor.execute("""
                INSERT INTO quotation_item (
                    header_id, quote_no, item_index, model_no, spec,
                    dealer_price, discount_pct, expected_price, final_unit_price,
                    quantity, row_subtotal, note_lead_time, is_won, is_lost,
                    item_status, lost_reason
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?);
                """, (
                    new_hid,
                    q_no,
                    int(itm["row_index"]) + 1 if itm.get("row_index") is not None else idx,
                    str(itm["product_model_snapshot"] or ""),
                    str(itm["product_spec_snapshot"] or ""),
                    float(itm["dealer_price"] or 0.0),
                    float(itm["discount_rate"]) if itm.get("discount_rate") is not None else None,
                    float(itm["target_amount"]) if itm.get("target_amount") is not None else None,
                    float(itm["final_unit_price"] or 0.0),
                    float(itm["quantity"] if itm.get("quantity") is not None else 1.0),
                    float(itm["subtotal"] or 0.0),
                    str(itm["remark"] or ""),
                    int(itm.get("is_won") or 0),
                    int(itm.get("is_lost") or 0),
                    str(itm.get("item_status") or "pending"),
                    itm.get("lost_reason"),
                ))
                imported_items += 1

        # 同步執行方案 A 檢查
        sync_special_to_standard_archive(conn)
        conn.commit()

        return {
            "status": "success",
            "imported_customers": imported_customers,
            "imported_contacts": imported_contacts,
            "imported_products": imported_products,
            "imported_quotes": imported_quotes,
            "imported_items": imported_items,
            "stock_updated_at": stock_updated_label,
        }
    finally:
        old_conn.close()
        conn.close()


# ==============================================================================
# 專案售價申請單 (連鎖帶出情資與經銷底價)
# ==============================================================================

def save_special_price_application(app_data: Dict[str, Any]) -> int:
    """儲存一筆專案售價申請單"""
    conn = get_connection()
    try:
        cursor = conn.cursor()
        cursor.execute("""
        INSERT INTO special_price_application (
            deal_id, quotation_id, quote_no, applicant_sales, apply_date,
            apply_reason, comp_price_info, target_subtotal, est_margin_pct,
            review_status
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?);
        """, (
            app_data.get("deal_id"),
            app_data.get("quotation_id"),
            app_data["quote_no"],
            app_data["applicant_sales"],
            app_data.get("apply_date", str(date.today())),
            app_data["apply_reason"],
            app_data.get("comp_price_info", ""),
            float(app_data.get("target_subtotal", 0.0)),
            float(app_data.get("est_margin_pct", 0.0)),
            app_data.get("review_status", "待主管審核")
        ))
        conn.commit()
        return int(cursor.lastrowid or 0)
    finally:
        conn.close()


# ==============================================================================
# 產品線領先指標 (驅動目標) 與變更審核管理存取
# ==============================================================================

def get_active_drivers(sales_name: str) -> List[Dict[str, Any]]:
    """
    取得該業務員三大產品線當前生效中的領先指標 (驅動目標)
    計算達成率、對標紅黃綠燈（>=90% 綠燈、75%~89.9% 黃燈、<75% 紅燈）
    與執行天數 (檢驗是否滿 28 天 / 4 週)
    """
    conn = get_connection()
    try:
        rows = conn.execute("""
        SELECT * FROM lead_driver_metric
        WHERE sales_name = ? AND status = 'active'
        ORDER BY CASE product_line
            WHEN '士林伺服' THEN 1
            WHEN '士林變頻器' THEN 2
            WHEN '士林PLC' THEN 3
            ELSE 4 END ASC
        """, (sales_name,)).fetchall()

        if not rows:
            default_templates = [
                ("士林伺服", "伺服客群實地拜訪與技術交流", 4.0, 3.0, "場", "週"),
                ("士林變頻器", "變頻器節能案場勘查與推廣", 6.0, 5.0, "次", "週"),
                ("士林PLC", "PLC 與自動化連線架構制定", 3.0, 2.0, "案", "週"),
            ]
            init_date = (date.today() - timedelta(days=30)).strftime("%Y-%m-%d")
            for p_line, d_name, t_val, a_val, unt, p_type in default_templates:
                conn.execute("""
                INSERT INTO lead_driver_metric (
                    sales_name, product_line, driver_name, target_val, actual_val,
                    unit, period_type, start_date, status
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active');
                """, (sales_name, p_line, d_name, t_val, a_val, unt, p_type, init_date))
            conn.commit()
            rows = conn.execute("""
            SELECT * FROM lead_driver_metric
            WHERE sales_name = ? AND status = 'active'
            ORDER BY CASE product_line
                WHEN '士林伺服' THEN 1
                WHEN '士林變頻器' THEN 2
                WHEN '士林PLC' THEN 3
                ELSE 4 END ASC
            """, (sales_name,)).fetchall()

        result = []
        today_dt = date.today()
        for r in rows:
            d = dict(r)
            t_val = float(d.get("target_val", 0.0))
            a_val = float(d.get("actual_val", 0.0))
            rate = round((a_val / t_val * 100.0), 1) if t_val > 0 else 0.0
            d["rate_pct"] = rate

            if rate >= 90.0:
                d["traffic_light"] = "green"
                d["light_text"] = "達標"
                d["bar_class"] = "bar-success"
            elif rate >= 75.0:
                d["traffic_light"] = "yellow"
                d["light_text"] = "預警"
                d["bar_class"] = "bar-warning"
            elif rate >= 50.0:
                d["traffic_light"] = "red"
                d["light_text"] = "低標"
                d["bar_class"] = "bar-alert"
            else:
                d["traffic_light"] = "red"
                d["light_text"] = "嚴重落後"
                d["bar_class"] = "bar-danger"

            try:
                start_dt = datetime.strptime(d["start_date"], "%Y-%m-%d").date()
                days_active = max(0, (today_dt - start_dt).days)
            except Exception:
                days_active = 0

            d["days_active"] = days_active
            d["weeks_active"] = round(days_active / 7.0, 1)
            d["can_change"] = (days_active >= 28)
            d["days_remaining"] = max(0, 28 - days_active)
            result.append(d)

        return result
    finally:
        conn.close()


def apply_driver_change(data: Dict[str, Any]) -> Tuple[bool, str, Optional[int]]:
    """
    業務發起更換驅動指標申請
    強制防呆：當前指標自 start_date 起執行未滿 28 天 (4 週) 則阻擋申請並回傳提示
    """
    conn = get_connection()
    try:
        driver_id = data.get("driver_id")
        if not driver_id:
            return False, "缺少欲變更之指標識別碼 (driver_id)", None

        row = conn.execute("SELECT * FROM lead_driver_metric WHERE id = ? AND status = 'active'", (driver_id,)).fetchone()
        if not row:
            return False, "找不到該筆生效中指標紀錄", None

        driver = dict(row)
        today_dt = date.today()
        try:
            start_dt = datetime.strptime(driver["start_date"], "%Y-%m-%d").date()
            days_active = max(0, (today_dt - start_dt).days)
        except Exception:
            days_active = 0

        if days_active < 28:
            rem = 28 - days_active
            return False, f"該指標自 {driver['start_date']} 起僅執行 {days_active} 天，未滿 4 週（28 天）。為避免指標頻繁變更導致行動失焦，尚無法提出更換申請（尚需執行 {rem} 天）。", None

        pending = conn.execute("""
        SELECT id FROM driver_change_request
        WHERE driver_id = ? AND review_status = '待審核'
        """, (driver_id,)).fetchone()
        if pending:
            return False, "該指標已有一筆變更申請正在審核中，請勿重複提出申請！", pending["id"]

        cursor = conn.cursor()
        cursor.execute("""
        INSERT INTO driver_change_request (
            driver_id, sales_name, product_line, old_driver_name,
            new_driver_name, new_target_val, new_unit, change_reason,
            apply_date, review_status
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, '待審核');
        """, (
            driver_id,
            driver["sales_name"],
            driver["product_line"],
            driver["driver_name"],
            data["new_driver_name"].strip(),
            float(data.get("new_target_val", 0.0)),
            data.get("new_unit", "次").strip(),
            data.get("change_reason", "").strip(),
            str(today_dt)
        ))
        conn.commit()
        req_id = int(cursor.lastrowid or 0)
        return True, "驅動目標變更申請已成功送出，請靜候主管審核！", req_id
    finally:
        conn.close()


def review_driver_change(request_id: int, action: str, reviewer_name: str = "", comment: str = "") -> Tuple[bool, str]:
    """
    主管審核驅動目標變更申請
    action: 'approve' (核准) 或 'reject' (駁回)
    """
    conn = get_connection()
    try:
        row = conn.execute("SELECT * FROM driver_change_request WHERE id = ?", (request_id,)).fetchone()
        if not row:
            return False, "找不到該筆申請紀錄"

        req = dict(row)
        if req["review_status"] != "待審核":
            return False, f"該申請單已處理完成（目前狀態：{req['review_status']}），無法重複審核"

        now_str = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
        today_str = str(date.today())
        comment_clean = comment.strip()
        if reviewer_name:
            comment_with_reviewer = f"[{reviewer_name}] {comment_clean}" if comment_clean else f"[{reviewer_name}] 審核完成"
        else:
            comment_with_reviewer = comment_clean

        if action == "approve":
            conn.execute("""
            UPDATE lead_driver_metric
            SET status = 'archived', end_date = ?
            WHERE id = ?;
            """, (today_str, req["driver_id"]))

            conn.execute("""
            INSERT INTO lead_driver_metric (
                sales_name, product_line, driver_name, target_val,
                actual_val, unit, period_type, start_date, status
            ) VALUES (?, ?, ?, ?, 0.0, ?, '週', ?, 'active');
            """, (
                req["sales_name"],
                req["product_line"],
                req["new_driver_name"],
                float(req["new_target_val"]),
                req["new_unit"],
                today_str
            ))

            conn.execute("""
            UPDATE driver_change_request
            SET review_status = '已核准', reviewer_comment = ?, reviewed_at = ?
            WHERE id = ?;
            """, (comment_with_reviewer, now_str, request_id))

            conn.commit()
            return True, f"申請單已核准！舊指標已封存，新指標「{req['new_driver_name']}」已正式生效。"

        elif action == "reject":
            conn.execute("""
            UPDATE driver_change_request
            SET review_status = '已駁回', reviewer_comment = ?, reviewed_at = ?
            WHERE id = ?;
            """, (comment_with_reviewer, now_str, request_id))
            conn.commit()
            return True, "已駁回該變更申請，原領先指標繼續維持生效。"
        else:
            return False, f"不支援的審核動作：{action}"
    finally:
        conn.close()


def get_driver_change_requests(sales_name: Optional[str] = None, status: Optional[str] = None) -> List[Dict[str, Any]]:
    """查詢驅動目標變更申請單清單"""
    conn = get_connection()
    try:
        sql = "SELECT * FROM driver_change_request WHERE 1=1"
        params: List[Any] = []
        if sales_name:
            sql += " AND sales_name = ?"
            params.append(sales_name)
        if status and status != "ALL":
            sql += " AND review_status = ?"
            params.append(status)
        sql += " ORDER BY id DESC"
        rows = conn.execute(sql, params).fetchall()
        return [dict(r) for r in rows]
    finally:
        conn.close()


def record_driver_actual(driver_id: int, actual_val: float) -> Tuple[bool, str]:
    """登記前線最新實績數值 (actual_val)"""
    if actual_val < 0:
        return False, "實績數值不得為負數"

    conn = get_connection()
    try:
        row = conn.execute("SELECT id, driver_name, target_val, unit FROM lead_driver_metric WHERE id = ? AND status = 'active'", (driver_id,)).fetchone()
        if not row:
            return False, "找不到該筆生效中之領先指標紀錄"

        conn.execute("""
        UPDATE lead_driver_metric
        SET actual_val = ?
        WHERE id = ?;
        """, (float(actual_val), driver_id))
        conn.commit()
        return True, f"實績已成功登記為 {actual_val} {row['unit']}！"
    finally:
        conn.close()


def update_driver_settings(driver_id: int, driver_name: str, target_val: float, unit: str, period_type: str = "週") -> Tuple[bool, str]:
    """直接設定或編輯領先指標內容 (包含行動名稱、目標數值、單位與週期)"""
    d_name_clean = driver_name.strip()
    if not d_name_clean:
        return False, "指標行動名稱不得為空"
    if target_val <= 0:
        return False, "目標數值必須大於 0"

    unit_clean = unit.strip() or "次"
    p_type_clean = period_type.strip() or "週"

    conn = get_connection()
    try:
        row = conn.execute("SELECT id, product_line FROM lead_driver_metric WHERE id = ? AND status = 'active'", (driver_id,)).fetchone()
        if not row:
            return False, "找不到該筆生效中之領先指標紀錄"

        conn.execute("""
        UPDATE lead_driver_metric
        SET driver_name = ?, target_val = ?, unit = ?, period_type = ?
        WHERE id = ?;
        """, (d_name_clean, float(target_val), unit_clean, p_type_clean, driver_id))
        conn.commit()
        return True, f"「{row['product_line']}」領先指標設定已成功更新！"
    finally:
        conn.close()


def _collect_centralized_snapshot(db_path: Optional[Path] = None) -> Dict[str, Any]:
    """從 SQLite 收集標準化且依業務分流之全系統資料快照"""
    conn = get_connection(db_path)
    try:
        # 1. 全體共用區：標準產品與系統設定
        prod_rows = conn.execute(
            "SELECT model_no, spec, list_price, dealer_price, stock_qty, sku, category, is_order_item, stock_status "
            "FROM product_master ORDER BY model_no ASC"
        ).fetchall()
        products = [dict(r) for r in prod_rows]

        setting_rows = conn.execute("SELECT setting_key, setting_val FROM system_settings").fetchall()
        settings = {str(r["setting_key"]): str(r["setting_val"]) for r in setting_rows}

        # 2. 彙整所有業務姓名名單 (標準 11 人 + 資料庫出現過的人員)
        sales_set = set(DEFAULT_SALESPERSON_NAMES)
        for sql in [
            "SELECT DISTINCT owner_sales FROM customer_master WHERE owner_sales IS NOT NULL AND TRIM(owner_sales) != ''",
            "SELECT DISTINCT sales_name FROM quotation_header WHERE sales_name IS NOT NULL AND TRIM(sales_name) != ''",
            "SELECT DISTINCT sales_name FROM quotation_draft WHERE sales_name IS NOT NULL AND TRIM(sales_name) != ''",
            "SELECT DISTINCT owner_sales FROM personal_special_product WHERE owner_sales IS NOT NULL AND TRIM(owner_sales) != ''",
        ]:
            for r in conn.execute(sql).fetchall():
                sales_set.add(str(r[0]).strip())

        ordered_sales = [s for s in DEFAULT_SALESPERSON_NAMES if s in sales_set]
        for s in sorted(sales_set):
            if s not in ordered_sales:
                ordered_sales.append(s)

        # 3. 依業務員分別整理客戶、報價單(含明細)、草稿、個人特規品
        contact_rows = conn.execute(
            "SELECT id, customer_id, owner_sales, name, email, mobile FROM contact_master ORDER BY id ASC"
        ).fetchall()
        contacts_by_cid: Dict[int, List[Dict[str, Any]]] = {}
        for ct in contact_rows:
            cid = int(ct["customer_id"])
            contacts_by_cid.setdefault(cid, []).append({
                "name": ct["name"] or "",
                "email": ct["email"] or "",
                "mobile": ct["mobile"] or "",
            })

        item_rows = conn.execute(
            "SELECT quote_no, item_index, model_no, spec, dealer_price, discount_pct, "
            "expected_price, final_unit_price, quantity, row_subtotal, note_lead_time, "
            "is_won, is_lost, item_status, lost_reason "
            "FROM quotation_item ORDER BY id ASC"
        ).fetchall()
        items_by_qno: Dict[str, List[Dict[str, Any]]] = {}
        for itm in item_rows:
            qno = str(itm["quote_no"])
            items_by_qno.setdefault(qno, []).append(dict(itm))

        customers_by_sales: Dict[str, List[Dict[str, Any]]] = {}
        quotations_by_sales: Dict[str, List[Dict[str, Any]]] = {}
        drafts_by_sales: Dict[str, List[Dict[str, Any]]] = {}
        specials_by_sales: Dict[str, List[Dict[str, Any]]] = {}

        for s_name in ordered_sales:
            c_rows = conn.execute(
                "SELECT id, name, owner_sales, tax_id, default_contact, phone, fax, "
                "address, payment_terms, status, default_discount, is_favorite, custom_quote_prefix "
                "FROM customer_master WHERE owner_sales = ? ORDER BY is_favorite DESC, name ASC",
                (s_name,)
            ).fetchall()
            c_list = []
            for c in c_rows:
                c_dict = dict(c)
                c_dict["contacts"] = contacts_by_cid.get(int(c["id"]), [])
                c_list.append(c_dict)
            customers_by_sales[s_name] = c_list

            q_rows = conn.execute(
                "SELECT id, quote_no, prefix, sequence, revision, deal_id, sales_name, quote_date, valid_date, "
                "customer_name, tax_id, contact_name, phone, fax, delivery_address, payment_terms, project_name, project_type, "
                "subtotal, tax_rate, tax_amount, grand_total, status, is_latest, is_won, won_amount, "
                "won_date, is_lost, is_ignored, lost_reason, lost_memo, source_type, is_deleted, deleted_at, "
                "created_at, updated_at "
                "FROM quotation_header WHERE sales_name = ? ORDER BY id DESC",
                (s_name,)
            ).fetchall()
            q_list = []
            for q in q_rows:
                q_dict = dict(q)
                q_dict["items"] = items_by_qno.get(str(q["quote_no"]), [])
                q_list.append(q_dict)
            quotations_by_sales[s_name] = q_list

            d_rows = conn.execute(
                "SELECT id, sales_name, customer_id, customer_name, tax_id, contact_name, phone, fax, "
                "delivery_address, payment_terms, project_name, project_type, deal_id, subtotal, item_count, "
                "items_json, status, created_at, updated_at "
                "FROM quotation_draft WHERE sales_name = ? ORDER BY id DESC",
                (s_name,)
            ).fetchall()
            d_list = []
            for d in d_rows:
                d_dict = dict(d)
                try:
                    d_dict["items"] = json.loads(d_dict.get("items_json") or "[]")
                except Exception:
                    d_dict["items"] = []
                d_list.append(d_dict)
            drafts_by_sales[s_name] = d_list

            sp_rows = conn.execute(
                "SELECT id, owner_sales, model_no, spec, list_price, dealer_price, stock_qty, note, "
                "is_archived, archived_standard_price, archived_note, archived_at, created_at "
                "FROM personal_special_product WHERE owner_sales = ? ORDER BY id DESC",
                (s_name,)
            ).fetchall()
            specials_by_sales[s_name] = [dict(sp) for sp in sp_rows]

        return {
            "generated_at": datetime.now().strftime("%Y-%m-%d %H:%M:%S"),
            "salespersons": ordered_sales,
            "products": products,
            "settings": settings,
            "customers_by_sales": customers_by_sales,
            "quotations_by_sales": quotations_by_sales,
            "drafts_by_sales": drafts_by_sales,
            "special_products_by_sales": specials_by_sales,
        }
    finally:
        conn.close()


def get_vault_password(custom_password: Optional[str] = None) -> str:
    """
    安全讀取資料保險箱主密碼（順序：指定參數 -> 環境變數 -> 本機 .env 檔案）。
    絕不在任何日誌、錯誤訊息或終端機輸出密碼內容。
    """
    if custom_password is not None and str(custom_password).strip() != "":
        return str(custom_password).strip()

    env_pw = os.environ.get("PWA_VAULT_PASSWORD", "").strip()
    if env_pw:
        return env_pw

    if VAULT_ENV_FILE.exists():
        for raw_line in VAULT_ENV_FILE.read_text(encoding="utf-8").splitlines():
            line = raw_line.strip()
            if not line or line.startswith("#") or "=" not in line:
                continue
            k, v = line.split("=", 1)
            if k.strip() == "PWA_VAULT_PASSWORD":
                val = v.strip().strip('"').strip("'")
                if val:
                    return val

    raise ValueError("尚未設定資料加密主密碼，請檢查本機 .env 設定或輸入密碼。")


def save_vault_password_to_env(new_password: str) -> None:
    """將新的資料加密主密碼安全寫入本機 .env 設定檔（UTF-8 編碼）"""
    clean_pw = str(new_password or "").strip()
    if len(clean_pw) < 4:
        raise ValueError("資料加密密碼長度至少需 4 個字元。")

    lines: List[str] = []
    found = False
    if VAULT_ENV_FILE.exists():
        for raw_line in VAULT_ENV_FILE.read_text(encoding="utf-8").splitlines():
            if raw_line.strip().startswith("PWA_VAULT_PASSWORD="):
                lines.append(f"PWA_VAULT_PASSWORD={clean_pw}")
                found = True
            else:
                lines.append(raw_line)
    if not found:
        if not lines:
            lines.append("# 士林電機 FA 業務戰情與報價系統 - 本機機密設定 (.env，已加入 .gitignore 排除)")
        lines.append(f"PWA_VAULT_PASSWORD={clean_pw}")

    VAULT_ENV_FILE.write_text("\n".join(lines) + "\n", encoding="utf-8")
    if "PWA_VAULT_PASSWORD" in os.environ:
        os.environ["PWA_VAULT_PASSWORD"] = clean_pw


def _derive_vault_keys(password: str, salt: bytes, iterations: int = VAULT_PBKDF2_ITERATIONS) -> Tuple[bytes, bytes]:
    """使用 PBKDF2-HMAC-SHA256 從主密碼衍生 32-byte 加密金鑰與 32-byte 防竄改簽章金鑰"""
    master = hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"), salt, iterations, dklen=64)
    return master[:32], master[32:64]


def _xor_sha256_ctr_stream(data: bytes, enc_key: bytes, nonce: bytes) -> bytes:
    """使用 SHA256-CTR 金鑰流對位元組進行高速 XOR 加密／解密（與瀏覽器端演算 100% 互通）"""
    total_len = len(data)
    if total_len == 0:
        return b""
    n_blocks = (total_len + 31) // 32
    sha256_fn = hashlib.sha256
    prefix = enc_key + nonce
    keystream = b"".join(sha256_fn(prefix + i.to_bytes(4, "big")).digest() for i in range(n_blocks))[:total_len]
    return (int.from_bytes(data, "little") ^ int.from_bytes(keystream, "little")).to_bytes(total_len, "little")


def encrypt_json_payload(
    payload: Any,
    password: Optional[str] = None,
    key_scope: Optional[str] = None,
) -> Dict[str, Any]:
    """
    將任意 JSON 資料物件加密成不可讀的亂碼外封包（Encrypt-then-MAC 保護），
    防止雲端或網頁檔案遭下載後直接以記事本檢視內容。
    """
    pwd = get_vault_password(password)
    raw_bytes = json.dumps(payload, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    salt = secrets.token_bytes(16)
    nonce = secrets.token_bytes(16)
    enc_key, mac_key = _derive_vault_keys(pwd, salt, VAULT_PBKDF2_ITERATIONS)
    ciphertext_bytes = _xor_sha256_ctr_stream(raw_bytes, enc_key, nonce)
    mac_hex = hmac.new(mac_key, nonce + ciphertext_bytes, hashlib.sha256).hexdigest()

    envelope: Dict[str, Any] = {
        "__encrypted_vault__": True,
        "alg": "PBKDF2-SHA256-CTR-HMAC",
        "iterations": VAULT_PBKDF2_ITERATIONS,
        "salt": salt.hex(),
        "nonce": nonce.hex(),
        "mac": mac_hex,
        "ciphertext": base64.b64encode(ciphertext_bytes).decode("ascii"),
    }
    if key_scope:
        envelope["key_scope"] = str(key_scope)
    return envelope


def decrypt_json_payload(envelope: Any, password: Optional[str] = None) -> Any:
    """
    驗證簽章並解密亂碼外封包為原始資料；若為未加密之舊版備份則維持相容回傳。
    若檔案為網頁自動解鎖資料包 (key_scope='web_auto')，管理員輸入正確的本機私人主密碼時亦可直接解開檢視；
    輸入錯誤密碼則一律拒絕解密。
    """
    if not (isinstance(envelope, dict) and envelope.get("__encrypted_vault__") is True):
        return envelope

    pwd = get_vault_password(password)
    try:
        iterations = int(envelope.get("iterations") or VAULT_PBKDF2_ITERATIONS)
        salt = bytes.fromhex(str(envelope["salt"]))
        nonce = bytes.fromhex(str(envelope["nonce"]))
        mac_hex = str(envelope["mac"]).lower()
        ciphertext_bytes = base64.b64decode(str(envelope["ciphertext"]))
    except Exception as exc:
        raise ValueError("加密檔案結構毀損或格式不正確。") from exc

    enc_key, mac_key = _derive_vault_keys(pwd, salt, iterations)
    expected_mac = hmac.new(mac_key, nonce + ciphertext_bytes, hashlib.sha256).hexdigest()
    mac_matched = hmac.compare_digest(expected_mac, mac_hex)

    # 若為網頁自動解鎖專用資料包，且操作者已通過管理員私人主密碼身分驗證，才允許在後台檢視器中連動解開
    if not mac_matched and envelope.get("key_scope") == "web_auto":
        try:
            real_admin_pw = get_vault_password(None)
        except ValueError:
            real_admin_pw = ""
        if real_admin_pw and hmac.compare_digest(pwd, real_admin_pw) and WEB_SEED_AUTO_KEY:
            auto_enc_key, auto_mac_key = _derive_vault_keys(WEB_SEED_AUTO_KEY, salt, iterations)
            expected_auto_mac = hmac.new(auto_mac_key, nonce + ciphertext_bytes, hashlib.sha256).hexdigest()
            if hmac.compare_digest(expected_auto_mac, mac_hex):
                enc_key = auto_enc_key
                mac_matched = True

    if not mac_matched:
        raise ValueError("解密失敗：密碼不正確或檔案內容已遭竄改。")

    plain_bytes = _xor_sha256_ctr_stream(ciphertext_bytes, enc_key, nonce)
    return json.loads(plain_bytes.decode("utf-8"))


def _write_json_utf8(
    file_path: Path,
    payload: Any,
    compact: bool = False,
    encrypt: bool = True,
    password: Optional[str] = None,
    key_scope: Optional[str] = None,
) -> None:
    """使用 UTF-8 編碼與 pathlib 安全寫入 JSON 檔案（預設自動加密為亂碼封包）"""
    file_path.parent.mkdir(parents=True, exist_ok=True)
    final_obj = encrypt_json_payload(payload, password=password, key_scope=key_scope) if encrypt else payload
    with open(file_path, "w", encoding="utf-8") as f:
        if compact or encrypt:
            json.dump(final_obj, f, ensure_ascii=False, separators=(",", ":"))
        else:
            json.dump(final_obj, f, ensure_ascii=False, indent=2)


def _read_json_utf8(file_path: Path, password: Optional[str] = None) -> Any:
    """安全讀取並自動解密本機或雲端 JSON 檔案"""
    with open(file_path, "r", encoding="utf-8") as f:
        obj = json.load(f)
    return decrypt_json_payload(obj, password=password)


def export_centralized_sales_folders(
    base_dir: Optional[Path] = None,
    db_path: Optional[Path] = None,
    encrypt: bool = True,
    password: Optional[str] = None,
) -> Dict[str, Any]:
    """
    集中管理模式匯出：
    在指定總資料夾下建立（預設全數加密為亂碼）：
      00_全體共用區/standard_products.json, system_settings.json
      01_業務個人資料區/<業務姓名>/customers_<姓名>.json, quotations_<姓名>.json, drafts_<姓名>.json, special_products_<姓名>.json
    """
    target_dir = Path(base_dir) if base_dir else CENTRALIZED_LOCAL_STORE_DIR
    snapshot = _collect_centralized_snapshot(db_path)

    shared_dir = target_dir / "00_全體共用區"
    personal_root = target_dir / "01_業務個人資料區"
    shared_dir.mkdir(parents=True, exist_ok=True)
    personal_root.mkdir(parents=True, exist_ok=True)

    _write_json_utf8(shared_dir / "standard_products.json", snapshot["products"], encrypt=encrypt, password=password)
    _write_json_utf8(
        shared_dir / "system_settings.json",
        {
            "generated_at": snapshot["generated_at"],
            "salespersons": snapshot["salespersons"],
            "settings": snapshot["settings"],
        },
        encrypt=encrypt,
        password=password,
    )

    files_written = 2
    for s_name in snapshot["salespersons"]:
        s_dir = personal_root / s_name
        s_dir.mkdir(parents=True, exist_ok=True)
        _write_json_utf8(s_dir / f"customers_{s_name}.json", snapshot["customers_by_sales"].get(s_name, []), encrypt=encrypt, password=password)
        _write_json_utf8(s_dir / f"quotations_{s_name}.json", snapshot["quotations_by_sales"].get(s_name, []), encrypt=encrypt, password=password)
        _write_json_utf8(s_dir / f"drafts_{s_name}.json", snapshot["drafts_by_sales"].get(s_name, []), encrypt=encrypt, password=password)
        _write_json_utf8(
            s_dir / f"special_products_{s_name}.json",
            snapshot["special_products_by_sales"].get(s_name, []),
            encrypt=encrypt,
            password=password,
        )
        files_written += 4

    return {
        "status": "success",
        "base_dir": str(target_dir),
        "generated_at": snapshot["generated_at"],
        "product_count": len(snapshot["products"]),
        "sales_count": len(snapshot["salespersons"]),
        "files_written": files_written,
        "encrypted": encrypt,
    }


def import_centralized_sales_folders(
    base_dir: Optional[Path] = None,
    db_path: Optional[Path] = None,
    password: Optional[str] = None,
) -> Dict[str, Any]:
    """
    從集中管理模式資料夾安全解密並匯入資料庫：
    嚴格依 (owner_sales, name) 寫入客戶與聯絡人，確保不同業務同名公司互不覆蓋。
    """
    target_dir = Path(base_dir) if base_dir else CENTRALIZED_LOCAL_STORE_DIR
    if not target_dir.exists():
        return {"status": "error", "message": f"找不到集中管理資料夾：{target_dir}"}

    init_database(db_path)
    conn = get_connection(db_path)
    cursor = conn.cursor()

    imported_products = 0
    imported_customers = 0
    imported_specials = 0

    try:
        shared_dir = target_dir / "00_全體共用區"
        prod_file = shared_dir / "standard_products.json"
        if prod_file.exists():
            prods = _read_json_utf8(prod_file, password=password)
            for p in prods:
                cursor.execute("""
                INSERT INTO product_master (
                    model_no, spec, list_price, dealer_price, stock_qty,
                    sku, category, is_order_item, stock_status
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(model_no) DO UPDATE SET
                    spec = excluded.spec,
                    list_price = excluded.list_price,
                    dealer_price = excluded.dealer_price,
                    stock_qty = excluded.stock_qty,
                    sku = excluded.sku,
                    category = excluded.category,
                    is_order_item = excluded.is_order_item,
                    stock_status = excluded.stock_status
                """, (
                    str(p.get("model_no") or "").strip(),
                    str(p.get("spec") or ""),
                    float(p.get("list_price") or 0),
                    float(p.get("dealer_price") or 0),
                    int(p.get("stock_qty") or 0),
                    str(p.get("sku") or ""),
                    str(p.get("category") or ""),
                    int(p.get("is_order_item") or 0),
                    str(p.get("stock_status") or "IN_STOCK"),
                ))
                imported_products += 1

        settings_file = shared_dir / "system_settings.json"
        if settings_file.exists():
            settings_obj = _read_json_utf8(settings_file, password=password)
            for k, v in (settings_obj.get("settings") or {}).items():
                cursor.execute("""
                INSERT INTO system_settings (setting_key, setting_val)
                VALUES (?, ?)
                ON CONFLICT(setting_key) DO UPDATE SET
                    setting_val = excluded.setting_val
                """, (str(k), str(v)))

        personal_root = target_dir / "01_業務個人資料區"
        if personal_root.exists():
            for s_dir in sorted(personal_root.iterdir()):
                if not s_dir.is_dir():
                    continue
                s_name = s_dir.name
                cust_file = s_dir / f"customers_{s_name}.json"
                if cust_file.exists():
                    cust_list = _read_json_utf8(cust_file, password=password)
                    for c in cust_list:
                        c_name = str(c.get("name") or "").strip()
                        if not c_name:
                            continue
                        owner = str(c.get("owner_sales") or s_name).strip()
                        cursor.execute("""
                        INSERT INTO customer_master (
                            name, owner_sales, tax_id, default_contact, phone, fax,
                            address, payment_terms, status, default_discount, is_favorite, custom_quote_prefix
                        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                        ON CONFLICT(owner_sales, name) DO UPDATE SET
                            tax_id = excluded.tax_id,
                            default_contact = excluded.default_contact,
                            phone = excluded.phone,
                            fax = excluded.fax,
                            address = excluded.address,
                            payment_terms = excluded.payment_terms,
                            status = excluded.status,
                            default_discount = excluded.default_discount,
                            is_favorite = excluded.is_favorite,
                            custom_quote_prefix = excluded.custom_quote_prefix
                        """, (
                            c_name,
                            owner,
                            str(c.get("tax_id") or ""),
                            str(c.get("default_contact") or ""),
                            str(c.get("phone") or ""),
                            str(c.get("fax") or ""),
                            str(c.get("address") or ""),
                            str(c.get("payment_terms") or "月結 30 天電匯"),
                            str(c.get("status") or "active"),
                            float(c.get("default_discount") or 1.0),
                            int(c.get("is_favorite") or 0),
                            str(c.get("custom_quote_prefix") or "").strip().replace("-", "_"),
                        ))
                        c_row = cursor.execute(
                            "SELECT id FROM customer_master WHERE owner_sales = ? AND name = ?",
                            (owner, c_name),
                        ).fetchone()
                        if c_row and c.get("contacts"):
                            cid = int(c_row["id"])
                            cursor.execute("DELETE FROM contact_master WHERE customer_id = ?", (cid,))
                            for ct in c["contacts"]:
                                ct_name = str(ct.get("name") or "").strip()
                                if ct_name:
                                    cursor.execute("""
                                    INSERT INTO contact_master (customer_id, owner_sales, name, email, mobile)
                                    VALUES (?, ?, ?, ?, ?)
                                    """, (cid, owner, ct_name, str(ct.get("email") or ""), str(ct.get("mobile") or "")))
                        imported_customers += 1

                sp_file = s_dir / f"special_products_{s_name}.json"
                if sp_file.exists():
                    sp_list = _read_json_utf8(sp_file, password=password)
                    for sp in sp_list:
                        m_no = str(sp.get("model_no") or "").strip()
                        if not m_no:
                            continue
                        owner = str(sp.get("owner_sales") or s_name).strip()
                        cursor.execute("""
                        INSERT INTO personal_special_product (
                            owner_sales, model_no, spec, list_price, dealer_price, stock_qty,
                            note, is_archived, archived_standard_price, archived_note, archived_at
                        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                        ON CONFLICT(owner_sales, model_no) DO UPDATE SET
                            spec = excluded.spec,
                            list_price = excluded.list_price,
                            dealer_price = excluded.dealer_price,
                            stock_qty = excluded.stock_qty,
                            note = excluded.note,
                            is_archived = excluded.is_archived,
                            archived_standard_price = excluded.archived_standard_price,
                            archived_note = excluded.archived_note,
                            archived_at = excluded.archived_at
                        """, (
                            owner,
                            m_no,
                            str(sp.get("spec") or ""),
                            float(sp.get("list_price") or 0),
                            float(sp.get("dealer_price") or 0),
                            int(sp.get("stock_qty") or 0),
                            str(sp.get("note") or ""),
                            int(sp.get("is_archived") or 0),
                            float(sp.get("archived_standard_price") or 0),
                            str(sp.get("archived_note") or ""),
                            str(sp.get("archived_at") or ""),
                        ))
                        imported_specials += 1

        conn.commit()
        return {
            "status": "success",
            "imported_products": imported_products,
            "imported_customers": imported_customers,
            "imported_specials": imported_specials,
        }
    finally:
        conn.close()


def export_builtin_web_seed_json(
    output_path: Optional[Path] = None,
    db_path: Optional[Path] = None,
    encrypt: bool = True,
    password: Optional[str] = None,
    use_web_auto_key: bool = True,
) -> Dict[str, Any]:
    """
    產生前端靜態 PWA 專用的加密內建基準資料庫 (web/data/encrypted_seed_db.json)。
    預設採用與管理員 .env 私人主密碼完全分離之網頁專用自動金鑰加密為亂碼封包，
    讓業務在網頁端免輸入密碼即可登入使用，且絕對不包含管理員私人密碼。
    """
    target_path = Path(output_path) if output_path else DEFAULT_BUILTIN_SEED_PATH
    snapshot = _collect_centralized_snapshot(db_path)
    use_auto = not (password and str(password).strip() and not use_web_auto_key)
    seed_pw = WEB_SEED_AUTO_KEY if use_auto else str(password).strip()
    if use_auto and not seed_pw:
        raise ValueError("尚未於環境變數 SHIHLIN_WEB_SEED_AUTO_KEY 設定網頁自動解鎖金鑰，或請改傳入管理員密碼。")
    scope = "web_auto" if use_auto else None
    _write_json_utf8(target_path, snapshot, compact=True, encrypt=encrypt, password=seed_pw, key_scope=scope)
    size_bytes = target_path.stat().st_size if target_path.exists() else 0
    return {
        "status": "success",
        "output_path": str(target_path),
        "size_bytes": size_bytes,
        "product_count": len(snapshot["products"]),
        "sales_count": len(snapshot["salespersons"]),
        "encrypted": encrypt,
        "key_scope": scope or "admin",
    }


def _load_gdrive_credentials():
    """
    載入外部 Google Drive 授權憑證 (主帳號 OAuth token.json 優先，具備 15GB 建檔配額)。
    絕不將任何憑證內容印出至日誌或終端機。
    """
    from google.oauth2.credentials import Credentials as UserCredentials
    from google.auth.transport.requests import Request

    token_path_env = os.environ.get("GDRIVE_OAUTH_TOKEN_PATH")
    candidates = []
    if token_path_env:
        candidates.append(Path(token_path_env))
    candidates.append(LEGACY_APP_DIR / "token.json")
    candidates.append(PROJECT_DIR / "token.json")

    for p in candidates:
        if p.exists():
            creds = UserCredentials.from_authorized_user_file(str(p))
            if creds and creds.expired and creds.refresh_token:
                creds.refresh(Request())
            if creds and creds.valid:
                return creds
    return None


def _gdrive_get_or_create_folder(service, name: str, parent_id: Optional[str] = None) -> str:
    """在 Google Drive 取得或建立指定資料夾，回傳資料夾 ID"""
    safe_name = name.replace("'", "\\'")
    q = f"name = '{safe_name}' and mimeType = 'application/vnd.google-apps.folder' and trashed = false"
    if parent_id:
        q += f" and '{parent_id}' in parents"
    res = service.files().list(q=q, spaces="drive", fields="files(id, name)").execute()
    files = res.get("files", [])
    if files:
        return files[0]["id"]
    meta: Dict[str, Any] = {
        "name": name,
        "mimeType": "application/vnd.google-apps.folder",
    }
    if parent_id:
        meta["parents"] = [parent_id]
    created = service.files().create(body=meta, fields="id").execute()
    return created["id"]


def _gdrive_upsert_json_file(service, local_path: Path, parent_id: str) -> str:
    """上傳或覆蓋更新 Google Drive 指定資料夾中的 JSON 檔案"""
    import io
    from googleapiclient.http import MediaIoBaseUpload

    file_name = local_path.name
    safe_name = file_name.replace("'", "\\'")
    q = f"name = '{safe_name}' and '{parent_id}' in parents and trashed = false"
    res = service.files().list(q=q, spaces="drive", fields="files(id, name)").execute()
    existing = res.get("files", [])

    raw_bytes = local_path.read_bytes()
    media = MediaIoBaseUpload(io.BytesIO(raw_bytes), mimetype="application/json", resumable=False)

    if existing:
        fid = existing[0]["id"]
        service.files().update(fileId=fid, media_body=media).execute()
        return fid
    meta = {"name": file_name, "parents": [parent_id]}
    created = service.files().create(body=meta, media_body=media, fields="id").execute()
    return created["id"]


def sync_to_gdrive_pwa_folder(
    folder_name: str = "PWA業務系統",
    db_path: Optional[Path] = None,
    encrypt: bool = True,
    password: Optional[str] = None,
) -> Dict[str, Any]:
    """
    先在本機建立集中管理模式分流資料夾（已全面加密）與網頁加密內建基準檔，
    再同步上傳至 Google 雲端硬碟「PWA業務系統」總資料夾：
      - 00_全體共用區
      - 01_業務個人資料區/<業務姓名>
    """
    local_res = export_centralized_sales_folders(db_path=db_path, encrypt=encrypt, password=password)
    seed_res = export_builtin_web_seed_json(db_path=db_path, encrypt=encrypt)

    creds = _load_gdrive_credentials()
    if not creds:
        return {
            "status": "local_only",
            "message": "已完成本機集中分流與內建資料建置，但找不到有效的 Google 雲端硬碟授權憑證。",
            "local": local_res,
            "seed": seed_res,
        }

    from googleapiclient.discovery import build

    service = build("drive", "v3", credentials=creds)
    root_q = f"name = '{folder_name}' and mimeType = 'application/vnd.google-apps.folder' and trashed = false"
    found = service.files().list(q=root_q, spaces="drive", fields="files(id, name)").execute().get("files", [])
    if found:
        root_id = found[0]["id"]
    else:
        root_id = _gdrive_get_or_create_folder(service, folder_name)

    shared_folder_id = _gdrive_get_or_create_folder(service, "00_全體共用區", root_id)
    personal_folder_id = _gdrive_get_or_create_folder(service, "01_業務個人資料區", root_id)

    uploaded_count = 0
    local_shared = CENTRALIZED_LOCAL_STORE_DIR / "00_全體共用區"
    for fpath in sorted(local_shared.glob("*.json")):
        _gdrive_upsert_json_file(service, fpath, shared_folder_id)
        uploaded_count += 1

    local_personal = CENTRALIZED_LOCAL_STORE_DIR / "01_業務個人資料區"
    synced_sales = []
    for s_dir in sorted(local_personal.iterdir()):
        if not s_dir.is_dir():
            continue
        s_folder_id = _gdrive_get_or_create_folder(service, s_dir.name, personal_folder_id)
        for fpath in sorted(s_dir.glob("*.json")):
            _gdrive_upsert_json_file(service, fpath, s_folder_id)
            uploaded_count += 1
        synced_sales.append(s_dir.name)

    return {
        "status": "success",
        "folder_name": folder_name,
        "root_folder_id": root_id,
        "uploaded_files": uploaded_count,
        "synced_sales": synced_sales,
        "local": local_res,
        "seed": seed_res,
    }


def _load_gdrive_readonly_or_user_credentials(readonly: bool = True):
    """
    載入本機 Google 雲端硬碟授權憑證（供唯讀檢視或指定測試資料夾清除使用）：
    1. 優先複用既有使用者 OAuth 憑證 (_load_gdrive_credentials)。
    2. 若無使用者 token，再嘗試本機服務帳號 JSON（絕不寫死或印出任何憑證內容）。
    """
    creds = _load_gdrive_credentials()
    if creds:
        return creds

    sa_env = os.environ.get("GDRIVE_SERVICE_ACCOUNT_PATH")
    candidates = []
    if sa_env:
        candidates.append(Path(sa_env))
    candidates.append(PROJECT_DIR / "service_account.json")
    candidates.append(LEGACY_APP_DIR / "service_account.json")

    scope_list = (
        ["https://www.googleapis.com/auth/drive.readonly"]
        if readonly
        else ["https://www.googleapis.com/auth/drive"]
    )
    try:
        from google.oauth2.service_account import Credentials as ServiceAccountCredentials
    except ImportError:
        return None

    for p in candidates:
        if p.exists():
            return ServiceAccountCredentials.from_service_account_file(str(p), scopes=scope_list)
    return None


def list_gdrive_cloud_db_files(folder_name: str = "士林FA業務系統_雲端資料庫") -> Dict[str, Any]:
    """
    唯讀列出 Google 雲端硬碟正式資料庫資料夾中的 JSON 檔案清單（絕不寫入或修改雲端內容）。
    """
    creds = _load_gdrive_readonly_or_user_credentials(readonly=True)
    if not creds:
        raise RuntimeError("找不到本機有效的 Google 雲端授權憑證（token.json 或 service_account.json）。")

    from googleapiclient.discovery import build

    service = build("drive", "v3", credentials=creds)
    safe_root = str(folder_name or "士林FA業務系統_雲端資料庫").strip().replace("'", "\\'")
    root_q = f"name = '{safe_root}' and mimeType = 'application/vnd.google-apps.folder' and trashed = false"
    roots = service.files().list(q=root_q, spaces="drive", fields="files(id, name)").execute().get("files", [])
    if not roots:
        raise FileNotFoundError(f"在目前授權的 Google 雲端硬碟中找不到資料夾「{folder_name}」。")

    root_id = roots[0]["id"]
    sections = []
    for sub_name in ("00_系統共用主檔", "01_業務個人隔離庫"):
        safe_sub = sub_name.replace("'", "\\'")
        sub_q = (
            f"name = '{safe_sub}' and '{root_id}' in parents "
            "and mimeType = 'application/vnd.google-apps.folder' and trashed = false"
        )
        sub_folders = service.files().list(q=sub_q, spaces="drive", fields="files(id, name)").execute().get("files", [])
        file_items = []
        if sub_folders:
            sub_id = sub_folders[0]["id"]
            page_token = None
            while True:
                res = service.files().list(
                    q=f"'{sub_id}' in parents and trashed = false",
                    spaces="drive",
                    fields="nextPageToken, files(id, name, size, modifiedTime)",
                    pageSize=200,
                    pageToken=page_token,
                ).execute()
                for fobj in res.get("files", []):
                    fname = str(fobj.get("name") or "")
                    if fname.lower().endswith(".json"):
                        file_items.append({
                            "id": str(fobj.get("id") or ""),
                            "name": fname,
                            "size": int(fobj.get("size") or 0),
                            "modified_time": str(fobj.get("modifiedTime") or ""),
                            "section": sub_name,
                        })
                page_token = res.get("nextPageToken")
                if not page_token:
                    break
            file_items.sort(key=lambda x: x["name"])
        sections.append({"section": sub_name, "files": file_items})

    return {
        "status": "ok",
        "folder_name": roots[0].get("name") or folder_name,
        "root_folder_id": root_id,
        "sections": sections,
    }


def read_gdrive_json_file_in_memory(file_id: str) -> str:
    """
    於記憶體內唯讀下載 Google 雲端硬碟指定檔案文字內容（嚴禁寫入本機明文暫存檔）。
    """
    clean_id = str(file_id or "").strip()
    if not clean_id:
        raise ValueError("缺少雲端檔案識別碼。")

    creds = _load_gdrive_readonly_or_user_credentials(readonly=True)
    if not creds:
        raise RuntimeError("找不到本機有效的 Google 雲端授權憑證。")

    from googleapiclient.discovery import build

    service = build("drive", "v3", credentials=creds)
    raw_bytes = service.files().get_media(fileId=clean_id).execute()
    if isinstance(raw_bytes, bytes):
        return raw_bytes.decode("utf-8")
    return str(raw_bytes or "")


def delete_gdrive_folder_by_exact_name(folder_name: str) -> Dict[str, Any]:
    """
    以完整名稱精準比對並永久刪除舊版測試副本資料夾（安全白名單：僅允許刪除名稱包含「_測試副本」之資料夾）。
    """
    target_name = str(folder_name or "").strip()
    if not target_name or "_測試副本" not in target_name:
        raise ValueError("基於安全保護，本函式僅允許精準刪除名稱包含「_測試副本」之資料夾。")

    creds = _load_gdrive_readonly_or_user_credentials(readonly=False)
    if not creds:
        return {
            "status": "no_credentials",
            "folder_name": target_name,
            "deleted_count": 0,
            "message": "本機無可用的 Google 雲端刪除授權憑證，無法從本機刪除遠端資料夾。",
        }

    from googleapiclient.discovery import build

    service = build("drive", "v3", credentials=creds)
    safe_name = target_name.replace("'", "\\'")
    q = f"name = '{safe_name}' and mimeType = 'application/vnd.google-apps.folder' and trashed = false"
    matched = service.files().list(q=q, spaces="drive", fields="files(id, name)").execute().get("files", [])
    if not matched:
        return {
            "status": "not_found",
            "folder_name": target_name,
            "deleted_count": 0,
            "message": f"目前授權的雲端硬碟內已找不到資料夾「{target_name}」（可能已刪除或不在本機憑證權限範圍內）。",
        }

    deleted_ids = []
    for folder_obj in matched:
        fid = str(folder_obj.get("id") or "")
        if fid:
            service.files().delete(fileId=fid).execute()
            deleted_ids.append(fid)

    return {
        "status": "deleted",
        "folder_name": target_name,
        "deleted_count": len(deleted_ids),
        "message": f"已精準永久刪除資料夾「{target_name}」（共 {len(deleted_ids)} 個）。",
    }


def get_centralized_storage_summary(db_path: Optional[Path] = None) -> Dict[str, Any]:
    """回傳目前集中管理模式資料夾統計資訊"""
    conn = get_connection(db_path)
    try:
        prod_cnt = conn.execute("SELECT COUNT(*) FROM product_master").fetchone()[0]
        cust_rows = conn.execute(
            "SELECT owner_sales, COUNT(*) AS cnt FROM customer_master GROUP BY owner_sales"
        ).fetchall()
        quote_rows = conn.execute(
            "SELECT sales_name, COUNT(*) AS cnt FROM quotation_header WHERE is_deleted = 0 GROUP BY sales_name"
        ).fetchall()
        return {
            "status": "success",
            "local_store_dir": str(CENTRALIZED_LOCAL_STORE_DIR),
            "builtin_seed_exists": DEFAULT_BUILTIN_SEED_PATH.exists(),
            "builtin_seed_size": DEFAULT_BUILTIN_SEED_PATH.stat().st_size if DEFAULT_BUILTIN_SEED_PATH.exists() else 0,
            "product_count": int(prod_cnt),
            "customers_per_sales": {str(r["owner_sales"]): int(r["cnt"]) for r in cust_rows},
            "quotations_per_sales": {str(r["sales_name"]): int(r["cnt"]) for r in quote_rows},
        }
    finally:
        conn.close()


# ==============================================================================
# 批次資料管理：客戶 / 產品 / 舊版歷史報價單三階段匯入引擎 (v1.0.55)
# ==============================================================================

def _clean_cell_str(val: Any) -> str:
    """將 Excel 或 CSV 儲存格值轉為乾淨純文字，去除 None 與 'nan'"""
    if val is None:
        return ""
    s = str(val).strip()
    if s.lower() in ("nan", "none", "null"):
        return ""
    return s


def _parse_excel_number(val: Any) -> float:
    """清理千分位逗號與貨幣符號並轉為浮點數"""
    if val is None:
        return 0.0
    if isinstance(val, (int, float)):
        return float(val)
    s = _clean_cell_str(val)
    if not s:
        return 0.0
    s_clean = re.sub(r"[^\d.\-]", "", s)
    if not s_clean or s_clean in ("-", ".", "-."):
        return 0.0
    try:
        return float(s_clean)
    except ValueError:
        return 0.0


def _parse_excel_date_strict(val: Any) -> Tuple[Optional[str], Optional[str]]:
    """
    解析 Excel 報價日期 (支援 YYYY-MM-DD、YYYY/MM/DD、含時間字串與 Excel 序號數字)。
    回傳 (標準 YYYY-MM-DD 字串, 錯誤原因或 None)。
    """
    if val is None:
        return None, "日期空白"
    if isinstance(val, (int, float)) and not isinstance(val, bool):
        num_val = float(val)
        if 20000 <= num_val <= 80000:
            parsed_d = datetime(1899, 12, 30) + timedelta(days=int(num_val))
            return parsed_d.strftime("%Y-%m-%d"), None

    raw_str = _clean_cell_str(val)
    if not raw_str:
        return None, "日期空白"

    if re.fullmatch(r"\d+(\.\d+)?", raw_str):
        num_val = float(raw_str)
        if 20000 <= num_val <= 80000:
            parsed_d = datetime(1899, 12, 30) + timedelta(days=int(num_val))
            return parsed_d.strftime("%Y-%m-%d"), None

    if re.search(r"[^\d/\- :T.]", raw_str):
        return None, f"日期包含非法字元 '{raw_str}'"

    date_part = raw_str.replace("/", "-").split(" ")[0].split("T")[0].strip()
    for fmt in ("%Y-%m-%d", "%Y-%m-%d.%f"):
        try:
            dt = datetime.strptime(date_part, fmt)
            return dt.strftime("%Y-%m-%d"), None
        except ValueError:
            pass
    parts = date_part.split("-")
    if len(parts) == 3 and all(p.isdigit() for p in parts):
        try:
            y, m, d_num = int(parts[0]), int(parts[1]), int(parts[2])
            if y < 1911:
                y += 1911
            dt = datetime(y, m, d_num)
            return dt.strftime("%Y-%m-%d"), None
        except ValueError:
            pass
    return None, f"日期格式無法辨識 '{raw_str}'"


def _upsert_scoped_customer_in_conn(cursor: sqlite3.Cursor, data: Dict[str, Any]) -> int:
    """在既有交易連線中，將單筆客戶與聯絡人寫入指定業務名下 (同業務同名合併、跨業務獨立)"""
    owner_sales = _clean_cell_str(data.get("owner_sales")) or "曾維崧"
    comp_name = _clean_cell_str(data.get("name"))
    if not comp_name:
        return 0

    contact_name = _clean_cell_str(data.get("contact_name") or data.get("default_contact"))
    contact_mobile = _clean_cell_str(data.get("contact_mobile"))
    contact_email = _clean_cell_str(data.get("contact_email"))
    tax_id = _clean_cell_str(data.get("tax_id"))
    phone = _clean_cell_str(data.get("phone"))
    fax = _clean_cell_str(data.get("fax"))
    address = _clean_cell_str(data.get("address"))
    payment_terms = _clean_cell_str(data.get("payment_terms")) or "月結 30 天電匯"

    cursor.execute("""
    INSERT INTO customer_master (
        name, owner_sales, tax_id, default_contact, phone, fax,
        address, payment_terms, status, is_favorite
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active', 0)
    ON CONFLICT(owner_sales, name) DO UPDATE SET
        tax_id = CASE WHEN excluded.tax_id != '' THEN excluded.tax_id ELSE customer_master.tax_id END,
        default_contact = CASE WHEN excluded.default_contact != '' THEN excluded.default_contact ELSE customer_master.default_contact END,
        phone = CASE WHEN excluded.phone != '' THEN excluded.phone ELSE customer_master.phone END,
        fax = CASE WHEN excluded.fax != '' THEN excluded.fax ELSE customer_master.fax END,
        address = CASE WHEN excluded.address != '' THEN excluded.address ELSE customer_master.address END,
        payment_terms = CASE WHEN excluded.payment_terms != '' THEN excluded.payment_terms ELSE customer_master.payment_terms END
    """, (comp_name, owner_sales, tax_id, contact_name, phone, fax, address, payment_terms))

    row = cursor.execute(
        "SELECT id FROM customer_master WHERE owner_sales = ? AND name = ?",
        (owner_sales, comp_name)
    ).fetchone()
    cid = int(row["id"]) if row else 0

    if cid and contact_name:
        existing_ct = cursor.execute(
            "SELECT id FROM contact_master WHERE customer_id = ? AND name = ?",
            (cid, contact_name)
        ).fetchone()
        if existing_ct:
            cursor.execute("""
            UPDATE contact_master
            SET email = CASE WHEN ? != '' THEN ? ELSE email END,
                mobile = CASE WHEN ? != '' THEN ? ELSE mobile END,
                owner_sales = ?
            WHERE id = ?
            """, (contact_email, contact_email, contact_mobile, contact_mobile, owner_sales, existing_ct["id"]))
        else:
            cursor.execute("""
            INSERT INTO contact_master (customer_id, owner_sales, name, email, mobile)
            VALUES (?, ?, ?, ?, ?)
            """, (cid, owner_sales, contact_name, contact_email, contact_mobile))
    return cid


def _normalize_customer_import_rows(rows: List[Any]) -> List[Dict[str, str]]:
    """將 list of lists 或 list of dicts 正規化為客戶匯入列清單 (對標桌面版 9 欄格式)"""
    normalized: List[Dict[str, str]] = []
    if not rows:
        return normalized

    header_map: Optional[Dict[str, int]] = None
    for idx, row in enumerate(rows):
        if isinstance(row, dict):
            comp = _clean_cell_str(row.get("公司") or row.get("客戶名稱") or row.get("name") or row.get("company"))
            if not comp:
                continue
            normalized.append({
                "contact_name": _clean_cell_str(row.get("姓名") or row.get("聯絡人") or row.get("contact_name")),
                "tax_id": _clean_cell_str(row.get("統編") or row.get("統一編號") or row.get("tax_id")),
                "name": comp,
                "phone": _clean_cell_str(row.get("電話") or row.get("phone")),
                "fax": _clean_cell_str(row.get("傳真") or row.get("fax")),
                "contact_mobile": _clean_cell_str(row.get("手機") or row.get("contact_mobile") or row.get("mobile")),
                "contact_email": _clean_cell_str(row.get("E-MAIL") or row.get("EMAIL") or row.get("Email") or row.get("contact_email") or row.get("email")),
                "address": _clean_cell_str(row.get("地址") or row.get("address")),
                "payment_terms": _clean_cell_str(row.get("付款方式") or row.get("payment_terms")) or "月結 30 天電匯",
            })
        elif isinstance(row, (list, tuple)):
            cells = [_clean_cell_str(c) for c in row]
            if idx == 0 and any(h in cells for h in ("公司", "客戶名稱", "姓名", "聯絡人", "統編")):
                header_map = {col_name.upper(): c_idx for c_idx, col_name in enumerate(cells) if col_name}
                continue
            if header_map:
                def _pick(*names: str) -> str:
                    for n in names:
                        pos = header_map.get(n.upper())
                        if pos is not None and pos < len(cells):
                            return cells[pos]
                    return ""
                comp = _pick("公司", "客戶名稱", "name")
                if not comp:
                    continue
                normalized.append({
                    "contact_name": _pick("姓名", "聯絡人", "contact_name"),
                    "tax_id": _pick("統編", "統一編號", "tax_id"),
                    "name": comp,
                    "phone": _pick("電話", "phone"),
                    "fax": _pick("傳真", "fax"),
                    "contact_mobile": _pick("手機", "mobile"),
                    "contact_email": _pick("E-MAIL", "EMAIL", "email"),
                    "address": _pick("地址", "address"),
                    "payment_terms": _pick("付款方式", "payment_terms") or "月結 30 天電匯",
                })
            else:
                if len(cells) < 3 or not cells[2]:
                    continue
                normalized.append({
                    "contact_name": cells[0],
                    "tax_id": cells[1],
                    "name": cells[2],
                    "phone": cells[3] if len(cells) > 3 else "",
                    "fax": cells[4] if len(cells) > 4 else "",
                    "contact_mobile": cells[5] if len(cells) > 5 else "",
                    "contact_email": cells[6] if len(cells) > 6 else "",
                    "address": cells[7] if len(cells) > 7 else "",
                    "payment_terms": (cells[8] if len(cells) > 8 and cells[8] else "月結 30 天電匯"),
                })
    return normalized


def batch_import_customers_data(sales_name: str, rows: List[Any], db_path: Optional[Path] = None) -> Dict[str, Any]:
    """
    批次匯入客戶資料至指定業務員名下。
    嚴格遵守：同一業務名下同名公司自動更新並保留多位聯絡人，不同業務之間完全獨立互不覆蓋。
    """
    target_sales = _clean_cell_str(sales_name) or "曾維崧"
    parsed_rows = _normalize_customer_import_rows(rows)
    conn = get_connection(db_path)
    imported_count = 0
    try:
        cursor = conn.cursor()
        for item in parsed_rows:
            payload = dict(item)
            payload["owner_sales"] = target_sales
            cid = _upsert_scoped_customer_in_conn(cursor, payload)
            if cid:
                imported_count += 1
        conn.commit()
    finally:
        conn.close()

    return {
        "status": "success",
        "sales_name": target_sales,
        "imported_count": imported_count,
        "message": f"已成功匯入/更新 {imported_count} 筆客戶資料至【{target_sales}】客戶庫！"
    }


def _normalize_product_import_rows(rows: List[Any]) -> List[Dict[str, Any]]:
    """將 list of lists 或 list of dicts 正規化為產品匯入列清單 (對標桌面版 6 欄與經銷牌價表參考格式)"""
    normalized: List[Dict[str, Any]] = []
    if not rows:
        return normalized

    header_map: Optional[Dict[str, int]] = None
    for idx, row in enumerate(rows):
        if isinstance(row, dict):
            clean_dict = {str(k).replace(" ", "").replace("\u3000", ""): v for k, v in row.items()}
            model_no = _clean_cell_str(
                clean_dict.get("規格(型號)") or clean_dict.get("型號") or clean_dict.get("規格") or clean_dict.get("model_no")
            )
            if not model_no:
                continue
            desc = _clean_cell_str(clean_dict.get("說明") or clean_dict.get("spec") or clean_dict.get("摘要"))
            lp = _parse_excel_number(clean_dict.get("牌價") or clean_dict.get("list_price"))
            dp = _parse_excel_number(clean_dict.get("經銷價") or clean_dict.get("dealer_price"))
            ord_str = _clean_cell_str(clean_dict.get("訂購品(V)") or clean_dict.get("訂購品") or clean_dict.get("is_order_item"))
            normalized.append({
                "row_no": idx + 2,
                "model_no": model_no,
                "list_price": lp,
                "dealer_price": dp,
                "desc": desc,
                "is_order_item": 1 if "V" in ord_str.upper() or ord_str in ("1", "true", "True") else 0,
            })
        elif isinstance(row, (list, tuple)):
            cells = [_clean_cell_str(c) for c in row]
            cells_compact = [c.replace(" ", "").replace("\u3000", "") for c in cells]
            if idx == 0 and any(h in cells_compact for h in ("規格(型號)", "規格", "型號", "牌價", "經銷價", "NO.")):
                header_map = {col_name.upper(): c_idx for c_idx, col_name in enumerate(cells_compact) if col_name}
                continue
            if header_map:
                def _pick(*names: str) -> str:
                    for n in names:
                        pos = header_map.get(n.upper())
                        if pos is not None and pos < len(cells):
                            return cells[pos]
                    return ""
                model_no = _pick("規格(型號)", "型號", "規格", "model_no")
                if not model_no:
                    continue
                desc = _pick("說明", "spec", "摘要")
                lp = _parse_excel_number(_pick("牌價", "list_price"))
                dp = _parse_excel_number(_pick("經銷價", "dealer_price"))
                ord_str = _pick("訂購品(V)", "訂購品", "is_order_item")
                normalized.append({
                    "row_no": idx + 1,
                    "model_no": model_no,
                    "list_price": lp,
                    "dealer_price": dp,
                    "desc": desc,
                    "is_order_item": 1 if "V" in ord_str.upper() or ord_str in ("1", "true", "True") else 0,
                })
            else:
                if len(cells) < 2 or not cells[1]:
                    continue
                lp = _parse_excel_number(cells[2] if len(cells) > 2 else 0)
                dp = _parse_excel_number(cells[3] if len(cells) > 3 else 0)
                desc = cells[4] if len(cells) > 4 else ""
                ord_str = cells[5] if len(cells) > 5 else ""
                normalized.append({
                    "row_no": idx + 1,
                    "model_no": cells[1],
                    "list_price": lp,
                    "dealer_price": dp,
                    "desc": desc,
                    "is_order_item": 1 if "V" in ord_str.upper() else 0,
                })
    return normalized


def batch_import_personal_diff_products(
    sales_name: str,
    rows: List[Any],
    db_path: Optional[Path] = None,
) -> Dict[str, Any]:
    """
    比對公司共通標準產品牌價表後，僅將「新增型號」或「經銷價與標準品不同」之差異項目
    新增／更新至當前業務員個人的特殊品牌價表，兼顧混合 Excel 匯入便利性與公眾資料保護。
    """
    sales_clean = (sales_name or "曾維崧").strip()
    parsed_rows = _normalize_product_import_rows(rows)
    seen_models = set()
    error_logs: List[str] = []
    new_count = 0
    update_count = 0
    skipped_standard_count = 0
    duplicate_count = 0

    conn = get_connection(db_path)
    try:
        cursor = conn.cursor()
        std_rows = cursor.execute("SELECT model_no, dealer_price FROM product_master").fetchall()
        std_price_map: Dict[str, float] = {
            str(r["model_no"]).strip().upper(): float(r["dealer_price"] or 0.0)
            for r in std_rows
            if r["model_no"]
        }

        for item in parsed_rows:
            model_no = item["model_no"]
            key_upper = model_no.strip().upper()
            if key_upper in seen_models:
                duplicate_count += 1
                error_logs.append(f"[第 {item['row_no']} 列] 重複型號: {model_no}")
            else:
                seen_models.add(key_upper)

            dp_val = float(item["dealer_price"] or 0.0)
            lp_val = float(item["list_price"] or (dp_val * 2 if dp_val > 0 else 0.0))
            if key_upper in std_price_map and round(dp_val) == round(std_price_map[key_upper]):
                skipped_standard_count += 1
                continue

            desc = item["desc"]
            spec_str = desc if desc else model_no
            if desc and not desc.startswith(model_no):
                spec_str = f"{model_no} ({desc})"

            existing_sp = cursor.execute(
                "SELECT id FROM personal_special_product WHERE owner_sales = ? AND UPPER(model_no) = UPPER(?)",
                (sales_clean, model_no)
            ).fetchone()

            if existing_sp:
                cursor.execute("""
                UPDATE personal_special_product
                SET spec = ?, list_price = ?, dealer_price = ?, is_order_item = ?,
                    is_archived = 0, is_deactivated = 0, deactivated_at = NULL
                WHERE id = ?
                """, (spec_str, lp_val, dp_val, item["is_order_item"], existing_sp["id"]))
                update_count += 1
            else:
                cursor.execute("""
                INSERT INTO personal_special_product (
                    owner_sales, model_no, spec, list_price, dealer_price,
                    stock_qty, note, is_order_item, is_archived, is_deactivated
                ) VALUES (?, ?, ?, ?, ?, 0, '', ?, 0, 0)
                """, (sales_clean, model_no, spec_str, lp_val, dp_val, item["is_order_item"]))
                new_count += 1

        conn.commit()
    finally:
        conn.close()

    return {
        "status": "success",
        "mode": "personal_diff",
        "sales_name": sales_clean,
        "new_count": new_count,
        "update_count": update_count,
        "skipped_standard_count": skipped_standard_count,
        "duplicate_count": duplicate_count,
        "error_logs": error_logs,
        "message": f"已比對公司發行牌價表：新增 {new_count} 筆、更新 {update_count} 筆至「{sales_clean}」個人牌價表（略過相同標準品 {skipped_standard_count} 筆）。"
    }


def batch_import_products_data(rows: List[Any], db_path: Optional[Path] = None) -> Dict[str, Any]:
    """批次新增或更新公司共通標準產品牌價庫，並觸發方案 A 自動封存檢查"""
    parsed_rows = _normalize_product_import_rows(rows)
    seen_models = set()
    error_logs: List[str] = []
    new_count = 0
    update_count = 0
    duplicate_count = 0

    conn = get_connection(db_path)
    try:
        cursor = conn.cursor()
        for item in parsed_rows:
            model_no = item["model_no"]
            is_dup_in_file = model_no in seen_models
            if is_dup_in_file:
                duplicate_count += 1
                error_logs.append(f"[第 {item['row_no']} 列] 重複型號: {model_no} (將以前列覆寫更新)")
            else:
                seen_models.add(model_no)

            desc = item["desc"]
            spec_str = desc if desc else model_no
            if desc and not desc.startswith(model_no):
                spec_str = f"{model_no} ({desc})"

            existing = cursor.execute(
                "SELECT id FROM product_master WHERE UPPER(model_no) = UPPER(?)",
                (model_no,)
            ).fetchone()
            if existing:
                cursor.execute("""
                UPDATE product_master
                SET spec = ?, list_price = ?, dealer_price = ?, is_order_item = ?
                WHERE id = ?
                """, (spec_str, item["list_price"], item["dealer_price"], item["is_order_item"], existing["id"]))
                if not is_dup_in_file:
                    update_count += 1
            else:
                cursor.execute("""
                INSERT INTO product_master (model_no, spec, list_price, dealer_price, is_order_item)
                VALUES (?, ?, ?, ?, ?)
                """, (model_no, spec_str, item["list_price"], item["dealer_price"], item["is_order_item"]))
                new_count += 1

        sync_special_to_standard_archive(conn)
        conn.commit()
    finally:
        conn.close()

    return {
        "status": "success",
        "new_count": new_count,
        "update_count": update_count,
        "duplicate_count": duplicate_count,
        "error_logs": error_logs,
        "message": f"產品匯入完成！新增 {new_count} 筆、更新 {update_count} 筆、Excel 內重複合併 {duplicate_count} 筆。"
    }


def _normalize_legacy_quote_rows(rows: List[Any]) -> List[Dict[str, Any]]:
    """將歷史報價單工作表列統一正規化為字典清單 (相容 list of lists 與 list of dicts)"""
    normalized: List[Dict[str, Any]] = []
    if not rows:
        return normalized

    header_map: Optional[Dict[str, int]] = None
    for idx, row in enumerate(rows):
        if isinstance(row, dict):
            normalized.append({"_row_no": idx + 2, **row})
        elif isinstance(row, (list, tuple)):
            cells = [_clean_cell_str(c) for c in row]
            if header_map is None and any(h in cells for h in ("報價單編號", "報價日期", "客戶名稱", "規格")):
                header_map = {col_name: c_idx for c_idx, col_name in enumerate(cells) if col_name}
                continue
            if header_map:
                rec: Dict[str, Any] = {"_row_no": idx + 1}
                for col_name, c_idx in header_map.items():
                    rec[col_name] = cells[c_idx] if c_idx < len(cells) else ""
                normalized.append(rec)
    return normalized


def batch_import_legacy_three_stage(
    sales_name: str,
    payload: Dict[str, Any],
    db_path: Optional[Path] = None,
    use_personal_diff: bool = False,
) -> Dict[str, Any]:
    """
    對標桌面版 LegacyImporterDialog 的三階段智慧匯入：
    階段一：匯入客戶主檔至當前業務名下 ([客戶資料庫])
    階段二：匯入產品主檔與牌價 ([經銷牌價表參考])
    階段三：匯入歷史報價單明細至當前業務名下 ([報價單資料庫])，具備日期驗證、客戶衝突攔截與已存在單號防重略過。
    """
    target_sales = _clean_cell_str(sales_name) or "曾維崧"
    logs: List[str] = []
    cust_imported = 0
    prod_new = 0
    prod_upd = 0

    # 階段一：客戶主檔
    customers_rows = payload.get("customers_rows") or []
    if customers_rows:
        logs.append("--- 階段一：開始匯入客戶主檔 ---")
        cust_res = batch_import_customers_data(target_sales, customers_rows, db_path=db_path)
        cust_imported = int(cust_res.get("imported_count", 0))
        logs.append(f"[成功] 客戶主檔同步完成，共處理 {cust_imported} 筆（歸屬業務：{target_sales}）。")
    else:
        logs.append("--- 階段一：未偵測到 [客戶資料庫] 工作表資料，略過此階段 ---")

    # 階段二：產品主檔
    products_rows = payload.get("products_rows") or []
    if products_rows:
        logs.append("--- 階段二：開始匯入產品主檔 ---")
        if use_personal_diff:
            prod_res = batch_import_personal_diff_products(target_sales, products_rows, db_path=db_path)
            prod_new = int(prod_res.get("new_count", 0))
            prod_upd = int(prod_res.get("update_count", 0))
            prod_skip = int(prod_res.get("skipped_standard_count", 0))
            logs.append(f"[成功] 已比對公司發行牌價表並匯入個人牌價表：新增 {prod_new} 筆、更新 {prod_upd} 筆（略過相同標準品 {prod_skip} 筆）。")
        else:
            prod_res = batch_import_products_data(products_rows, db_path=db_path)
            prod_new = int(prod_res.get("new_count", 0))
            prod_upd = int(prod_res.get("update_count", 0))
            logs.append(f"[成功] 產品主檔同步完成，新增 {prod_new} 筆、更新 {prod_upd} 筆。")
    else:
        logs.append("--- 階段二：未偵測到 [經銷牌價表參考] 工作表資料，略過此階段 ---")

    # 階段三：歷史報價單明細
    logs.append("--- 階段三：開始匯入報價單明細 ---")
    raw_quotes = _normalize_legacy_quote_rows(payload.get("quotations_rows") or [])
    if not raw_quotes:
        logs.append("[提示] 未偵測到 [報價單資料庫] 明細列，僅完成前階段同步。")
        return {
            "status": "success",
            "sales_name": target_sales,
            "customer_count": cust_imported,
            "product_new_count": prod_new,
            "product_update_count": prod_upd,
            "quote_imported_count": 0,
            "skipped_count": 0,
            "errors": [],
            "logs": logs,
            "message": f"處理完畢！已同步客戶 {cust_imported} 筆、產品新增 {prod_new} / 更新 {prod_upd} 筆（無報價單明細）。"
        }

    conn = get_connection(db_path)
    errors_list: List[str] = []
    skipped_quotes = set()
    blacklisted_ids = set()
    success_count = 0

    try:
        cursor = conn.cursor()
        existing_rows = cursor.execute("SELECT quote_no FROM quotation_header").fetchall()
        db_existing_ids = {str(r["quote_no"]) for r in existing_rows}

        logs.append("[掃描] 正在進行日期格式與同單號客戶一致性預先掃描...")
        id_customer_map: Dict[str, str] = {}
        for rec in raw_quotes:
            row_idx = rec.get("_row_no", "?")
            original_id = _clean_cell_str(rec.get("報價單編號") or rec.get("quote_no"))
            if not original_id:
                continue

            _, date_err = _parse_excel_date_strict(rec.get("報價日期") or rec.get("quote_date"))
            if date_err:
                if original_id not in blacklisted_ids:
                    blacklisted_ids.add(original_id)
                    err_msg = f"第 {row_idx} 列 [單號 {original_id}]: {date_err}"
                    errors_list.append(err_msg)
                    logs.append(f"[攔截異常] {err_msg}")

            cust_name = _clean_cell_str(rec.get("客戶名稱") or rec.get("customer_name"))
            if original_id in id_customer_map:
                if id_customer_map[original_id] != cust_name:
                    if original_id not in blacklisted_ids:
                        blacklisted_ids.add(original_id)
                        err_msg = f"第 {row_idx} 列 [單號 {original_id}]: 客戶名稱衝突 ({id_customer_map[original_id]} vs {cust_name})"
                        errors_list.append(err_msg)
                        logs.append(f"[攔截異常] {err_msg}")
            else:
                id_customer_map[original_id] = cust_name

        header_id_map: Dict[str, int] = {}
        item_index_counter: Dict[str, int] = {}
        cust_info_cache: Dict[str, Dict[str, str]] = {}

        for rec in raw_quotes:
            original_id = _clean_cell_str(rec.get("報價單編號") or rec.get("quote_no"))
            if not original_id:
                continue
            if original_id in db_existing_ids:
                if original_id not in skipped_quotes:
                    skipped_quotes.add(original_id)
                    logs.append(f"[略過] 單號 {original_id} 已存在於系統，自動略過。")
                continue
            if original_id in blacklisted_ids:
                continue

            quote_date_str, _ = _parse_excel_date_strict(rec.get("報價日期") or rec.get("quote_date"))
            if not quote_date_str:
                continue

            customer_name = _clean_cell_str(rec.get("客戶名稱") or rec.get("customer_name")) or "未命名客戶"
            contact_name = _clean_cell_str(rec.get("聯絡人") or rec.get("contact_name"))
            spec = _clean_cell_str(rec.get("規格") or rec.get("型號") or rec.get("model_no")) or "(無規格名稱)"
            project_name = _clean_cell_str(rec.get("專案名稱") or rec.get("project_name"))

            if customer_name not in cust_info_cache:
                cid = _upsert_scoped_customer_in_conn(cursor, {
                    "name": customer_name,
                    "owner_sales": target_sales,
                    "contact_name": contact_name,
                })
                c_row = cursor.execute(
                    "SELECT tax_id, phone, fax, address, payment_terms FROM customer_master WHERE id = ?",
                    (cid,)
                ).fetchone()
                cust_info_cache[customer_name] = dict(c_row) if c_row else {}

            prod_row = cursor.execute(
                "SELECT id, dealer_price FROM product_master WHERE UPPER(model_no) = UPPER(?)",
                (spec,)
            ).fetchone()
            if not prod_row:
                cursor.execute(
                    "INSERT INTO product_master (model_no, spec, list_price, dealer_price, is_order_item) VALUES (?, ?, 0, 0, 0)",
                    (spec, spec)
                )
                std_dealer_price = 0.0
            else:
                std_dealer_price = float(prod_row["dealer_price"] or 0.0)

            if original_id not in header_id_map:
                parts = original_id.rsplit("-", 2)
                if len(parts) == 3 and parts[1].isdigit() and parts[2].isdigit():
                    prefix, seq_num, rev_num = parts[0], int(parts[1]), int(parts[2])
                else:
                    prefix, seq_num, rev_num = original_id, 1, 0

                c_meta = cust_info_cache.get(customer_name, {})
                valid_date_str = f"{quote_date_str[:4]}-12-31"
                cursor.execute("""
                INSERT INTO quotation_header (
                    quote_no, prefix, sequence, revision, sales_name, quote_date, valid_date,
                    customer_name, tax_id, contact_name, phone, fax, delivery_address,
                    payment_terms, project_name, project_type, subtotal, tax_rate,
                    tax_amount, grand_total, status, is_latest, is_deleted, source_type
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '不適用折讓', 0, 5.0, 0, 0, '追蹤中', 1, 0, 'LEGACY_IMPORT');
                """, (
                    original_id, prefix, seq_num, rev_num, target_sales, quote_date_str, valid_date_str,
                    customer_name, c_meta.get("tax_id", ""), contact_name, c_meta.get("phone", ""),
                    c_meta.get("fax", ""), c_meta.get("address", ""), c_meta.get("payment_terms", ""),
                    project_name
                ))
                header_id_map[original_id] = int(cursor.lastrowid or 0)
                item_index_counter[original_id] = 0
                success_count += 1
                logs.append(f"[匯入] 報價單：{original_id}（{customer_name}）")

            hdr_id = header_id_map[original_id]
            item_index_counter[original_id] += 1
            item_idx = item_index_counter[original_id]

            qty = _parse_excel_number(rec.get("數量/EA") if "數量/EA" in rec else rec.get("數量"))
            qty = qty if qty >= 0 else 0.0
            unit_price = _parse_excel_number(rec.get("單價") or rec.get("final_unit_price"))
            row_sub = _parse_excel_number(rec.get("小計") or rec.get("row_subtotal"))
            if row_sub == 0 and unit_price > 0 and qty > 0:
                row_sub = unit_price * qty

            disc_val: Optional[float] = None
            raw_disc = _clean_cell_str(rec.get("實際折數") or rec.get("discount_pct"))
            if raw_disc and raw_disc != "-":
                try:
                    d_float = float(raw_disc.replace("%", "").replace(",", "").strip())
                    if 0 < d_float < 1.0:
                        d_float *= 100.0
                    disc_val = round(d_float, 2)
                except ValueError:
                    disc_val = None

            p_delivery = _clean_cell_str(rec.get("交期") or rec.get("note_lead_time"))
            p_notes = _clean_cell_str(rec.get("說明事項"))
            if p_notes in ("1", "1.0"):
                p_notes = ""
            elif p_notes:
                p_notes = re.sub(r"[。，;；,\s]*\d+[\.、)](?!\d)\s*", " / ", p_notes).strip(" /")
            remark_parts = [p for p in (p_delivery, p_notes) if p]
            combined_remark = " / ".join(remark_parts)

            cursor.execute("""
            INSERT INTO quotation_item (
                header_id, quote_no, item_index, model_no, spec, dealer_price,
                discount_pct, expected_price, final_unit_price, quantity,
                row_subtotal, note_lead_time
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?);
            """, (
                hdr_id, original_id, item_idx, spec, spec, std_dealer_price,
                disc_val, unit_price, unit_price, qty, row_sub, combined_remark
            ))

        # 重新統計每張新建報價單之未稅小計、稅額與含稅總計
        for h_id in header_id_map.values():
            sub_row = cursor.execute(
                "SELECT COALESCE(SUM(row_subtotal), 0) AS total_sub FROM quotation_item WHERE header_id = ?",
                (h_id,)
            ).fetchone()
            sub_amt = float(sub_row["total_sub"] or 0.0)
            tax_amt = float(round(sub_amt * 0.05))
            grand_amt = sub_amt + tax_amt
            cursor.execute(
                "UPDATE quotation_header SET subtotal = ?, tax_amount = ?, grand_total = ? WHERE id = ?",
                (sub_amt, tax_amt, grand_amt, h_id)
            )

        conn.commit()
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()

    return {
        "status": "success",
        "sales_name": target_sales,
        "customer_count": cust_imported,
        "product_new_count": prod_new,
        "product_update_count": prod_upd,
        "quote_imported_count": success_count,
        "skipped_count": len(skipped_quotes),
        "errors": errors_list,
        "logs": logs,
        "message": f"處理完畢！本次成功為【{target_sales}】寫入 {success_count} 張新報價單（略過既有單號 {len(skipped_quotes)} 張）。"
    }


if __name__ == "__main__":
    print("[data_access.py] 正在初始化士林電機 FA 資料庫...")
    init_database()
    print("[data_access.py] 資料庫建表與種子資料植入成功！")
