import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { chromium } from 'playwright-core'
import { browserSyncAvailable, createBrowserJwClient } from '../src/jw/browser.ts'

const jw = 'https://jw.dgpt.edu.cn/jsxsd'

function mockWindows(t: TestContext) {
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
}

test('browser sync uses a dedicated profile and only reads the official site without redirects', async (t) => {
  mockWindows(t)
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

test('password sync requires a fresh trusted CAS form and submits once, including after an earlier browser login', async (t) => {
  mockWindows(t)
  const cas = 'https://authserver.dgpt.edu.cn/authserver/login'
  let action = cas
  let redirect = ''
  let rejected = false
  let replacedDocument = false
  let passwordAttempts = 0
  let opened = ''
  const account = { value: '', getClientRects: () => [1] }
  const secret = { value: '', getClientRects: () => [1] }
  const submit = { getClientRects: () => [1], click: () => { passwordAttempts++ } }
  const form = {
    get ownerDocument() { return { URL: replacedDocument ? 'https://untrusted.example' : opened } },
    get action() { return action },
    method: 'post',
    isConnected: true,
    querySelector(selector: string) {
      if (selector === 'input#username[name="username"]') return account
      if (selector === 'input[type="password"][name="passwordText"]') return secret
      if (selector === 'a#login_submit') return submit
      return null
    },
  }
  Object.assign(account, { form })
  Object.assign(secret, { form })
  const page = {
    goto: async (url: string) => { opened = url },
    url: () => redirect || opened,
    isClosed: () => false,
    $: async (selector: string) => selector !== 'form#pwdFromId' ? null : ({
      evaluate: async (fn: (element: typeof form, args: unknown) => unknown, args: unknown) => fn(form, args),
    }),
    waitForURL: async () => {
      if (rejected) await new Promise(() => {})
    },
    locator: () => ({
      filter: () => ({ waitFor: async () => { if (!rejected) await new Promise(() => {}) } }),
    }),
  }
  t.mock.method(chromium, 'launchPersistentContext', async () => ({
    pages: () => [page],
    close: async () => {},
  }))
  async function login() {
    const client = createBrowserJwClient()
    try {
      return await client.login('account', 'private')
    } finally {
      await client.close()
    }
  }
  for (redirect of [jw + '/framework/xsMain.jsp', 'https://untrusted.example/authserver/login', cas + '?service=other']) {
    await assert.rejects(login(), /浏览器登录/)
  }
  redirect = ''
  action = 'https://untrusted.example/authserver/login'
  await assert.rejects(login(), /浏览器登录/)
  action = cas
  replacedDocument = true
  await assert.rejects(login(), /浏览器登录/)
  assert.equal(passwordAttempts, 0)
  assert.equal(secret.value, '')
  replacedDocument = false
  assert.equal(await login(), 'OK')
  assert.equal(account.value, 'account')
  assert.equal(secret.value, 'private')
  const target = new URL(opened)
  assert.equal(target.origin + target.pathname, cas)
  assert.equal(target.searchParams.get('renew'), 'true')
  assert.equal(target.searchParams.get('service'), 'http://jw.dgpt.edu.cn/jsxsd/sso.jsp')
  assert.equal(passwordAttempts, 1)
  rejected = true
  await assert.rejects(login(), (error: Error) => {
    assert.match(error.message, /账号或密码/)
    assert.doesNotMatch(error.message, /account|private|https:/)
    return true
  })
  assert.equal(passwordAttempts, 2)
})
