/**
 * Mail Agent：用 OpenAI 兼容接口把自然语言转成邮件操作。
 * 令牌、接口地址、模型名通过插件命令表单填写；令牌用宿主 DPAPI 加密保存。
 */
const {
  DEFAULT_BASE_URL,
  SYSTEM_PROMPT,
  normalizeBaseUrl,
  chatCompletionsUrl,
  sanitizeKey,
  truncate,
  stripHtml,
  formatAddresses,
  formatSummary,
  parseAction,
  describeHttpError,
} = require('./lib/agent')

const SETTINGS_KEY = 'settings'
const SECRET_KEY = 'apiKey'
const HISTORY_KEY = 'history'
const MAX_STEPS = 6
const MAX_TOOL_RESULT = 6000
const REQUEST_TIMEOUT_MS = 60000

module.exports = {
  activate(api) {
    api.log('mail-agent 已加载')
    /** AI 准备好的待确认操作（发信 / 删除）：用户点确认前不会真正执行。 */
    let pending = null

    function getSettings() {
      const raw = api.storage.get(SETTINGS_KEY)
      const value = raw && typeof raw === 'object' ? raw : {}
      return {
        baseUrl: typeof value.baseUrl === 'string' && value.baseUrl ? value.baseUrl : DEFAULT_BASE_URL,
        model: typeof value.model === 'string' && value.model ? value.model : 'gpt-4o-mini',
      }
    }

    function getHistory() {
      const raw = api.storage.get(HISTORY_KEY)
      return Array.isArray(raw) ? raw.slice(-20) : []
    }

    function saveHistory(history) {
      api.storage.set(HISTORY_KEY, history.slice(-20))
    }

    async function chat(messages) {
      const settings = getSettings()
      const key = api.secrets.get(SECRET_KEY)
      if (!key) {
        return { ok: false, message: '还没有配置 AI 令牌。请先运行「配置 AI」，填写令牌、接口地址和模型名。' }
      }
      let url
      try {
        url = chatCompletionsUrl(settings.baseUrl)
      } catch (err) {
        return { ok: false, message: err instanceof Error ? err.message : String(err) }
      }
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS)
      try {
        const response = await fetch(url, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${key}`,
          },
          body: JSON.stringify({ model: settings.model, messages, temperature: 0.2 }),
          signal: controller.signal,
        })
        const text = await response.text()
        if (!response.ok) {
          return { ok: false, message: describeHttpError(response.status, text) }
        }
        let data
        try {
          data = JSON.parse(text)
        } catch {
          return { ok: false, message: 'AI 接口返回的不是 JSON，请检查接口地址是否正确。' }
        }
        const content = data?.choices?.[0]?.message?.content
        if (typeof content !== 'string' || !content.trim()) {
          return { ok: false, message: 'AI 没有返回内容，请检查模型名是否正确。' }
        }
        return { ok: true, content: content.trim() }
      } catch (err) {
        if (err && err.name === 'AbortError') {
          return { ok: false, message: `AI 接口在 ${REQUEST_TIMEOUT_MS / 1000} 秒内没有响应，请检查网络或接口地址。` }
        }
        const message = err instanceof Error ? err.message : String(err)
        return { ok: false, message: `无法连接 AI 接口：${message}` }
      } finally {
        clearTimeout(timer)
      }
    }

    function clip(value, max = MAX_TOOL_RESULT) {
      const text = typeof value === 'string' ? value : JSON.stringify(value)
      return truncate(text, max)
    }

    function need(value, name) {
      if (typeof value !== 'string' || !value.trim()) throw new Error(`缺少参数 ${name}`)
      return value.trim()
    }

    async function runTool(action, args) {
      switch (action) {
        case 'list_accounts': {
          const accounts = await api.mail.listAccounts()
          return clip(
            accounts.map((a) => `${a.id} | ${a.name} | ${a.email}`).join('\n') || '还没有添加邮箱账号',
          )
        }
        case 'list_mailboxes': {
          const accountId = need(args.accountId, 'accountId')
          const boxes = await api.mail.listMailboxes(accountId)
          return clip(
            boxes.map((b) => `${b.path} | ${b.name} | 未读 ${b.unread} | 共 ${b.total}`).join('\n') || '没有可选邮箱',
          )
        }
        case 'list_messages': {
          const accountId = need(args.accountId, 'accountId')
          const mailbox = typeof args.mailbox === 'string' && args.mailbox ? args.mailbox : 'INBOX'
          const limit = Math.min(Math.max(Number(args.limit) || 10, 1), 30)
          const search = typeof args.search === 'string' && args.search.trim() ? args.search.trim() : undefined
          const result = await api.mail.listMessages(accountId, mailbox, { limit, search })
          const lines = result.messages.map(formatSummary)
          return clip(
            `邮箱：${mailbox}，共 ${result.total} 封，显示 ${result.messages.length} 封\n${lines.join('\n') || '没有邮件'}`,
          )
        }
        case 'read_message': {
          const accountId = need(args.accountId, 'accountId')
          const mailbox = typeof args.mailbox === 'string' && args.mailbox ? args.mailbox : 'INBOX'
          const uid = Number(args.uid)
          if (!Number.isFinite(uid) || uid <= 0) throw new Error('缺少参数 uid')
          const detail = await api.mail.getMessage(accountId, mailbox, uid)
          const text = detail.text?.trim() || stripHtml(detail.html || '')
          const attachments = (detail.attachments || [])
            .map((a) => `${a.filename}（${a.size} 字节）`)
            .join('、')
          return clip(
            [
              `主题：${detail.subject || '（无主题）'}`,
              `发件人：${formatAddresses(detail.from)}`,
              `收件人：${formatAddresses(detail.to)}`,
              `抄送：${formatAddresses(detail.cc) || '无'}`,
              `时间：${detail.date ?? '未知'}`,
              `正文：\n${text || '（无正文）'}`,
              attachments ? `附件：${attachments}` : '',
            ]
              .filter(Boolean)
              .join('\n'),
          )
        }
        case 'search': {
          const accountId = need(args.accountId, 'accountId')
          const keyword = need(args.keyword, 'keyword')
          const mailboxes = Array.isArray(args.mailboxes) ? args.mailboxes.map(String) : ['INBOX']
          const found = await api.mail.search(accountId, keyword, mailboxes)
          return clip(
            `找到 ${found.length} 封\n${found.slice(0, 30).map(formatSummary).join('\n') || '没有匹配邮件'}`,
          )
        }
        case 'send': {
          const accountId = need(args.accountId, 'accountId')
          const to = need(args.to, 'to')
          const subject = typeof args.subject === 'string' ? args.subject : ''
          const text = typeof args.text === 'string' ? args.text : ''
          if (pending) return '已经有一项待确认的操作，请先在界面上确认或取消。'
          pending = {
            kind: 'send',
            accountId,
            to,
            cc: typeof args.cc === 'string' ? args.cc : '',
            bcc: typeof args.bcc === 'string' ? args.bcc : '',
            subject,
            text,
          }
          return `邮件已准备好：收件人 ${to}，主题 ${subject || '（无主题）'}。还没有发送，需要用户在界面上点击「确认发送」。`
        }
        case 'mark': {
          const accountId = need(args.accountId, 'accountId')
          const mailbox = need(args.mailbox, 'mailbox')
          const uids = parseUids(args.uids)
          const patch = {}
          if (typeof args.unread === 'boolean') patch.unread = args.unread
          if (typeof args.flagged === 'boolean') patch.flagged = args.flagged
          if (Object.keys(patch).length === 0) throw new Error('mark 需要 unread 或 flagged 布尔值')
          await api.mail.setFlags(accountId, mailbox, uids, patch)
          return `已更新 ${uids.length} 封邮件的标记`
        }
        case 'move': {
          const accountId = need(args.accountId, 'accountId')
          const mailbox = need(args.mailbox, 'mailbox')
          const target = need(args.target, 'target')
          const uids = parseUids(args.uids)
          if (pending) return '已经有一项待确认的操作，请先在界面上确认或取消。'
          pending = { kind: 'move', accountId, mailbox, uids, target }
          return `准备把 ${uids.length} 封邮件从 ${mailbox} 移动到 ${target}。需要用户在界面上点击「确认移动」。`
        }
        case 'delete': {
          const accountId = need(args.accountId, 'accountId')
          const mailbox = need(args.mailbox, 'mailbox')
          const uids = parseUids(args.uids)
          if (pending) return '已经有一项待确认的操作，请先在界面上确认或取消。'
          pending = { kind: 'delete', accountId, mailbox, uids }
          return `准备删除 ${uids.length} 封邮件（默认移入废纸篓）。需要用户在界面上点击「确认删除」。`
        }
        default:
          throw new Error(`未知工具：${action}`)
      }
    }

    function parseUids(value) {
      const list = Array.isArray(value) ? value : [value]
      const uids = list.map(Number).filter((n) => Number.isFinite(n) && n > 0)
      if (uids.length === 0) throw new Error('缺少参数 uids（正整数数组）')
      return uids
    }

    function pendingLabels() {
      if (!pending) return []
      if (pending.kind === 'send') {
        return [
          { id: 'confirm', label: '确认发送' },
          { id: 'cancel', label: '取消发送' },
        ]
      }
      if (pending.kind === 'move') {
        return [
          { id: 'confirm', label: '确认移动' },
          { id: 'cancel', label: '取消移动' },
        ]
      }
      return [
        { id: 'confirm', label: '确认删除', danger: true },
        { id: 'cancel', label: '取消删除' },
      ]
    }

    async function ask(input, history) {
      const messages = [
        { role: 'system', content: SYSTEM_PROMPT },
        ...history,
        { role: 'user', content: input },
      ]
      const transcript = []
      for (let step = 0; step < MAX_STEPS; step += 1) {
        const reply = await chat(messages)
        if (!reply.ok) return { ok: false, message: reply.message, transcript }
        const action = parseAction(reply.content)
        if (!action) {
          messages.push({ role: 'assistant', content: reply.content })
          return { ok: true, message: reply.content, messages, transcript }
        }
        transcript.push(`调用工具 ${action.action}`)
        let toolResult
        try {
          toolResult = await runTool(action.action, action.args)
        } catch (err) {
          toolResult = `工具执行失败：${err instanceof Error ? err.message : String(err)}`
        }
        transcript.push(toolResult)
        messages.push({ role: 'assistant', content: reply.content })
        messages.push({ role: 'user', content: `工具 ${action.action} 的结果：\n${toolResult}` })
      }
      return { ok: false, message: 'AI 连续调用工具次数过多，已停止。请把问题拆小一点再试。', transcript }
    }

    function buildHistory(previous, input, answer) {
      const next = [...previous, { role: 'user', content: input }, { role: 'assistant', content: answer }]
      return next.slice(-20)
    }

    api.commands.register({
      id: 'configure',
      name: '配置 AI',
      description: '填写 OpenAI 格式的接口地址、令牌和模型名，令牌用系统凭据加密保存。',
      fields: [
        {
          key: 'baseUrl',
          label: '接口地址（Base URL，OpenAI 兼容）',
          type: 'url',
          placeholder: DEFAULT_BASE_URL,
          required: true,
        },
        { key: 'apiKey', label: 'AI 令牌（sk-...）', type: 'password', placeholder: '留空表示保持原令牌不变' },
        { key: 'model', label: '模型名', type: 'text', placeholder: 'gpt-4o-mini', required: true },
      ],
      run: async (input) => {
        const form = input && typeof input === 'object' ? input : {}
        let baseUrl
        try {
          const fallback = getSettings().baseUrl
          const rawBaseUrl = String(form.baseUrl ?? '').trim()
          if (!rawBaseUrl && !api.secrets.get(SECRET_KEY)) {
            return { ok: false, message: '请填写 AI 接口地址（Base URL），例如 https://api.openai.com/v1' }
          }
          baseUrl = normalizeBaseUrl(rawBaseUrl || fallback)
        } catch (err) {
          return { ok: false, message: err instanceof Error ? err.message : String(err) }
        }
        const model = String(form.model ?? '').trim()
        if (!model) return { ok: false, message: '请填写模型名，例如 gpt-4o-mini' }
        const rawKey = String(form.apiKey ?? '').trim()
        let keyChanged = false
        if (rawKey) {
          let key
          try {
            key = sanitizeKey(rawKey)
          } catch (err) {
            return { ok: false, message: err instanceof Error ? err.message : String(err) }
          }
          api.secrets.set(SECRET_KEY, key)
          keyChanged = true
        }
        api.storage.set(SETTINGS_KEY, { baseUrl, model })
        const hasKey = Boolean(api.secrets.get(SECRET_KEY))
        return {
          ok: true,
          message: `已保存配置：${baseUrl} · ${model}${hasKey ? (keyChanged ? '，令牌已加密保存' : '，令牌未改动') : '（尚未填写令牌）'}`,
        }
      },
    })

    api.commands.register({
      id: 'ask',
      name: '问 Mail Agent',
      description: '用自然语言查邮件、总结邮件或让 AI 准备一封邮件；发送前会请你确认。',
      interactive: true,
      fields: [{ key: 'message', label: '想做什么', placeholder: '例如：看看今天有哪些未读邮件', required: true }],
      run: async (input) => {
        const form = input && typeof input === 'object' ? input : {}
        const action = typeof form.action === 'string' ? form.action : ''
        const question = String(form.message ?? '').trim()
        if (action === 'clear') {
          saveHistory([])
          return { ok: true, message: '已清空对话记录。' }
        }
        if (action === 'confirm') {
          if (!pending) return { ok: false, message: '没有待确认的操作，可能已经执行或取消。' }
          const current = pending
          pending = null
          if (current.kind === 'send') {
            const result = await api.mail.send(current)
            if (!result.ok) return { ok: false, message: `发送失败：${result.message}` }
            return { ok: true, message: `已发送给 ${current.to}，主题：${current.subject || '（无主题）'}` }
          }
          if (current.kind === 'move') {
            await api.mail.move(current.accountId, current.mailbox, current.uids, current.target)
            return { ok: true, message: `已把 ${current.uids.length} 封邮件移动到 ${current.target}` }
          }
          if (current.kind === 'delete') {
            await api.mail.delete(current.accountId, current.mailbox, current.uids)
            return { ok: true, message: `已删除 ${current.uids.length} 封邮件` }
          }
        }
        if (action === 'cancel') {
          pending = null
          return { ok: true, message: '已取消，未执行任何操作。' }
        }
        if (!question) return { ok: false, message: '请先输入要让 AI 做的事。' }
        const result = await ask(question, getHistory())
        if (!result.ok) {
          return { ok: false, message: result.message, actions: [{ id: 'clear', label: '清空对话' }] }
        }
        saveHistory(buildHistory(getHistory(), question, result.message))
        const actions = [{ id: 'clear', label: '清空对话' }]
        if (pending) actions.unshift(...pendingLabels())
        return { ok: true, message: result.message, actions }
      },
    })

    api.commands.register({
      id: 'clear',
      name: '清空对话',
      description: '清空 Mail Agent 的多轮对话记录（不会删除 AI 配置）。',
      run: () => {
        saveHistory([])
        return '已清空对话记录'
      },
    })

    api.commands.register({
      id: 'status',
      name: '查看 AI 配置',
      description: '显示当前接口地址、模型名与令牌是否已保存（不显示令牌内容）。',
      run: () => {
        const settings = getSettings()
        const hasKey = Boolean(api.secrets.get(SECRET_KEY))
        return `接口：${settings.baseUrl}\n模型：${settings.model}\n令牌：${hasKey ? '已加密保存' : '未配置'}`
      },
    })
  },
}
