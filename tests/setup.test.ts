import assert from 'node:assert/strict'
import test from 'node:test'

import { escapeHtml, renderSetupPage, renderSetupResultPage } from '../src/setup-page.js'
import { originAllowed, parseSetupForm, runSetup, validateToken, type SetupDeps } from '../src/setup.js'

function deps(overrides: Partial<SetupDeps> = {}): SetupDeps & { calls: string[] } {
  const calls: string[] = []
  const base: SetupDeps = {
    async verify(baseUrl, token) {
      calls.push(`verify:${baseUrl}:${token}`)
      return { identity: 'Sample Student' }
    },
    async saveToken(token) {
      calls.push(`saveToken:${token}`)
      return true
    },
    async saveBaseUrl(baseUrl) {
      calls.push(`saveBaseUrl:${baseUrl}`)
      return { status: 'saved' }
    },
  }
  return { ...base, ...overrides, calls }
}

test('escapeHtml neutralises every HTML metacharacter', () => {
  assert.equal(escapeHtml(`<a href="x">&'`), '&lt;a href=&quot;x&quot;&gt;&amp;&#39;')
})

test('the setup form escapes a hostile site address', () => {
  const hostile = '"><script>alert(1)</script>'
  const html = renderSetupPage({ baseUrl: hostile, tokenSource: '未配置', timeZone: 'Asia/Shanghai' })
  // The page ships one static script of its own; the injected one must not survive.
  assert.doesNotMatch(html, /<script>alert\(1\)<\/script>/)
  assert.match(html, /&quot;&gt;&lt;script&gt;/)
  assert.match(html, /action="\/canvas\/setup"/)
  assert.match(html, /name="token" type="password" value=""/)
})

test('the setup pages keep a real Origin for their own form posts', () => {
  // no-referrer makes Chromium send `Origin: null` on a same-origin form POST,
  // which the Host's admission layer refuses.
  const form = renderSetupPage({ baseUrl: '', tokenSource: '未配置', timeZone: 'UTC' })
  const result = renderSetupResultPage({ ok: false, title: 'x', messages: [] })
  for (const html of [form, result]) {
    assert.doesNotMatch(html, /no-referrer/)
    assert.match(html, /<meta name="referrer" content="same-origin">/)
  }
})

test('the setup form shows the current configuration and never a token', () => {
  const html = renderSetupPage({
    baseUrl: 'https://oc.sjtu.edu.cn',
    tokenSource: 'DSH 凭据库',
    timeZone: 'Asia/Shanghai',
  })
  assert.match(html, /value="https:\/\/oc\.sjtu\.edu\.cn"/)
  assert.match(html, /DSH 凭据库/)
  assert.match(html, /Asia\/Shanghai/)
  assert.doesNotMatch(html, /Bearer/)
})

test('the form shows the previous error above the inputs', () => {
  const html = renderSetupPage({
    baseUrl: 'https://oc.sjtu.edu.cn',
    tokenSource: '未配置',
    timeZone: 'UTC',
    error: '验证失败',
  })
  assert.match(html, /class="fail">验证失败/)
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

test('parseSetupForm decodes url-encoded values', () => {
  const values = parseSetupForm(
    'baseUrl=https%3A%2F%2Foc.sjtu.edu.cn&token=abc%2Bdef%3D&extra=ignored',
  )
  assert.deepEqual(values, { baseUrl: 'https://oc.sjtu.edu.cn', token: 'abc+def=' })
  assert.deepEqual(parseSetupForm(''), { baseUrl: '', token: '' })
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

test('an unusable site address fails before anything is saved', async () => {
  const d = deps()
  const outcome = await runSetup(d, { baseUrl: 'not a url', token: 'abcdefghij' })
  assert.equal(outcome.ok, false)
  assert.equal(outcome.title, '站点地址无法识别')
  assert.deepEqual(d.calls, [])
})

test('a bad token is rejected before it reaches Canvas', async () => {
  const d = deps()
  const outcome = await runSetup(d, { baseUrl: 'https://oc.sjtu.edu.cn', token: 'bad token' })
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
  const outcome = await runSetup(d, { baseUrl: 'https://oc.sjtu.edu.cn', token: 'abcdefghij' })
  assert.equal(outcome.ok, false)
  assert.equal(outcome.title, '验证失败')
  assert.match(outcome.messages.join('\n'), /HTTP 401/)
  assert.match(outcome.messages.join('\n'), /设置未保存/)
  assert.deepEqual(d.calls, [])
})

test('a good submission normalises the site and saves both values', async () => {
  const d = deps()
  const outcome = await runSetup(d, { baseUrl: 'oc.sjtu.edu.cn/', token: '  abcdefghij  ' })
  assert.equal(outcome.ok, true)
  assert.equal(outcome.identity, 'Sample Student')
  assert.equal(outcome.baseUrl, 'https://oc.sjtu.edu.cn')
  assert.equal(outcome.title, '配置已保存')
  assert.deepEqual(d.calls, [
    'verify:https://oc.sjtu.edu.cn:abcdefghij',
    'saveToken:abcdefghij',
    'saveBaseUrl:https://oc.sjtu.edu.cn',
  ])
})

test('an unchanged site address reports that nothing moved', async () => {
  const d = deps({ async saveBaseUrl() { return { status: 'unchanged' } } })
  const outcome = await runSetup(d, { baseUrl: 'https://oc.sjtu.edu.cn', token: 'abcdefghij' })
  assert.equal(outcome.ok, true)
  assert.match(outcome.messages.join('\n'), /未改动/)
})

test('a site identical to the plugin default is reported as not persisted', async () => {
  const d = deps({
    async saveBaseUrl() {
      return { status: 'inherited', detail: '站点地址与插件自带的默认值相同，因此没有在你的补丁层新增条目。' }
    },
  })
  const outcome = await runSetup(d, { baseUrl: 'https://oc.sjtu.edu.cn', token: 'abcdefghij' })
  assert.equal(outcome.ok, true)
  assert.match(outcome.messages.join('\n'), /没有在你的补丁层新增条目/)
})

test('a profile without a credential store still saves the site and says so', async () => {
  const d = deps({ async saveToken() { return false } })
  const outcome = await runSetup(d, { baseUrl: 'https://oc.sjtu.edu.cn', token: 'abcdefghij' })
  assert.equal(outcome.ok, false)
  assert.equal(outcome.title, '令牌未能保存')
  assert.match(outcome.messages.join('\n'), /环境变量/)
})

test('an unavailable config editor is reported without failing the token save', async () => {
  const d = deps({
    async saveBaseUrl() {
      return { status: 'unavailable', detail: '请在 cordis.patch.yml 中修改 baseUrl' }
    },
  })
  const outcome = await runSetup(d, { baseUrl: 'https://oc.sjtu.edu.cn', token: 'abcdefghij' })
  assert.equal(outcome.ok, true)
  assert.match(outcome.messages.join('\n'), /cordis\.patch\.yml/)
})

test('a throwing config editor is reported without failing the token save', async () => {
  const d = deps({
    async saveBaseUrl() {
      throw new Error('the value is overridden by a higher layer')
    },
  })
  const outcome = await runSetup(d, { baseUrl: 'https://oc.sjtu.edu.cn', token: 'abcdefghij' })
  assert.equal(outcome.ok, true)
  assert.match(outcome.messages.join('\n'), /写入配置失败/)
  assert.match(outcome.messages.join('\n'), /higher layer/)
})
