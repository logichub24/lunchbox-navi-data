# lunchbox-navi-data

오늘의 도시락 한 끼 내비(토스 인앱 미니앱)의 **매일 검증·갱신되는 할인 데이터 피드**입니다.
토스 WebView가 토큰 없이 읽을 수 있도록 공개(public) 저장소이며, 정적 JSON만 제공합니다.

- 원격 데이터(1순위, GitHub Pages): https://logichub24.github.io/lunchbox-navi-data/data/deals.json
- 원격 데이터(2순위, raw): https://raw.githubusercontent.com/logichub24/lunchbox-navi-data/main/data/deals.json
- 마지막 수집 성공 스냅샷: `data/last-good.json`
- 마지막 변경 시점 수집 리포트: `data/crawl-report.json`

## 자동 업데이트

`.github/workflows/daily-update.yml`

- 매일 **06:00 KST**(`0 21 * * *` UTC) + `workflow_dispatch` 수동 실행
- 순서: 단위 테스트 → `crawl-deals.mjs` 수집 → `validate-and-merge.mjs` 검증·병합 → 항목 내용이 **바뀐 경우에만** `data/` 커밋·푸시
- 수집 리포트는 Actions 아티팩트(`crawl-report-<run_id>`)와 실행 요약에도 남습니다.

## 수집 원칙 (저작권·정직성)

- **공식 공개 페이지만** 읽습니다: 한솥도시락 공식 이벤트 게시판(`hsd.co.kr`) + 공식 푸드매거진(`franchise.hsd.co.kr`). 브랜드 제품 사진·로고는 수집하지 않습니다(앱의 자체 제작 무브랜드 대표 이미지 10종 유지).
- **실제로 파싱한 것만 '확인(ok)'으로 갱신**합니다. 한솥 `매일할인` 공지가 오늘(KST) 진행 중이고, 공식 매거진 본문에서 메뉴별 할인가를 읽을 수 있을 때만 `hsd-mon`·`hsd-wed`·`hsd-fri`의 가격·확인일을 갱신합니다.
- 진행 중인 공지가 없거나, 접근 차단·동적 JS·앱 전용 안내로 공개 웹에서 확인할 수 없는 항목(편의점 구독·타임세일 7건)은 추측하지 않습니다.
  `preserveVerifiedAt: true`로 **기존 가격·`verifiedAt`(확인일)을 그대로 보존**하고 `sourceNote`에 "자동 확인 불가/공지 없음 — 마지막 수동 확인값 보존"을 남깁니다.
- 수집이 실패(접속 오류 등)해도 `validate-and-merge.mjs`가 기존 데이터를 보존합니다. `validUntil < 오늘`인 만료 항목은 결과에서 자동 제외됩니다.
- `status`는 `ok`(검증됨) | `needs_recheck`(확인 필요) 두 가지이며, `verifiedAt`은 실제로 확인한 날짜만 기록합니다.

## 데이터 스키마 (`data/deals.json`)

`schemaVersion`, `updatedAt`, `note`, `deals[]`, `lastMerge`
각 항목 필수 필드: `id`, `brand`, `name`, `listPrice`, `eventPrice`, `verifiedAt`(YYYY-MM-DD), `validUntil`(YYYY-MM-DD|null), `status`(ok|needs_recheck), `source`, `conditions`
선택 필드: `cat`, `subId`, `payBonus`, `dayHint`, `statusLabel`, `sourceUrl`, `sourceNote`, `img`, `bannerTitle`, `badge`, `badgeKind`, `bannerTags`, `caution`, `telcoRates`, `telcoNote`

## 수동 실행 · 테스트

```bash
node --test scripts/test-validate-and-merge.mjs scripts/test-crawl.mjs
node scripts/crawl-deals.mjs --today 2026-12-30 --out incoming.json   # 수집만
node scripts/run-daily.mjs --today 2026-12-30 --report report.json     # 수집+검증+병합
node scripts/validate-and-merge.mjs --incoming incoming.json --out data/deals.json --today 2026-12-30
```
