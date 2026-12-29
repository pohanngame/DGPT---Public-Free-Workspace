import fs from 'node:fs'
import os from 'node:os'
import { join } from 'node:path'
import { chromium, type BrowserContext } from 'playwright-core'
import type { JwClient } from '../sync.ts'
import { checkTeacherPage, checkTeacherTable, teacherTableForm } from './client.ts'

const JW = 'https://jw.dgpt.edu.cn'
const TEACHER_PAGE = JW + '/jsxsd/kbcx/kbxx_teacher'
const LOGIN_TIMEOUT = 300_000

function installedBrowser(): string | undefined {
  if (os.platform() !== 'win32' || !process.env.LOCALAPPDATA) return
  const roots = [process.env['ProgramFiles(x86)'], process.env.ProgramFiles, process.env.LOCALAPPDATA]
  for (const path of ['Microsoft/Edge/Application/msedge.exe', 'Google/Chrome/Application/chrome.exe']) {
    for (const root of roots) {
      if (root && fs.existsSync(join(root, path))) return join(root, path)
    }
  }
}

export function browserSyncAvailable(): boolean {
  return Boolean(installedBrowser())
}

export function createBrowserJwClient(): JwClient & { close(): Promise<void> } {
  let context: BrowserContext | undefined

  async function readPage(form?: URLSearchParams): Promise<string> {
    if (!context) throw new Error('请先在浏览器登录教务系统')
    const response = await context.request.fetch(form ? TEACHER_PAGE + '_ifr' : TEACHER_PAGE, {
      method: form ? 'POST' : 'GET',
      headers: form ? { Referer: TEACHER_PAGE } : undefined,
      form: form ? Object.fromEntries(form) : undefined,
      maxRedirects: 0,
      timeout: 60_000,
    }).catch(() => { throw new Error('无法读取教务课表，请检查网络并保持登录窗口打开') })
    try {
      const status = response.status()
      if (status >= 300 && status < 400) throw new Error('教务登录已失效，请重新使用浏览器登录同步')
      if (status !== 200) throw new Error(`教务系统返回 HTTP ${status}`)
      return await response.text().catch(() => { throw new Error('读取教务课表失败，请重新同步') })
    } finally {
      await response.dispose().catch(() => undefined)
    }
  }

  async function readTable(semesterCode: string, kbjcmsid: string, skyx: string) {
    const html = await readPage(teacherTableForm(semesterCode, kbjcmsid, skyx))
    return checkTeacherTable(html, skyx)
  }

  return {
    async login() {
      const executablePath = installedBrowser()
      const local = process.env.LOCALAPPDATA
      if (!executablePath || !local) throw new Error('浏览器登录需要在 Windows 本机安装 Edge 或 Chrome')
      // 登录和设备信任均由独立浏览器配置保存，不读取日常浏览器或导出凭据。
      context = await chromium.launchPersistentContext(join(local, 'common-free', 'school-browser'), {
        executablePath,
        headless: false,
        chromiumSandbox: true,
        acceptDownloads: false,
      }).catch(() => { throw new Error('无法启动登录窗口，请关闭其他课表同步窗口后重试') })
      const page = context.pages()[0] ?? await context.newPage().catch(() => { throw new Error('无法打开教务登录页面') })
      try {
        const deadline = Date.now() + LOGIN_TIMEOUT
        await page.goto(JW + '/jsxsd/sso.jsp', { waitUntil: 'commit', timeout: 30_000 })
        await page.waitForURL(url => url.origin === JW && (
          url.pathname === '/jsxsd/framework/xsMain.jsp' || url.pathname === '/jsxsd/kbcx/kbxx_teacher'
        ), { waitUntil: 'domcontentloaded', timeout: Math.max(1, deadline - Date.now()) })
        return 'OK'
      } catch (error) {
        if (page.isClosed()) throw new Error('登录窗口已关闭，请重新同步')
        if (error instanceof Error && error.name === 'TimeoutError') throw new Error('浏览器登录超时，请重新同步')
        throw new Error('教务登录页面打开失败，请检查网络后重试')
      }
    },
    async submitSlider() {
      throw new Error('请直接在学校浏览器窗口中完成验证')
    },
    async fetchTeacherPage() {
      const html = await readPage()
      checkTeacherPage(html)
      return html
    },
    async fetchCollegeTable({ semesterCode, kbjcmsid, collegeCode }) {
      if (!collegeCode) throw new Error('collegeCode is required')
      return readTable(semesterCode, kbjcmsid, collegeCode)
    },
    async fetchAllTeachersTable({ semesterCode, kbjcmsid }) {
      return readTable(semesterCode, kbjcmsid, '')
    },
    async close() {
      const browser = context
      context = undefined
      await browser?.close().catch(() => undefined)
    },
  }
}
