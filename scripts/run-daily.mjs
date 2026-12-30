#!/usr/bin/env node
// 오늘의 도시락 한 끼 내비 — 매일 자동 갱신 오케스트레이터
//
//  1) crawl-deals.mjs 로 공식 공개 페이지 수집 (실패해도 예외 대신 보존 페이로드)
//  2) validate-and-merge.mjs 로 데이터 검증·병합 (만료 제외 · 실패 시 이전 verifiedAt 보존)
//  3) 결과 항목 전수 스키마 검증
//  4) 실제 항목 내용이 바뀐 경우에만 data/deals.json · data/last-good.json · data/crawl-report.json 기록
//     (바뀐 내용이 없으면 파일을 그대로 두어 불필요한 커밋이 생기지 않게 한다)
//
// CLI: node scripts/run-daily.mjs [--today YYYY-MM-DD] [--report /tmp/crawl-report.json]

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { todaySeoul, mergeDeals, toPayload, validateDeal } from './validate-and-merge.mjs';
import { crawlDeals } from './crawl-deals.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(here, '..');
const DEALS_PATH = path.join(ROOT, 'data', 'deals.json');
const LAST_GOOD_PATH = path.join(ROOT, 'data', 'last-good.json');
const REPORT_PATH = path.join(ROOT, 'data', 'crawl-report.json');

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    if (argv[i].startsWith('--')) {
      const k = argv[i].slice(2);
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) args[k] = true;
      else { args[k] = next; i++; }
    }
  }
  return args;
}

export async function runDaily({ today, fetchImpl = fetch } = {}) {
  const day = today || todaySeoul();
  const current = JSON.parse(fs.readFileSync(DEALS_PATH, 'utf8'));
  if (!current || !Array.isArray(current.deals)) throw new Error('data/deals.json 형식 오류');

  let incoming, crawl = null, crawlError = null;
  try {
    crawl = await crawlDeals({ today: day, fetchImpl });
    incoming = { deals: crawl.records };
  } catch (e) {
    crawlError = e && e.message ? e.message : String(e);
    incoming = { ok: false, error: `crawl-failed: ${crawlError}` };
  }

  const merged = mergeDeals({ current, incoming, today: day });

  // 결과 전수 스키마 검증 — 하나라도 깨지면 파일을 건드리지 않고 실패로 끝낸다.
  for (const d of merged.deals) {
    const errs = validateDeal(d);
    if (errs.length) throw new Error(`merged deal schema violation: ${d && d.id} [${errs.join(',')}]`);
  }
  if (!merged.deals.length) throw new Error('merged deals is empty — refusing to overwrite data/deals.json');

  const changed = JSON.stringify(merged.deals) !== JSON.stringify(current.deals);
  const report = {
    generatedAt: new Date().toISOString(),
    today: day,
    status: merged.status,
    reason: merged.reason,
    changed,
    counts: { total: merged.deals.length, updated: merged.updatedIds.length, preserved: merged.preservedIds.length, excluded: merged.excludedIds.length, rejected: merged.rejected.length },
    updatedIds: merged.updatedIds,
    preservedIds: merged.preservedIds,
    excludedIds: merged.excludedIds,
    rejected: merged.rejected,
    crawlError,
    sources: crawl ? crawl.sources : [],
    autoUpdatedIds: crawl ? crawl.summary.autoUpdatedIds : [],
    autoPreservedIds: crawl ? crawl.summary.preservedIds : [],
    hsd: crawl ? crawl.report.hsd : null,
    magazine: crawl ? crawl.report.magazine : null,
  };

  if (changed) {
    const payload = toPayload(merged, current);
    fs.writeFileSync(DEALS_PATH, JSON.stringify(payload, null, 2) + '\n', 'utf8');
    if (merged.status === 'updated') {
      const lastGood = {
        ...payload,
        note: '마지막으로 자동 수집·검증에 성공한 deals.json 스냅샷(status: updated).',
        lastGoodAt: day,
      };
      fs.writeFileSync(LAST_GOOD_PATH, JSON.stringify(lastGood, null, 2) + '\n', 'utf8');
    }
    fs.writeFileSync(REPORT_PATH, JSON.stringify(report, null, 2) + '\n', 'utf8');
  }

  return report;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  let report;
  try {
    report = await runDaily({ today: args.today });
  } catch (e) {
    console.error('run-daily 실패:', e && e.stack ? e.stack : e);
    process.exit(1);
  }
  if (args.report) {
    fs.mkdirSync(path.dirname(path.resolve(args.report)), { recursive: true });
    fs.writeFileSync(path.resolve(args.report), JSON.stringify(report, null, 2) + '\n', 'utf8');
  }
  // Actions 로그/스텝 요약용 사람이 읽기 쉬운 요약
  const lines = [
    `[lunchbox-navi-data] ${report.today} status=${report.status} changed=${report.changed} total=${report.counts.total}`,
    `  auto updated : ${report.autoUpdatedIds.length ? report.autoUpdatedIds.join(', ') : '(없음)'}`,
    `  preserved    : ${report.autoPreservedIds.length ? report.autoPreservedIds.join(', ') : '(없음)'}`,
    `  excluded     : ${report.excludedIds.length ? report.excludedIds.join(', ') : '(없음)'}`,
    ...report.sources.map(s => `  source ${s.id}: ${s.ok ? 'ok' : 'FAIL'} — ${s.detail || s.error || ''}`),
  ];
  const summary = lines.join('\n');
  console.log(summary);
  console.log(JSON.stringify(report, null, 2));
  if (process.env.GITHUB_STEP_SUMMARY) {
    try {
      fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, '```\n' + summary + '\n```\n');
    } catch { /* ignore */ }
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
