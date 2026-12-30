// crawl-deals.mjs 단위 테스트 (node --test) — 네트워크 없이 픽스처로 파싱·보존 규칙 검증
// 실행: node --test scripts/test-crawl.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  kstDate, classifyHsdEvents, parseMagazineList, parseMagazineArticle, crawlDeals,
  HSD_EVENT_LIST, HSD_EVENT_API, HSD_MAGAZINE_LIST, NOTE_HSD_ERROR, NOTE_CONV_PRESERVED,
} from './crawl-deals.mjs';
import { mergeDeals, validateDeal } from './validate-and-merge.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(here, '..');
const fx = name => fs.readFileSync(path.join(here, 'fixtures', name), 'utf8');

const EVENTS_ACTIVE = JSON.parse(fx('hsd-events-active.json'));
const EVENTS_NONE = JSON.parse(fx('hsd-events-none.json'));
const MAG_LIST = fx('hsd-magazine-list.html');
const MAG_ARTICLE = fx('hsd-magazine-article.html');

function res({ ok = true, status = 200, text, json, cookies = [] } = {}) {
  return {
    ok, status,
    headers: { getSetCookie: () => cookies },
    text: async () => (typeof text === 'string' ? text : JSON.stringify(json)),
    json: async () => json,
  };
}

function mockFetch({ events = EVENTS_ACTIVE, fail = false } = {}) {
  const calls = [];
  const fn = async (url, opts = {}) => {
    calls.push({ url, method: (opts.method || 'GET').toUpperCase() });
    if (fail) throw new Error('network down');
    if (url === HSD_EVENT_LIST) return res({ text: '<html><head><meta name="_csrf" content="test-csrf"></head></html>', cookies: ['JSESSIONID=abc; Path=/'] });
    if (url === HSD_EVENT_API) {
      const body = JSON.parse(opts.body || '{}');
      assert.ok(body.pageNo >= 1);
      return res({ json: { list: body.pageNo === 1 ? events : [], pagination: { lastPageNo: 1 } } });
    }
    if (url.includes('food_magazine') && url.includes('bmode=view')) return res({ text: MAG_ARTICLE });
    if (url === HSD_MAGAZINE_LIST || url.startsWith(HSD_MAGAZINE_LIST + '?')) return res({ text: MAG_LIST });
    throw new Error('unexpected url ' + url);
  };
  fn.calls = calls;
  return fn;
}

test('① kstDate: UTC 타임스탬프를 Asia/Seoul 날짜로 변환', () => {
  assert.equal(kstDate(Date.UTC(2026, 11, 31, 15)), '2027-01-01');
  assert.equal(kstDate(Date.UTC(2027, 0, 30, 15)), '2027-01-31');
  assert.equal(kstDate(null), null);
});

test('② classifyHsdEvents: 오늘 진행 중인 매일할인만 active, 지난 공지는 latestFinished', () => {
  const a = classifyHsdEvents(EVENTS_ACTIVE, '2027-01-10');
  assert.equal(a.active.length, 1);
  assert.equal(a.active[0].idx, 2001);
  assert.equal(a.active[0].startDate, '2027-01-01');
  assert.equal(a.active[0].endDate, '2027-01-31');
  assert.equal(a.latestFinished.idx, 1366);
  assert.equal(a.latestFinished.endDate, '2026-08-31');

  const b = classifyHsdEvents(EVENTS_NONE, '2026-12-30');
  assert.equal(b.active.length, 0);
  assert.equal(b.latestFinished.idx, 1366);
});

test('③ parseMagazineList / parseMagazineArticle: 제목·게시일·기간·메뉴별 할인가 추출', () => {
  const posts = parseMagazineList(MAG_LIST);
  assert.equal(posts.length, 2);
  assert.equal(posts[0].idx, '910001');
  assert.equal(posts[0].date, '2026-12-31');
  assert.match(posts[0].title, /한솥 할인 2027/);
  const p = parseMagazineArticle(MAG_ARTICLE);
  assert.equal(p.date, '2026-12-31');
  assert.equal(p.periodStart, '2027-01-01');
  assert.equal(p.periodEnd, '2027-01-31');
  assert.deepEqual(p.prices, { 'hsd-mon': 7500, 'hsd-wed': 6200, 'hsd-fri': 4300 });
});

test('④ 진행 중 공지 + 매거진 파싱 성공: 한솥 3건만 자동 갱신, 편의점 7건은 보존', async () => {
  const fetchImpl = mockFetch({ events: EVENTS_ACTIVE });
  const r = await crawlDeals({ today: '2027-01-10', fetchImpl });
  assert.equal(r.ok, true);
  assert.equal(r.records.length, 10);
  assert.deepEqual(r.summary.autoUpdatedIds, ['hsd-mon', 'hsd-wed', 'hsd-fri']);
  const mon = r.records.find(x => x.id === 'hsd-mon');
  assert.equal(mon.eventPrice, 7500);
  assert.equal(mon.status, 'ok');
  assert.equal(mon.validUntil, '2027-01-31');
  assert.equal(mon.preserveVerifiedAt, undefined, '실제 확인된 항목은 확인일이 오늘로 갱신되어야 한다');
  assert.match(mon.source, /공식 푸드매거진 2026-12-31/);
  assert.match(mon.sourceNote, /2027-01-01~2027-01-31/);
  const gs = r.records.find(x => x.id === 'gs-kimbap');
  assert.equal(gs.preserveVerifiedAt, true);
  assert.equal(gs.sourceNote, NOTE_CONV_PRESERVED);
  // API 호출은 POST + CSRF 헤더로
  const apiCall = fetchImpl.calls.find(c => c.url === HSD_EVENT_API);
  assert.equal(apiCall.method, 'POST');
});

test('⑤ 진행 중 공지 없음: 한솥 3건은 needs_recheck + 이전 확인일 보존, 편의점은 그대로 보존', async () => {
  const r = await crawlDeals({ today: '2026-12-30', fetchImpl: mockFetch({ events: EVENTS_NONE }) });
  assert.deepEqual(r.summary.autoUpdatedIds, []);
  for (const id of ['hsd-mon', 'hsd-wed', 'hsd-fri']) {
    const rec = r.records.find(x => x.id === id);
    assert.equal(rec.preserveVerifiedAt, true);
    assert.equal(rec.status, 'needs_recheck');
    assert.equal(rec.badgeKind, 'ref');
    assert.match(rec.sourceNote, /진행 중인 매일할인 공지 없음\(최근 2026-08-01~2026-08-31\)/);
    assert.equal(rec.eventPrice, undefined, '가격을 추측해 넣지 않는다');
  }
  const conv = r.records.filter(x => x.preserveVerifiedAt === true);
  assert.equal(conv.length, 10);
});

test('⑥ 네트워크 실패: 던지지 않고 보존용 레코드 + 오류 기록 반환', async () => {
  const r = await crawlDeals({ today: '2026-12-30', fetchImpl: mockFetch({ fail: true }) });
  assert.equal(r.ok, true);
  assert.equal(r.report.hsd.ok, false);
  assert.match(r.report.hsd.error, /network down/);
  assert.equal(r.sources.find(s => s.id === 'hsd-event-board').ok, false);
  const hsd = r.records.filter(x => x.id.startsWith('hsd-'));
  assert.equal(hsd.length, 3);
  for (const rec of hsd) {
    assert.equal(rec.preserveVerifiedAt, true);
    assert.equal(rec.sourceNote, NOTE_HSD_ERROR);
    assert.equal(rec.status, undefined, '실패 시 기존 status를 덮어쓰지 않는다');
  }
});

test('⑦ 병합 통합: 성공 시 hsd 확인일만 오늘로, 보존 항목은 이전 확인일 유지 / 스키마 통과', async () => {
  const payload = JSON.parse(fs.readFileSync(path.join(projectRoot, 'data/deals.json'), 'utf8'));
  const before = Object.fromEntries(payload.deals.map(d => [d.id, d]));

  const active = await crawlDeals({ today: '2027-01-10', fetchImpl: mockFetch({ events: EVENTS_ACTIVE }) });
  const mergedA = mergeDeals({ current: payload, incoming: active.records, today: '2027-01-10' });
  assert.equal(mergedA.status, 'updated');
  assert.equal(mergedA.deals.length, 10);
  for (const d of mergedA.deals) assert.deepEqual(validateDeal(d), [], d.id + ' 스키마');
  const mon = mergedA.deals.find(d => d.id === 'hsd-mon');
  assert.equal(mon.verifiedAt, '2027-01-10');
  assert.equal(mon.eventPrice, 7500);
  assert.equal(mon.status, 'ok');
  assert.equal(mon.sourceNote.includes('자동 확인'), true);
  const cu = mergedA.deals.find(d => d.id === 'cu-triple');
  assert.equal(cu.verifiedAt, before['cu-triple'].verifiedAt, '편의점 항목 확인일은 보존');
  assert.equal(cu.sourceNote, NOTE_CONV_PRESERVED);
  assert.equal('preserveVerifiedAt' in cu, false);

  const none = await crawlDeals({ today: '2026-12-30', fetchImpl: mockFetch({ events: EVENTS_NONE }) });
  const mergedN = mergeDeals({ current: payload, incoming: none.records, today: '2026-12-30' });
  assert.equal(mergedN.deals.length, 10);
  for (const d of mergedN.deals) assert.deepEqual(validateDeal(d), [], d.id + ' 스키마');
  const monN = mergedN.deals.find(d => d.id === 'hsd-mon');
  assert.equal(monN.verifiedAt, before['hsd-mon'].verifiedAt, '공지 없을 때 한솥 확인일 보존');
  assert.equal(monN.status, 'needs_recheck');
  assert.equal(monN.eventPrice, before['hsd-mon'].eventPrice, '기존 가격 보존');
});
