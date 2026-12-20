/**
 * Mail Agent 的纯函数工具层：不依赖 Electron / 网络，便于单测。
 */

const DEFAULT_BASE_URL = 'https://api.openai.com/v1'

/** 规范化用户填写的 OpenAI 兼容 Base URL；接受末尾带 /chat/completions 的写法。 */
function normalizeBaseUrl(input) {
  const raw = String(input ?? '').trim()
  if (!raw) throw new Error('请填写 AI 接口地址（Base URL），例如 https://api.openai.com/v1')
  let url
  try {
    url = new URL(raw)
  } catch {
    throw new Error('AI 接口地址不是有效的 URL，请填写形如 https://api.openai.com/v1 的地址')
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error('AI 接口地址只支持 http:// 或 https://')
  }
  if (url.username || url.password) throw new Error('AI 接口地址里不要包含用户名或密码')
  let path = url.pathname.replace(/\/+$/, '')
  path = path.replace(/\/chat\/completions$/i, '')
  url.pathname = path || '/'
  url.search = ''
  url.hash = ''
  return url.toString().replace(/\/$/, '')
}

function chatCompletionsUrl(baseUrl) {
  return `${normalizeBaseUrl(baseUrl)}/chat/completions`
}

/** 令牌只去掉首尾空白；中间含空白字符视为填错。 */
function sanitizeKey(key) {
  const value = String(key ?? '').trim()
  if (!value) throw new Error('AI 令牌不能为空')
  if (/\s/.test(value)) throw new Error('AI 令牌中不能包含空格或换行，请检查是否复制完整')
  return value
}

function truncate(text, max) {
  const value = String(text ?? '')
  if (value.length <= max) return value
  return `${value.slice(0, Math.max(0, max - 1))}…`
}

function stripHtml(html) {
  return String(html ?? '')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/\s+/g, ' ')
    .trim()
}

function formatAddresses(list) {
  if (!Array.isArray(list) || list.length === 0) return ''
  return list
    .map((a) => (a.name ? `${a.name} <${a.address}>` : a.address))
    .filter(Boolean)
    .join(', ')
}

function formatSummary(m) {
  const from = formatAddresses(m.from) || '未知发件人'
  return [
    `[uid=${m.uid}]`,
    m.unread ? '未读' : '已读',
    `发件人：${from}`,
    `时间：${m.date ?? '未知'}`,
    `主题：${m.subject || '（无主题）'}`,
    `预览：${truncate(m.snippet || '', 120)}`,
  ].join(' | ')
}

function parseJsonLoose(text) {
  if (typeof text !== 'string') return null
  let cleaned = text.trim()
  cleaned = cleaned.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim()
  try {
    return JSON.parse(cleaned)
  } catch {
    /* 继续尝试截取第一个 { 到最后一个 } */
  }
  const start = cleaned.indexOf('{')
  const end = cleaned.lastIndexOf('}')
  if (start >= 0 && end > start) {
    try {
      return JSON.parse(cleaned.slice(start, end + 1))
    } catch {
      /* 不是 JSON */
    }
  }
  return null
}

/** 解析 AI 返回的工具调用；不是工具调用时返回 null（当作最终回答）。 */
function parseAction(text) {
  const obj = parseJsonLoose(text)
  if (!obj || typeof obj !== 'object' || Array.isArray(obj) || typeof obj.action !== 'string') return null
  const args = obj.args && typeof obj.args === 'object' && !Array.isArray(obj.args) ? obj.args : {}
  const rest = { ...obj }
  delete rest.action
  delete rest.args
  return { action: obj.action.trim(), args: { ...rest, ...args } }
}

function serverErrorMessage(body) {
  const obj = parseJsonLoose(body)
  if (obj && typeof obj === 'object') {
    const error = obj.error
    if (error && typeof error === 'object' && typeof error.message === 'string') return error.message
    if (typeof error === 'string') return error
    if (typeof obj.message === 'string') return obj.message
  }
  return String(body ?? '').replace(/\s+/g, ' ').trim()
}

/** 把 HTTP 状态翻译成用户能看懂的中文提示，不包含请求头与令牌。 */
function describeHttpError(status, body) {
  const detail = truncate(serverErrorMessage(body), 200)
  if (status === 401 || status === 403) {
    return `AI 接口认证失败（HTTP ${status}）：令牌无效、已过期或无权限，请重新配置 AI 令牌。`
  }
  if (status === 404) {
    return 'AI 接口地址或模型不存在（HTTP 404），请检查 Base URL 是否以 /v1 结尾，以及模型名是否正确。'
  }
  if (status === 429) {
    return 'AI 接口限流或额度不足（HTTP 429），请稍后重试或检查账户余额。'
  }
  if (status === 400 || status === 422) {
    return `AI 接口拒绝了请求（HTTP ${status}）${detail ? `：${detail}` : ''}`
  }
  if (status >= 500) {
    return `AI 服务暂时不可用（HTTP ${status}），请稍后重试。`
  }
  return `AI 接口请求失败（HTTP ${status}）${detail ? `：${detail}` : ''}`
}

const SYSTEM_PROMPT = [
  '你是 MailHub 的邮件助手，用简体中文回答，语气直接、简洁。',
  '你可以调用工具读取邮件或准备发送邮件。需要调用工具时，只输出一个 JSON 对象，不要输出其他文字：',
  '{"action":"<工具名>","args":{...}}',
  '可用工具：',
  '- list_accounts {}：列出已添加的邮箱账号',
  '- list_mailboxes {"accountId":"..."}：列出邮箱文件夹',
  '- list_messages {"accountId":"...","mailbox":"INBOX","limit":10,"search":"可选关键字"}：列出邮件',
  '- read_message {"accountId":"...","mailbox":"INBOX","uid":123}：读取一封邮件正文',
  '- search {"accountId":"...","keyword":"关键字","mailboxes":["INBOX"]}：按关键字搜索邮件',
  '- send {"accountId":"...","to":"someone@example.com","cc":"","bcc":"","subject":"...","text":"..."}：准备发送邮件（需要用户确认后才发出）',
  '- mark {"accountId":"...","mailbox":"INBOX","uids":[123],"unread":true,"flagged":false}：修改邮件的未读/星标标记',
  '- move {"accountId":"...","mailbox":"INBOX","uids":[123],"target":"Trash"}：移动邮件（需要用户确认）',
  '- delete {"accountId":"...","mailbox":"INBOX","uids":[123]}：删除邮件（默认移入废纸篓，需要用户确认）',
  '不需要工具时直接用自然语言回答，不要输出 JSON。不要编造没有读到的邮件内容；不确定时先调用工具。',
  '一次只调用一个工具。收到工具结果后继续判断，直到能回答用户。',
].join('\n')

module.exports = {
  DEFAULT_BASE_URL,
  SYSTEM_PROMPT,
  normalizeBaseUrl,
  chatCompletionsUrl,
  sanitizeKey,
  truncate,
  stripHtml,
  formatAddresses,
  formatSummary,
  parseJsonLoose,
  parseAction,
  describeHttpError,
}
