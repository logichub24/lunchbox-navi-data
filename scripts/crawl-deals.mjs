#!/usr/bin/env node
// 오늘의 도시락 한 끼 내비 — 매일 자동 수집 스크립트
//
// 원칙
//  1) 공식 공개 페이지에서 실제로 읽을 수 있는 것만 '확인'으로 갱신한다.
//     - 한솥도시락 공식 이벤트 게시판(hsd.co.kr) + 공식 푸드매거진(franchise.hsd.co.kr)
//       에서 '한솥 매일할인' 공지가 오늘 진행 중이고 메뉴별 할인가를 본문에서 파싱할 수 있을 때만
//       hsd-mon / hsd-wed / hsd-fri 를 status:'ok' 로 갱신한다.
//  2) 진행 중인 공지가 없거나, 접근 차단·동적 JS·앱 전용 안내라 공개 웹에서 파싱할 수 없는 항목
//     (편의점 구독·타임세일 7건)은 절대 추측하지 않는다.
//     -> preserveVerifiedAt:true 로 기존 항목(이전 verifiedAt·가격)을 보존하고 sourceNote 만 갱신한다.
//  3) 수집 실패(접속 오류 등)도 예외를 밖으로 던지지 않고 기록한다. validate-and-merge 가
//     기존 데이터를 보존하도록 { ok:false, error } 로 넘긴다.
//
// CLI:
//   node scripts/crawl-deals.mjs                 # 결과 JSON(stdout) 출력
//   node scripts/crawl-deals.mjs --out file.json # 파일로 저장
//   node scripts/crawl-deals.mjs --today 2026-12-30

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { todaySeoul, isValidISODate } from './validate-and-merge.mjs';

export const UA = 'lunchbox-navi-data/1.0 (daily deals check)';
export const TIMEOUT_MS = 15000;

export const HSD_EVENT_LIST = 'https://www.hsd.co.kr/event/event_list';
export const HSD_EVENT_API = 'https://www.hsd.co.kr/api/board/event';
export const HSD_EVENT_VIEW = idx => `https://www.hsd.co.kr/event/event_view/${idx}`;
export const HSD_MAGAZINE_LIST = 'https://franchise.hsd.co.kr/food_magazine/';
export const HSD_MAGAZINE_VIEW = idx => `https://franchise.hsd.co.kr/food_magazine/?bmode=view&idx=${idx}`;

// 한솥 매일할인 요일별 대표 메뉴 3종 (앱 카드 id와 1:1)
export const HSD_DEFS = [
  { id: 'hsd-mon', weekdays: '월·화', name: '진달래 도시락', listPrice: 8500 },
  { id: 'hsd-wed', weekdays: '수·목', name: '돈까스도련님 고기고기', listPrice: 7300 },
  { id: 'hsd-fri', weekdays: '금', name: '김치 제육 덮밥', listPrice: 5200 },
];

// 공개 웹에서 자동 확인이 불가능한 편의점 구독·타임세일 항목
// (우리동네GS·포켓CU·세븐앱·이마트24 앱 전용 안내 / 매장별 타임세일)
export const NON_CRAWLABLE_IDS = [
  'gs-dosirak', 'gs-kimbap', 'cu-baek', 'cu-triple', 'cu-sandwich', 'seven-11', 'emart-hanpan',
];

export const NOTE_CONV_PRESERVED = '자동 점검: 공개 웹에서 자동 확인 불가(앱 전용 구독·타임세일 안내) — 마지막 수동 확인값 보존';
export const NOTE_HSD_ERROR = '자동 점검 실패: 한솥 공식 사이트 접속 오류 — 마지막 수동 확인값 보존';

const DAILY_DISCOUNT_TITLE = /매일\s*할인|매일매일\s*할인|요일별\s*할인|매가\s*할인/;
const MAGAZINE_DISCOUNT_TITLE = /한솥\s*할인|요일별\s*할인|매일\s*할인|매일매일\s*할인/;

function pad2(n) { return String(n).padStart(2, '0'); }

// UTC 밀리초 타임스탬프 -> Asia/Seoul 날짜(YYYY-MM-DD)
export function kstDate(ms) {
  if (ms === null || ms === undefined || ms === '') return null;
  const n = Number(ms);
  if (!Number.isFinite(n)) return null;
  const d = new Date(n + 9 * 60 * 60 * 1000);
  return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`;
}

export function decodeEntities(s) {
  return String(s == null ? '' : s)
    .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#0?39;/g, "'").replace(/&#x27;/gi, "'");
}

export function stripTags(s) {
  return decodeEntities(String(s == null ? '' : s).replace(/<!--[\s\S]*?-->/g, ' ').replace(/<[^>]+>/g, ' '))
    .replace(/\s+/g, ' ').trim();
}

// HTML -> 줄 단위 텍스트 (script/style 제거)
export function htmlToLines(html) {
  const cleaned = String(html || '')
    .replace(/<script[\s\S]*?<\/script>/gi, '\n')
    .replace(/<style[\s\S]*?<\/style>/gi, '\n')
    .replace(/<!--[\s\S]*?-->/g, '\n')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|tr|h\d|section|article)>/gi, '\n')
    .replace(/<[^>]+>/g, '\n');
  return decodeEntities(cleaned).split(/\r?\n/).map(x => x.replace(/\u00a0/g, ' ').trim()).filter(Boolean);
}

function getSetCookies(res) {
  try {
    if (res && res.headers && typeof res.headers.getSetCookie === 'function') return res.headers.getSetCookie();
    if (res && res.headers && typeof res.headers.raw === 'function') return res.headers.raw()['set-cookie'] || [];
  } catch { /* ignore */ }
  return [];
}
function addCookies(jar, setCookie) {
  const first = String(setCookie || '').split(';')[0];
  const eq = first.indexOf('=');
  if (eq > 0) jar.set(first.slice(0, eq).trim(), first.slice(eq + 1).trim());
}

async function httpFetch(fetchImpl, url, opts = {}, timeoutMs = TIMEOUT_MS) {
  const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timer = ctrl ? setTimeout(() => { try { ctrl.abort(); } catch { /* ignore */ } }, timeoutMs) : null;
  try {
    return await fetchImpl(url, { ...opts, signal: ctrl ? ctrl.signal : undefined });
  } finally {
    if (timer) clearTimeout(timer);
  }
}

// 한솥 공식 이벤트 게시판(최근 3페이지 = 최대 30건) 목록을 가져온다.
// 페이지의 CSRF 토큰 + 세션 쿠키가 있어야 /api/board/event POST 가 통과한다.
export async function fetchHsdEvents(fetchImpl = fetch) {
  const pageRes = await httpFetch(fetchImpl, HSD_EVENT_LIST, {
    headers: { 'User-Agent': UA, Accept: 'text/html,application/xhtml+xml' },
  });
  if (!pageRes.ok) throw new Error(`event_list HTTP ${pageRes.status}`);
  const html = await pageRes.text();
  const csrfMatch = /name=["']_csrf["'][^>]*content=["']([^"']+)/i.exec(html) || /name=["']_csrf["'][^>]*value=["']([^"']+)/i.exec(html);
  const csrf = csrfMatch ? csrfMatch[1] : '';
  const jar = new Map();
  for (const c of getSetCookies(pageRes)) addCookies(jar, c);

  const events = [];
  for (let pageNo = 1; pageNo <= 3; pageNo++) {
    const headers = {
      'User-Agent': UA,
      Accept: 'application/json; charset=utf-8',
      'Content-Type': 'application/json; charset=utf-8',
      'X-Requested-With': 'XMLHttpRequest',
      Referer: HSD_EVENT_LIST,
    };
    if (csrf) headers['X-CSRF-TOKEN'] = csrf;
    if (jar.size) headers.Cookie = [...jar.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
    const res = await httpFetch(fetchImpl, HSD_EVENT_API, {
      method: 'POST', headers,
      body: JSON.stringify({ pageNo, pageSize: 12, cate: '', _csrf: csrf }),
    });
    if (!res.ok) throw new Error(`event api HTTP ${res.status}`);
    const data = await res.json();
    const list = data && Array.isArray(data.list) ? data.list : [];
    events.push(...list);
    for (const c of getSetCookies(res)) addCookies(jar, c);
    const last = data && data.pagination ? data.pagination.lastPageNo : null;
    if (!list.length || !last || pageNo >= last) break;
  }
  return events;
}

// 이벤트 목록에서 '한솥 매일할인' 성격의 공지를 골라 오늘(KST) 진행 중인 것과 가장 최근 종료분을 뽑는다.
export function classifyHsdEvents(events, today) {
  const normalized = (Array.isArray(events) ? events : [])
    .filter(e => e && DAILY_DISCOUNT_TITLE.test(String(e.title || '')))
    .map(e => ({
      idx: e.idx,
      title: stripTags(e.title),
      startDate: e.startDt ? kstDate(e.startDt) : null,
      endDate: e.endDt ? kstDate(e.endDt) : null,
      url: HSD_EVENT_VIEW(e.idx),
    }))
    .filter(e => e.startDate && e.endDate && isValidISODate(e.startDate) && isValidISODate(e.endDate));
  const active = normalized
    .filter(e => e.startDate <= today && today <= e.endDate)
    .sort((a, b) => String(b.idx).localeCompare(String(a.idx)));
  const finished = normalized
    .filter(e => e.endDate < today)
    .sort((a, b) => b.endDate.localeCompare(a.endDate) || String(b.idx).localeCompare(String(a.idx)));
  return { active, latestFinished: finished[0] || null };
}

// 푸드매거진 목록 HTML에서 글 카드(idx·제목·날짜)를 추출한다.
export function parseMagazineList(html) {
  const src = String(html || '');
  const out = [];
  const seen = new Set();
  const re = /bmode=view(?:&amp;|&)idx=(\d+)/g;
  const hits = [];
  let m;
  while ((m = re.exec(src))) hits.push({ pos: m.index, idx: m[1] });
  for (let i = 0; i < hits.length; i++) {
    const { pos, idx } = hits[i];
    if (seen.has(idx)) continue;
    const nextPos = i + 1 < hits.length ? hits[i + 1].pos : pos + 15000;
    const chunk = src.slice(pos, Math.min(nextPos, pos + 15000));
    const titleM = /<div class=["']title title-block["'][^>]*>([\s\S]*?)<\/div>/.exec(chunk);
    const dateM = /\b(20\d\d-\d\d-\d\d)\b/.exec(chunk);
    if (!titleM || !dateM) continue;
    seen.add(idx);
    out.push({
      idx,
      title: stripTags(titleM[1]),
      date: dateM[1],
      url: HSD_MAGAZINE_VIEW(idx),
    });
  }
  return out;
}

// 푸드매거진 본문 HTML에서 게시일·할인 기간·메뉴별 할인가를 추출한다.
// 본문에 가격이 텍스트로 적힌 경우에만 값을 낸다(이미지에만 있으면 파싱 실패로 남긴다).
export function parseMagazineArticle(html, defs = HSD_DEFS) {
  const lines = htmlToLines(html);
  const norm = s => String(s || '').replace(/\s+/g, '');

  // 게시일: 본문 상단의 YYYY-MM-DD 줄(보통 제목 바로 다음 줄)
  const dateIdx = lines.findIndex(l => /^20\d\d-\d\d-\d\d$/.test(l));
  const date = dateIdx >= 0 ? lines[dateIdx] : null;
  // 제목: 게시일 바로 위(최대 3줄)에 '할인'이 들어간 줄, 없으면 앞쪽의 할인 안내 줄
  let title = '';
  if (dateIdx >= 0) {
    for (let i = dateIdx - 1; i >= Math.max(0, dateIdx - 3); i--) {
      if (/할인/.test(lines[i])) { title = lines[i]; break; }
    }
  }
  if (!title) title = lines.find((l, i) => i < 30 && /한솥\s*할인|요일별\s*할인|매일\s*할인|매일매일\s*할인/.test(l)) || '';

  // 기간: "2026년 1월 1일부터 1월 31일까지"
  let periodStart = null, periodEnd = null;
  const joined = lines.join(' ');
  const perm = /(\d{4})년\s*(\d{1,2})월\s*(\d{1,2})일부터\s*(?:(\d{4})년\s*)?(\d{1,2})월\s*(\d{1,2})일까지/.exec(joined);
  if (perm) {
    const y = perm[1];
    periodStart = `${y}-${pad2(Number(perm[2]))}-${pad2(Number(perm[3]))}`;
    periodEnd = `${perm[4] || y}-${pad2(Number(perm[5]))}-${pad2(Number(perm[6]))}`;
  }

  // 메뉴별 할인가: 메뉴 이름이 나온 줄 바로 뒤(최대 15줄)에서 첫 "N,NNN원" 값을 찾는다.
  const prices = {};
  const evidence = {};
  for (const def of defs) {
    const target = norm(def.name);
    const nameIdx = lines.findIndex(l => norm(l).includes(target));
    if (nameIdx < 0) { prices[def.id] = null; continue; }
    let price = null, ev = null;
    for (let i = nameIdx; i < Math.min(lines.length, nameIdx + 16); i++) {
      const m = /(?<![\d,])(\d{1,3}(?:,\d{3})+|\d{3,6})\s*원/.exec(lines[i]);
      if (m) { price = Number(m[1].replace(/,/g, '')); ev = lines[i].slice(0, 60); break; }
    }
    prices[def.id] = price;
    evidence[def.id] = ev ? { line: nameIdx, text: ev } : null;
  }
  return { title, date, periodStart, periodEnd, prices, evidence };
}

function daysBetween(a, b) {
  const t = s => Date.UTC(Number(s.slice(0, 4)), Number(s.slice(5, 7)) - 1, Number(s.slice(8, 10)));
  return Math.round((t(a) - t(b)) / 86400000);
}

// 진행 중인 한솥 매일할인 공지와 같은 기간의 푸드매거진 글을 찾아 본문을 파싱한다.
export async function findHsdMagazineForEvent(fetchImpl, event, { maxPages = 8 } = {}) {
  const candidates = [];
  for (let page = 1; page <= maxPages; page++) {
    const url = page === 1 ? HSD_MAGAZINE_LIST : HSD_MAGAZINE_LIST + `?q=YToxOntzOjEyOiJrZXl3b3JkX3R5cGUiO3M6MzoiYWxsIjt9&page=${page}`;
    const res = await httpFetch(fetchImpl, url, { headers: { 'User-Agent': UA, Accept: 'text/html' } });
    if (!res.ok) throw new Error(`magazine list HTTP ${res.status}`);
    const posts = parseMagazineList(await res.text());
    if (!posts.length) break;
    const matched = posts.filter(p => MAGAZINE_DISCOUNT_TITLE.test(p.title)
      && p.date && daysBetween(p.date, event.startDate) >= -21 && p.date <= event.endDate);
    candidates.push(...matched);
    // 목록은 최신순. 이 페이지의 가장 오래된 글이 이미 공지 시작 21일 전보다 오래됐으면 더 볼 필요 없다.
    const oldest = posts[posts.length - 1];
    if (oldest && oldest.date && daysBetween(oldest.date, event.startDate) < -21) break;
    if (candidates.length) break;
  }
  if (!candidates.length) return null;
  const post = candidates.sort((a, b) => b.date.localeCompare(a.date))[0];
  const res = await httpFetch(fetchImpl, post.url, { headers: { 'User-Agent': UA, Accept: 'text/html' } });
  if (!res.ok) throw new Error(`magazine view HTTP ${res.status}`);
  const parsed = parseMagazineArticle(await res.text());
  return { post, ...parsed };
}

function preservedErrorRecords(hsdReason) {
  return HSD_DEFS.map(def => ({ id: def.id, preserveVerifiedAt: true, sourceNote: hsdReason }));
}

// 메인 수집 함수. 네트워크 오류가 나도 던지지 않고 기록을 반환한다.
export async function crawlDeals({ today, fetchImpl = fetch } = {}) {
  const day = today && isValidISODate(today) ? today : todaySeoul();
  const records = [];
  const sources = [];
  const report = { today: day, hsd: null, magazine: null };

  // 1) 한솥 이벤트 게시판
  let events = null, hsdError = null;
  try {
    events = await fetchHsdEvents(fetchImpl);
  } catch (e) {
    hsdError = e && e.message ? e.message : String(e);
  }

  if (!events) {
    sources.push({ id: 'hsd-event-board', label: '한솥도시락 공식 이벤트 게시판', ok: false, error: hsdError });
    records.push(...preservedErrorRecords(NOTE_HSD_ERROR));
    report.hsd = { ok: false, error: hsdError };
  } else {
    const cls = classifyHsdEvents(events, day);
    report.hsd = {
      ok: true, eventsChecked: events.length,
      active: cls.active.map(e => ({ idx: e.idx, title: e.title, startDate: e.startDate, endDate: e.endDate, url: e.url })),
      latestFinished: cls.latestFinished,
    };
    const active = cls.active[0] || null;
    if (!active) {
      const recent = cls.latestFinished;
      const note = `자동 점검: 한솥 공식 이벤트 게시판에 진행 중인 매일할인 공지 없음${recent ? `(최근 ${recent.startDate}~${recent.endDate})` : ''} — 마지막 수동 확인값 보존`;
      sources.push({
        id: 'hsd-event-board', label: '한솥도시락 공식 이벤트 게시판', ok: true, eventsChecked: events.length,
        detail: `진행 중인 매일할인 공지 없음${recent ? ` · 최근 ${recent.startDate}~${recent.endDate} (idx ${recent.idx})` : ''}`,
      });
      records.push(...HSD_DEFS.map(def => ({
        id: def.id, status: 'needs_recheck', badgeKind: 'ref', preserveVerifiedAt: true, sourceNote: note,
      })));
    } else {
      sources.push({
        id: 'hsd-event-board', label: '한솥도시락 공식 이벤트 게시판', ok: true, eventsChecked: events.length,
        detail: `진행 중 매일할인: ${active.title} (${active.startDate}~${active.endDate}) · ${active.url}`,
      });
      let mag = null, magError = null;
      try {
        mag = await findHsdMagazineForEvent(fetchImpl, active);
      } catch (e) {
        magError = e && e.message ? e.message : String(e);
      }
      report.magazine = mag
        ? { found: true, idx: mag.post.idx, title: mag.post.title, date: mag.post.date, url: mag.post.url, prices: mag.prices, periodEnd: mag.periodEnd }
        : { found: false, error: magError };

      const validUntil = active.endDate;
      const periodLabel = `${active.startDate}~${validUntil}`;

      if (mag && mag.prices) {
        sources.push({
          id: 'hsd-magazine', label: '한솥도시락 공식 푸드매거진', ok: true,
          detail: `${mag.post.title} (${mag.post.date}) · ${mag.post.url}`,
        });
        for (const def of HSD_DEFS) {
          const price = mag.prices[def.id];
          const priceOk = Number.isFinite(price) && price > 0 && price < def.listPrice;
          if (priceOk) {
            records.push({
              id: def.id,
              eventPrice: price,
              status: 'ok',
              badgeKind: 'ok',
              statusLabel: '요일할인 공식 공지 확인',
              conditions: `매장 주문 기준 · ${def.weekdays}요일 요일할인 · 1회 10개 한도 · ${periodLabel} 공식 공지`,
              validUntil,
              source: `한솥도시락 공식 푸드매거진 ${mag.post.date} · 이벤트 게시판 idx ${active.idx}`,
              sourceUrl: mag.post.url,
              sourceNote: `자동 확인: 한솥 공식 공지(${periodLabel})에서 메뉴·할인가 파싱`,
              caution: `매장 주문 기준(1회 10개 한도) · 배달앱 가격 상이 · ${validUntil}까지 공식 공지 기준`,
            });
          } else {
            records.push({
              id: def.id, status: 'needs_recheck', badgeKind: 'ref', preserveVerifiedAt: true,
              sourceNote: `한솥 공식 이벤트 게시판에 매일할인 진행 중(${periodLabel})이나 이 메뉴의 할인가를 공식 매거진 본문에서 파싱하지 못함 — 마지막 수동 확인값 보존`,
            });
          }
        }
      } else {
        sources.push({
          id: 'hsd-magazine', label: '한솥도시락 공식 푸드매거진', ok: false,
          detail: magError ? `오류: ${magError}` : '진행 중인 공지와 맞는 매거진 글 없음/가격 텍스트 미확인',
        });
        for (const def of HSD_DEFS) {
          records.push({
            id: def.id, status: 'needs_recheck', badgeKind: 'ref', preserveVerifiedAt: true,
            sourceNote: `한솥 공식 이벤트 게시판에 매일할인 진행 중(${periodLabel})이나 메뉴별 할인가를 공식 매거진에서 자동 확인하지 못함 — 마지막 수동 확인값 보존`,
          });
        }
      }
    }
  }

  // 2) 편의점 구독·타임세일: 공개 웹 자동 확인 불가 -> last-good 보존 + sourceNote
  sources.push({
    id: 'conv-subscription', label: '편의점 구독·타임세일 7건', ok: true, skipped: true,
    detail: '공개 웹에서 자동 확인 불가(앱 전용 안내) — 기존 값·확인일 보존, sourceNote만 기록',
  });
  for (const id of NON_CRAWLABLE_IDS) records.push({ id, preserveVerifiedAt: true, sourceNote: NOTE_CONV_PRESERVED });

  return {
    ok: true,
    today: day,
    records,
    sources,
    report,
    summary: {
      autoUpdatedIds: records.filter(r => r.preserveVerifiedAt !== true).map(r => r.id),
      preservedIds: records.filter(r => r.preserveVerifiedAt === true).map(r => r.id),
    },
  };
}

function main() {
  const args = {};
  const argv = process.argv.slice(2);
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--out') { args.out = argv[++i]; }
    else if (argv[i] === '--today') { args.today = argv[++i]; }
  }
  crawlDeals({ today: args.today }).then(result => {
    const text = JSON.stringify(result, null, 2) + '\n';
    if (args.out) {
      fs.mkdirSync(path.dirname(path.resolve(args.out)), { recursive: true });
      fs.writeFileSync(args.out, text, 'utf8');
      console.error(`wrote ${args.out} (${result.records.length} records, ${result.summary.autoUpdatedIds.length} auto-updated)`);
    } else {
      process.stdout.write(text);
    }
  }).catch(e => {
    console.error('crawl failed:', e && e.stack ? e.stack : e);
    // 수집 스크립트가 죽어도 파이프라인이 기존 데이터를 보존할 수 있게 실패 페이로드를 남긴다.
    const fail = { ok: false, error: String(e && e.message ? e.message : e) };
    if (args.out) { try { fs.writeFileSync(args.out, JSON.stringify(fail, null, 2) + '\n', 'utf8'); } catch { /* ignore */ } }
    else process.stdout.write(JSON.stringify(fail, null, 2) + '\n');
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
