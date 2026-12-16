<!-- owner-rule:functional-style:2026-12-10:begin -->
## ПРАВИЛО ВЛАДЕЛЬЦА: функциональный стиль (functional core, imperative shell)
Действует для всех агентов и воркеров (Claude, Codex, OpenCode, ChatGPT) и для нового кода во всех репозиториях проекта; в herder это прежде всего Rust (`crates/herder`).

1. Решения (отмена, повтор, маршрут, fallback, парсинг, классификация ошибок, состояние, выбор следующего шага) принимают чистые функции: данные на входе, значение-решение на выходе. Без I/O, без чтения часов и окружения, без случайности внутри. Время (`now_ms`), конфигурация и наблюдения передаются аргументами.
2. Эффекты (процессы, сеть, файлы, БД, браузер, время, случайность, логи) живут только на краях в тонких адаптерах: прочитать -> вызвать чистую функцию -> применить результат. Адаптер не содержит ветвлений бизнес-логики.
3. Каждая чистая функция покрыта юнит-тестом без I/O: таблица входов и ожидаемых результатов, без tempdir, сети, процессов, `sleep` и фейковых таймеров.
4. Интеграционные тесты с настоящими процессами, сетью или файлами минимальны, по одному на сквозной путь. Каждый использует свой уникальный временной каталог (никаких общих путей), не зависит от порядка и не опирается на таймауты как на синхронизацию.
5. Правя старый код со смешанной логикой, сначала вынеси решение в чистую функцию за прежним интерфейсом, зафиксируй текущее поведение тестом, затем меняй. Одно правило за изменение.
6. Новый код, нарушающий это правило, не мержим. Исполнитель обязан передать это правило каждому своему воркеру в брифе. Подробности и список долга: https://github.com/megamen32/agent-herder/blob/main/docs/functional-core.md и https://github.com/megamen32/agent-herder/blob/main/docs/plans/functional-refactor.md
<!-- owner-rule:functional-style:2026-12-10:end -->

## Architecture decisions

ADRs: yes — `docs/adr/`

See the [index and recording rules](docs/adr/AGENTS.md). For embedded app
navigation use [ADR-0004](docs/adr/0004-tab-navigation.md); for the strip and
Connections see [ADR-0001](docs/adr/0001-browser-controls.md).
Airlock workspaces bind the shared engine directly, with app-local profiles
and no second app login. See [ADR-0002](docs/adr/0002-direct-airlock-workspaces.md).
