#!/usr/bin/env node
// 오늘의 도시락 한 끼 내비 — 데이터 운영 검증·병합 스크립트
//
// 입력
//   --current  data/deals.json (기본값: 프로젝트 data/deals.json)
//   --incoming 수집 결과 JSON 파일 경로 또는 '-' (stdin)
//              허용 형태: [ {id, ...}, ... ]  또는  { "deals": [ ... ] }
//   --out      병합 결과를 쓸 경로 (기본값: --current 와 같은 파일)
//   --today    YYYY-MM-DD 기준일 (기본값: 오늘 날짜, Asia/Seoul)
//
// 규칙
//   1) 만료 제외: validUntil(YYYY-MM-DD)이 있고 validUntil < today 인 항목은 결과에서 자동 제외.
//      validUntil===null 은 만료 없음(상시).
//   2) 갱신 실패 보존: incoming 이 비어 있거나([]), {ok:false, error/timeout}, 파싱 실패, 파일 없음이면
//      기존 항목과 verifiedAt 을 덮어쓰지 않고 그대로 보존한다.
//   3) 정상 갱신: 항목별로 검증을 통과한 레코드만 병합한다.
//      incoming.verifiedAt 이 없으면 today 로 갱신한다(확인일). 형식이 잘못된 레코드는 거부하고 기존 항목을 보존한다.
//   4) 병합 결과의 모든 항목은 source, verifiedAt, validUntil, status(ok|needs_recheck), conditions 를 갖춘다.
//   5) 자동 확인 불가 표시: 기존 항목에 한해 incoming 레코드가 preserveVerifiedAt:true 를 가지면
//      나머지 필드(sourceNote·status 등)만 반영하고 verifiedAt(확인일)은 이전 값을 그대로 보존한다.
//      (자동 수집이 불가능한 항목을 '오늘 확인됨'으로 거짓 갱신하지 않기 위한 장치)

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

export function isValidISODate(v) {
  if (typeof v !== 'string' || !ISO_DATE.test(v)) return false;
  const [y, m, d] = v.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

export function todaySeoul(now = new Date()) {
  // Asia/Seoul(UTC+9) 기준 YYYY-MM-DD
  const kst = new Date(now.getTime() + 9 * 60 * 60 * 1000);
  const y = kst.getUTCFullYear();
  const m = String(kst.getUTCMonth() + 1).padStart(2, '0');
  const d = String(kst.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

// validUntil < today 이면 만료. validUntil===null/undefined 은 만료 없음.
export function isExpired(deal, today) {
  if (deal.validUntil === null || deal.validUntil === undefined) return false;
  return deal.validUntil < today;
}

// 수집 결과가 "실패"인지 판별한다. 실패 사유를 반환하거나, 정상이면 { failed:false, records } 를 반환.
export function readIncoming(incoming) {
  if (incoming === null || incoming === undefined) return { failed: true, reason: 'empty-payload', records: [] };
  if (typeof incoming === 'string') {
    const s = incoming.trim();
    if (!s) return { failed: true, reason: 'empty-body', records: [] };
    if (s === 'timeout' || s === 'TIMEOUT' || s.toLowerCase() === 'error') {
      return { failed: true, reason: 'crawler-error', records: [] };
    }
    try {
      return readIncoming(JSON.parse(s));
    } catch {
      return { failed: true, reason: 'invalid-json', records: [] };
    }
  }
  if (Array.isArray(incoming)) {
    if (incoming.length === 0) return { failed: true, reason: 'empty-array', records: [] };
    return { failed: false, records: incoming };
  }
  if (typeof incoming === 'object') {
    if (incoming.ok === false) return { failed: true, reason: String(incoming.error || incoming.reason || 'ok:false'), records: [] };
    if (incoming.error) return { failed: true, reason: String(incoming.error), records: [] };
    if (incoming.timeout === true) return { failed: true, reason: 'timeout', records: [] };
    if (Array.isArray(incoming.deals)) {
      if (incoming.deals.length === 0) return { failed: true, reason: 'empty-deals', records: [] };
      return { failed: false, records: incoming.deals };
    }
    return { failed: true, reason: 'unrecognized-payload', records: [] };
  }
  return { failed: true, reason: 'unrecognized-payload', records: [] };
}

// 병합된/단건 레코드가 스키마를 만족하는지 검사한다.
export function validateDeal(deal) {
  const errors = [];
  if (!deal || typeof deal !== 'object') return ['not-an-object'];
  if (typeof deal.id !== 'string' || !deal.id.trim()) errors.push('id');
  if (typeof deal.brand !== 'string' || !deal.brand.trim()) errors.push('brand');
  if (typeof deal.name !== 'string' || !deal.name.trim()) errors.push('name');
  if (typeof deal.listPrice !== 'number' || !Number.isFinite(deal.listPrice) || deal.listPrice < 0) errors.push('listPrice');
  if (typeof deal.eventPrice !== 'number' || !Number.isFinite(deal.eventPrice) || deal.eventPrice < 0) errors.push('eventPrice');
  if (deal.status !== 'ok' && deal.status !== 'needs_recheck') errors.push('status');
  if (!isValidISODate(deal.verifiedAt)) errors.push('verifiedAt');
  if (!(deal.validUntil === null || isValidISODate(deal.validUntil))) errors.push('validUntil');
  if (typeof deal.source !== 'string' || !deal.source.trim()) errors.push('source');
  if (typeof deal.conditions !== 'string' || !deal.conditions.trim()) errors.push('conditions');
  return errors;
}

// 핵심 병합 함수(순수 함수).
//   current : 현재 deals.json 내용({deals:[...]} 또는 [...])
//   incoming: 수집 결과(배열, {deals:[...]}, {ok:false,error/timeout}, '' 등)
//   today   : YYYY-MM-DD
export function mergeDeals({ current, incoming, today }) {
  if (!isValidISODate(today)) throw new Error('today must be YYYY-MM-DD');
  const currentDeals = Array.isArray(current) ? current : (current && Array.isArray(current.deals) ? current.deals : []);
  const parsed = readIncoming(incoming);

  const result = {
    status: parsed.failed ? 'failed-preserved' : 'updated',
    reason: parsed.failed ? parsed.reason : null,
    today,
    deals: [],
    updatedIds: [],
    rejected: [],
    preservedIds: [],
    excludedIds: [],
  };

  let merged = currentDeals.map(d => ({ ...d }));

  if (parsed.failed) {
    // 갱신 실패: 기존 항목과 verifiedAt 을 그대로 보존한다.
    for (const d of merged) result.preservedIds.push(d.id);
  } else {
    const byId = new Map(merged.map(d => [d.id, d]));
    for (const rec of parsed.records) {
      if (!rec || typeof rec !== 'object' || typeof rec.id !== 'string' || !rec.id.trim()) {
        result.rejected.push({ id: rec && rec.id ? rec.id : null, errors: ['invalid-record'] });
        continue;
      }
      const existing = byId.get(rec.id) || null;
      if (!existing) {
        // 기존에 없는 신규 항목: 전체 필드가 있어야 한다.
        if (rec.preserveVerifiedAt === true) {
          result.rejected.push({ id: rec.id, errors: ['preserveVerifiedAt-without-existing'] });
          continue;
        }
        const candidate = { ...rec };
        if (candidate.verifiedAt === undefined) candidate.verifiedAt = today;
        if (candidate.validUntil === undefined) candidate.validUntil = null;
        const errors = validateDeal(candidate);
        if (errors.length) {
          result.rejected.push({ id: rec.id, errors });
          continue;
        }
        byId.set(rec.id, candidate);
        result.updatedIds.push(rec.id);
        continue;
      }
      // 기존 항목 부분 갱신. verifiedAt 은 incoming 값이 유효하면 그것, 없으면 today 로 갱신.
      // 단 preserveVerifiedAt:true 이면 이전 확인일을 그대로 보존한다(자동 확인 불가 표시).
      const candidate = { ...existing, ...rec, id: rec.id };
      if (rec.preserveVerifiedAt === true) {
        candidate.verifiedAt = existing.verifiedAt;
      } else if (rec.verifiedAt === undefined) {
        candidate.verifiedAt = today;
      }
      delete candidate.preserveVerifiedAt;
      const errors = validateDeal(candidate);
      if (errors.length) {
        // 잘못된 레코드는 거부하고 기존 항목(이전 verifiedAt 포함)을 보존한다.
        result.rejected.push({ id: rec.id, errors });
        continue;
      }
      byId.set(rec.id, candidate);
      result.updatedIds.push(rec.id);
    }
    merged = [...byId.values()];
  }

  // 만료 제외(성공·실패 공통으로 출력에서 자동 제외).
  for (const d of merged) {
    if (isExpired(d, today)) {
      result.excludedIds.push(d.id);
      continue;
    }
    result.deals.push(d);
    if (parsed.failed) continue;
    if (!result.updatedIds.includes(d.id) && !result.preservedIds.includes(d.id)) result.preservedIds.push(d.id);
  }
  if (parsed.failed) {
    result.preservedIds = result.preservedIds.filter(id => result.deals.some(d => d.id === id));
  } else {
    result.updatedIds = result.updatedIds.filter(id => result.deals.some(d => d.id === id));
    result.preservedIds = result.preservedIds.filter(id => result.deals.some(d => d.id === id));
  }
  return result;
}

export function toPayload(mergedResult, prevPayload = null) {
  return {
    schemaVersion: (prevPayload && prevPayload.schemaVersion) || 1,
    updatedAt: mergedResult.today,
    note: (prevPayload && prevPayload.note) || '오늘의 도시락 한 끼 내비 — deals.json. status는 ok | needs_recheck.',
    deals: mergedResult.deals,
    lastMerge: {
      status: mergedResult.status,
      reason: mergedResult.reason,
      updatedIds: mergedResult.updatedIds,
      preservedIds: mergedResult.preservedIds,
      excludedIds: mergedResult.excludedIds,
      rejected: mergedResult.rejected,
    },
  };
}

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) args[key] = true;
      else { args[key] = next; i++; }
    }
  }
  return args;
}

function readIncomingFile(incomingPath) {
  if (incomingPath === '-') {
    try { return fs.readFileSync(0, 'utf8'); } catch { return ''; }
  }
  try {
    return fs.readFileSync(incomingPath, 'utf8');
  } catch (e) {
    return { ok: false, error: `read-failed: ${e.code || e.message}` };
  }
}

function main() {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const projectRoot = path.resolve(here, '..');
  const args = parseArgs(process.argv.slice(2));
  const currentPath = path.resolve(projectRoot, args.current || 'data/deals.json');
  const outPath = path.resolve(projectRoot, args.out || args.current || 'data/deals.json');
  const today = args.today || todaySeoul();
  const incomingPath = args.incoming;

  if (!incomingPath) {
    console.error('usage: node scripts/validate-and-merge.mjs --incoming <file|-> [--current data/deals.json] [--out data/deals.json] [--today YYYY-MM-DD]');
    process.exit(2);
  }

  let currentPayload = { deals: [] };
  if (fs.existsSync(currentPath)) {
    try { currentPayload = JSON.parse(fs.readFileSync(currentPath, 'utf8')); }
    catch (e) { console.error('current deals.json parse error:', e.message); process.exit(3); }
  }

  const raw = readIncomingFile(incomingPath);
  const merged = mergeDeals({ current: currentPayload, incoming: raw, today });
  const payload = toPayload(merged, currentPayload);
  fs.writeFileSync(outPath, JSON.stringify(payload, null, 2) + '\n', 'utf8');

  const summary = {
    status: merged.status,
    reason: merged.reason,
    today,
    count: merged.deals.length,
    updatedIds: merged.updatedIds,
    preservedIds: merged.preservedIds,
    excludedIds: merged.excludedIds,
    rejected: merged.rejected,
    out: outPath,
  };
  console.log(JSON.stringify(summary, null, 2));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
