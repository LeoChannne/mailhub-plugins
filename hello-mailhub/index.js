/**
 * MailHub 示例插件（beta）
 * 把这个文件夹复制到 <userData>/plugins/ 下，重启 MailHub 或在「插件」弹窗点「重新扫描」。
 */
module.exports = {
  activate(api) {
    api.log('hello-mailhub 已加载')

    api.commands.register({
      id: 'greet',
      name: '打个招呼',
      description: '在 MailHub 里弹出一条问候提示',
      run: () => {
        api.toast('你好，来自 hello-mailhub 插件！')
        return '已向 MailHub 问好'
      },
    })

    api.events.on('message:opened', (payload) => {
      const count = (api.storage.get('opened') || 0) + 1
      api.storage.set('opened', count)
      api.log(`打开第 ${count} 封邮件：${payload.subject || ''}`)
    })

    api.events.on('message:sent', () => {
      api.toast('插件记下了一封刚发出的邮件')
    })
  },
}
