# -*- coding: utf-8 -*-
from pathlib import Path

import data_access
import server


def test_pwa_customer_custom_quote_prefix_and_next_seq(tmp_path):
    old_db = data_access.DEFAULT_DB_FILE
    test_db = tmp_path / "test_prefix_pwa.db"
    data_access.DEFAULT_DB_FILE = test_db
    try:
        data_access.init_database(test_db)

        req = server.QuotationCustomerSaveRequest(
            name="測試客戶A公司",
            owner_sales="測試業務A",
            tax_id="12345678",
            contact_name="林經理",
            custom_quote_prefix="測試A-1208",
        )
        res = server.api_save_quotation_customer(req)
        assert res["status"] == "success"

        custs = server.api_get_customers(sales_name="測試業務A")
        target = next(c for c in custs if c["name"] == "測試客戶A公司")
        assert target["custom_quote_prefix"] == "測試A_1208"

        # 改為無連字號之完整固定前綴並儲存
        req_fixed = server.QuotationCustomerSaveRequest(
            name="測試客戶A公司",
            owner_sales="測試業務A",
            tax_id="12345678",
            contact_name="林經理",
            custom_quote_prefix="測試A1208",
        )
        server.api_save_quotation_customer(req_fixed)
        custs_fixed = server.api_get_customers(sales_name="測試業務A")
        target_fixed = next(c for c in custs_fixed if c["name"] == "測試客戶A公司")
        assert target_fixed["custom_quote_prefix"] == "測試A1208"

        # 不傳 custom_quote_prefix (None) 進行更新時應保留原有固定前綴
        req_keep = server.QuotationCustomerSaveRequest(
            name="測試客戶A公司",
            owner_sales="測試業務A",
            tax_id="87654321",
        )
        server.api_save_quotation_customer(req_keep)
        custs_after = server.api_get_customers(sales_name="測試業務A")
        target_after = next(c for c in custs_after if c["name"] == "測試客戶A公司")
        assert target_after["custom_quote_prefix"] == "測試A1208"
        assert target_after["tax_id"] == "87654321"

        # 驗證 /api/quotations/next-seq 依固定前綴回傳正確流水號
        seq_empty = server.api_get_next_quotation_seq(prefix="測試A1208", sales_name="測試業務A")
        assert seq_empty["next_seq"] == 1

        data_access.save_quotation(
            {
                "sales_name": "測試業務A",
                "prefix": "測試A1208",
                "quote_date": "2026-12-09",
                "customer_name": "測試客戶A公司",
            },
            [{"model_no": "SS2-043-1.5K", "spec": "變頻器", "quantity": 1, "final_unit_price": 1000}],
        )
        seq_next = server.api_get_next_quotation_seq(prefix="測試A1208", sales_name="測試業務A")
        assert seq_next["next_seq"] == 2
    finally:
        data_access.DEFAULT_DB_FILE = old_db


def test_pwa_manual_mode_latest_seq_and_duplicate_prompt(tmp_path):
    old_db = data_access.DEFAULT_DB_FILE
    test_db = tmp_path / "test_manual_pwa.db"
    data_access.DEFAULT_DB_FILE = test_db
    try:
        data_access.init_database(test_db)

        # 1. 檢查 /api/quotations/next-seq 路由順序未被 /api/quotations/{quote_no} 遮蔽
        route_paths = [getattr(r, "path", "") for r in server.app.routes]
        assert route_paths.index("/api/quotations/next-seq") < route_paths.index("/api/quotations/{quote_no}")

        # 2. 手動模式建立 001-00 與 003-00，並建立一筆垃圾桶單 004-00
        def _mk_req(seq, rev=0):
            return server.QuotationCreate(
                prefix="測試A1208",
                sequence=seq,
                revision=rev,
                manual_mode=True,
                sales_name="測試業務A",
                quote_date="2026-12-10",
                valid_date="2027-01-09",
                customer_name="測試客戶A公司",
                items=[
                    server.QuotationItemCreate(
                        model_no="SS2-043-1.5K",
                        spec="變頻器",
                        quantity=1,
                        final_unit_price=1000,
                        row_subtotal=1000,
                    )
                ],
            )

        res1 = server.api_save_quotation(_mk_req(1, 0))
        assert res1["quote_no"] == "測試A1208-001-00"
        res3 = server.api_save_quotation(_mk_req(3, 0))
        assert res3["quote_no"] == "測試A1208-003-00"
        res4 = server.api_save_quotation(_mk_req(4, 0))
        assert res4["quote_no"] == "測試A1208-004-00"
        assert server.api_delete_quotation("測試A1208-004-00")["status"] == "success"

        # 3. next-seq 應排除垃圾桶 004 並建議最新可用 4
        seq_res = server.api_get_next_quotation_seq(prefix="測試A1208", sales_name="測試業務A")
        assert seq_res["next_seq"] == 4

        # 4. 手動模式重複提交已存在的 測試A1208-001-00 -> 應回傳 409 與維持原前綴之建議單號
        dup_resp = server.api_save_quotation(_mk_req(1, 0))
        assert dup_resp.status_code == 409
        import json
        dup_body = json.loads(dup_resp.body.decode("utf-8"))
        assert dup_body["code"] == "DUPLICATE_QUOTE_NO"
        assert dup_body["existing_quote_no"] == "測試A1208-001-00"
        assert dup_body["prefix"] == "測試A1208"
        assert dup_body["suggested_sequence"] == 4
        assert dup_body["suggested_revision"] == 0
        assert dup_body["suggested_quote_no"] == "測試A1208-004-00"

        # 5. 使用建議可用流水號直接完成存檔（自動清理垃圾桶 004 殘留列）
        res_ok = server.api_save_quotation(_mk_req(dup_body["suggested_sequence"], dup_body["suggested_revision"]))
        assert res_ok["quote_no"] == "測試A1208-004-00"
        assert server.api_get_quotation("測試A1208-001-00") is not None
        assert server.api_get_quotation("測試A1208-004-00") is not None
    finally:
        data_access.DEFAULT_DB_FILE = old_db


if __name__ == "__main__":
    import tempfile
    with tempfile.TemporaryDirectory() as td:
        test_pwa_customer_custom_quote_prefix_and_next_seq(Path(td))
    with tempfile.TemporaryDirectory() as td2:
        test_pwa_manual_mode_latest_seq_and_duplicate_prompt(Path(td2))
    print("[OK] test_pwa_customer_custom_quote_prefix_and_next_seq passed")
    print("[OK] test_pwa_manual_mode_latest_seq_and_duplicate_prompt passed")
