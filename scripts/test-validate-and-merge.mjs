// validate-and-merge.mjs 단위 테스트 (node --test)
// 실행: node --test scripts/test-validate-and-merge.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { mergeDeals, validateDeal, isExpired, isValidISODate, toPayload } from './validate-and-merge.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(here, '..');
const TODAY = '2026-12-30';

const baseDeal = (over = {}) => ({
  id: 'cu-triple', brand: 'CU', cat: 'dosirak', name: '백종원 트리플 고기 정식 도시락',
  listPrice: 5500, eventPrice: 5500, subId: 'cu_meal', payBonus: 500,
  dayHint: '상시(포켓CU 실속한끼)', verifiedAt: '2026-12-24', validUntil: '2027-12-31',
  status: 'ok', statusLabel: '확인일 26년 12월 24일',
  conditions: '포켓CU 앱 결제 · 실속한끼 구독 20%',
  source: '연합뉴스 2023-02-13',
  ...over,
});

test('① 만료 항목 자동 제외 (validUntil < today, 경계 당일·null은 유지)', () => {
  const current = {
    deals: [
      baseDeal({ id: 'expired', validUntil: '2026-12-29' }),
      baseDeal({ id: 'boundary', validUntil: '2026-12-30' }),
      baseDeal({ id: 'open-ended', validUntil: null }),
    ],
  };
  assert.equal(isExpired(current.deals[0], TODAY), true);
  assert.equal(isExpired(current.deals[1], TODAY), false);
  assert.equal(isExpired(current.deals[2], TODAY), false);

  const res = mergeDeals({ current, incoming: [{ id: 'boundary', conditions: '갱신된 조건' }], today: TODAY });
  assert.equal(res.status, 'updated');
  assert.deepEqual(res.deals.map(d => d.id), ['boundary', 'open-ended']);
  assert.deepEqual(res.excludedIds, ['expired']);
  assert.equal(res.deals.find(d => d.id === 'boundary').conditions, '갱신된 조건');
  assert.equal(res.deals.find(d => d.id === 'open-ended').validUntil, null);
});

test('② 갱신 실패(빈 배열·에러·timeout·깨진 JSON) 시 이전 verifiedAt과 항목 보존', () => {
  const current = { deals: [baseDeal({ verifiedAt: '2026-12-24' })] };
  const failures = [
    [],
    { deals: [] },
    { ok: false, error: 'timeout' },
    { ok: false, error: 'HTTP 500' },
    { timeout: true },
    'timeout',
    '',
    '{not json',
    null,
  ];
  for (const incoming of failures) {
    const res = mergeDeals({ current, incoming, today: TODAY });
    assert.equal(res.status, 'failed-preserved', `payload ${JSON.stringify(incoming)}`);
    assert.equal(res.deals.length, 1);
    assert.equal(res.deals[0].verifiedAt, '2026-12-24');
    assert.equal(res.deals[0].eventPrice, 5500);
    assert.equal(res.deals[0].source, '연합뉴스 2023-02-13');
    assert.deepEqual(res.updatedIds, []);
  }
});

test('③ 정상 갱신 시 verifiedAt 갱신 + 변경 필드 반영', () => {
  const current = { deals: [baseDeal({ verifiedAt: '2026-12-24' })] };
  const incoming = {
    deals: [{
      id: 'cu-triple',
      eventPrice: 5400,
      conditions: '포켓CU 앱 결제 · 실속한끼 구독(월 4,000원) 20% · 2026-12-30 재확인',
      source: '포켓CU 앱 공지 2026-12-30',
    }],
  };
  const res = mergeDeals({ current, incoming, today: TODAY });
  assert.equal(res.status, 'updated');
  assert.deepEqual(res.updatedIds, ['cu-triple']);
  const out = res.deals[0];
  assert.equal(out.verifiedAt, TODAY, 'verifiedAt가 오늘로 갱신되어야 한다');
  assert.equal(out.eventPrice, 5400);
  assert.equal(out.source, '포켓CU 앱 공지 2026-12-30');
  assert.equal(out.name, '백종원 트리플 고기 정식 도시락', '전달되지 않은 필드는 유지');
  assert.equal(out.validUntil, '2027-12-31');
  assert.equal(out.status, 'ok');
  assert.deepEqual(validateDeal(out), []);
});

test('④ 잘못된 레코드는 거부하고 기존 항목(이전 확인일) 보존', () => {
  const current = { deals: [baseDeal({ verifiedAt: '2026-12-24' })] };
  const res = mergeDeals({
    current,
    incoming: [{ id: 'cu-triple', verifiedAt: '2026-13-99', status: 'unknown' }],
    today: TODAY,
  });
  assert.equal(res.status, 'updated');
  assert.equal(res.rejected.length, 1);
  assert.equal(res.deals[0].verifiedAt, '2026-12-24');
  assert.equal(res.deals[0].status, 'ok');
});

test('⑤ 만료 안 된 항목은 incoming에 없어도 보존된다', () => {
  const current = { deals: [baseDeal({ id: 'a' }), baseDeal({ id: 'b', verifiedAt: '2026-01-02' })] };
  const res = mergeDeals({ current, incoming: [{ id: 'a', conditions: '조건 변경' }], today: TODAY });
  assert.deepEqual(res.deals.map(d => d.id), ['a', 'b']);
  assert.equal(res.deals.find(d => d.id === 'b').verifiedAt, '2026-01-02');
  assert.deepEqual(res.updatedIds, ['a']);
  assert.deepEqual(res.preservedIds, ['b']);
});

test('⑥ 실제 data/deals.json 10개 항목 스키마 검증', () => {
  const payload = JSON.parse(fs.readFileSync(path.join(projectRoot, 'data/deals.json'), 'utf8'));
  assert.equal(payload.deals.length, 10);
  for (const d of payload.deals) {
    assert.deepEqual(validateDeal(d), [], `${d.id}: 스키마 위반`);
    assert.ok(['ok', 'needs_recheck'].includes(d.status), d.id);
    assert.ok(isValidISODate(d.verifiedAt), d.id);
    assert.ok(d.validUntil === null || isValidISODate(d.validUntil), d.id);
    assert.ok(d.source.length > 0 && d.conditions.length > 0, d.id);
  }
  const triple = payload.deals.find(d => d.id === 'cu-triple');
  assert.equal(triple.name, '백종원 트리플 고기 정식 도시락');
  assert.equal(triple.status, 'ok');
});

test('⑦ CLI: 갱신 실패 파일을 넣어도 출력의 이전 verifiedAt이 보존된다', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lb-merge-'));
  const curPath = path.join(tmp, 'deals.json');
  const incPath = path.join(tmp, 'incoming.json');
  const outPath = path.join(tmp, 'out.json');
  // 실제 데이터 일부를 현재 상태로 사용
  const payload = JSON.parse(fs.readFileSync(path.join(projectRoot, 'data/deals.json'), 'utf8'));
  const cur = { ...payload, deals: payload.deals.slice(0, 2) };
  fs.writeFileSync(curPath, JSON.stringify(cur));
  fs.writeFileSync(incPath, JSON.stringify({ ok: false, error: 'timeout' }));
  const r = spawnSync(process.execPath, [
    path.join(projectRoot, 'scripts/validate-and-merge.mjs'),
    '--current', curPath, '--incoming', incPath, '--out', outPath, '--today', TODAY,
  ], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const summary = JSON.parse(r.stdout);
  assert.equal(summary.status, 'failed-preserved');
  assert.equal(summary.reason, 'timeout');
  const out = JSON.parse(fs.readFileSync(outPath, 'utf8'));
  assert.deepEqual(out.deals.map(d => d.id), cur.deals.map(d => d.id));
  assert.deepEqual(out.deals.map(d => d.verifiedAt), cur.deals.map(d => d.verifiedAt));
  assert.equal(out.updatedAt, TODAY);

  // 이어서 정상 갱신 파일: verifiedAt이 TODAY로 바뀐다
  fs.writeFileSync(incPath, JSON.stringify({ deals: [{ id: cur.deals[0].id, eventPrice: 1234 }] }));
  const r2 = spawnSync(process.execPath, [
    path.join(projectRoot, 'scripts/validate-and-merge.mjs'),
    '--current', outPath, '--incoming', incPath, '--out', outPath, '--today', TODAY,
  ], { encoding: 'utf8' });
  assert.equal(r2.status, 0, r2.stderr);
  const summary2 = JSON.parse(r2.stdout);
  assert.equal(summary2.status, 'updated');
  const out2 = JSON.parse(fs.readFileSync(outPath, 'utf8'));
  assert.equal(out2.deals.find(d => d.id === cur.deals[0].id).verifiedAt, TODAY);
  assert.equal(out2.deals.find(d => d.id === cur.deals[0].id).eventPrice, 1234);
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('⑧-b preserveVerifiedAt:true 는 필드만 반영하고 이전 확인일을 보존한다', () => {
  const current = { deals: [baseDeal({ id: 'gs-kimbap', verifiedAt: '2026-12-24', status: 'ok' })] };
  const res = mergeDeals({
    current,
    incoming: [{ id: 'gs-kimbap', preserveVerifiedAt: true, sourceNote: '자동 확인 불가 · 마지막 수동 확인값 보존' }],
    today: TODAY,
  });
  assert.equal(res.status, 'updated');
  const out = res.deals[0];
  assert.equal(out.verifiedAt, '2026-12-24', 'preserveVerifiedAt이면 verifiedAt을 오늘로 바꾸지 않는다');
  assert.equal(out.sourceNote, '자동 확인 불가 · 마지막 수동 확인값 보존');
  assert.equal(out.status, 'ok');
  assert.equal('preserveVerifiedAt' in out, false, '내부 플래그는 저장하지 않는다');
  assert.deepEqual(validateDeal(out), []);
  // 기존에 없는 항목에 preserveVerifiedAt을 쓰면 거부
  const res2 = mergeDeals({ current, incoming: [{ id: 'new-item', preserveVerifiedAt: true }], today: TODAY });
  assert.equal(res2.rejected.length, 1);
  assert.deepEqual(res2.rejected[0].errors, ['preserveVerifiedAt-without-existing']);
});

test('⑧ toPayload는 마지막 병합 요약을 남긴다', () => {
  const current = { deals: [baseDeal()] };
  const res = mergeDeals({ current, incoming: [], today: TODAY });
  const payload = toPayload(res, { schemaVersion: 1, note: 'n' });
  assert.equal(payload.updatedAt, TODAY);
  assert.equal(payload.lastMerge.status, 'failed-preserved');
  assert.deepEqual(payload.lastMerge.preservedIds, ['cu-triple']);
});
