// Страница приглашения. Фрагмент ссылки остаётся в браузере.
const current = location.href
const link = /^#join\/([0-9a-f]{32}\.[0-9a-f]{64})$/i.exec(location.hash)
if (location.hash) history.replaceState(null, '', location.pathname)
if (link) {
  document.getElementById('actions').hidden = false
  document.getElementById('message').textContent = 'Подтвердите вход в приложении.'
  document.getElementById('open').href = 'mortcord://join/#' + link[1].toLowerCase()
  document.getElementById('copy').onclick = async event => {
    const button = event.currentTarget
    try {
      await navigator.clipboard.writeText(current)
      button.textContent = 'Скопировано'
    } catch {
      const input = document.getElementById('url')
      input.hidden = false
      input.value = current
      input.select()
    }
  }
}
