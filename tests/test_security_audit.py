"""R4 정적 보안 감사 회귀 테스트 (표준 라이브러리만 사용).

- Pages Functions 의 D1 쿼리: prepare() 안에 템플릿 보간/${}·문자열 결합 SQL 0건
- Python 파이프라인: f-string SQL 은 화이트리스트(고정 컬럼 목록의 식별자 조립)만 허용, 값은 전부 ? 바인딩
- scripts/db.py multi_insert: 값 문자열 결합(sql_literal) 제거 → ? 파라미터 바인딩 100%
- public/_headers: CSP·보안 헤더 정합성(외부 폰트 cdn.jsdelivr.net 허용, script unsafe-inline 금지)
- public/app.js: news 링크는 esc(safeUrl(...))만, safeUrl 은 http/https 스킴만 허용
"""
from __future__ import annotations

import re
import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "scripts"))


def read(rel: str) -> str:
    return (ROOT / rel).read_text(encoding="utf-8")


class TestSqlInjectionAudit(unittest.TestCase):
    def test_functions_js_prepare_has_no_string_interpolation(self):
        files = list((ROOT / "functions").rglob("*.js"))
        self.assertGreaterEqual(len(files), 10)
        offenders = []
        for f in files:
            text = f.read_text(encoding="utf-8")
            # prepare( ... ) 첫 인자가 문자열/템플릿 리터럴인 경우만 검사
            for m in re.finditer(r"prepare\(\s*(['\"`])", text):
                quote = m.group(1)
                # 대응하는 닫는 따옴표까지(이스케이프 없음 가정 — 코드에 이스케이프 따옴표 없음)
                end = text.find(quote, m.end())
                sql = text[m.end():end] if end != -1 else text[m.end():m.end() + 400]
                if "${" in sql or "' +" in sql or '" +' in sql:
                    offenders.append(f"{f.relative_to(ROOT)}: {sql[:80]!r}")
        self.assertEqual(offenders, [], f"SQL 문자열 결합 발견: {offenders}")

    def test_functions_js_queries_with_placeholders_bind_params(self):
        """`?` 자리표시자가 있는 prepare 는 반드시 .bind( 로 값을 넘긴다."""
        offenders = []
        for f in (ROOT / "functions").rglob("*.js"):
            text = f.read_text(encoding="utf-8")
            for m in re.finditer(r"prepare\(", text):
                # prepare( ... ) 호출 끝까지 대략 추적(다음 .bind / .all / .first / .run 전까지)
                tail = text[m.end():m.end() + 900]
                # prepare 문자열 인자 안의 ? 개수만 본다
                sm = re.match(r"\s*(['\"`])", tail)
                if not sm:
                    continue
                q = sm.group(1)
                end = tail.find(q, sm.end())
                sql = tail[sm.end():end] if end != -1 else ""
                if "?" in sql and ".bind(" not in tail[:end + 300]:
                    offenders.append(f"{f.relative_to(ROOT)}: {sql[:70]!r}")
        self.assertEqual(offenders, [], f"파라미터 바인딩 누락 의심: {offenders}")

    def test_python_fstring_sql_interpolation_is_identifier_only(self):
        allowed_exprs = {
            "', '.join(cols)",
            "', '.join(['?'] * len(cols))",
            "sets",
            "table",
        }
        offenders = []
        for f in sorted((ROOT / "scripts").glob("*.py")):
            for lineno, line in enumerate(f.read_text(encoding="utf-8").splitlines(), 1):
                if not re.search(r"\bf[\"']", line):
                    continue
                if not re.search(r"\b(SELECT|INSERT|UPDATE|DELETE)\b", line):
                    continue
                exprs = re.findall(r"\{([^{}]+)\}", line)
                for e in exprs:
                    if e.strip() not in allowed_exprs:
                        offenders.append(f"{f.name}:{lineno}: {{{e}}} :: {line.strip()[:90]}")
        self.assertEqual(offenders, [], f"허용되지 않은 SQL f-string 보간: {offenders}")

    def test_python_no_string_built_sql_values(self):
        """sql_literal 로 값을 SQL 텍스트에 박아 넣는 경로가 사라졌는지 확인."""
        db_src = read("scripts/db.py")
        self.assertNotIn("def sql_literal", db_src)
        self.assertIn("def multi_insert_sql", db_src)
        # multi_insert_sql 은 각 행을 (?, ?, ...) 플레이스홀더로만 만든다
        self.assertIn('", ".join("?" for _ in columns)', db_src)
        # 다른 스크립트가 sql_literal 을 쓰지 않는다
        for f in (ROOT / "scripts").glob("*.py"):
            if f.name == "db.py":
                continue
            self.assertNotIn("sql_literal", f.read_text(encoding="utf-8"), f.name)

    def test_db_multi_insert_sql_placeholders_and_identifier_guard(self):
        import db

        sql = db.multi_insert_sql("news", ["url_hash", "title"], 2)
        self.assertTrue(sql.startswith('INSERT OR REPLACE INTO "news" ("url_hash", "title") VALUES '))
        self.assertEqual(sql.count("?"), 4)
        self.assertNotIn("'", sql)
        sql_ign = db.multi_insert_sql("news", ["url_hash"], 1, ignore=True)
        self.assertTrue(sql_ign.startswith("INSERT OR IGNORE INTO"))
        for bad in ('news; DROP TABLE x', 'news"', "1bad", "a b", ""):
            with self.assertRaises(ValueError):
                db.multi_insert_sql(bad, ["a"], 1)
        with self.assertRaises(ValueError):
            db.multi_insert_sql("news", ["bad col"], 1)

    def test_db_multi_insert_respects_d1_bound_parameter_limit(self):
        """D1 은 문장당 바인딩 파라미터 100개 제한 — multi_insert 가 문장당 파라미터를 한도 이하로 나눈다."""
        import db

        store = db.Store(local_path=":memory:")
        store.conn.execute("CREATE TABLE t (a INTEGER, b INTEGER, c INTEGER, d INTEGER)")
        calls = []
        orig_execute = store.execute

        def spy(sql, params=None):
            calls.append((sql.count("?"), len(params or [])))
            return orig_execute(sql, params)

        store.execute = spy
        rows = [[i, i, i, i] for i in range(60)]
        n = store.multi_insert("t", ["a", "b", "c", "d"], rows, chunk=60)
        self.assertEqual(n, 60)
        self.assertGreater(len(calls), 1)
        for placeholders, nparams in calls:
            self.assertLessEqual(nparams, db.D1_MAX_BOUND_PARAMS)
            self.assertEqual(placeholders, nparams)
        self.assertEqual(store.conn.execute("SELECT COUNT(*) c FROM t").fetchone()["c"], 60)
        store.close()

    def test_db_multi_insert_roundtrip_escapes_hostile_news_title(self):
        """적대적 뉴스 제목(작은따옴표·SQL 구문)도 값으로만 저장된다."""
        import db

        store = db.Store(local_path=":memory:")
        store.conn.execute("CREATE TABLE news (url_hash TEXT, title TEXT)")
        hostile = "Gold'); DROP TABLE news; --"
        n = store.multi_insert("news", ["url_hash", "title"], [["h1", hostile], ["h2", "ok"]])
        self.assertEqual(n, 2)
        rows = store.conn.execute("SELECT url_hash, title FROM news ORDER BY url_hash").fetchall()
        self.assertEqual([(r["url_hash"], r["title"]) for r in rows], [("h1", hostile), ("h2", "ok")])
        store.close()


class TestXssStaticAudit(unittest.TestCase):
    def test_news_links_use_esc_and_safe_url(self):
        app = read("public/app.js")
        hrefs = re.findall(r'href="\$\{([^}]+)\}"', app)
        self.assertGreaterEqual(len(hrefs), 3)
        for expr in hrefs:
            self.assertEqual(expr.strip(), "esc(safeUrl(n.link))", f"예상치 못한 href 보간: {expr}")
        # safeUrl 은 http/https 만 허용
        self.assertRegex(app, r"function safeUrl\(u\) \{[^}]*\^https\?:\\/\\/")
        self.assertIn("return /^https?:\\/\\//i.test(s) ? s : '#';", app)
        # javascript: / data: 스킴은 safeUrl 단계에서 차단됨(정규식 시뮬레이션)
        import re as _re
        pat = _re.compile(r"^https?://", _re.I)
        for bad in ("javascript:alert(1)", "JaVaScRiPt:alert(1)", "data:text/html,<script>", "vbscript:x", "//evil.com", "file:///etc/passwd", "java\nscript:alert(1)"):
            s = bad.strip()
            self.assertFalse(bool(pat.match(s)), bad)
        self.assertTrue(bool(pat.match(" https://ok.example/x ".strip())))
        self.assertTrue(bool(pat.match("http://ok.example/x")))

    def test_news_fields_are_escaped_in_render(self):
        app = read("public/app.js")
        # 뉴스 제목·원제·출처·요약·키워드·news_meta 카운트
        for needle in (
            '${esc(main)}',
            '${esc(orig)}',
            '${esc(n.source',
            '${esc(n.summary)}',
            '${esc(String(k).replace(/^[+-]/, \'\'))}',
            '${esc(fmtDateTime(data.generated_at))}',
            'Number(sw.pos) || 0',
            'Number(sw.neu) || 0',
            'Number(sw.neg) || 0',
        ):
            self.assertIn(needle, app, needle)

    def test_no_inline_event_handler_attributes_in_templates(self):
        app = read("public/app.js") + read("public/index.html")
        # CSP script-src 'self' 와 충돌하는 인라인 이벤트 핸들러 0건
        self.assertEqual(re.findall(r'\son(?:click|error|load|input|change|submit|focus|mouseover)="', app), [])

    def test_history_kind_is_whitelisted_for_css_class(self):
        app = read("public/app.js")
        self.assertIn("kind: isBuy ? 'buy' : 'sell'", app)
        self.assertNotIn("kind: t.side", app)


class TestSecurityHeaders(unittest.TestCase):
    def setUp(self):
        self.raw = read("public/_headers")
        self.lines = [ln.strip() for ln in self.raw.splitlines() if ln.strip()]
        self.headers = {}
        for ln in self.lines:
            if ln.startswith("/*") or ln.startswith("#"):
                continue
            if ":" in ln:
                k, v = ln.split(":", 1)
                self.headers[k.strip().lower()] = v.strip()

    def test_first_line_is_url_pattern(self):
        self.assertEqual(self.lines[0], "/*")

    def test_required_headers(self):
        self.assertEqual(self.headers.get("x-content-type-options"), "nosniff")
        self.assertEqual(self.headers.get("x-frame-options"), "DENY")
        self.assertEqual(self.headers.get("referrer-policy"), "strict-origin-when-cross-origin")
        self.assertIn("geolocation=()", self.headers.get("permissions-policy", ""))
        self.assertIn("max-age=", self.headers.get("strict-transport-security", ""))

    def test_csp_minimal_and_compatible(self):
        csp = self.headers.get("content-security-policy", "")
        self.assertTrue(csp)
        directives = {d.strip().split(" ")[0]: d.strip().split(" ")[1:] for d in csp.split(";") if d.strip()}
        self.assertEqual(directives["default-src"], ["'self'"])
        # 스크립트: 외부 스크립트 없음 → 'self' 만. unsafe-inline/eval 금지
        self.assertEqual(directives["script-src"], ["'self'"])
        self.assertNotIn("'unsafe-eval'", csp)
        self.assertNotIn("'unsafe-inline'", " ".join(directives["script-src"]))
        # 스타일: app.js 가 style 속성을 쓰므로 'unsafe-inline', 외부 폰트 CSS(jsdelivr) 허용
        self.assertIn("'self'", directives["style-src"])
        self.assertIn("'unsafe-inline'", directives["style-src"])
        self.assertIn("https://cdn.jsdelivr.net", directives["style-src"])
        self.assertIn("https://cdn.jsdelivr.net", directives["font-src"])
        # API(fetch)는 동일 오리진만
        self.assertEqual(directives["connect-src"], ["'self'"])
        self.assertEqual(directives["object-src"], ["'none'"])
        self.assertEqual(directives["base-uri"], ["'self'"])
        self.assertEqual(directives["frame-ancestors"], ["'none'"])
        self.assertEqual(directives["form-action"], ["'self'"])

    def test_index_html_has_no_inline_script(self):
        html = read("public/index.html")
        self.assertRegex(html, r'<script type="module" src="/app\.js')
        self.assertEqual(re.findall(r"<script(?![^>]*\bsrc=)[^>]*>", html), [])


if __name__ == "__main__":
    unittest.main()
