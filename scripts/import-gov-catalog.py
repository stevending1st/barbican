#!/usr/bin/env python3
"""导入「浙江省政务数据资源目录-字段清单.xlsx」到 SQLite。

用法：
    python scripts/import-gov-catalog.py [--xlsx PATH] [--db PATH]

默认：
    xlsx = C:\\Users\\lenovo\\Downloads\\浙江省政务数据资源目录-字段清单.xlsx
    db   = <repo_root>/demo.db

设计说明：
- 只新建 gov_resources / gov_fields 两张表，不改动 users 表（PRD 演示资产）。
- 列名为英文 snake_case，映射关系见 RESOURCE_COLS / FIELD_COLS 的中文注释。
- 可重复运行：每次先 DROP 再建表，保证导入幂等。
- 源 xlsx 的 dimension 元数据损坏（read_only 模式只能读到 A1），
  因此必须用 openpyxl 普通模式加载（Pandas/read_only 均不可靠）。
- 输出列保留单元格原文写法，仅去除首尾空白；不做数值/日期格式化。
"""
from __future__ import annotations

import argparse
import sqlite3
import sys
from pathlib import Path

from openpyxl import load_workbook

DEFAULT_XLSX = r"C:\Users\lenovo\Downloads\浙江省政务数据资源目录-字段清单.xlsx"

# (英文列名, SQLite 类型, 中文表头注释)
RESOURCE_COLS = [
    ("seq", "INTEGER", "序号"),
    ("source_code", "TEXT", "数据源编码"),
    ("resource_id", "TEXT", "资源ID"),
    ("resource_name", "TEXT", "数据资源名称"),
    ("provider", "TEXT", "提供方"),
    ("description", "TEXT", "数据描述"),
    ("notes", "TEXT", "数据说明"),
    ("source_type", "TEXT", "来源类型"),
    ("data_type", "TEXT", "数据类型"),
    ("open_type", "TEXT", "开放类型"),
    ("open_type_desc", "TEXT", "开放类型说明"),
    ("region", "TEXT", "所属地区"),
    ("update_cycle_days", "TEXT", "更新周期(天)"),
    ("update_frequency", "TEXT", "更新频率"),
    ("data_volume", "INTEGER", "数据量(条)"),
    ("raw_json_file", "TEXT", "原始JSON文件"),
    ("crawl_status", "TEXT", "采集状态"),
    ("error_message", "TEXT", "错误信息"),
    ("field_count", "INTEGER", "字段数量"),
    ("field_list", "TEXT", "字段清单"),
]

FIELD_COLS = [
    ("seq", "INTEGER", "序号"),
    ("source_code", "TEXT", "数据源编码"),
    ("resource_name", "TEXT", "数据资源名称"),
    ("provider", "TEXT", "提供方"),
    ("region", "TEXT", "所属地区"),
    ("data_type", "TEXT", "数据类型"),
    ("open_type", "TEXT", "开放类型"),
    ("field_count", "INTEGER", "字段数量"),
    ("field_list_cn", "TEXT", "字段清单"),
    ("field_list_split", "TEXT", "字段清单(分列)"),
    ("crawl_status", "TEXT", "抓取状态"),
]

SHEET_RESOURCE = "政务数据资源目录"
SHEET_FIELD = "字段清单"


def clean(v):
    """去首尾空白；空串归一为 None；其余保留原文（不做数值/日期换算）。"""
    if v is None:
        return None
    if isinstance(v, str):
        s = v.strip()
        return s if s else None
    return v


def assert_header(ws, cols, sheet_name):
    header = [c.value for c in ws[1]]
    expected = [zh for _, _, zh in cols]
    if header != expected:
        raise SystemExit(
            f"表头不匹配（{sheet_name}）：\n  实际: {header}\n  期望: {expected}"
        )


def create_table(conn, name, cols):
    conn.execute(f"DROP TABLE IF EXISTS {name}")
    defs = ", ".join(f'"{en}" {typ}' for en, typ, _ in cols)
    conn.execute(f"CREATE TABLE {name} ({defs})")


def import_sheet(conn, ws, table, cols):
    assert_header(ws, cols, ws.title)
    placeholders = ", ".join("?" for _ in cols)
    sql = f'INSERT INTO {table} VALUES ({placeholders})'
    batch = []
    count = 0
    for row in ws.iter_rows(min_row=2, values_only=True):
        # 跳过整行空白
        if all(v is None or (isinstance(v, str) and not v.strip()) for v in row):
            continue
        batch.append(tuple(clean(v) for v in row[:len(cols)]))
        if len(batch) >= 1000:
            conn.executemany(sql, batch)
            count += len(batch)
            batch.clear()
    if batch:
        conn.executemany(sql, batch)
        count += len(batch)
    return count


def main():
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--xlsx", default=DEFAULT_XLSX, help="源 xlsx 路径")
    ap.add_argument("--db", default=None, help="目标 SQLite 路径（默认 <repo_root>/demo.db）")
    args = ap.parse_args()

    xlsx = Path(args.xlsx)
    if not xlsx.is_file():
        raise SystemExit(f"源文件不存在: {xlsx}")

    if args.db:
        db = Path(args.db)
    else:
        db = Path(__file__).resolve().parent.parent / "demo.db"

    print(f"[import] 源: {xlsx}")
    print(f"[import] 库: {db}")

    # 普通模式加载：xlsx 的 dimension 元数据损坏，read_only 读不到数据。
    wb = load_workbook(xlsx, read_only=False, data_only=True)
    try:
        missing = [s for s in (SHEET_RESOURCE, SHEET_FIELD) if s not in wb.sheetnames]
        if missing:
            raise SystemExit(f"缺少 sheet: {missing}；实际: {wb.sheetnames}")

        conn = sqlite3.connect(db)
        try:
            conn.execute("PRAGMA journal_mode=DELETE")  # 避免留下 -wal/-shm
            with conn:
                create_table(conn, "gov_resources", RESOURCE_COLS)
                create_table(conn, "gov_fields", FIELD_COLS)
                n1 = import_sheet(conn, wb[SHEET_RESOURCE], "gov_resources", RESOURCE_COLS)
                n2 = import_sheet(conn, wb[SHEET_FIELD], "gov_fields", FIELD_COLS)
                conn.execute(
                    "CREATE INDEX idx_gov_resources_source_code ON gov_resources (source_code)"
                )
                conn.execute(
                    "CREATE INDEX idx_gov_resources_name ON gov_resources (resource_name)"
                )
                conn.execute(
                    "CREATE INDEX idx_gov_fields_source_code ON gov_fields (source_code)"
                )
        finally:
            conn.close()
    finally:
        wb.close()

    print(f"[import] gov_resources: {n1} 行")
    print(f"[import] gov_fields:    {n2} 行")
    print("[import] 完成（users 表未改动）")


if __name__ == "__main__":
    main()
