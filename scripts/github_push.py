#!/usr/bin/env python3
"""로컬 HEAD 트리를 GitHub `devsunset/gold-signal-desk` 의 `main` 브랜치로 푸시한다 (REST Git Data API).

- `GITHUB_PAT` 환경변수만 사용하며 값은 절대 출력하지 않는다.
- 로컬 `master` 의 HEAD 트리 == 원격 `main` 트리이면 아무 것도 하지 않고 성공(0).
- PAT 에 `workflow` 권한이 없어 `.github/workflows/*` 커밋이 403 으로 거부되면
  안내 메시지를 출력하고 종료 코드 3 으로 끝난다.
"""
from __future__ import annotations

import base64
import json
import os
import subprocess
import sys
from pathlib import Path

import httpx

ROOT = Path(__file__).resolve().parent.parent
REPO = os.environ.get("GSD_GITHUB_REPO", "devsunset/gold-signal-desk")
BRANCH = os.environ.get("GSD_GITHUB_BRANCH", "main")
API = "https://api.github.com"


def git(*args: str) -> str:
    return subprocess.check_output(["git", "-C", str(ROOT), *args], text=True).strip()


def main() -> int:
    token = os.environ.get("GITHUB_PAT", "").strip()
    if not token:
        print("[push] GITHUB_PAT 이 비어 있습니다. Vault/환경변수 설정 후 다시 실행하세요.", file=sys.stderr)
        return 1

    client = httpx.Client(
        headers={
            "Authorization": f"Bearer {token}",
            "Accept": "application/vnd.github+json",
            "X-GitHub-Api-Version": "2022-11-28",
        },
        timeout=120,
    )

    def fail(resp: httpx.Response, what: str) -> int:
        body = ""
        try:
            body = json.dumps(resp.json(), ensure_ascii=False)[:400]
        except Exception:  # noqa: BLE001
            body = resp.text[:400]
        msg = (body or "").lower()
        if resp.status_code == 403 and ("workflow" in msg or "workflow" in what.lower()):
            print("[push] 403 — 토큰에 `workflow` 권한이 없어 워크플로 파일(.github/workflows)을 푸시할 수 없습니다.", file=sys.stderr)
            print("       Fine-grained PAT: Repository permissions → Contents: Read and write, Workflows: Read and write", file=sys.stderr)
            print("       Classic PAT: `repo` + `workflow` 스코프가 필요합니다.", file=sys.stderr)
            return 3
        print(f"[push] GitHub API 오류 ({what}) HTTP {resp.status_code}: {body}", file=sys.stderr)
        return 2

    r = client.get(f"{API}/repos/{REPO}")
    if r.status_code == 404:
        r = client.post(
            f"{API}/user/repos",
            json={
                "name": REPO.split("/")[-1],
                "description": "KRX 금 1g 실전 포워드 테스트·모의투자·리스크 가드·거시/뉴스 리서치 데스크 (Cloudflare Pages + D1)",
                "private": False,
                "has_wiki": False,
            },
        )
        if r.status_code >= 400:
            return fail(r, "repo create")
        print("[push] 저장소를 새로 만들었습니다:", REPO)
    elif r.status_code >= 400:
        return fail(r, "repo get")

    message = git("log", "-1", "--pretty=%B") or "chore: deploy pending"
    local_tree = git("rev-parse", "HEAD^{tree}")
    head_sha = git("rev-parse", "HEAD")
    short = git("rev-parse", "--short", "HEAD")

    rr = client.get(f"{API}/repos/{REPO}/git/ref/heads/{BRANCH}")
    remote_sha = None
    base_tree = None
    remote_blobs: dict[str, str] = {}
    if rr.status_code == 200:
        remote_sha = rr.json()["object"]["sha"]
        cm = client.get(f"{API}/repos/{REPO}/git/commits/{remote_sha}")
        if cm.status_code >= 400:
            return fail(cm, "remote commit get")
        base_tree = cm.json()["tree"]["sha"]
        if base_tree == local_tree:
            print(f"[push] 이미 최신입니다 — 원격 {BRANCH} 트리가 로컬 HEAD({short})와 같습니다.")
            return 0
        tr = client.get(f"{API}/repos/{REPO}/git/trees/{base_tree}", params={"recursive": "1"})
        if tr.status_code >= 400:
            return fail(tr, "remote tree get")
        remote_blobs = {e["path"]: e["sha"] for e in tr.json().get("tree", []) if e.get("type") == "blob"}
    elif rr.status_code not in (404, 409):
        return fail(rr, "ref get")

    items = []
    local_paths = set()
    for line in git("ls-tree", "-r", "HEAD").splitlines():
        meta, path = line.split("\t", 1)
        mode, _typ, sha = meta.split()
        local_paths.add(path)
        if remote_blobs.get(path) == sha:
            continue
        data = (ROOT / path).read_bytes()
        b = client.post(f"{API}/repos/{REPO}/git/blobs",
                        json={"content": base64.b64encode(data).decode(), "encoding": "base64"})
        if b.status_code >= 400:
            return fail(b, f"blob upload {path}")
        items.append({"path": path, "mode": mode, "type": "blob", "sha": b.json()["sha"]})
        print(f"[push] 업로드 {path} ({len(data):,} bytes)")
    for path in remote_blobs:
        if path not in local_paths:
            items.append({"path": path, "mode": "100644", "type": "blob", "sha": None})
            print(f"[push] 삭제 {path}")

    payload = {"tree": items} if base_tree is None else {"base_tree": base_tree, "tree": items}
    t = client.post(f"{API}/repos/{REPO}/git/trees", json=payload)
    if t.status_code >= 400:
        return fail(t, "tree create")
    new_tree = t.json()["sha"]

    commit_payload = {"message": message, "tree": new_tree}
    if remote_sha:
        commit_payload["parents"] = [remote_sha]
    cm2 = client.post(f"{API}/repos/{REPO}/git/commits", json=commit_payload)
    if cm2.status_code >= 400:
        return fail(cm2, "commit create (workflow file)")
    new_sha = cm2.json()["sha"]

    if remote_sha:
        upd = client.patch(f"{API}/repos/{REPO}/git/refs/heads/{BRANCH}", json={"sha": new_sha, "force": False})
    else:
        upd = client.post(f"{API}/repos/{REPO}/git/refs", json={"ref": f"refs/heads/{BRANCH}", "sha": new_sha})
    if upd.status_code >= 400:
        return fail(upd, "ref update (workflow file)")

    print(f"[push] 완료 — {REPO} {BRANCH} ← {short} (new commit {new_sha[:12]}, tree match: {new_tree == local_tree})")
    return 0


if __name__ == "__main__":
    sys.exit(main())
