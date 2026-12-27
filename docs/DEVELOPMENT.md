# Разработка Mortcord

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
| Окно Win32 и WebView2 | [src/desktop.rs](../src/desktop.rs), [src/desktop/](../src/desktop/), [build.rs](../build.rs) |
| Интерфейс, встроенный в EXE | [web/app.js](../web/app.js), [web/](../web/). Локальный HTTP на `127.0.0.1:4141` обслуживает [src/http.rs](../src/http.rs) |
| Лента чата | [web/timeline.js](../web/timeline.js) переиспользует строки по ID. Реплики одного автора с интервалом до пяти минут группируются в пределах одного дня до границы непрочитанного. При скрытом чате автопрокрутка останавливается на первой новой реплике. Видимость и счётчики берутся из [web/mentions.js](../web/mentions.js) |
| Поиск в чате | [web/search.js](../web/search.js) сохраняет выбранный ID при обновлении реакций. После выхода из поиска [web/replies.js](../web/replies.js) находит слово в итоговой разметке и временно подсвечивает его через CSS Highlights, если WebView2 поддерживает этот API |
| Поиск по всем чатам | [web/bookmarks.js](../web/bookmarks.js) использует то же окно, что и закладки. Текст для поиска готовится при первом запросе по текущему снимку и остаётся в памяти только на время поиска. Результаты выводятся по 40. [web/switcher.js](../web/switcher.js) запоминает до 64 переходов между доступными чатами в текущем окне |
| Переход между чатами | [web/switcher.js](../web/switcher.js) ищет по доступным каналам независимо от сервера. Фильтры считают чаты из текущего снимка по локальным отметкам и черновикам. Последний чат каждого сервера запоминается по ID. Лента держит в памяти до 32 позиций чтения по ID сообщения и смещению |
| Черновики | [web/drafts.js](../web/drafts.js) передаёт до 150 КиБ JSON через WebView2 в [src/desktop/drafts.rs](../src/desktop/drafts.rs). DPAPI, привязка к профилю и адресу службы, атомарная замена `drafts.bin`. Позиция курсора и выделение остаются в памяти окна. В локальном режиме черновики тоже хранятся только в памяти |
| Упоминания | [web/mentions.js](../web/mentions.js) сохраняет идентификаторы адресатов внутри сообщения до шифрования и считает непрочитанные локально |
| Личные закладки | [web/bookmarks.js](../web/bookmarks.js) хранит в localStorage только ID сервера, канала и сообщения по профилю и режиму работы. При обновлении списка каналов удаляет недоступные записи. Для поиска использует текущую историю и обработку упоминаний, вложений и приглашений из [web/replies.js](../web/replies.js) |
| Ответы и частота сообщений | [web/replies.js](../web/replies.js) включает ID оригинала в зашифрованное сообщение. [src/engine/limits.rs](../src/engine/limits.rs) ограничивает отправку. В настройках канала `channel_save` и `slow_mode` остаются отдельными командами. При повторе после частичного сохранения форма пропускает уже записанные поля |
| Карточки участников и обложки | [web/cards.js](../web/cards.js), [web/peek.js](../web/peek.js), [web/banner.js](../web/banner.js), [src/engine/profiles.rs](../src/engine/profiles.rs). В общем снимке передаётся только версия обложки |
| Серверы, каналы, роли и журнал операций | [src/engine.rs](../src/engine.rs), [src/engine/channels.rs](../src/engine/channels.rs), [src/roles.rs](../src/roles.rs). Движок восстанавливает состояние из журнала при запуске. [Кэш снимков](../src/engine/snapshots.rs) разделён по пользователям и ограничен 4 МиБ и 64 профилями. Изменения сбрасывают снимки, голос и «Магия» всегда рассчитываются заново. Контекстные меню и доступы в [web/manage.js](../web/manage.js) |
| Магия и приглашения | [src/engine/magic.rs](../src/engine/magic.rs), [web/invitations.js](../web/invitations.js), [web/join.html](../web/join.html), [обработчик Windows](../src/desktop/invites.rs). Ключ передаёт участник разговора через зашифрованный ответ на одноразовую заявку |
| Сетевой API и служба Windows | [src/beta.rs](../src/beta.rs), [src/service.rs](../src/service.rs) |
| Контроль размера ответов и проверка данных перед отрисовкой | [web/protocol.js](../web/protocol.js) |
| Отправка сообщений и форм | [web/app.js](../web/app.js) отслеживает отправку отдельно для каждого чата и каждой формы. Запросы к API по-прежнему последовательны. Текст и вложение проходят через `postMessageToChat`. Подтверждение сохраняет новый ввод и открытый за это время поиск |
| Профиль, шифрование и вложения | [src/privacy.rs](../src/privacy.rs), [web/sealed.js](../web/sealed.js), [web/files.js](../web/files.js), [src/files.rs](../src/files.rs). Перед отправкой превью строится локально по тем же ограничениям заголовка и размеров, что при получении. Закрытие окна освобождает URL объекта. Повторное скачивание запускается вручную |
| Звонки и микрофон | [src/voice.rs](../src/voice.rs), [web/voice.js](../web/voice.js) управляют сессией и связью. Клиент учитывает потери и пропуски буфера WebRTC. [web/mic.js](../web/mic.js) сохраняет выходную дорожку отключённой, если захват недоступен. Переключение вывода через AudioContext не меняет сессию. [Звуки звонка](../web/sounds.js) синтезируются на устройстве |
| Обработка микрофона | [web/mic.js](../web/mic.js) вычитает устойчивые составляющие на 50/60 Гц. Ограничитель после усиления работает на текущем блоке. Оценка трёхсекундной пробы выполняется в памяти до ослабления для прослушивания |
| Воспроизведение | В [web/voice.js](../web/voice.js) личная громкость умножается на общую (локальный ID 0, ключ `listen.all`). При отключении звука `.restore` хранит последний подтверждённый уровень. [web/playback.js](../web/playback.js) сводит до семи голосов и ограничивает пики. Без AudioWorklet остаётся ручная громкость |
| Аудио и видео | [web/audio.js](../web/audio.js) управляет настройками. [web/video.js](../web/video.js) меняет источник через `replaceTrack` и качество через `applyConstraints`. При выборе окна передача приостанавливается. Новый источник включается после настройки отправителей с учётом паузы. [web/viewer.js](../web/viewer.js) управляет масштабом, переключением и счётчиком FPS. [src/desktop/mini.rs](../src/desktop/mini.rs) проверяет флаг WS_EX_TOPMOST после закрепления и возвращает прежнее положение окна при отказе Windows или выходе из просмотра |
| Видео через сервер | Отправка начинается после подтверждения `voice_status`. [web/screencodec.js](../web/screencodec.js) кодирует VP8 один раз для всех зрителей (экран до 30 FPS). При превышении лимита размера межкадровой разницы на верхнем профиле временно снижает битрейт до 800 кбит/с. [web/screenrelay.js](../web/screenrelay.js) шифрует пакеты, объединяет до четырёх кадров на запрос и распределяет поступившие пачки по времени с запасом до 100 мс. При переполнении сохраняет очередь с последнего целого ключевого кадра. [src/voice/video.rs](../src/voice/video.rs) проверяет сессии, маршруты и права |
| Резервный голос | [web/codec.js](../web/codec.js) обрабатывает моно Opus 40 кбит/с, выравнивает очередь по форме волны и сохраняет график воспроизведения при потере одного пакета. [web/relay.js](../web/relay.js) шифрует пакеты для каждой пары. [src/voice/relay.rs](../src/voice/relay.rs) проверяет сессии и хранит короткие очереди в памяти |
| Обновления из GitHub | [web/updates.js](../web/updates.js), [загрузка](../src/desktop/github.rs), [проверка SHA-256](../src/desktop/update.rs), [замена EXE](../src/desktop/install.rs) |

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
node tests/drafts.cjs
node tests/sealed.cjs
node tests/mic.cjs
node tests/levels.cjs
node tests/playback.cjs
node tests/codec.cjs
node tests/screencodec.cjs
node tests/sounds.cjs
node tests/updates.cjs
node tests/beta.cjs
node tests/check.cjs
```

Флаги `node tests/check.cjs` позволяют проверить отдельно `--switcher` (переходы между серверами и смена прав), `--magic` (поиск, вступление и голос), `--manage` (контекстные меню и права), `--relay` (потери пакетов и восстановление связи), `--voice` (WebRTC с тестовыми микрофонами) и `--motion` (движение, клавиатура и узкое окно). С `--preview` обновляются снимки в `designs/` и `target/`. Для локального замера формирования ответа Rust используйте `cargo test --release --locked state_benchmark -- --ignored --nocapture`.

Команда `node tests/check.cjs --video` проверяет прямую передачу, адаптацию, паузу и масштаб, `--screen` — показ через сервер, потерю фрагментов и смену состава звонка, `--voice` — громкость на выходе, `--mentions` — подсказки и отметки, `--cards` — профили и роли, `--replies` — ответы, реакции и лимиты. Команда `node tests/sounds.cjs --preview` сохраняет восемь сигналов в одном WAV в `dist/`. Для прослушивания громкость в файле увеличена в 3,5 раза.

</details>
