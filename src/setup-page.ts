/**
 * The standalone setup page served by the Host at `/canvas/setup`. It has to work
 * before the plugin is configured, so it is a plain server-rendered document
 * rather than a Client slot: no external resources, no JavaScript, and a form
 * that posts back to the same path. Every interpolated value is escaped, and the
 * access token is never written into the HTML.
 */

/** Escape a value for HTML text and attribute context. */
export function escapeHtml(input: string): string {
  return input
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
}

const STYLE = `
:root { color-scheme: light dark; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "Microsoft YaHei", sans-serif; }
body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: #f5f5f5; color: #1f2328; }
main { width: min(92vw, 480px); background: #fff; border: 1px solid #e5e7eb; border-radius: 16px; padding: 28px; box-shadow: 0 12px 32px rgba(0,0,0,.08); }
h1 { font-size: 22px; margin: 0 0 8px; }
h2 { font-size: 15px; margin: 24px 0 8px; }
p { line-height: 1.6; margin: 10px 0; }
ul { margin: 6px 0; padding-left: 20px; }
li { line-height: 1.7; }
.muted { color: #6b7280; font-size: 14px; }
.ok { color: #15803d; font-weight: 600; }
.fail { color: #b91c1c; font-weight: 600; }
form { display: grid; gap: 10px; margin-top: 18px; }
label { font-size: 14px; font-weight: 600; }
input { font: inherit; padding: 10px 12px; border: 1px solid #d1d5db; border-radius: 8px; width: 100%; box-sizing: border-box; }
button { font: inherit; padding: 10px 14px; border: 0; border-radius: 8px; background: #111827; color: #fff; cursor: pointer; margin-top: 6px; }
button:hover { opacity: .9; }
code { background: #f3f4f6; border-radius: 5px; padding: 1px 5px; }
a { color: #2563eb; }
@media (prefers-color-scheme: dark) {
  body { background: #0b0d10; color: #e5e7eb; }
  main { background: #15181d; border-color: #2a2f37; box-shadow: none; }
  .muted { color: #9ca3af; }
  input { background: #0f1216; color: #e5e7eb; border-color: #3a404a; }
  button { background: #e5e7eb; color: #111827; }
  code { background: #222730; }
}
`

function page(title: string, body: string): string {
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="same-origin">
<title>${escapeHtml(title)}</title>
<style>${STYLE}</style>
</head>
<body><main>${body}</main></body>
</html>`
}

/** What the form page needs to render. */
export interface SetupPageState {
  /** Site currently in effect; empty when nothing is configured. */
  baseUrl: string
  /** Where the current token comes from, already worded for display. */
  tokenSource: string
  /** Whether a token is available, so the field can say "leave blank to keep". */
  hasToken: boolean
  /** Effective IANA zone, shown read-only. */
  timeZone: string
  /** Shown above the form when the last submission failed. */
  error?: string
}

/**
 * Render the setup form. The token input is always empty: a stored secret is
 * never sent back to the browser.
 *
 * @param state - current configuration and an optional error.
 * @returns a complete HTML document.
 */
export function renderSetupPage(state: SetupPageState): string {
  const error = state.error === undefined ? '' : `<p class="fail">${escapeHtml(state.error)}</p>`
  const tokenPlaceholder = state.hasToken ? '留空继续使用已保存的令牌' : '粘贴访问令牌'
  const body = `<h1>Canvas LMS 配置</h1>
<p class="fail" id="framed-note" hidden>本页正被嵌在框架里打开，此时浏览器会把提交标记为不可信来源，DSH 会拒绝保存。
请点下面的「在新标签页打开」后重试。</p>
<p class="muted">保存时会先向 Canvas 验证，通过后才写入设置。<strong>任何一项留空，表示沿用当前设置</strong>，所以只改一项时不必重填其余内容。</p>
${error}
<form method="post" action="/canvas/setup">
  <label for="baseUrl">Canvas 站点地址</label>
  <input id="baseUrl" name="baseUrl" type="url" value="${escapeHtml(state.baseUrl)}" placeholder="${state.baseUrl === '' ? 'https://oc.sjtu.edu.cn' : '留空沿用当前站点'}" autocomplete="off" spellcheck="false">
  <label for="token">个人访问令牌</label>
  <input id="token" name="token" type="password" value="" placeholder="${tokenPlaceholder}" autocomplete="off" spellcheck="false">
  <p class="muted">Canvas：账户 → 设置 → 新建访问令牌（New Access Token）。令牌保存在 DSH 凭据库，不写入配置文件。</p>
  <label for="timeZone">时区（IANA 名称）</label>
  <input id="timeZone" name="timeZone" type="text" value="${escapeHtml(state.timeZone)}" placeholder="留空沿用 ${escapeHtml(state.timeZone)}" autocomplete="off" spellcheck="false">
  <p class="muted">用于判断“今天”和显示截止时间，例如 Asia/Shanghai。</p>
  <button type="submit">保存并验证</button>
</form>
<h2>当前状态</h2>
<ul class="muted">
  <li>已配置站点：${state.baseUrl === '' ? '未配置' : escapeHtml(state.baseUrl)}</li>
  <li>令牌来源：${escapeHtml(state.tokenSource)}</li>
  <li>时区：${escapeHtml(state.timeZone)}</li>
</ul>
<p class="muted"><a href="/canvas/setup" target="_blank" rel="noopener noreferrer">在新标签页打开</a> · <a href="/">返回 DSH</a></p>
<script>
(function () {
  if (window.top === window) return
  var note = document.getElementById('framed-note')
  if (note) note.hidden = false
})()
</script>`
  return page('Canvas LMS 配置', body)
}

/** What the result page needs to render. */
export interface SetupResultState {
  ok: boolean
  /** Short headline such as `配置已保存`. */
  title: string
  /** One line per outcome detail. */
  messages: readonly string[]
  /** Identity read back from Canvas, when verification succeeded. */
  identity?: string
}

/**
 * Render the outcome of a submission.
 *
 * @param state - whether it succeeded and what to report.
 * @returns a complete HTML document.
 */
export function renderSetupResultPage(state: SetupResultState): string {
  const heading = state.ok ? 'ok' : 'fail'
  const identity = state.identity === undefined ? '' : `<p>已通过 Canvas 验证，账号：<strong>${escapeHtml(state.identity)}</strong></p>`
  const items = state.messages.map((message) => `<li>${escapeHtml(message)}</li>`).join('')
  const retry =
    state.ok
      ? ''
      : `<p class="muted">可以返回表单重新填写：<a href="/canvas/setup">重新配置</a></p>`
  const body = `<h1>${escapeHtml(state.title)}</h1>
<p class="${heading}">${state.ok ? '设置已生效' : '设置未保存'}</p>
${identity}
<ul>${items}</ul>
${retry}
<p class="muted">回到 DSH 对话即可使用 canvas_upcoming_assignments 等工具；令牌更换后无需重启。</p>
<p class="muted"><a href="/">返回 DSH</a></p>`
  return page(state.title, body)
}

/** Render a bare message page, used for method or body errors. */
export function renderSetupNoticePage(title: string, message: string): string {
  return page(
    title,
    `<h1>${escapeHtml(title)}</h1>
<p class="fail">${escapeHtml(message)}</p>
<p class="muted"><a href="/canvas/setup">返回配置页</a></p>`,
  )
}
