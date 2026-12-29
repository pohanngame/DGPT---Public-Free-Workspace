import { chmod, readFile, unlink, writeFile } from 'node:fs/promises'
import { encryptPassword } from './cipher.ts'
import type { JwClient } from '../sync.ts'

const UA = 'jiaowukebiao/0.1'

export interface JwClientOptions {
  casBaseUrl?: string
  jwBaseUrl?: string
  sliderRandom?: (length: number) => string
  timeoutMs?: number
  cookieCachePath?: string
}

interface StoredCookie {
  name: string
  value: string
  domain: string
  hostOnly: boolean
  path: string
}

export function createJwClient(options: JwClientOptions = {}): JwClient {
  const cookies: StoredCookie[] = []
  let sliderKey = ''
  let pendingLogin: { url: string; body: URLSearchParams } | null = null
  const timeoutMs = options.timeoutMs ?? 60_000
  const casBase = () => trimSlash(options.casBaseUrl ?? process.env.JW_BASE_URL ?? 'https://authserver.dgpt.edu.cn')
  const jwBase = () => trimSlash(options.jwBaseUrl ?? process.env.JW_JW_BASE_URL ?? 'https://jw.dgpt.edu.cn')

  async function completeLogin(url: string, body: URLSearchParams): Promise<'OK'> {
    const jw = new URL(jwBase())
    const cas = new URL(casBase())
    const sso = new URL('/jsxsd/sso.jsp', jw)
    let response = await send(cookies, url, { method: 'POST', body, referer: url, timeoutMs })
    let triedSso = false
    for (let hop = 0; hop < 10; hop++) {
      let target = response.headers.get('location')
      if (isRedirect(response.status) && target) {
        await response.body?.cancel()
      } else {
        if (response.status !== 200) throw httpError(response.status)
        const html = await response.text()
        if (isLoginPage(html)) throw new Error('统一认证未完成，请检查账号和密码或到学校官网完成验证后重试')
        target = scriptRedirect(html)
        if (!target) {
          const current = new URL(url)
          if (current.origin === jw.origin && current.pathname.startsWith('/jsxsd/')) return 'OK'
          if (triedSso) throw new Error('教务系统登录未完成，请重新登录')
          target = sso.href
        }
      }
      const next = new URL(target, url)
      if (next.protocol === 'http:' && next.host === jw.host) next.protocol = jw.protocol
      if (next.origin !== cas.origin && next.origin !== jw.origin) throw new Error('教务登录跳转地址异常')
      if (next.pathname === '/authserver/reAuthCheck/reAuthLoginView.do') {
        throw new Error('学校要求手机验证，请使用浏览器登录同步')
      }
      if (/\/error(?:[./]|$)/i.test(next.pathname) || next.searchParams.has('error')) {
        throw new Error('统一认证登录失败，请检查账号和密码')
      }
      if (next.href === sso.href) triedSso = true
      url = next.href
      response = await send(cookies, url, { timeoutMs })
    }
    throw new Error('教务登录重定向次数过多，请稍后重试')
  }

  function cancelLogin(): void {
    pendingLogin = null
    sliderKey = ''
    cookies.length = 0
  }

  return {
    cancelLogin,
    async restoreSession() {
      if (!options.cookieCachePath) return false
      try {
        const saved = JSON.parse(await readFile(options.cookieCachePath, 'utf8')) as unknown
        if (!Array.isArray(saved)) throw new Error('invalid cookie cache')
        cookies.push(...saved.filter(isStoredCookie).filter((cookie) => cookie.domain === new URL(jwBase()).hostname))
        const html = await followGet(cookies, `${jwBase()}/jsxsd/kbcx/kbxx_teacher`, timeoutMs)
        if (validTeacherPage(html)) {
          await saveCookies(options.cookieCachePath, cookies, jwBase())
          return true
        }
      } catch {
        // A stale cache is equivalent to no session.
      }
      cookies.length = 0
      await unlink(options.cookieCachePath).catch(() => undefined)
      return false
    },
    async login(username, password) {
      cancelLogin()
      // 学校 sso.jsp 注册的 CAS service 为 HTTP，实际回跳时使用 HTTPS。
      const service = new URL('/jsxsd/sso.jsp', jwBase())
      if (service.hostname === 'jw.dgpt.edu.cn') service.protocol = 'http:'
      const loginUrl = `${casBase()}/authserver/login?service=${encodeURIComponent(service.href)}`
      const opened = await send(cookies, loginUrl, { timeoutMs })
      const html = opened.status === 200 ? await opened.text() : await finishRedirect(cookies, opened, loginUrl, timeoutMs)
      const form = findLoginForm(html)
      if (!form) throw new Error('login form with pwdEncryptSalt not found')
      const salt = matchValue(form, /id=["']pwdEncryptSalt["'][^>]*value=["']([^"']+)["']/i)
      if (!salt) throw new Error('pwdEncryptSalt missing')
      const inputs = hiddenInputs(form)

      const body = new URLSearchParams({
        username,
        password: encryptPassword(password, salt),
        lt: inputs.lt ?? '',
        execution: inputs.execution ?? '',
        _eventId: 'submit',
        cllt: 'userNameLogin',
        dllt: 'generalLogin',
      })
      const checkUrl = `${casBase()}/authserver/checkNeedCaptcha.htl?username=${encodeURIComponent(username)}`
      const check = await send(cookies, checkUrl, { timeoutMs })
      const checkBody = (await check.text()).trim()
      if (captchaRequired(checkBody)) {
        const openedSlider = await openSlider(cookies, casBase(), timeoutMs, (key) => {
          sliderKey = key
        })
        pendingLogin = { url: loginUrl, body }
        return openedSlider
      }

      return completeLogin(loginUrl, body)
    },

    async submitSlider(_jobId, move) {
      if (!sliderKey) throw new Error('slider challenge is missing')
      const attempt = pendingLogin
      const url = `${casBase()}/authserver/common/verifySliderCaptcha.htl`
      try {
        const payload = JSON.stringify({
          canvasLength: move.canvasWidth,
          moveLength: move.move,
          tracks: move.tracks,
        })
        const body = new URLSearchParams({ sign: encryptPassword(payload, sliderKey, options.sliderRandom) })
        const response = await send(cookies, url, {
          method: 'POST',
          body,
          referer: attempt?.url,
          timeoutMs,
        })
        if (response.status !== 200) throw httpError(response.status)
        const json = (await response.json()) as { errorCode?: number; errorMsg?: string; message?: string }
        if (json.errorCode !== 1) return { code: 'SLIDER_FAILED', message: json.errorMsg || json.message || 'slider rejected' }
        if (!attempt) throw new Error('login form is missing')
        return await completeLogin(attempt.url, attempt.body)
      } finally {
        pendingLogin = null
        sliderKey = ''
      }
    },

    async fetchTeacherPage() {
      const base = jwBase()
      await followGet(cookies, `${base}/jsxsd/framework/xsMain.jsp`, timeoutMs)
      const html = await followGet(cookies, `${base}/jsxsd/kbcx/kbxx_teacher`, timeoutMs)
      checkTeacherPage(html)
      await saveCookies(options.cookieCachePath, cookies, base)
      return html
    },

    async fetchCollegeTable(input) {
      if (!input.collegeCode) throw new Error('collegeCode is required')
      return postTeacherTable(cookies, jwBase(), timeoutMs, input.semesterCode, input.kbjcmsid, input.collegeCode)
    },

    async fetchAllTeachersTable(input) {
      return postTeacherTable(cookies, jwBase(), timeoutMs, input.semesterCode, input.kbjcmsid, '')
    },
  }
}

async function postTeacherTable(
  cookies: StoredCookie[],
  jwBase: string,
  timeoutMs: number,
  semesterCode: string,
  kbjcmsid: string,
  skyx: string,
): Promise<string> {
  const body = teacherTableForm(semesterCode, kbjcmsid, skyx)
  const response = await send(cookies, `${jwBase}/jsxsd/kbcx/kbxx_teacher_ifr`, {
    method: 'POST',
    body,
    referer: `${jwBase}/jsxsd/kbcx/kbxx_teacher`,
    timeoutMs,
  })
  const html = await finishRedirect(cookies, response, `${jwBase}/jsxsd/kbcx/kbxx_teacher_ifr`, timeoutMs)
  return checkTeacherTable(html, skyx)
}

export function teacherTableForm(semesterCode: string, kbjcmsid: string, skyx: string): URLSearchParams {
  return new URLSearchParams({
    xnxqh: semesterCode,
    kbjcmsid,
    skyx,
    skjsid: '',
    skjs: '',
    zc1: '1',
    zc2: '30',
    skxq1: '',
    skxq2: '',
    jc1: '',
    jc2: '',
  })
}

export function checkTeacherPage(html: string): void {
  checkSession(html)
  if (!validTeacherPage(html)) throw new Error('教师课表页缺少学期选项，请检查教务系统访问权限或页面是否变更')
}

export function checkTeacherTable(html: string, skyx: string): string {
  checkSession(html)
  const hasTable = /<table\b[^>]*\sid=["']?kbtable(?=["'\s>])[^>]*>.*?<\/table>/is.test(html)
  const emptyCollege = skyx && /(?:^|>)\s*(?:暂无|没有|未查询到|未查到|无)(?:符合条件的|相关)?(?:数据|记录|课表)[！!。]?\s*(?:<|$)/.test(html)
  if (!hasTable && !emptyCollege) throw new Error('教务系统未返回有效的教师课表，请稍后重试')
  return html
}

async function followGet(cookies: StoredCookie[], url: string, timeoutMs: number): Promise<string> {
  const response = await send(cookies, url, { timeoutMs })
  return finishRedirect(cookies, response, url, timeoutMs)
}

async function finishRedirect(
  cookies: StoredCookie[],
  first: Response,
  url: string,
  timeoutMs: number,
): Promise<string> {
  let response = first
  let current = url
  for (let hop = 0; hop < 10; hop++) {
    if (response.status === 200) return response.text()
    if (!isRedirect(response.status)) throw httpError(response.status)
    const location = response.headers.get('location')
    if (!location) throw httpError(response.status)
    current = new URL(location, current).toString()
    await response.text().catch(() => undefined)
    response = await send(cookies, current, { timeoutMs })
  }
  if (response.status === 200) return response.text()
  throw new Error('redirect chain too long')
}

async function openSlider(
  cookies: StoredCookie[],
  casBase: string,
  timeoutMs: number,
  remember: (key: string) => void,
) {
  const url = `${casBase}/authserver/common/openSliderCaptcha.htl?ts=${Date.now()}`
  const response = await send(cookies, url, { timeoutMs })
  if (response.status !== 200) throw httpError(response.status)
  const json = (await response.json()) as {
    bigImage?: string
    smallImage?: string
    y?: number
    sign?: string
    safeSecure?: string
    salt?: string
  }
  const piece = json.smallImage ?? ''
  const key = aesKey(sliderSalt(json.safeSecure, json.salt), piece)
  if (key) remember(key)
  return {
    code: 'NEED_SLIDER' as const,
    sign: json.sign ?? '',
    bg: json.bigImage ?? '',
    piece,
    y: typeof json.y === 'number' ? json.y : 0,
  }
}

function sliderSalt(safeSecure?: string, salt?: string): string {
  for (const candidate of [safeSecure, salt]) {
    if (candidate && Buffer.byteLength(candidate) === 16) return candidate
  }
  return ''
}

function aesKey(salt: string, piece: string): string {
  if (Buffer.byteLength(salt) === 16) return salt
  const decoded = Buffer.from(piece, 'base64')
  if (decoded.length < 16 || decoded.toString('base64') !== piece) return ''
  return decoded.subarray(decoded.length - 16).toString('latin1')
}

async function send(
  cookies: StoredCookie[],
  url: string,
  init: { method?: string; body?: URLSearchParams; referer?: string; timeoutMs?: number } = {},
): Promise<Response> {
  assertAllowedHost(url)
  const headers: Record<string, string> = { 'User-Agent': UA }
  const cookie = cookieHeader(cookies, url)
  if (cookie) headers.Cookie = cookie
  if (init.referer) headers.Referer = init.referer
  if (init.body) headers['Content-Type'] = 'application/x-www-form-urlencoded'
  try {
    const response = await fetch(url, {
      method: init.method ?? 'GET',
      headers,
      body: init.body,
      redirect: 'manual',
      signal: AbortSignal.timeout(init.timeoutMs ?? 20_000),
    })
    absorb(cookies, response)
    return response
  } catch (error) {
    if (error instanceof Error && error.name === 'TimeoutError') throw new Error('request timeout')
    throw error
  }
}

function absorb(cookies: StoredCookie[], response: Response): void {
  const host = new URL(response.url).hostname
  const list = typeof response.headers.getSetCookie === 'function' ? response.headers.getSetCookie() : []
  for (const raw of list) {
    const [pair, ...attrs] = raw.split(';')
    if (!pair) continue
    const eq = pair.indexOf('=')
    if (eq <= 0) continue
    const name = pair.slice(0, eq).trim()
    const value = pair.slice(eq + 1).trim()
    if (!name) continue
    let domain = ''
    for (const attr of attrs) {
      const piece = attr.trim()
      if (piece.toLowerCase().startsWith('domain=')) domain = piece.slice(7).trim().replace(/^\./, '')
    }
    const next: StoredCookie = domain
      ? { name, value, domain: domain.toLowerCase(), hostOnly: false, path: '/' }
      : { name, value, domain: host.toLowerCase(), hostOnly: true, path: '/' }
    const index = cookies.findIndex((item) => item.name === name && item.domain === next.domain && item.hostOnly === next.hostOnly)
    if (index >= 0) cookies[index] = next
    else cookies.push(next)
  }
}

function cookieHeader(cookies: StoredCookie[], url: string): string {
  const host = new URL(url).hostname.toLowerCase()
  const merged = new Map<string, string>()
  for (const cookie of cookies) {
    const matches = cookie.hostOnly ? host === cookie.domain : host === cookie.domain || host.endsWith(`.${cookie.domain}`)
    if (matches) merged.set(cookie.name, cookie.value)
  }
  return [...merged.entries()].map(([name, value]) => `${name}=${value}`).join('; ')
}

function isStoredCookie(value: unknown): value is StoredCookie {
  if (!value || typeof value !== 'object') return false
  const cookie = value as Partial<StoredCookie>
  return typeof cookie.name === 'string' && typeof cookie.value === 'string' && typeof cookie.domain === 'string' && typeof cookie.hostOnly === 'boolean'
}

function isLoginPage(html: string): boolean {
  return /<title\b[^>]*>\s*(?:登录|统一身份认证平台)\s*<\/title>|<form\b[^>]*\bid=["']loginForm["']|\bid=["']pwdEncryptSalt["']/i.test(html)
}

function checkSession(html: string): void {
  const redirect = /\blocation(?:\.href\s*=|\s*=|\.replace\s*\()\s*["'][^"']*\/(?:authserver\/login|jsxsd\/(?:sso\.jsp|login)|Logon\.do)/i
  if (isLoginPage(html) || redirect.test(html)) throw new Error('教务系统登录已失效，请重新登录后同步')
}

function validTeacherPage(html: string): boolean {
  return /<select\b[^>]*\b(?:name|id)\s*=\s*(?:["']xnxqh["']|xnxqh(?=[\s>]))/i.test(html) && !isLoginPage(html)
}

async function saveCookies(path: string | undefined, cookies: StoredCookie[], base: string): Promise<void> {
  if (!path) return
  await writeFile(path, JSON.stringify(cookies.filter((cookie) => cookie.domain === new URL(base).hostname)), { encoding: 'utf8', mode: 0o600 })
  await chmod(path, 0o600)
}

function findLoginForm(html: string): string | null {
  for (const form of html.matchAll(/<form\b[^>]*>([\s\S]*?)<\/form>/gi)) {
    if (/id=["']pwdEncryptSalt["']/i.test(form[1] ?? '')) return form[1] ?? null
  }
  return null
}

function hiddenInputs(form: string): Record<string, string> {
  const inputs: Record<string, string> = {}
  for (const match of form.matchAll(/<input[^>]*name=["']?([A-Za-z0-9_]+)["']?[^>]*value=["']([^"']*)["'][^>]*>/gi)) {
    const name = match[1]
    if (name && inputs[name] === undefined) inputs[name] = match[2] ?? ''
  }
  return inputs
}

function matchValue(text: string, pattern: RegExp): string | null {
  return text.match(pattern)?.[1] ?? null
}

function scriptRedirect(html: string): string | null {
  const match = html.match(/window\.location\.href\s*=\s*["']([^"']+)["']/i)
  return match?.[1] ? decodeEntities(match[1]) : null
}

function decodeEntities(value: string): string {
  return value
    .replaceAll('&amp;', '&')
    .replaceAll('&quot;', '"')
    .replaceAll('&#39;', "'")
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
}

function captchaRequired(body: string): boolean {
  return /\btrue\b/i.test(body) && !body.replaceAll(' ', '').includes('false')
}

function isRedirect(status: number): boolean {
  return status === 301 || status === 302 || status === 303 || status === 307 || status === 308
}

function httpError(status: number): Error {
  return new Error(`academic affairs returned HTTP ${status}`)
}

function assertAllowedHost(url: string): void {
  const parsed = new URL(url)
  const loopback = parsed.protocol === 'http:' && parsed.hostname === '127.0.0.1'
  const academicHost = new URL(jwHost()).hostname
  const academicHttp = parsed.protocol === 'http:' && parsed.hostname === academicHost
  if (!loopback && !academicHttp && parsed.protocol !== 'https:') {
    throw new Error(`base URL must be http://127.0.0.1 or https, got ${parsed.protocol}//${parsed.hostname}`)
  }
}

function jwHost(): string {
  return trimSlash(process.env.JW_JW_BASE_URL ?? 'https://jw.dgpt.edu.cn')
}

function trimSlash(value: string): string {
  return value.replace(/\/+$/, '')
}
