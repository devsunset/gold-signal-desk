#!/usr/bin/env bash
# GOLD SIGNAL DESK — 토큰 복구 후 한 번만 실행하는 원클릭 배포 스크립트
#
#   bash scripts/deploy_pending.sh
#
# 순서:
#   1. 토큰 존재 확인 (GITHUB_PAT, CLOUDFLARE_API_TOKEN) — 값은 절대 출력하지 않음
#   2. 사전 테스트 (python unittest · engine parity · functions)
#   3. GitHub main 푸시 (로컬 master HEAD 트리 → main)
#   4. D1 0002_qa_hardening.sql 마이그레이션 선적용 (이미 적용됐으면 건너뜀)
#   5. 뉴스 감성 재점수화 (rescore_news.py --dry-run → 실제 실행)
#   6. 과거 1년 백테스트 재계산·D1 적재 (backtest.py --push --from-db --pause-resume-days 10)
#   7. Cloudflare Pages 배포 (wrangler pages deploy public)
#
# 환경변수:
#   GITHUB_PAT             GitHub 푸시용 (Contents write, Workflows write)
#   CLOUDFLARE_API_TOKEN   D1 편집 + Pages 배포용
#   CLOUDFLARE_ACCOUNT_ID  (선택) 기본값 사용
#   NODE_BIN               (선택) node 실행 파일 경로 (PATH 에 없을 때)
#   DEPLOY_SKIP_TESTS=1    (선택) 사전 테스트 건너뜀
set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT" || exit 1

step() { printf '\n=== %s ===\n' "$1"; }
ok()   { printf '  [OK] %s\n' "$1"; }
die()  { printf '  [중단] %s\n' "$1" >&2; exit 1; }

# ---------------------------------------------------------------------------
# 1) 토큰 확인 — 비어 있는 항목 이름만 표시하고 값은 절대 출력하지 않는다.
# ---------------------------------------------------------------------------
step "1/7 토큰 확인"

if [ -f "$ROOT/.env" ]; then
  # .env 가 있으면 아직 비어 있는 변수만 채운다(이미 설정된 환경변수는 덮어쓰지 않음).
  while IFS='=' read -r key val; do
    key="$(printf '%s' "$key" | tr -d '[:space:]')"
    val="${val%$'\r'}"
    case "$key" in
      GITHUB_PAT|CLOUDFLARE_API_TOKEN|CLOUDFLARE_ACCOUNT_ID|D1_DATABASE_ID)
        if [ -z "${!key:-}" ] && [ -n "$val" ]; then
          export "$key=$val"
        fi
        ;;
    esac
  done < <(grep -E '^[[:space:]]*(GITHUB_PAT|CLOUDFLARE_API_TOKEN|CLOUDFLARE_ACCOUNT_ID|D1_DATABASE_ID)[[:space:]]*=' "$ROOT/.env" || true)
fi

missing=()
[ -z "${GITHUB_PAT:-}" ] && missing+=("GITHUB_PAT")
[ -z "${CLOUDFLARE_API_TOKEN:-}" ] && missing+=("CLOUDFLARE_API_TOKEN")

if [ "${#missing[@]}" -gt 0 ]; then
  echo "  필요한 토큰이 비어 있습니다: ${missing[*]}" >&2
  echo "  - GITHUB_PAT: Vault 에 저장 (repo Contents 쓰기, .github/workflows 포함 시 Workflows 쓰기)" >&2
  echo "  - CLOUDFLARE_API_TOKEN: Vault 에 저장 (D1 편집 + Pages 배포 권한)" >&2
  echo "  아무것도 배포하지 않았습니다. 토큰이 준비되면 같은 명령을 다시 실행하세요." >&2
  exit 1
fi
ok "GITHUB_PAT · CLOUDFLARE_API_TOKEN 존재 확인 (값은 출력하지 않음)"
export CLOUDFLARE_ACCOUNT_ID="${CLOUDFLARE_ACCOUNT_ID:-a7cd439be88426f1740276d189c61b0c}"

# node 경로 찾기 (PATH 에 없으면 알려진 로컬 설치 경로에서 탐색)
NODE_BIN="${NODE_BIN:-$(command -v node 2>/dev/null || true)}"
if [ -z "$NODE_BIN" ]; then
  for cand in /workspace/tmp-aivn/node-v*/bin/node "$HOME"/.nvm/versions/node/*/bin/node /usr/local/bin/node /usr/bin/node; do
    if [ -x "$cand" ]; then NODE_BIN="$cand"; break; fi
  done
fi
if [ -n "$NODE_BIN" ] && [ -x "$NODE_BIN" ]; then
  export PATH="$(dirname "$NODE_BIN"):$PATH"
  ok "node: $("$NODE_BIN" --version 2>/dev/null || echo unknown) ($NODE_BIN)"
else
  die "node 실행 파일을 찾지 못했습니다. NODE_BIN 환경변수로 경로를 지정하세요."
fi

# ---------------------------------------------------------------------------
# 2) 사전 테스트
# ---------------------------------------------------------------------------
step "2/7 사전 테스트"
if [ "${DEPLOY_SKIP_TESTS:-0}" = "1" ]; then
  echo "  DEPLOY_SKIP_TESTS=1 — 사전 테스트를 건너뜁니다."
else
  echo "  python3 -m unittest discover -s tests"
  if ! python3 -m unittest discover -s tests > /tmp/gsd_unittest.log 2>&1; then
    tail -n 30 /tmp/gsd_unittest.log >&2
    die "Python unittest 실패 — 배포를 중단했습니다."
  fi
  ok "python unittest: $(tail -n 3 /tmp/gsd_unittest.log | tr '\n' ' ' | sed 's/  */ /g')"

  echo "  node tests/test_engine_parity.mjs"
  if ! "$NODE_BIN" tests/test_engine_parity.mjs; then
    die "Python↔JS 패리티 테스트 실패 — 배포를 중단했습니다."
  fi
  ok "engine parity OK"

  echo "  node tests/test_functions.mjs"
  if ! "$NODE_BIN" tests/test_functions.mjs > /tmp/gsd_functions.log 2>&1; then
    tail -n 40 /tmp/gsd_functions.log >&2
    die "functions 테스트 실패 — 배포를 중단했습니다."
  fi
  ok "functions: $(tail -n 1 /tmp/gsd_functions.log)"
fi

# ---------------------------------------------------------------------------
# 3) GitHub 푸시 (master HEAD 트리 → origin main)
# ---------------------------------------------------------------------------
step "3/7 GitHub main 푸시"
PUSH_RC=0
python3 scripts/github_push.py || PUSH_RC=$?
if [ "$PUSH_RC" -eq 3 ]; then
  die "GitHub 푸시 403 — 토큰에 workflow 권한이 없습니다. 위 안내를 확인한 뒤 다시 실행하세요."
elif [ "$PUSH_RC" -ne 0 ]; then
  die "GitHub 푸시 실패 (exit $PUSH_RC) — D1/Pages 배포는 진행하지 않았습니다."
fi
ok "GitHub main 푸시 완료"

# ---------------------------------------------------------------------------
# 4) D1 마이그레이션 (0002_qa_hardening.sql) — 이미 적용됐으면 건너뜀
# ---------------------------------------------------------------------------
step "4/7 D1 마이그레이션 0002_qa_hardening.sql · 0003_krx_price.sql"
if ! python3 scripts/apply_d1_migration.py db/migrations/0002_qa_hardening.sql; then
  die "D1 마이그레이션(0002) 실패 — 이후 단계를 중단했습니다."
fi
if ! python3 scripts/apply_d1_migration.py db/migrations/0003_krx_price.sql; then
  die "D1 마이그레이션(0003) 실패 — 이후 단계를 중단했습니다."
fi

# ---------------------------------------------------------------------------
# 5) 뉴스 감성 재점수화 (dry-run → 실제)
# ---------------------------------------------------------------------------
step "5/7 뉴스 감성 재점수화 (rescore_news.py)"
if ! python3 scripts/rescore_news.py --dry-run > /tmp/gsd_rescore_dry.log 2>&1; then
  tail -n 30 /tmp/gsd_rescore_dry.log >&2
  die "rescore_news.py --dry-run 실패"
fi
head -n 4 /tmp/gsd_rescore_dry.log
if ! python3 scripts/rescore_news.py > /tmp/gsd_rescore.log 2>&1; then
  tail -n 30 /tmp/gsd_rescore.log >&2
  die "rescore_news.py 실행 실패"
fi
ok "뉴스 재점수화 완료: $(grep -m1 '"count"' /tmp/gsd_rescore.log || echo done)"

# ---------------------------------------------------------------------------
# 6) 백테스트 재계산·적재
# ---------------------------------------------------------------------------
step "6/7 백테스트 재계산·D1 적재"
if ! python3 scripts/backtest.py --push --from-db --pause-resume-days 10 > /tmp/gsd_backtest.log 2>&1; then
  tail -n 40 /tmp/gsd_backtest.log >&2
  die "backtest.py --push --from-db 실행 실패"
fi
ok "백테스트 적재 완료: $(grep -m1 '"trading_days"' /tmp/gsd_backtest.log || echo done)"

# ---------------------------------------------------------------------------
# 7) Cloudflare Pages 배포
# ---------------------------------------------------------------------------
step "7/7 Cloudflare Pages 배포 (public/)"
if ! npx --yes wrangler@4 pages deploy public --project-name gold-signal-desk --branch main --commit-dirty=true; then
  die "wrangler pages deploy 실패 — 여기까지의 서버 변경은 유지됩니다. 위 오류를 확인하세요."
fi
ok "Pages 배포 완료"

printf '\n완료 — gold-signal-desk 배포가 끝났습니다.\n'
printf '참고: GitHub Actions daily-gold-pipeline 은 푸시된 새 코드로 다음 cron(08:23 KST 장전 예측)부터 돕니다.\n'
printf '      08:30 KST 이후에 실행했다면 GitHub Actions 에서 workflow_dispatch 로 오늘 단계를 이어서 돌리세요.\n'
