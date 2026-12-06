"""从 demo.db 统计低基数列的值域画像，生成 scout 侧提示词常量（FR-102 元数据发布）。

用法：
    python scripts/gen-value-dictionary.py
    python scripts/gen-value-dictionary.py --db other.db --out apps/scout/lib/value-dictionary.ts

设计边界（对应 PRD FR-102 修订）：
- 只输出「列的取值集合 + 频次 + 数值范围」，不是数据行样本，不含个体记录；
- 技术编码列（source_code / resource_id / raw_json_file）只输出禁查提示，不输出任何值；
- 高基数列（resource_name / description / field_list 等）只输出高频机构名 provider，
  用于让 LLM 知道机构命名格式；不输出具体资源名称；
- 生成物为 TS 常量，由外网斥候静态注入，域 1 进程永远不直接读取 demo.db。
"""
from __future__ import annotations

import argparse
import json
import sqlite3
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent

# 低基数枚举列：distinct <= MAX_ENUM 时列出全部取值及频次。
MAX_ENUM = 30
ENUM_COLS: dict[str, list[str]] = {
    "users": ["city"],
    "gov_resources": [
        "source_type", "data_type", "open_type", "open_type_desc",
        "region", "update_frequency", "crawl_status",
    ],
    "gov_fields": ["data_type", "open_type", "region", "crawl_status"],
}
RANGE_COLS: dict[str, list[str]] = {
    "gov_resources": ["data_volume", "field_count"],
}
TOP_COLS: dict[str, list[str]] = {
    "gov_resources": ["provider"],
}
TOP_N = 8
FORBIDDEN_COLS = ["source_code", "resource_id", "raw_json_file"]


def quote(value: object) -> str:
    """转义为 TS 模板字符串中可安全出现的文本。"""
    return str(value).replace("`", "\\`").replace("${", "\\${")


def enum_lines(conn: sqlite3.Connection, table: str, col: str) -> list[str]:
    total = conn.execute(f"SELECT COUNT(*) FROM {table}").fetchone()[0]
    rows = conn.execute(
        f"SELECT {col} AS v, COUNT(*) AS n FROM {table} GROUP BY {col} ORDER BY n DESC"
    ).fetchall()
    distinct = len(rows)
    if distinct > MAX_ENUM:
        return []
    parts = []
    for v, n in rows:
        label = "（空值）" if v is None else quote(v)
        parts.append(f"{label}({n})")
    suffix = f"  ← 仅此 {distinct} 值" if distinct <= 12 else f"  ← 共 {distinct} 值"
    return [f"{table}.{col}：{' / '.join(parts)}{suffix}（总行数 {total}）"]


def range_lines(conn: sqlite3.Connection, table: str, col: str) -> list[str]:
    row = conn.execute(f"SELECT MIN({col}), MAX({col}) FROM {table}").fetchone()
    if row[0] is None:
        return []
    return [f"{table}.{col}：{row[0]} ~ {row[1]}"]


def top_lines(conn: sqlite3.Connection, table: str, col: str) -> list[str]:
    rows = conn.execute(
        f"SELECT {col} AS v, COUNT(*) AS n FROM {table} "
        f"WHERE {col} IS NOT NULL GROUP BY {col} ORDER BY n DESC LIMIT {TOP_N}"
    ).fetchall()
    parts = [f"{quote(v)}({n})" for v, n in rows]
    return [f"{table}.{col} 高频值：{' / '.join(parts)}"]


def build(db_path: Path) -> str:
    if not db_path.exists():
        raise SystemExit(f"数据库不存在：{db_path}，请先运行 pnpm seed-demo 与 python scripts/import-gov-catalog.py")
    conn = sqlite3.connect(db_path)
    out: list[str] = ["【值域字典】低基数列统计画像，非数据行、不含个体记录"]
    for table, cols in ENUM_COLS.items():
        out.append(f"[{table}]")
        for col in cols:
            out.extend(enum_lines(conn, table, col))
    for table, cols in RANGE_COLS.items():
        out.append(f"[{table} 数值范围]")
        for col in cols:
            out.extend(range_lines(conn, table, col))
    for table, cols in TOP_COLS.items():
        out.append(f"[{table} 高频取值]")
        for col in cols:
            out.extend(top_lines(conn, table, col))
    out.append("[禁查列] " + " / ".join(FORBIDDEN_COLS) + "：技术编码列，含长数字串会被出口脱敏改写，不得查询或展示")
    conn.close()
    return "\n".join(out)


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--db", default=str(ROOT / "demo.db"), help="SQLite 数据库路径")
    parser.add_argument(
        "--out",
        default=str(ROOT / "apps/scout/lib/value-dictionary.ts"),
        help="生成的 TS 常量路径",
    )
    args = parser.parse_args()

    text = build(Path(args.db).resolve())
    lines = [json.dumps(line, ensure_ascii=False) for line in text.split("\n")]
    body = ",\n  ".join(lines)
    ts = (
        "/** 由 scripts/gen-value-dictionary.py 自动生成，请勿手工编辑。\n"
        " *  内容仅为低基数列的值域统计画像（枚举值 + 频次 + 数值范围），\n"
        " *  按 PRD FR-102 定义属元数据发布，不构成数据行样本。 */\n"
        "export const VALUE_DICTIONARY = [\n  " + body + ",\n].join('\\n');\n"
    )
    out = Path(args.out)
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(ts, encoding="utf-8")
    print(f"已生成 {out}（{len(text.splitlines())} 行，{len(text.encode('utf-8'))} 字节）")


if __name__ == "__main__":
    main()
