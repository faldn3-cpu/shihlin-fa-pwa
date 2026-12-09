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
            name="台瓷自動化工業(股)公司",
            owner_sales="曾維崧",
            tax_id="12345678",
            contact_name="林經理",
            custom_quote_prefix="台瓷-1208",
        )
        res = server.api_save_quotation_customer(req)
        assert res["status"] == "success"

        custs = server.api_get_customers(sales_name="曾維崧")
        target = next(c for c in custs if c["name"] == "台瓷自動化工業(股)公司")
        assert target["custom_quote_prefix"] == "台瓷_1208"

        # 改為無連字號之完整固定前綴並儲存
        req_fixed = server.QuotationCustomerSaveRequest(
            name="台瓷自動化工業(股)公司",
            owner_sales="曾維崧",
            tax_id="12345678",
            contact_name="林經理",
            custom_quote_prefix="台瓷1208",
        )
        server.api_save_quotation_customer(req_fixed)
        custs_fixed = server.api_get_customers(sales_name="曾維崧")
        target_fixed = next(c for c in custs_fixed if c["name"] == "台瓷自動化工業(股)公司")
        assert target_fixed["custom_quote_prefix"] == "台瓷1208"

        # 不傳 custom_quote_prefix (None) 進行更新時應保留原有固定前綴
        req_keep = server.QuotationCustomerSaveRequest(
            name="台瓷自動化工業(股)公司",
            owner_sales="曾維崧",
            tax_id="87654321",
        )
        server.api_save_quotation_customer(req_keep)
        custs_after = server.api_get_customers(sales_name="曾維崧")
        target_after = next(c for c in custs_after if c["name"] == "台瓷自動化工業(股)公司")
        assert target_after["custom_quote_prefix"] == "台瓷1208"
        assert target_after["tax_id"] == "87654321"

        # 驗證 /api/quotations/next-seq 依固定前綴回傳正確流水號
        seq_empty = server.api_get_next_quotation_seq(prefix="台瓷1208", sales_name="曾維崧")
        assert seq_empty["next_seq"] == 1

        data_access.save_quotation(
            {
                "sales_name": "曾維崧",
                "prefix": "台瓷1208",
                "quote_date": "2026-12-09",
                "customer_name": "台瓷自動化工業(股)公司",
            },
            [{"model_no": "SS2-043-1.5K", "spec": "變頻器", "quantity": 1, "final_unit_price": 1000}],
        )
        seq_next = server.api_get_next_quotation_seq(prefix="台瓷1208", sales_name="曾維崧")
        assert seq_next["next_seq"] == 2
    finally:
        data_access.DEFAULT_DB_FILE = old_db


if __name__ == "__main__":
    import tempfile
    with tempfile.TemporaryDirectory() as td:
        test_pwa_customer_custom_quote_prefix_and_next_seq(Path(td))
    print("[OK] test_pwa_customer_custom_quote_prefix_and_next_seq passed")
