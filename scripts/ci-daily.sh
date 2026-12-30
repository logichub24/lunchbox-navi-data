#!/usr/bin/env bash
# GitHub Actions 매일 자동 갱신 스텝 (워크플로 파일은 .github/workflows/daily-update.yml)
set -euo pipefail
export TZ=Asia/Seoul

echo "== 단위 테스트 (validate-and-merge · crawl)"
node --test scripts/test-validate-and-merge.mjs scripts/test-crawl.mjs

echo "== 수집·검증·병합 (run-daily)"
node scripts/run-daily.mjs --report "${RUNNER_TEMP:-/tmp}/crawl-report.json"

echo "== 변경분 확인"
git config user.name "github-actions[bot]"
git config user.email "github-actions[bot]@users.noreply.github.com"
git add data/deals.json data/last-good.json data/crawl-report.json
if git diff --cached --quiet; then
  echo "변경 없음 - 커밋 생략"
  exit 0
fi

git commit -m "chore: 도시락 데이터 자동 갱신 $(date +%Y-%m-%d)"
for i in 1 2 3; do
  if git push; then
    echo "푸시 완료"
    exit 0
  fi
  echo "푸시 거부됨 - 원격 변경을 받아 재시도 ($i/3)"
  git pull --rebase origin main
done
echo "3회 재시도 후에도 푸시 실패"
exit 1
