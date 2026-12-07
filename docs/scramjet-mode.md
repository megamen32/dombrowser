# Режим Scramjet: оценка и как синхронизировать с CDP

Статус: предложение (не реализовано). Дата: 2026-12-06. Scramjet 2.1.0 (npm `@mercuryworkshop/scramjet`, AGPL-3.0).

## Что такое Scramjet и почему он проходит капчи лучше

Scramjet — перехватывающий веб-прокси, который работает **внутри браузера пользователя**: Service Worker
переписывает HTML/JS/CSS сайта, а сеть идёт через Wisp (мультиплексор поверх WebSocket) на сервер,
который делает реальные запросы. Поэтому:

- JS сайта исполняется в настоящем Chrome пользователя: реальные GPU/canvas/WebGL, шрифты, экран,
  нет `navigator.webdriver`, нет следов CDP (`Runtime.enable` и т.п.), нет headless-признаков.
- Клики человека — настоящие (`isTrusted=true`), с живой траекторией мыши.

Ограничения, которые важно знать заранее:

- **IP** — это IP Wisp-сервера. Если Wisp стоит в датацентре, IP-репутация та же, что у headless на Linux.
  Wisp нужно ставить там, где «домашний» IP (Mac M1, или residential-прокси за ним).
- **TLS-отпечаток** (JA3/JA4) формирует транспорт Wisp-клиента (epoxy/libcurl в WASM), а не Chrome.
  Cloudflare и Akamai сверяют TLS-отпечаток с User-Agent; несовпадение «UA Chrome + TLS rustls/curl» само
  по себе подозрительно. Это главный риск: на части сайтов Scramjet будет хуже, а не лучше.
- Переписывание JS ломает часть сайтов (особенно вход Google, сложные SPA, WebRTC). Бывает, что сам
  виджет капчи не грузится.
- Агент не может управлять вкладкой пользователя через CDP. Нужен скрипт-агент внутри страницы:
  его события синтетические (`isTrusted=false`), и часть сайтов их игнорирует.
- Лицензия AGPL-3.0: если раздавать Scramjet пользователям, нужно публиковать исходники изменённого
  Scramjet. Держать его отдельным адаптером (`adapters/scramjet/`), не смешивать с `engine/`, у которого
  лицензия ещё не выбрана.

## Варианты синхронизации

Две JS-среды (Chromium по CDP и Scramjet во вкладке пользователя) нельзя держать в синхронном состоянии:
таймеры, случайные числа и серверное состояние расходятся с первой секунды. Синхронизировать можно и
нужно только **состояние сессии сайта**: cookies (+ при необходимости localStorage).

### A. Передача управления (рекомендую делать первым)

CDP остаётся основным режимом. Scramjet — «окно для человека», когда сайт показал стену:

1. Агент (или эвристика) видит стену: Cloudflare «Just a moment», iframe reCAPTCHA/hCaptcha/Turnstile,
   Google `/sorry/`, DataDome.
2. `browser_handoff` → viewer открывает тот же URL в Scramjet-фрейме. Cookies переносятся из
   `context.storageState()` в `CookieJar.load()` Scramjet.
3. Человек решает капчу в своём настоящем браузере.
4. Cookies Scramjet (`cf_clearance`, `NID`, `__Secure-*`, ...) уходят обратно в `context.addCookies()`,
   агент продолжает в CDP.

Чтобы выданный cookie был принят в CDP, у обоих путей должны совпадать:
- **исходящий IP** — Wisp и Chromium выходят через один и тот же egress (новый `DOM_MIRROR_UPSTREAM_PROXY`
  можно указать на тот же прокси, что и у Wisp);
- **User-Agent** — viewer сообщает `navigator.userAgent` пользователя, контекст CDP создаётся с ним.

Формат обмена — тот же, что Playwright `storageState` (`{cookies:[...], origins:[{origin, localStorage}]}`);
нужны две чистые функции-конвертера `storageState ⇄ Scramjet CookieJar` и тесты на них.

### B. Scramjet как полноценный второй движок

Тот же интерфейс `browser_open/snapshot/action`, но драйвер — скрипт внутри Scramjet-страницы, который
шлёт rrweb-события и выполняет действия по WebSocket. Плюс: сайты, которые полностью блокируют CDP.
Минусы: нет AX-дерева от браузера (строим роли из DOM), синтетические события, сессия живёт только пока
вкладка человека открыта. Делать после A, если A покажет, что этого мало.

### C. Двойной live-запуск с зеркалированием действий — не делать

Расходится сразу, удваивает нагрузку на сайт и выглядит для антибота как два клиента с одной сессией.

## Что может дать больше, чем Scramjet (стоит проверить в первую очередь)

1. **Egress через домашний/residential IP** (`DOM_MIRROR_UPSTREAM_PROXY`, уже добавлено). Большая часть
   капч на headless из датацентра — это IP, а не отпечаток браузера.
2. **Воркер движка на Mac M1 с настоящим Chrome** (не headless, канал `chrome`, свой профиль, домашний IP).
   Движок умеет работать с любым Chromium; на Mac уже живёт bezbrowser. Получаем полный CDP + хорошую
   репутацию, без переписывания JS.
3. Убрать известные утечки автоматизации CDP (подходы rebrowser-patches/patchright: не вызывать
   `Runtime.enable` в основном мире, headful, реальные шрифты).
4. Передача управления человеку уже есть без Scramjet: `viewer_url` (режим control) — человек кликает по
   DOM-зеркалу, клик уходит в тот же Chromium. Для капч с картинками это работает и сейчас; не работает
   только там, где антибот оценивает сам браузер.

## Предлагаемый порядок

1. Проверить на server-100 Google Trends и пару сайтов с Cloudflare: headless как есть → с residential
   egress → воркер на Mac. Записать, где стена.
2. Если стена остаётся только там, где важен отпечаток браузера, — сделать вариант A (handoff) как
   отдельный AGPL-адаптер с Wisp на той же машине, что и egress.

## Интерфейс (для соседних тредов)

- Порт драйвера: `open(owner,args) / snapshot(owner,args) / act(owner,args) / observeMirror(...)`
  + новые `exportState(session) → storageState`, `importState(session, storageState)`.
- Новое действие агента: `browser_handoff {session_id, reason}` → возвращает `viewer_url` в режиме Scramjet;
  завершение — событие `handoff-complete` в SSE viewer-а и `browser_action {action:'handoff_done'}`.

## Client-first experiment (2026-12-07)

The reverse direction is now demonstrated in `adapters/scramjet/`:
Scramjet owns the client fixture, and the server DOMBrowser is opened only
after the client executor stops. The integration test uses the actual
Scramjet 2.1.0/controller 0.1.0 packages and the existing private profile
API. A local DOM update makes zero network calls, one POST stays one POST,
and the active URL, HttpOnly cookie and localStorage are restored in the
server Chromium. No JS heap migration or duplicate execution.

This is a loopback-only fixture experiment, not a production client-first
driver. Its bounded JSON HTTP transport is a test adapter, not the proposed
production transport. The production integration still needs shared
network/session policy, real-site compatibility and a host service-worker
capability check. Do not run Scramjet and server Chromium as two
independent active copies of a site.
