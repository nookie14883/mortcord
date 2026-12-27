// A failed module fetch is cached for the life of this document. Only
// reload before the application starts and at most once per failed boot.
const status = document.getElementById('loadStatus')
const retry = document.getElementById('retryStart')
const key = 'mortcord.bootRetry'

function reset() {
  try { sessionStorage.removeItem(key) } catch {}
}

try {
  await import('./app.js')
  reset()
} catch (error) {
  let automatic = false
  if (error instanceof TypeError && !status.dataset.started) {
    try {
      if (!sessionStorage.getItem(key)) {
        sessionStorage.setItem(key,'1')
        automatic = true
      }
    } catch {}
  }
  if (automatic) {
    status.textContent = 'Повторяем загрузку Mortcord…'
    setTimeout(() => location.reload(),500)
  } else {
    status.textContent = 'Не удалось открыть интерфейс Mortcord.'
    retry.hidden = false
    retry.onclick = () => {
      reset()
      location.reload()
    }
  }
}
