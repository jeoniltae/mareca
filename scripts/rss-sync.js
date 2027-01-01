// @ts-check
const fs = require('node:fs');
const cheerio = require('cheerio');
const RSSParser = require('rss-parser');
const { createClient } = require('@supabase/supabase-js');

const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_SERVICE_KEY = process.env.SUPABASE_SERVICE_KEY;

if (!SUPABASE_URL || !SUPABASE_SERVICE_KEY) {
  console.error('SUPABASE_URL 또는 SUPABASE_SERVICE_KEY 환경변수가 없습니다.');
  process.exit(1);
}

const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_KEY);

const RSS_FEEDS = [
  // 기독일보 RSS는 본문 앞 200자 안팎만 보내므로 뒷부분의 키워드는 기사 페이지에서 찾는다
  { url: 'http://christiandaily.co.kr/rss', source_name: '기독일보', checkBody: true },
  // 크리스천투데이 RSS는 기사 번호순 상위 20개뿐이라, 미리 써 두고 며칠 뒤 발행한 기사는 한 번도 실리지 않는다.
  // 발행 시각순인 목회/신학 목록을 함께 확인한다
  {
    url: 'https://www.christiantoday.co.kr/rss',
    source_name: '크리스천투데이',
    listUrl: 'https://www.christiantoday.co.kr/sections/pd',
  },
];

const parser = new RSSParser({
  timeout: 10000,
  headers: { 'User-Agent': 'Mozilla/5.0 (compatible; mareca-rss-bot/1.0)' },
});

const KEYWORDS = [
  '마스터스개혁파총회',
  '마스터스개혁파',
  '마스터스총회',
  '마스터스세미너리',
  '최더함',
  '바로선개혁교회',
  'Masters Reformed Church Assembly',
];

// 기사 페이지를 한 번에 받는 개수 (언론사 서버 부담 제한)
const BODY_FETCH_BATCH = 5;

// 크리스천투데이 robots.txt의 Crawl-delay: 30
const LIST_CRAWL_DELAY_MS = 30_000;

// 일시적인 접속 오류로 실행 전체가 실패하지 않도록 다시 시도하는 횟수
const PAGE_FETCH_RETRIES = 2;

// 목록에서 이미 확인한 기사 URL. Actions 캐시로 다음 실행에 넘겨 같은 기사를 다시 요청하지 않는다
const CHECKED_FILE = '.rss-checked.json';

/** @param {number} ms */
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * @param {string | null | undefined} text
 * @returns {boolean}
 */
function matchesKeyword(text) {
  if (!text) return false;
  const normalized = text.replace(/\s+/g, '');
  return KEYWORDS.some((kw) => normalized.includes(kw.replace(/\s+/g, '')));
}

/**
 * @param {string | null | undefined} dateStr
 * @returns {string | null}
 */
function parseDate(dateStr) {
  if (!dateStr) return null;
  const d = new Date(dateStr);
  if (isNaN(d.getTime())) return null;
  return d.toISOString().split('T')[0];
}

/**
 * @param {object} item
 * @returns {string | null}
 */
function extractImageFromRSS(item) {
  if (item.enclosure?.url) return item.enclosure.url;
  if (item['media:content']?.['$']?.url) return item['media:content']['$'].url;
  if (item['media:thumbnail']?.['$']?.url) return item['media:thumbnail']['$'].url;
  const match = typeof item.content === 'string'
    ? item.content.match(/<img[^>]+src=["']([^"']+)["']/)
    : null;
  return match ? match[1] : null;
}

/**
 * 기사 URL에서 og:image 메타태그를 파싱해 반환
 * @param {string} articleUrl
 * @returns {Promise<string | null>}
 */
async function fetchOgImage(articleUrl) {
  try {
    const res = await fetch(articleUrl, {
      signal: AbortSignal.timeout(8000),
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; mareca-rss-bot/1.0)' },
    });
    if (!res.ok) return null;
    const html = await res.text();
    const match = html.match(/<meta[^>]+property=["']og:image["'][^>]+content=["']([^"']+)["']/i)
      ?? html.match(/<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:image["']/i);
    return match ? match[1] : null;
  } catch {
    return null;
  }
}

/**
 * 기독일보 기사 페이지에서 본문 HTML만 잘라 반환
 * 페이지 하단의 다른 기사 목록에 걸리지 않도록 본문 구간으로 한정한다
 * @param {string} articleUrl
 * @returns {Promise<string | null>}
 */
async function fetchArticleBody(articleUrl) {
  try {
    const res = await fetch(articleUrl, {
      signal: AbortSignal.timeout(8000),
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; mareca-rss-bot/1.0)' },
    });
    if (!res.ok) return null;
    const html = await res.text();
    const match = html.match(/itemprop="articleBody"[^>]*>([\s\S]*?)<div class="sns-go"/);
    return match ? match[1] : null;
  } catch {
    return null;
  }
}

/**
 * 제목·요약에서 걸러진 항목 중 기사 본문에 키워드가 있는 항목을 반환
 * @template {{ url: string, og_title: string | null }} T
 * @param {T[]} articles
 * @returns {Promise<T[]>}
 */
async function filterByBody(articles) {
  /** @type {T[]} */
  const matched = [];
  for (let i = 0; i < articles.length; i += BODY_FETCH_BATCH) {
    const batch = articles.slice(i, i + BODY_FETCH_BATCH);
    const bodies = await Promise.all(batch.map((a) => fetchArticleBody(a.url)));
    batch.forEach((a, j) => {
      if (!matchesKeyword(bodies[j])) return;
      console.log(`  [본문] ${a.og_title}`);
      matched.push(a);
    });
  }
  return matched;
}

/**
 * 페이지를 받아 반환. 실패하면 이유를 남기고 크롤링 간격만큼 쉰 뒤 다시 시도한다
 * @param {string} url
 * @returns {Promise<cheerio.CheerioAPI | null>}
 */
async function fetchPage(url) {
  for (let attempt = 0; attempt <= PAGE_FETCH_RETRIES; attempt++) {
    if (attempt > 0) await sleep(LIST_CRAWL_DELAY_MS);
    try {
      const res = await fetch(url, {
        signal: AbortSignal.timeout(15000),
        headers: { 'User-Agent': 'Mozilla/5.0 (compatible; mareca-rss-bot/1.0)' },
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return cheerio.load(await res.text());
    } catch (err) {
      // 네이티브 fetch는 실제 원인(ECONNRESET 등)을 cause에 담는다
      const reason = [err.message, err.cause?.code ?? err.cause?.message].filter(Boolean).join(' / ');
      console.warn(`  접속 실패 (${attempt + 1}/${PAGE_FETCH_RETRIES + 1}회): ${reason} — ${url}`);
    }
  }
  return null;
}

/** @returns {Set<string>} */
function loadChecked() {
  try {
    return new Set(JSON.parse(fs.readFileSync(CHECKED_FILE, 'utf8')));
  } catch {
    return new Set(); // 첫 실행이거나 캐시가 만료됨 — 목록 전체를 다시 확인한다
  }
}

/**
 * 목록 페이지에서 RSS에 없는 기사를 찾아 본문에 키워드가 있는 항목을 반환
 * @param {string} listUrl
 * @param {string} source_name
 * @param {Set<string>} rssUrls RSS에 본문까지 실려 이미 확인된 URL
 */
async function checkList(listUrl, source_name, rssUrls) {
  await sleep(LIST_CRAWL_DELAY_MS);
  const $list = await fetchPage(listUrl);
  // 발행 시각이 있는 항목만 본문 목록이다 (사이드바의 인기·추천 기사 제외)
  const entries = $list
    ? $list('li:has(> .media-row time[datetime])').toArray().map((el) => ({
        url: $list(el).find('h3 a').attr('href') ?? '',
        published_at: ($list(el).find('time').attr('datetime') ?? '').slice(0, 10),
      })).filter((e) => e.url && e.published_at)
    : [];

  if (entries.length === 0) {
    console.error(`[${source_name}] 목록 확인 실패 (${$list ? '페이지 구조 변경' : '접속 오류'}): ${listUrl}`);
    return { success: false, matched: [], checked: [] };
  }

  const previous = loadChecked();
  const checked = entries.map((e) => e.url).filter((u) => rssUrls.has(u) || previous.has(u));
  const targets = entries.filter((e) => !checked.includes(e.url));
  console.log(`[${source_name}] 목록 ${entries.length}건 중 ${targets.length}건 본문 확인`);

  const matched = [];
  let failures = 0;
  for (const { url, published_at } of targets) {
    await sleep(LIST_CRAWL_DELAY_MS);
    const $ = await fetchPage(url);
    const body = $?.('.article-content');
    if (!$ || !body?.length) {
      console.warn(`  [목록] 본문을 읽지 못함, 다음 실행에 재시도: ${url}`);
      failures++;
      continue;
    }
    checked.push(url);
    body.find('script, style').remove();
    const og_title = $('meta[property="og:title"]').attr('content') ?? null;
    if (!matchesKeyword(og_title) && !matchesKeyword(body.text())) continue;
    console.log(`  [목록] ${og_title}`);
    matched.push({
      url,
      og_title,
      og_image: $('meta[property="og:image"]').attr('content') ?? null,
      og_description: $('meta[property="og:description"]').attr('content') ?? null,
      source_name,
      published_at,
    });
  }

  // 여러 건을 모두 못 읽었으면 장애나 마크업 변경이므로 실패로 드러낸다.
  // 1건뿐이면 그 기사만의 문제일 수 있어 넘어간다. 못 읽은 기사는 다음 실행에 다시 확인하므로 장애가 이어지면 2건 이상이 된다
  const success = failures < 2 || failures < targets.length;
  if (!success) console.error(`[${source_name}] 목록 기사 본문을 한 건도 읽지 못했습니다.`);
  return { success, matched, checked };
}

/**
 * @param {{ url: string, source_name: string, checkBody?: boolean, listUrl?: string }} feed
 */
async function syncFeed({ url, source_name, checkBody, listUrl }) {
  console.log(`[${source_name}] 파싱 시작: ${url}`);
  let feed;
  try {
    feed = await parser.parseURL(url);
  } catch (err) {
    console.error(`[${source_name}] RSS 파싱 실패:`, err.message);
    return { success: false, count: 0 };
  }

  const items = feed.items
    .map((item) => ({
      url: item.link ?? item.guid ?? '',
      og_title: item.title ?? null,
      og_image: extractImageFromRSS(item),
      og_description: item.contentSnippet ?? item.summary ?? null,
      source_name,
      published_at: parseDate(item.pubDate ?? item.isoDate ?? item.date) ?? new Date().toISOString().split('T')[0],
    }))
    .filter((a) => a.url);

  const filtered = items.filter((a) => matchesKeyword(a.og_title) || matchesKeyword(a.og_description));
  if (checkBody) {
    const unmatched = items.filter((a) => !filtered.includes(a));
    filtered.push(...(await filterByBody(unmatched)));
  }

  // RSS에서 이미지를 못 가져온 항목만 OG 파싱
  const articles = await Promise.all(
    filtered.map(async (a) => {
      if (a.og_image || !a.url) return a;
      const ogImage = await fetchOgImage(a.url);
      if (ogImage) console.log(`  [OG] ${a.og_title} → ${ogImage}`);
      return { ...a, og_image: ogImage };
    })
  );

  // 목록 확인이 실패해도 RSS에서 찾은 기사는 저장한다
  const list = listUrl
    ? await checkList(listUrl, source_name, new Set(items.map((a) => a.url)))
    : null;
  if (list) articles.push(...list.matched);
  const success = list?.success ?? true;

  if (articles.length === 0) {
    console.log(`[${source_name}] 항목 없음`);
    if (list?.success) fs.writeFileSync(CHECKED_FILE, JSON.stringify(list.checked));
    return { success, count: 0 };
  }

  const { error } = await supabase
    .from('press_articles')
    // RSS 본문은 언론사가 사이트에서 고쳐도 갱신되지 않아, 덮어쓰면 수동 정정이 옛 문구로 되돌아간다
    .upsert(articles, { onConflict: 'url', ignoreDuplicates: true });

  if (error) {
    console.error(`[${source_name}] Supabase upsert 실패:`, error.message);
    return { success: false, count: 0 };
  }

  // 저장까지 끝난 뒤에 기록해야 저장 실패한 기사를 다음 실행에서 다시 찾는다
  if (list?.success) fs.writeFileSync(CHECKED_FILE, JSON.stringify(list.checked));

  console.log(`[${source_name}] ${articles.length}건 upsert 완료`);
  return { success, count: articles.length };
}

async function main() {
  let total = 0;
  const failed = [];

  for (const feed of RSS_FEEDS) {
    const { success, count } = await syncFeed(feed);
    if (!success) failed.push(feed.source_name);
    total += count;
  }

  console.log(`\n전체 완료: ${total}건 처리됨`);

  // syncFeed가 예외를 잡아 정상 반환하므로, 여기서 종료 코드를 올리지 않으면
  // 언론사 RSS가 죽어도 Actions가 초록불로 표시되어 장애를 놓친다.
  if (failed.length > 0) {
    console.error(`처리 실패한 피드: ${failed.join(', ')}`);
    process.exit(1);
  }
}

main().catch((err) => {
  console.error('치명적 오류:', err);
  process.exit(1);
});
