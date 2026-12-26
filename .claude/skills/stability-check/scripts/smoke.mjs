// 소스 정합성과 실행 중인 사이트를 읽기 전용(GET/HEAD)으로 점검하는 안정성 검사 스크립트
//
// 사용법 (저장소 루트에서)
//   node .claude/skills/stability-check/scripts/smoke.mjs --static-only
//   node .claude/skills/stability-check/scripts/smoke.mjs --base http://localhost:3100 --baseline https://www.mareca.org
//   node .claude/skills/stability-check/scripts/smoke.mjs --base https://www.mareca.org
//
// 종료 코드: 0 = FAIL 없음, 1 = FAIL 있음, 2 = 스크립트를 실행할 수 없음
// JS를 실행하지 않으므로 ViewTracker가 돌지 않는다(조회수 불변). 쓰기 요청을 추가하지 않는다.

import fs from 'node:fs'
import path from 'node:path'
import { parseArgs } from 'node:util'

// ─── 프로젝트 고정값 ────────────────────────────────────────────────────────────
// 소스에서 자동으로 뽑지 않는다. 가드가 실수로 지워지면 검사 대상에서도 같이 빠지기 때문이다.
const RESTRICTED = ['/resources', '/report', '/online-admin']
const RESTRICTED_BOARDS = ['sermon', 'worship', 'pastoral', 'education', 'minutes', 'church-plan']
// 상세에서 board를 필터링하는 게시판 — 다른 게시판 글 id로 열리면 안 된다
const BOARD_FILTERED = ['/community/album', '/community/open-lecture', '/community/philosophia', '/community/reformed-tv']

const CONCURRENCY = 6
const TIMEOUT_MS = 20_000
const SLOW_MS = 5_000
const NIL_UUID = '00000000-0000-0000-0000-000000000000'
const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}'

const { values: args } = parseArgs({
  options: {
    base: { type: 'string' },
    baseline: { type: 'string' },
    'static-only': { type: 'boolean', default: false },
  },
})
if (!fs.existsSync('src/app')) exitWith('저장소 루트에서 실행해야 합니다 (src/app 없음)')
if (!args['static-only'] && !args.base) exitWith('--base <주소> 또는 --static-only가 필요합니다')

function exitWith(message) {
  console.error(message)
  process.exit(2)
}

const read = (file) => fs.readFileSync(file, 'utf8')
const isRestricted = (route) => RESTRICTED.some((p) => route === p || route.startsWith(`${p}/`))

/** 결과 모음. 같은 key + code의 실패가 기준 사이트에도 있으면 [기존]으로 본다. */
function createReport() {
  const items = new Map()
  const add = (level) => (key, code, detail = '') => items.set(key, { level, code, detail })
  return { items, ok: add('OK'), warn: add('WARN'), fail: add('FAIL') }
}

// ─── 라우트 수집 ────────────────────────────────────────────────────────────────
function collectRoutes() {
  const routes = fs
    .readdirSync('src/app', { recursive: true })
    .map((f) => f.split(path.sep).join('/'))
    .filter((f) => /(^|\/)page\.tsx$/.test(f))
    .map((f) => {
      const file = `src/app/${f}`
      const source = read(file)
      const route = `/${f.replace(/\/?page\.tsx$/, '')}`
      const redirectTo = source.includes('createClient') ? null : source.match(/^\s*redirect\('([^']+)'\)/m)?.[1] ?? null
      return { route, file, source, redirectTo }
    })
  const isForm = (r) => /\/(new|edit)$/.test(r.route)
  return {
    all: routes,
    restricted: routes.filter((r) => isRestricted(r.route) && !r.route.includes('[')),
    aliases: routes.filter((r) => r.redirectTo && !isRestricted(r.route)),
    newForms: routes.filter((r) => r.route.endsWith('/new') && !isRestricted(r.route)),
    details: routes.filter((r) => r.route.endsWith('/[id]') && !isRestricted(r.route)),
    pages: routes.filter((r) => !r.route.includes('[') && !r.redirectTo && !isForm(r) && !isRestricted(r.route)),
  }
}

// ─── 1. 소스 정합성 ─────────────────────────────────────────────────────────────
function checkSource(routes) {
  const r = createReport()
  const srcFiles = fs
    .readdirSync('src', { recursive: true })
    .map((f) => `src/${f.split(path.sep).join('/')}`)
    .filter((f) => /\.tsx?$/.test(f))
  const sources = srcFiles.map((file) => ({ file, text: read(file) }))
  const sitemap = read('src/app/sitemap.ts')
  const llms = read('public/llms.txt')
  const feed = read('src/app/feed.xml/route.ts')

  const listOr = (key, code, level, bad, okText) =>
    bad.length ? r[level](key, code, bad.join(', ')) : r.ok(key, 'ok', okText)

  listOr('JSON-LD 직렬화', 'raw-json-ld', 'fail',
    sources.filter((s) => /__html:\s*JSON\.stringify/.test(s.text)).map((s) => s.file),
    'JSON.stringify 직접 삽입 없음')

  listOr('상세 페이지 필수 요소', 'detail-missing', 'fail',
    routes.details.flatMap((d) => {
      const missing = ['generateMetadata', 'notFound()', 'toJsonLdHtml'].filter((t) => !d.source.includes(t))
      return missing.length ? [`${d.route}: ${missing.join('·')} 없음`] : []
    }),
    `${routes.details.length}개 라우트에 metadata·notFound·JSON-LD 있음`)

  // 목록·상세가 조회하는 board 값이 sitemap 매핑에 있는지. 오타가 나면 상세 글이 조용히 빠진다
  const boardMap = sitemap.match(/BOARD_PATH_MAP[^{]*\{([\s\S]*?)\n\}/)?.[1] ?? ''
  const mapped = Object.fromEntries([...boardMap.matchAll(/'([^']+)':\s*'([^']+)'/g)].map((m) => [m[1], m[2]]))
  const used = new Map()
  for (const p of [...routes.pages, ...routes.details]) {
    const values = [
      ...p.source.matchAll(/\.eq\(['"]board['"],\s*['"]([^'"]+)['"]/g),
      ...p.source.matchAll(/\bBOARD\s*=\s*['"]([^'"]+)['"]/g),
    ]
    if (p.route !== '/') for (const v of values) used.set(v[1], p.route.replace('/[id]', ''))
  }
  listOr('sitemap 게시판 매핑', 'board-unmapped', 'fail',
    [...used].filter(([board, route]) => mapped[board] !== route).map(([board, route]) => `board '${board}' → ${route} 매핑 없음`),
    `${used.size}개 게시판 일치`)

  listOr('sitemap 정적 경로', 'route-unlisted', 'warn',
    routes.pages.map((p) => p.route).filter((p) => p !== '/' && !p.startsWith('/login') && !sitemap.includes(`\${BASE_URL}${p}\``)),
    '공개 페이지가 모두 등록됨')

  listOr('접근 제한 경로 노출', 'restricted-listed', 'fail',
    RESTRICTED.flatMap((p) => [
      ...(sitemap.includes(`${p}/`) || sitemap.includes(`'${p}'`) ? [`sitemap.ts에 ${p}`] : []),
      ...(llms.includes(`mareca.org${p}`) ? [`llms.txt에 ${p}`] : []),
      ...(feed.includes(`'${p}/`) ? [`feed.xml에 ${p}`] : []),
    ]),
    'sitemap·llms.txt·feed.xml에 없음')

  listOr('접근 제한 가드', 'guard-missing', 'fail',
    RESTRICTED.filter((p) => {
      const file = `src/app${p}/layout.tsx`
      return !fs.existsSync(file) || !/ALLOWED_EMAILS[\s\S]*redirect\('\/'\)/.test(read(file))
    }).map((p) => `${p}/layout.tsx`),
    `${RESTRICTED.length}개 layout에 있음`)

  const example = read('.env.example')
  const envNames = new Set(sources.flatMap((s) => [...s.text.matchAll(/process\.env\.([A-Z_]+)/g)].map((m) => m[1])))
  listOr('환경변수 문서화', 'env-undocumented', 'warn',
    [...envNames].filter((n) => n !== 'NODE_ENV' && !new RegExp(`^${n}=`, 'm').test(example)),
    '.env.example과 일치')

  listOr('console.log', 'console-log', 'warn',
    sources.filter((s) => /console\.log\(/.test(s.text)).map((s) => s.file), '없음')
  return r
}

// ─── 2. 실행 중인 사이트 ────────────────────────────────────────────────────────
function createClient(base) {
  let active = 0
  const waiting = []
  return async function get(target, init = {}) {
    if (active >= CONCURRENCY) await new Promise((resolve) => waiting.push(resolve))
    else active++
    const started = performance.now()
    try {
      const res = await fetch(new URL(target, base), {
        redirect: 'manual',
        signal: AbortSignal.timeout(TIMEOUT_MS),
        ...init,
      })
      const type = res.headers.get('content-type') ?? ''
      const body = /text|json|xml|javascript|manifest/.test(type) ? await res.text() : (await res.arrayBuffer(), '')
      return { status: res.status, type, body, location: res.headers.get('location'), headers: res.headers, ms: performance.now() - started }
    } catch (error) {
      return { status: 0, type: '', body: '', location: null, headers: new Headers(), ms: performance.now() - started, error: error.cause?.code ?? error.name }
    } finally {
      // 자리를 기다리는 요청이 있으면 active를 줄이지 않고 그대로 넘긴다
      const next = waiting.shift()
      if (next) next()
      else active--
    }
  }
}

// 이 앱은 스트리밍 때문에 redirect와 notFound가 HTTP 200으로 나온다. 본문으로 판별한다
const redirectTarget = (res) => {
  if (res.status >= 300 && res.status < 400) return new URL(res.location, 'http://x').pathname
  return res.body.match(/NEXT_REDIRECT;(?:replace|push);([^;"\\]+)/)?.[1] ?? null
}
const isNotFound = (res) => res.status === 404 || res.body.includes('NEXT_HTTP_ERROR_FALLBACK;404')

/** 정상 화면이 아니면 { code, detail }을, 정상이면 null을 돌려준다. */
function pageProblem(res) {
  if (res.status === 0) return { code: 'no-response', detail: `응답 없음 (${res.error})` }
  if (res.status !== 200) return { code: `http-${res.status}`, detail: `HTTP ${res.status}` }
  if (isNotFound(res)) return { code: 'not-found', detail: '404 화면' }
  const to = redirectTarget(res)
  if (to) return { code: 'redirected', detail: `${to}로 이동` }
  // 숫자 digest = 서버 렌더링 중 난 예외. HTTP는 200이어도 화면은 error.tsx다
  const digest = res.body.match(/\\?"digest\\?":\\?"(\d+)/)?.[1]
  if (digest) return { code: 'render-error', detail: `서버 렌더링 오류 (digest ${digest})` }
  if (!/<title>[^<]+/.test(res.body)) return { code: 'no-title', detail: 'title 없음' }
  return null
}

async function checkSite(base, routes) {
  const r = createReport()
  const get = createClient(base)
  const slow = []
  const latest = new Map() // 게시판 경로 → 최신 글 id
  const track = (route, res) => { if (res.ms > SLOW_MS) slow.push(`${route} ${(res.ms / 1000).toFixed(1)}s`) }
  // 절대 주소가 배포 도메인·localhost 어느 쪽으로 찍히든 검사 대상 서버에서 연다
  const onBase = (url) => {
    const u = new URL(url, base)
    return /(^|\.)mareca\.org$|^localhost$/.test(u.hostname) ? u.pathname + u.search : u.href
  }

  const root = await get('/')
  if (root.status === 0) {
    r.fail('서버 연결', 'no-response', `${base} — ${root.error}`)
    return r
  }

  const sitemap = await get('/sitemap.xml')
  const locs = [...sitemap.body.matchAll(/<loc>([^<]+)/g)].map((m) => new URL(m[1]).pathname)
  for (const loc of locs) {
    const m = loc.match(new RegExp(`^(.*)/(${UUID})$`))
    if (m && !latest.has(m[1])) latest.set(m[1], m[2])
  }
  // Supabase 조회가 실패해도 화면은 200에 빈 목록으로 나온다. 글이 0건이면 장애로 본다
  if (sitemap.status !== 200 || latest.size === 0) r.fail('sitemap.xml', 'sitemap-empty', `HTTP ${sitemap.status}, 게시글 URL 0건 — DB 조회 실패 의심`)
  else r.ok('sitemap.xml', 'ok', `URL ${locs.length}개`)
  const leaked = locs.filter(isRestricted)
  if (leaked.length) r.fail('sitemap 제한 경로', 'restricted-listed', leaked.slice(0, 3).join(', '))

  const jobs = []

  for (const { route } of routes.pages) {
    jobs.push((async () => {
      const res = route === '/' ? root : await get(route)
      track(route, res)
      const problem = pageProblem(res)
      if (problem) return r.fail(`화면 ${route}`, problem.code, problem.detail)
      if (latest.has(route) && !new RegExp(`${route}/${UUID}`).test(res.body)) {
        return r.fail(`화면 ${route}`, 'empty-list', '글이 있는데 목록이 비어 있음')
      }
      r.ok(`화면 ${route}`, 'ok')
    })())
  }

  for (const [board, id] of latest) {
    const route = `${board}/${id}`
    jobs.push((async () => {
      const key = `상세 ${board}/[id]`
      const res = await get(route)
      track(route, res)
      const problem = pageProblem(res)
      if (problem) return r.fail(key, problem.code, `${problem.detail} (${id})`)
      const canonical = res.body.match(/<link rel="canonical" href="([^"]+)"/)?.[1]
      if (!canonical || new URL(canonical, base).pathname !== route) return r.fail(key, 'canonical', `canonical: ${canonical ?? '없음'}`)
      const scripts = [...res.body.matchAll(/<script type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/g)].map((m) => m[1])
      try {
        if (!scripts.map((s) => JSON.parse(s)).some((j) => /Article/.test(JSON.stringify(j['@type'] ?? j['@graph'] ?? '')))) {
          return r.fail(key, 'no-article', 'Article JSON-LD 없음')
        }
      } catch {
        return r.fail(key, 'json-ld-broken', 'JSON-LD 파싱 실패')
      }
      const image = res.body.match(/<meta property="og:image" content="([^"]+)"/)?.[1]?.replaceAll('&amp;', '&')
      if (!image) return r.warn(key, 'no-og-image', 'og:image 없음 — 카카오 공유 썸네일 누락')
      const img = await get(onBase(image))
      if (img.status !== 200 || !img.type.startsWith('image/')) return r.warn(key, 'og-image-broken', `og:image HTTP ${img.status || img.error} (${id})`)
      r.ok(key, 'ok')
    })())
    jobs.push((async () => {
      const to = redirectTarget(await get(`${route}/edit`))
      if (board === '/news/press') return // 수집 기사라 수정 화면이 없다
      if (to?.startsWith('/login')) r.ok(`로그인 필요 ${board}/[id]/edit`, 'ok')
      else r.fail(`로그인 필요 ${board}/[id]/edit`, 'open', `비로그인인데 /login으로 가지 않음 (${to ?? '이동 없음'})`)
    })())
  }

  for (const { route } of routes.newForms) {
    jobs.push((async () => {
      const to = redirectTarget(await get(route))
      if (to?.startsWith('/login')) r.ok(`로그인 필요 ${route}`, 'ok')
      else r.fail(`로그인 필요 ${route}`, 'open', `비로그인인데 /login으로 가지 않음 (${to ?? '이동 없음'})`)
    })())
  }

  for (const { route } of routes.restricted) {
    jobs.push((async () => {
      const res = await get(route)
      const to = redirectTarget(res)
      if (new RegExp(`${route}/${UUID}`).test(res.body)) r.fail(`접근 제한 ${route}`, 'leak', '이동은 하지만 응답 본문에 글 링크가 들어 있음')
      else if (to === null) r.fail(`접근 제한 ${route}`, 'open', '비로그인에게 열려 있음')
      else r.ok(`접근 제한 ${route}`, 'ok')
    })())
  }

  for (const { route, redirectTo } of routes.aliases) {
    jobs.push((async () => {
      const to = redirectTarget(await get(route))
      if (to === redirectTo) r.ok(`이동 ${route}`, 'ok')
      else r.fail(`이동 ${route}`, 'wrong-target', `기대 ${redirectTo}, 실제 ${to ?? '이동 없음'}`)
    })())
  }

  const legacy = [...read('next.config.ts').matchAll(/^\s*\{ source: '([^':]+)', destination: '([^']+)'/gm)]
  for (const [, source, destination] of legacy) {
    jobs.push((async () => {
      const res = await get(source)
      const to = redirectTarget(res)
      if (res.status === 308 && to === destination) r.ok(`옛 주소 ${source}`, 'ok')
      else r.fail(`옛 주소 ${source}`, 'wrong-target', `기대 308 ${destination}, 실제 ${res.status} ${to ?? ''}`)
    })())
  }

  for (const route of ['/no-such-page-stability-check', ...routes.details.map((d) => d.route.replace('[id]', NIL_UUID))]) {
    jobs.push((async () => {
      const key = `없는 글 ${route.replace(NIL_UUID, '[없는 id]')}`
      if (isNotFound(await get(route))) r.ok(key, 'ok')
      else r.fail(key, 'not-404', '404 화면이 나오지 않음')
    })())
  }

  for (const board of BOARD_FILTERED) {
    const other = [...latest].find(([b]) => b !== board && b !== '/news/press')
    if (!other) continue
    jobs.push((async () => {
      if (isNotFound(await get(`${board}/${other[1]}`))) r.ok(`게시판 분리 ${board}`, 'ok')
      else r.fail(`게시판 분리 ${board}`, 'cross-board', `${other[0]} 글이 열림`)
    })())
  }

  for (const [route, marker] of [
    ['/robots.txt', /Sitemap:/i], ['/feed.xml', /<item>/], ['/llms.txt', /^# /m],
    ['/manifest.webmanifest', /"icons"/], ['/images/logo.png', null],
  ]) {
    jobs.push((async () => {
      const res = await get(route)
      if (res.status === 200 && (!marker || marker.test(res.body))) r.ok(`파일 ${route}`, 'ok')
      else r.fail(`파일 ${route}`, 'bad-file', `HTTP ${res.status} 또는 내용 이상`)
    })())
  }

  jobs.push((async () => {
    const assets = [...new Set([...root.body.matchAll(/(?:src|href)="(\/_next\/static\/[^"]+\.(?:js|css)[^"]*)"/g)].map((m) => m[1]))]
    const bad = (await Promise.all(assets.map(async (a) => [a, (await get(a)).status]))).filter(([, s]) => s !== 200)
    if (assets.length === 0 || bad.length) r.fail('홈 JS·CSS', 'asset-broken', `${assets.length}개 중 ${bad.length}개 실패`)
    else r.ok('홈 JS·CSS', 'ok', `${assets.length}개`)
  })())

  await Promise.all(jobs)
  if (slow.length) r.warn('응답 속도', 'slow', slow.slice(0, 5).join(', '))
  return r
}

// ─── 3. 제한 게시판의 DB 노출 (건수만 조회하고 내용은 읽지 않는다) ──────────────
async function checkAnonRead() {
  const r = createReport()
  const key = '제한 게시판 DB 읽기'
  const env = fs.existsSync('.env.local') ? read('.env.local') : ''
  const value = (name) => env.match(new RegExp(`^${name}=["']?([^"'\\r\\n]+)`, 'm'))?.[1]
  const url = value('NEXT_PUBLIC_SUPABASE_URL')
  const anon = value('NEXT_PUBLIC_SUPABASE_ANON_KEY')
  if (!url || !anon) {
    r.warn(key, 'unverified', '확인 불가 — .env.local에 Supabase 공개 값 없음')
    return r
  }
  const res = await createClient(url)(`/rest/v1/posts?select=id&board=in.(${RESTRICTED_BOARDS.join(',')})`, {
    method: 'HEAD',
    headers: { apikey: anon, Authorization: `Bearer ${anon}`, Prefer: 'count=exact' },
  })
  const total = res.headers.get('content-range')?.split('/')[1]
  if (total === undefined) r.warn(key, 'unverified', `확인 불가 — HTTP ${res.status || res.error}`)
  else if (Number(total) > 0) r.warn(key, 'anon-readable', `비로그인 키로 ${total}건 조회 가능 — 화면만 막혀 있고 RLS는 열려 있음`)
  else r.ok(key, 'ok', '비로그인 조회 0건')
  return r
}

// ─── 출력 ───────────────────────────────────────────────────────────────────────
function print(title, report, baseline) {
  const count = (level) => [...report.items.values()].filter((i) => i.level === level).length
  console.log(`\n## ${title} — OK ${count('OK')} · WARN ${count('WARN')} · FAIL ${count('FAIL')}`)
  for (const [key, item] of report.items) {
    if (item.level === 'OK') continue
    const same = baseline?.items.get(key)
    const origin = !baseline ? '' : same?.code === item.code ? ' [기존]' : ' [회귀 후보]'
    console.log(`- ${item.level}${origin} ${key}: ${item.detail}`)
  }
  return count('FAIL')
}

const started = performance.now()
const routes = collectRoutes()
let failures = print('소스 정합성', checkSource(routes))
if (!args['static-only']) {
  const [site, baseline, anonRead] = await Promise.all([
    checkSite(args.base, routes),
    args.baseline ? checkSite(args.baseline, routes) : null,
    checkAnonRead(),
  ])
  const usable = baseline && !baseline.items.has('서버 연결') ? baseline : null
  if (baseline && !usable) console.log(`\n기준 사이트 ${args.baseline}에 연결하지 못해 회귀 여부를 구분하지 못했습니다`)
  failures += print(`사이트 ${args.base}`, site, usable)
  failures += print('데이터 접근', anonRead)
}
console.log(`\n합계 FAIL ${failures} · ${((performance.now() - started) / 1000).toFixed(1)}초`)
process.exitCode = failures ? 1 : 0
