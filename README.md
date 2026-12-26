# Mortcord

Текстовые и голосовые каналы для Windows. Чтобы зайти на сервер, хватит ника и приглашения. Почта и пароль не нужны.

**[Скачать Mortcord 0.6.0 для Windows x64](https://github.com/nookie14883/mortcord/releases/download/v0.6.0/Mortcord-0.6.0-win-x64.zip)** · [Все версии](https://github.com/nookie14883/mortcord/releases) · [Памятка](TESTING.txt)

<picture>
  <source media="(prefers-color-scheme: light)" srcset="designs/white.png">
  <img src="designs/polaris.png" alt="Чат Mortcord со списком каналов и участников">
</picture>

## Первый запуск

1. Распакуйте ZIP в папку, где можно сохранять файлы. Нужны Windows 10 или 11 x64 и Microsoft Edge WebView2 Runtime.
2. Запустите `Mortcord.exe`. Введите ник и вставьте приглашение целиком. В закрытой бете новые серверы создаёт владелец установки.
3. Выберите текстовый канал или нажмите на голосовой, чтобы подключиться. Кнопка с волной рядом с профилем открывает настройки микрофона. Там можно послушать свой голос и настроить рацию на F8.

В меню сервера можно создать одноразовое приглашение и настроить роли. Чтобы отключить участнику микрофон или сменить ему роль, нажмите на его имя. Для поиска по текущему чату нажмите Ctrl+K.

### Обновления

Начиная с 0.6.0 Mortcord проверяет GitHub при запуске и каждые 30 минут. Откройте «Мой профиль» → «Обновления», скачайте новую версию и нажмите «Установить и перезапустить». Завершите звонок и отправьте черновики до перезапуска. Предыдущий EXE останется рядом в файле `.bak`.

**Если у вас 0.5.0 или более ранняя версия**, закройте Mortcord и распакуйте ZIP в прежнюю папку. Сохраните `data` целиком и первый раз запустите приложение из этой же папки. Отдельный EXE в релизе нужен для встроенного обновления.

## Профиль и приватность

- Профиль привязан к пользователю Windows. Ник можно менять, замена комплектующих на доступ не влияет. Windows защищает ключи в `%LOCALAPPDATA%\Mortcord\beta` через DPAPI. Если потерять профиль Windows, восстановить доступ по нику не получится.
- Приглашение содержит общий ключ сервера. Передавайте его лично. Клиент шифрует текст и файлы до отправки. Отзыв приглашения и исключение участника не меняют выданный ключ. Доступ к закрытым каналам проверяет сервер.
- Службе видны IP, ники, аватары, роли, названия каналов, реакции, время отправки и размеры файлов. Вложения хранятся до 48 часов. Лимиты составляют 5 МиБ на файл, 24 МиБ на отправителя и 128 МиБ на всю службу.
- Голос идёт напрямую по WebRTC. В канале могут говорить до восьми человек. Во время звонка собеседники и Google STUN видят ваш IP. Без TURN некоторые сети не могут установить соединение.
- При проверке обновлений GitHub видит IP. Клиент не отправляет туда ключи и переписку. Бета рассчитана на небольшую группу знакомых и не проходила независимый аудит.

## Сборка

Для Windows x64 нужны Rust 1.89+ с Cargo, MSVC, Windows SDK с `rc.exe` и WebView2 Runtime. Рядом с EXE положите `WebView2Loader.dll` из пакета Microsoft.Web.WebView2 1.0.3485.44 x64. Подойдёт DLL из официального ZIP Mortcord.

```powershell
cargo run --locked
```

Без `MORTCORD_BETA_ORIGIN` запускается локальный клиент. Он хранит данные в `data/desktop` и не проверяет GitHub в фоне. Для сборки без сети с готовым кэшем Cargo добавьте `--offline`. [Настройка сетевой версии и службы Windows](SERVER.md).

<details>
<summary>Структура проекта</summary>

| Компонент | Где смотреть |
| --- | --- |
| Окно Win32 и WebView2 | [src/desktop.rs](src/desktop.rs), [src/desktop/](src/desktop/), [build.rs](build.rs) |
| Интерфейс, встроенный в EXE | [web/app.js](web/app.js), [web/](web/). Локальный HTTP на `127.0.0.1:4141` обслуживает [src/http.rs](src/http.rs) |
| Серверы, каналы, роли и журнал операций | [src/engine.rs](src/engine.rs), [src/roles.rs](src/roles.rs). Движок восстанавливает состояние из журнала при запуске |
| Сетевой API и служба Windows | [src/beta.rs](src/beta.rs), [src/service.rs](src/service.rs) |
| Профиль, шифрование и вложения | [src/privacy.rs](src/privacy.rs), [web/sealed.js](web/sealed.js), [web/files.js](web/files.js), [src/files.rs](src/files.rs) |
| Звонки и микрофон | [src/voice.rs](src/voice.rs), [web/voice.js](web/voice.js), [web/mic.js](web/mic.js) |
| Обновления из GitHub | [web/updates.js](web/updates.js), [загрузка](src/desktop/github.rs), [проверка SHA-256](src/desktop/update.rs), [замена EXE](src/desktop/install.rs) |

Клиент сверяет SHA-256 с данными релиза на GitHub. Отдельной подписи автора нет. В режиме отладки `cargo run --locked -- --server` журнал `data/mortcord.log` хранится открытым текстом. Этот режим занимает тот же порт, что и приложение.

</details>

<details>
<summary>Тесты</summary>

```powershell
cargo fmt --all -- --check
cargo clippy --locked --all-targets -- -D warnings
cargo test --locked
```

Для проверки интерфейса нужны Node.js, `playwright-core` и Chromium. Проверено с `playwright-core` 1.59.1. При необходимости задайте `NODE_PATH` для модуля и `MORTCORD_CHROMIUM` для исполняемого файла браузера. Тестовые серверы занимают порты 4142 и 47831. Данные тестов остаются в `target/`.

```powershell
cargo build --locked
node tests/sealed.cjs
node tests/mic.cjs
node tests/updates.cjs
node tests/beta.cjs
node tests/check.cjs
```

</details>

© 2026 nookie14883. Все права защищены. [Условия использования](LICENSE.txt).
