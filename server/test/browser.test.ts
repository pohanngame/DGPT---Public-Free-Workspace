import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { chromium } from 'playwright-core'
import { browserSyncAvailable, createBrowserJwClient } from '../src/jw/browser.ts'

const jw = 'https://jw.dgpt.edu.cn/jsxsd'

test('browser sync uses a dedicated profile and only reads the official site without redirects', async (t) => {
  const home = process.env.LOCALAPPDATA
  t.after(() => {
    if (home === undefined) delete process.env.LOCALAPPDATA
    else process.env.LOCALAPPDATA = home
  })
  process.env.LOCALAPPDATA = os.tmpdir()
  t.mock.method(os, 'platform', () => 'linux')
  assert.equal(browserSyncAvailable(), false)
  t.mock.method(os, 'platform', () => 'win32')
  t.mock.method(fs, 'existsSync', (path: string) => path.endsWith('msedge.exe'))
  assert.equal(browserSyncAvailable(), true)
  const urls: string[] = []
  let closeCount = 0
  let status = 200
  const page = {
    goto: async (url: string) => { urls.push(url) },
    waitForURL: async (match: (url: URL) => boolean) => {
      assert.equal(match(new URL(jw + '/sso.jsp')), false)
      assert.equal(match(new URL('https://untrusted.example/jsxsd/framework/xsMain.jsp')), false)
      assert.equal(match(new URL(jw + '/framework/xsMain.jsp')), true)
    },
    isClosed: () => false,
  }
  const forms: string[] = []
  const context = {
    pages: () => [page],
    close: async () => { closeCount++ },
    request: {
      fetch: async (url: string, options: { maxRedirects: number; form?: Record<string, string> }) => {
        urls.push(url)
        assert.equal(options.maxRedirects, 0)
        if (options.form) forms.push(new URLSearchParams(options.form).toString())
        return {
          status: () => status,
          text: async () => options.form ? '<table id="kbtable"></table>' : '<select name="xnxqh"></select>',
          dispose: async () => {},
        }
      },
    },
  }
  t.mock.method(chromium, 'launchPersistentContext', async (path: string, options: { headless: boolean }) => {
    assert.equal(path, join(os.tmpdir(), 'common-free', 'school-browser'))
    assert.equal(options.headless, false)
    return context
  })
  const client = createBrowserJwClient()
  assert.equal(await client.login('', ''), 'OK')
  assert.match(await client.fetchTeacherPage(), /xnxqh/)
  const query = { semesterCode: '2026-2027-1', kbjcmsid: 'k1' }
  await client.fetchCollegeTable({ ...query, collegeCode: '0100' })
  await client.fetchAllTeachersTable(query)
  assert.deepEqual(urls, ['/sso.jsp', '/kbcx/kbxx_teacher', '/kbcx/kbxx_teacher_ifr', '/kbcx/kbxx_teacher_ifr'].map(path => jw + path))
  assert.deepEqual(forms.map(form => new URLSearchParams(form).get('skyx')), ['0100', ''])
  status = 302
  await assert.rejects(client.fetchTeacherPage(), /登录/)
  page.waitForURL = async () => { throw new Error('ticket=private') }
  await client.close()
  await client.close()
  assert.equal(closeCount, 1)
  const failed = createBrowserJwClient()
  await assert.rejects(failed.login('', ''), (error: Error) => {
    assert.doesNotMatch(error.message, /ticket|private/)
    return true
  })
  await failed.close()
})
