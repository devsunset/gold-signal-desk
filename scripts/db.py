"""D1(REST) / 로컬 SQLite 공용 저장소 헬퍼.

- 운영: Cloudflare D1 HTTP API (CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID, D1_DATABASE_ID)
- 로컬 테스트: 환경변수 GSD_LOCAL_SQLITE=경로 를 주면 같은 SQL 을 SQLite 파일에 실행
"""
from __future__ import annotations

import os
import sqlite3
from typing import Iterable, Sequence

# Cloudflare 계정 / D1 (비밀값 아님 — 공개 식별자)
DEFAULT_ACCOUNT_ID = "a7cd439be88426f1740276d189c61b0c"
DEFAULT_D1_DATABASE_ID = "1ef97744-1797-4f8e-b032-f264d6eb0a91"  # gold-signal-desk-db (env D1_DATABASE_ID 우선)


def sql_literal(v) -> str:
    if v is None:
        return "NULL"
    if isinstance(v, bool):
        return "1" if v else "0"
    if isinstance(v, (int, float)):
        if isinstance(v, float) and (v != v or v in (float("inf"), float("-inf"))):
            return "NULL"
        return repr(v) if isinstance(v, float) else str(int(v))
    s = str(v).replace("'", "''")
    return "'" + s + "'"


def insert_or_replace_sql(table: str, columns: Sequence[str], rows: Iterable[Sequence]) -> str:
    cols = ", ".join(f'"{c}"' for c in columns)
    vals = ",".join("(" + ",".join(sql_literal(v) for v in row) + ")" for row in rows)
    return f'INSERT OR REPLACE INTO "{table}" ({cols}) VALUES {vals};'


def insert_or_ignore_sql(table: str, columns: Sequence[str], rows: Iterable[Sequence]) -> str:
    cols = ", ".join(f'"{c}"' for c in columns)
    vals = ",".join("(" + ",".join(sql_literal(v) for v in row) + ")" for row in rows)
    return f'INSERT OR IGNORE INTO "{table}" ({cols}) VALUES {vals};'


class Store:
    def __init__(self, local_path: str | None = None):
        local_path = local_path or os.environ.get("GSD_LOCAL_SQLITE")
        self.local_path = local_path
        if local_path:
            self.conn = sqlite3.connect(local_path)
            self.conn.row_factory = sqlite3.Row
            return
        self.conn = None
        self.token = os.environ.get("CLOUDFLARE_API_TOKEN", "")
        self.account_id = os.environ.get("CLOUDFLARE_ACCOUNT_ID", DEFAULT_ACCOUNT_ID)
        self.database_id = os.environ.get("D1_DATABASE_ID", DEFAULT_D1_DATABASE_ID)
        if not self.token:
            raise RuntimeError("CLOUDFLARE_API_TOKEN 이 없습니다. 로컬 테스트는 GSD_LOCAL_SQLITE 를 지정하세요.")
        if not self.database_id:
            raise RuntimeError("D1_DATABASE_ID 가 비어 있습니다.")
        self.base = (f"https://api.cloudflare.com/client/v4/accounts/{self.account_id}"
                     f"/d1/database/{self.database_id}/query")
        self.headers = {"Authorization": f"Bearer {self.token}", "Content-Type": "application/json"}
        self._client = None

    def _get_client(self):
        if self._client is None:
            import httpx
            self._client = httpx.Client(headers=self.headers, timeout=60)
        return self._client

    def query(self, sql: str, params: Sequence | None = None) -> list[dict]:
        if self.conn is not None:
            cur = self.conn.execute(sql, tuple(params or ()))
            rows = [dict(r) for r in cur.fetchall()]
            self.conn.commit()
            return rows
        c = self._get_client()
        r = c.post(self.base, json={"sql": sql, "params": list(params or [])})
        data = r.json()
        if r.status_code >= 400 or not data.get("success"):
            raise RuntimeError(f"D1 query failed {r.status_code}: {str(data.get('errors') or data)[:400]}")
        res = data.get("result") or []
        if not res:
            return []
        return res[0].get("results") or []

    def execute(self, sql: str, params: Sequence | None = None) -> None:
        if self.conn is not None:
            self.conn.execute(sql, tuple(params or ()))
            self.conn.commit()
            return
        c = self._get_client()
        r = c.post(self.base, json={"sql": sql, "params": list(params or [])})
        data = r.json()
        if r.status_code >= 400 or not data.get("success"):
            raise RuntimeError(f"D1 execute failed {r.status_code}: {str(data.get('errors') or data)[:400]}")

    def execute_many(self, statements: Sequence[str]) -> int:
        n = 0
        for sql in statements:
            self.execute(sql)
            n += 1
        return n

    def multi_insert(self, table: str, columns: Sequence[str], rows: Iterable[Sequence], chunk: int = 40,
                     ignore: bool = False) -> int:
        rows = list(rows)
        total = 0
        for i in range(0, len(rows), chunk):
            part = rows[i:i + chunk]
            sql = (insert_or_ignore_sql if ignore else insert_or_replace_sql)(table, columns, part)
            self.execute(sql)
            total += len(part)
        return total

    def close(self):
        if self.conn is not None:
            self.conn.close()
