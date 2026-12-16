import assert from 'node:assert/strict'
import test from 'node:test'

import { escapeHtml, renderSetupPage, renderSetupResultPage } from '../src/setup-page.js'
import { originAllowed, parseSetupForm, runSetup, validateToken, type SetupDeps } from '../src/setup.js'

type Harness = SetupDeps & { calls: string[] }

function deps(overrides: Partial<SetupDeps> = {}): Harness {
  const calls: string[] = []
  const base: SetupDeps = {
    currentBaseUrl: 'https://oc.sjtu.edu.cn',
    currentTimeZone: 'Asia/Shanghai',
    async readToken() {
      calls.push('readToken')
      return 'stored-token-value'
    },
    async verify(baseUrl, token) {
      calls.push(`verify:${baseUrl}:${token}`)
      return { identity: 'Sample Student' }
    },
    async saveToken(token) {
      calls.push(`saveToken:${token}`)
      return true
    },
    async saveConfig(change) {
      calls.push(`saveConfig:${change.baseUrl}:${change.timeZone}`)
      return { status: 'saved' }
    },
  }
  return { ...base, ...overrides, calls }
}

function page(extra: Partial<Parameters<typeof renderSetupPage>[0]> = {}): string {
  return renderSetupPage({
    baseUrl: 'https://oc.sjtu.edu.cn',
    tokenSource: 'DSH 凭据库',
    hasToken: true,
    timeZone: 'Asia/Shanghai',
    ...extra,
  })
}

test('escapeHtml neutralises every HTML metacharacter', () => {
  assert.equal(escapeHtml(`<a href="x">&'`), '&lt;a href=&quot;x&quot;&gt;&amp;&#39;')
})

test('the setup form escapes a hostile site address', () => {
  const html = page({ baseUrl: '"><script>alert(1)</script>' })
  assert.doesNotMatch(html, /<script>alert\(1\)<\/script>/)
  assert.match(html, /&quot;&gt;&lt;script&gt;/)
  assert.match(html, /action="\/canvas\/setup"/)
  assert.match(html, /name="token" type="password" value=""/)
})

test('the form shows the site, the zone and the token source but never a token', () => {
  const html = page()
  assert.match(html, /value="https:\/\/oc\.sjtu\.edu\.cn"/)
  assert.match(html, /name="timeZone" type="text" value="Asia\/Shanghai"/)
  assert.match(html, /DSH 凭据库/)
  assert.doesNotMatch(html, /stored-token-value/)
  assert.match(html, /留空继续使用已保存的令牌/)
})

test('the form says a blank field keeps the current setting', () => {
  const html = page()
  assert.match(html, /任何一项留空，表示沿用当前设置/)
  assert.doesNotMatch(html, /name="token"[^>]*required/)
  assert.doesNotMatch(html, /name="baseUrl"[^>]*required/)
})

test('the form asks for a token when none is stored', () => {
  const html = page({ tokenSource: '未配置', hasToken: false })
  assert.match(html, /paste|粘贴访问令牌/)
})

test('the form shows the previous error above the inputs', () => {
  assert.match(page({ error: '验证失败' }), /class="fail">验证失败/)
})

test('the result page reports success and escapes its messages', () => {
  const html = renderSetupResultPage({
    ok: true,
    title: '配置已保存',
    identity: 'Sample Student',
    messages: ['访问令牌已保存到 DSH 凭据库。', '<b>不该成为标签</b>'],
  })
  assert.match(html, /class="ok">设置已生效/)
  assert.match(html, /&lt;b&gt;不该成为标签&lt;\/b&gt;/)
  assert.doesNotMatch(html, /重新配置/)
})

test('the result page offers a retry link on failure', () => {
  const html = renderSetupResultPage({ ok: false, title: '验证失败', messages: ['令牌无效'] })
  assert.match(html, /class="fail">设置未保存/)
  assert.match(html, /href="\/canvas\/setup">重新配置/)
})

test('the setup pages keep a real Origin for their own form posts', () => {
  // no-referrer makes Chromium send `Origin: null` on a same-origin form POST,
  // which the Host's admission layer refuses.
  const result = renderSetupResultPage({ ok: false, title: 'x', messages: [] })
  for (const html of [page(), result]) {
    assert.doesNotMatch(html, /no-referrer/)
    assert.match(html, /<meta name="referrer" content="same-origin">/)
  }
})

test('parseSetupForm decodes all three fields', () => {
  assert.deepEqual(
    parseSetupForm('baseUrl=https%3A%2F%2Foc.sjtu.edu.cn&token=abc%2Bdef%3D&timeZone=Asia%2FShanghai&extra=ignored'),
    { baseUrl: 'https://oc.sjtu.edu.cn', token: 'abc+def=', timeZone: 'Asia/Shanghai' },
  )
  assert.deepEqual(parseSetupForm(''), { baseUrl: '', token: '', timeZone: '' })
})

test('validateToken rejects empty, short, and non-ASCII tokens', () => {
  assert.match(validateToken('') ?? '', /请填写/)
  assert.match(validateToken('short') ?? '', /太短/)
  assert.match(validateToken('has space') ?? '', /ASCII/)
  assert.equal(validateToken('xE1rEucopHXXftTZXItL8iI'), undefined)
})

test('originAllowed accepts a same-origin form post', () => {
  const headers = { origin: 'http://127.0.0.1:3080', host: '127.0.0.1:3080' }
  assert.equal(originAllowed(headers, 'http://127.0.0.1:3080'), true)
  assert.equal(originAllowed(headers, undefined), true)
})

test('originAllowed rejects a cross-site form post', () => {
  assert.equal(originAllowed({ origin: 'https://evil.example', host: '127.0.0.1:3080' }, undefined), false)
  assert.equal(
    originAllowed({ origin: 'http://127.0.0.1:3080', host: '127.0.0.1:3080', 'sec-fetch-site': 'cross-site' }, undefined),
    false,
  )
})

test('originAllowed allows a client that sends no Origin at all', () => {
  assert.equal(originAllowed({}, undefined), true)
  assert.equal(originAllowed({ origin: '' }, undefined), true)
})

test('originAllowed matches the advertised URL when the Host header differs', () => {
  const headers = { origin: 'http://dsh.local:3080', host: '127.0.0.1:3080' }
  assert.equal(originAllowed(headers, 'http://dsh.local:3080'), true)
  assert.equal(originAllowed(headers, 'http://other.local:3080'), false)
})

test('an empty form changes nothing and still proves the stored token', async () => {
  const d = deps()
  const outcome = await runSetup(d, { baseUrl: '', token: '', timeZone: '' })
  assert.equal(outcome.ok, true)
  assert.equal(outcome.baseUrl, 'https://oc.sjtu.edu.cn')
  assert.equal(outcome.timeZone, 'Asia/Shanghai')
  assert.deepEqual(d.calls, [
    'readToken',
    'verify:https://oc.sjtu.edu.cn:stored-token-value',
    'saveConfig:https://oc.sjtu.edu.cn:Asia/Shanghai',
  ])
  assert.match(outcome.messages.join('\n'), /沿用已保存的访问令牌/)
})

test('changing only the time zone reuses the stored token', async () => {
  const d = deps()
  const outcome = await runSetup(d, { baseUrl: '', token: '', timeZone: 'Europe/Berlin' })
  assert.equal(outcome.ok, true)
  assert.equal(outcome.timeZone, 'Europe/Berlin')
  assert.equal(d.calls.includes('saveToken:stored-token-value'), false)
  assert.match(d.calls.join(' '), /saveConfig:https:\/\/oc\.sjtu\.edu\.cn:Europe\/Berlin/)
})

test('changing only the site reuses the stored token', async () => {
  const d = deps()
  const outcome = await runSetup(d, { baseUrl: 'https://canvas.instructure.com', token: '', timeZone: '' })
  assert.equal(outcome.ok, true)
  assert.equal(outcome.baseUrl, 'https://canvas.instructure.com')
  assert.match(d.calls.join(' '), /verify:https:\/\/canvas\.instructure\.com:stored-token-value/)
})

test('changing only the token reuses the site and zone', async () => {
  const d = deps()
  const outcome = await runSetup(d, { baseUrl: '', token: 'abcdefghij', timeZone: '' })
  assert.equal(outcome.ok, true)
  assert.equal(outcome.baseUrl, 'https://oc.sjtu.edu.cn')
  assert.match(d.calls.join(' '), /saveToken:abcdefghij/)
  assert.match(d.calls.join(' '), /verify:https:\/\/oc\.sjtu\.edu\.cn:abcdefghij/)
})

test('an unusable site address fails before anything is saved', async () => {
  const d = deps()
  const outcome = await runSetup(d, { baseUrl: 'not a url', token: 'abcdefghij', timeZone: '' })
  assert.equal(outcome.ok, false)
  assert.equal(outcome.title, '站点地址无法识别')
  assert.deepEqual(d.calls, [])
})

test('an unusable time zone fails before anything is saved', async () => {
  const d = deps()
  const outcome = await runSetup(d, { baseUrl: '', token: '', timeZone: 'Mars/Olympus' })
  assert.equal(outcome.ok, false)
  assert.equal(outcome.title, '时区无效')
  assert.deepEqual(d.calls, [])
})

test('a blank token with nothing stored asks for one', async () => {
  const d = deps({ async readToken() { return undefined } })
  const outcome = await runSetup(d, { baseUrl: '', token: '', timeZone: '' })
  assert.equal(outcome.ok, false)
  assert.equal(outcome.title, '需要访问令牌')
  assert.deepEqual(d.calls, [])
})

test('a blank site with nothing configured asks for one', async () => {
  const d = deps({ currentBaseUrl: '' })
  const outcome = await runSetup(d, { baseUrl: '', token: 'abcdefghij', timeZone: '' })
  assert.equal(outcome.ok, false)
  assert.equal(outcome.title, '站点地址无法识别')
})

test('a bad token is rejected before it reaches Canvas', async () => {
  const d = deps()
  const outcome = await runSetup(d, { baseUrl: '', token: 'bad token', timeZone: '' })
  assert.equal(outcome.ok, false)
  assert.equal(outcome.title, '令牌无效')
  assert.deepEqual(d.calls, [])
})

test('a failed verification saves nothing', async () => {
  const d = deps({
    async verify() {
      throw new Error('Canvas rejected the access token (HTTP 401).')
    },
  })
  const outcome = await runSetup(d, { baseUrl: '', token: 'abcdefghij', timeZone: '' })
  assert.equal(outcome.ok, false)
  assert.equal(outcome.title, '验证失败')
  assert.match(outcome.messages.join('\n'), /HTTP 401/)
  assert.match(outcome.messages.join('\n'), /设置未保存/)
  assert.deepEqual(d.calls, [])
})

test('a good submission normalises the site and saves the token and config', async () => {
  const d = deps()
  const outcome = await runSetup(d, { baseUrl: 'oc.sjtu.edu.cn/', token: '  abcdefghij  ', timeZone: ' Europe/Berlin ' })
  assert.equal(outcome.ok, true)
  assert.equal(outcome.identity, 'Sample Student')
  assert.equal(outcome.baseUrl, 'https://oc.sjtu.edu.cn')
  assert.equal(outcome.timeZone, 'Europe/Berlin')
  assert.equal(outcome.title, '配置已保存')
  assert.deepEqual(d.calls, [
    'verify:https://oc.sjtu.edu.cn:abcdefghij',
    'saveToken:abcdefghij',
    'saveConfig:https://oc.sjtu.edu.cn:Europe/Berlin',
  ])
})

test('an unchanged configuration reports that nothing moved', async () => {
  const d = deps({ async saveConfig() { return { status: 'unchanged' } } })
  const outcome = await runSetup(d, { baseUrl: '', token: '', timeZone: '' })
  assert.equal(outcome.ok, true)
  assert.match(outcome.messages.join('\n'), /未改动/)
})

test('a profile without a credential store still reports the failure', async () => {
  const d = deps({ async saveToken() { return false } })
  const outcome = await runSetup(d, { baseUrl: '', token: 'abcdefghij', timeZone: '' })
  assert.equal(outcome.ok, false)
  assert.equal(outcome.title, '令牌未能保存')
  assert.match(outcome.messages.join('\n'), /环境变量/)
})

test('an unavailable config editor is reported without failing the token save', async () => {
  const d = deps({
    async saveConfig() {
      return { status: 'unavailable', detail: '请在 cordis.patch.yml 中修改 baseUrl' }
    },
  })
  const outcome = await runSetup(d, { baseUrl: '', token: 'abcdefghij', timeZone: '' })
  assert.equal(outcome.ok, true)
  assert.match(outcome.messages.join('\n'), /cordis\.patch\.yml/)
})

test('a throwing config editor is reported without failing the token save', async () => {
  const d = deps({
    async saveConfig() {
      throw new Error('the value is overridden by a higher layer')
    },
  })
  const outcome = await runSetup(d, { baseUrl: '', token: 'abcdefghij', timeZone: '' })
  assert.equal(outcome.ok, true)
  assert.match(outcome.messages.join('\n'), /配置写入失败/)
  assert.match(outcome.messages.join('\n'), /higher layer/)
})
