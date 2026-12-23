"""D1(REST) / 로컬 SQLite 공용 저장소 헬퍼.

- 운영: Cloudflare D1 HTTP API (CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID, D1_DATABASE_ID)
- 로컬 테스트: 환경변수 GSD_LOCAL_SQLITE=경로 를 주면 같은 SQL 을 SQLite 파일에 실행
"""
from __future__ import annotations

import os
import re
import sqlite3
from typing import Iterable, Sequence

# Cloudflare 계정 / D1 (비밀값 아님 — 공개 식별자)
DEFAULT_ACCOUNT_ID = "a7cd439be88426f1740276d189c61b0c"
DEFAULT_D1_DATABASE_ID = "1ef97744-1797-4f8e-b032-f264d6eb0a91"  # gold-signal-desk-db (env D1_DATABASE_ID 우선)

# Cloudflare D1 은 한 SQL 문에 바인딩 파라미터를 최대 100개까지만 허용한다.
# (초과 시 400 "too many SQL variables" / code 7500) — multi_insert 청크 크기를 이 한도에 맞춘다.
D1_MAX_BOUND_PARAMS = 100

_IDENT_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*$")


def _quote_ident(name: str) -> str:
    """테이블·컬럼 식별자 검증 후 인용 — 식별자는 코드 상수만 허용한다."""
    if not isinstance(name, str) or not _IDENT_RE.match(name):
        raise ValueError(f"invalid SQL identifier: {name!r}")
    return f'"{name}"'


def multi_insert_sql(table: str, columns: Sequence[str], row_count: int, ignore: bool = False) -> str:
    """다중 행 INSERT 문 — 값은 전부 `?` 파라미터 바인딩(문자열 결합 SQL 0건)."""
    cols = ", ".join(_quote_ident(c) for c in columns)
    row_ph = "(" + ", ".join("?" for _ in columns) + ")"
    verb = "INSERT OR IGNORE" if ignore else "INSERT OR REPLACE"
    return f"{verb} INTO {_quote_ident(table)} ({cols}) VALUES " + ", ".join(row_ph for _ in range(row_count)) + ";"


def insert_or_replace_sql(table: str, columns: Sequence[str], rows: Iterable[Sequence]) -> str:
    """(하위 호환 이름) 파라미터 바인딩 multi-row INSERT SQL — 값은 execute(sql, params) 로 전달한다."""
    rows = list(rows)
    return multi_insert_sql(table, columns, len(rows), ignore=False)


def insert_or_ignore_sql(table: str, columns: Sequence[str], rows: Iterable[Sequence]) -> str:
    rows = list(rows)
    return multi_insert_sql(table, columns, len(rows), ignore=True)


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
        cols = list(columns)
        if not cols:
            raise ValueError("multi_insert: columns 가 비어 있습니다")
        if len(cols) > D1_MAX_BOUND_PARAMS:
            raise ValueError(f"multi_insert: 컬럼 수({len(cols)})가 D1 바인딩 파라미터 한도({D1_MAX_BOUND_PARAMS})를 넘습니다")
        # D1 바인딩 파라미터 한도(문장당 100개)를 넘지 않도록 문장당 행 수를 자동으로 줄인다.
        step = max(1, min(int(chunk), D1_MAX_BOUND_PARAMS // len(cols)))
        total = 0
        for i in range(0, len(rows), step):
            part = rows[i:i + step]
            if not part:
                continue
            for row in part:
                if len(row) != len(cols):
                    raise ValueError(f"multi_insert: column/value length mismatch ({len(cols)} vs {len(row)})")
            sql = multi_insert_sql(table, cols, len(part), ignore=ignore)
            params = [v for row in part for v in row]
            self.execute(sql, params)
            total += len(part)
        return total

    def close(self):
        if self.conn is not None:
            self.conn.close()
