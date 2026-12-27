# FettleLog

FettleLog — проект открытого журнала здоровья товаров для выявления и сопровождения проблем физических товаров.

## Состояние проекта

Проект находится на этапе подготовки. В репозитории находятся согласованные требования, план реализации и начальный каркас приложения; продуктовая функциональность и публичная демоверсия пока отсутствуют. Основная среда разработки — WSL 2.

## Документация

- [Видение продукта](docs/product-vision.md) и [границы продукта](docs/product-scope.md)
- [Продуктовые решения](docs/product-decisions.md) и [спецификация](docs/SPEC.md)
- [Решения по интерфейсу](docs/ui-ux-decisions.md), [архитектуре](docs/engineering-decisions.md) и [AI](docs/ai-design.md)
- [План реализации](docs/implementation-plan.md) и [процесс разработки](docs/ai-workflow.md)
- [Инструкции для агентов](AGENTS.md)

Документы описывают согласованные планы и требования, а не готовые функции.

## Публичные и приватные материалы

Этот репозиторий публичный. Приватные исследования хранятся отдельно и не входят в него. Не размещайте здесь секреты, реальные отзывы и другие чувствительные данные. Перед добавлением сторонних материалов необходимо проверить условия их использования, совместимость лицензий и требования к атрибуции.

Инвентаризация зафиксированных прямых и транзитивных зависимостей и оставшиеся условия распространения описаны в [отчёте о лицензиях](docs/dependency-licenses.md). При выпуске собранных артефактов требуется проверить их фактический состав и относящиеся к нему уведомления и лицензии.

## Лицензия

Собственный код FettleLog распространяется под GNU Affero General Public License версии 3.0, только эта версия ([AGPL-3.0-only](LICENSE)). Включённые сторонние материалы сохраняют свои лицензии и уведомления; см. [NOTICE](NOTICE), лицензии в каталогах skills и [инвентаризацию зависимостей](docs/dependency-licenses.md).

## Разработка

Каркас находится в работе: `apps/web` — Nuxt SPA, `apps/api` — Nest/Express,
`packages/contracts` — место для общих контрактов. Продуктовая функциональность
пока не реализована. Требуются Node.js 24 (не ниже 24.15), pnpm версии из
`packageManager`, отдельный тестовый PostgreSQL 18 и Chromium для Playwright.

Установка: `pnpm install --frozen-lockfile`. Команды `pnpm lint`,
`pnpm format:check`, `pnpm typecheck`, `pnpm test`, `pnpm test:integration`,
`pnpm build`, `pnpm test:e2e` запускают соответствующие проверки. `pnpm check`
выполняет их именно в указанном порядке; перед E2E он собирает приложение.
Интеграционным тестам нужен `TEST_DATABASE_URL`, указывающий на отдельную
локальную тестовую PostgreSQL 18 с именем `fettlelog_test`; применяются
миграции и выполняются тестовые транзакции. E2E
запускает собранную SPA на loopback и использует Chromium с включённой sandbox.
Обычный CI не использует внешние AI-сервисы и секреты.

### Владелец и ключ шифрования

После миграций создайте отдельный случайный мастер-ключ вне репозитория и
образов, например в защищённом каталоге: `umask 077; openssl rand -base64 32 > /secure/path/master-key`.
Укажите абсолютный путь в `MASTER_KEY_FILE` и версию `MASTER_KEY_VERSION=1`.
Настройте `APP_ORIGIN` как точный публичный origin без завершающего `/`;
в production требуется HTTPS. `TRUST_PROXY_IP` задаётся только при наличии
доверенного reverse proxy и содержит его точный IP; без него заголовки proxy
не используются. Proxy должен перезаписывать заголовки клиента. API слушает
loopback. Настройте лимиты и на proxy: встроенный лимитер хранит счётчики в
памяти одного процесса и не является общим между процессами.

После `pnpm build` и применения миграций выполните интерактивно
`pnpm --filter @fettlelog/api owner create` с `MIGRATION_DATABASE_URL` роли
миграций. Пароль вводится дважды без отображения и не передаётся аргументом.
Команда `owner recover` задаёт новый пароль и отзывает все сессии. В случае
старого владельца без связи с workspace восстановление возможно только при
одном существующем workspace; неоднозначное состояние нужно разобрать вручную.
Runtime-роль должна иметь необходимые SELECT/INSERT/UPDATE/DELETE для
`owners`, `sessions`, `encrypted_secrets` и рабочих таблиц, но не владеть ими,
не обходить RLS и не иметь TRUNCATE. Миграционную роль не используйте для API.
При восстановлении CSRF-токена клиент может передавать `X-CSRF-Recovery: 1`
в same-origin `GET /api/v1/auth/csrf`: это также поддерживает старые сессии,
созданные до появления восстановления токена.

Резервируйте файл мастер-ключа отдельно от БД, защищайте обе копии и храните
соответствие версии ключа версии резервной копии БД. Потеря ключа делает
зашифрованные значения недоступными. Для ротации остановите API и все процессы,
которые могут читать или записывать секреты; создайте проверенные резервные
копии БД и старого ключа. Создайте новый независимый файл ключа, затем запустите
`pnpm --filter @fettlelog/api rotate-key` с `MIGRATION_DATABASE_URL`,
`OLD_MASTER_KEY_FILE`, `OLD_MASTER_KEY_VERSION`, `NEW_MASTER_KEY_FILE` и
`NEW_MASTER_KEY_VERSION`. Новая версия должна быть больше старой. Операция
перешифровывает записи в одной транзакции. После успешного завершения настройте
`MASTER_KEY_FILE` и `MASTER_KEY_VERSION` на новый ключ и только затем запускайте
процессы. Сохраняйте старый ключ для старых backup; при сбое до commit
сохранены прежние записи. Ротация не защищает от полного захвата runtime.

Для локального полного прохода сначала подготовьте отдельную тестовую PostgreSQL 18 с учётными данными и базой только для тестов. Затем из корня репозитория выполните:

```bash
pnpm install --frozen-lockfile
pnpm exec playwright install chromium
export TEST_DATABASE_URL='postgres://fettlelog_test:test_only@127.0.0.1:5432/fettlelog_test'
pnpm check
```

URL — пример: замените порт и данные на параметры вашего отдельного тестового экземпляра. Результаты проверки совместимости сохранены в [отчёте C0-04](docs/c0-04-compatibility.md).

### База данных и миграции

Создайте отдельные login-роли миграции и приложения. Миграционной роли нужны права создавать объекты в выделенной базе и схеме. Роли приложения выдайте CONNECT к базе, USAGE схемы и SELECT/INSERT/UPDATE/DELETE предметных таблиц после каждой миграции. Не выдавайте ей доступ к `schema_migrations`, владение таблицами, членство в привилегированных ролях, SUPERUSER, BYPASSRLS, CREATEDB, CREATEROLE или TRUNCATE. Учётные данные храните вне репозитория.

После сборки выполните `MIGRATION_DATABASE_URL=... pnpm --filter @fettlelog/api migrate`. Не передавайте URL мигратора процессу API. Применённые миграции изменять нельзя; перед обновлением рабочей БД создайте резервную копию. Задайте `DATABASE_URL`, `APP_MODE` и `NODE_ENV` согласно `.env.example`; в production требуется `NODE_ENV=production`. Документация API `/api/docs` доступна только вне production.

### Фоновый worker (основа C1-05)

API и worker запускаются из общего backend-образа (`infra/backend.Dockerfile`):
команды соответственно `node apps/api/dist/main.js` и
`node apps/api/dist/worker.js`. Перед запуском обоих процессов отдельная
миграционная роль выполняет `node apps/api/dist/database/migrate.js` и затем
`node apps/api/dist/operations/migrate-queue.js` с `MIGRATION_DATABASE_URL`.
Повторяйте миграции и выдачу прав до запуска новой версии процессов; не
запускайте миграцию одновременно с ними. Runtime-процессы используют только
`DATABASE_URL` и не создают схему очереди.

После миграции администратор отдельно выдаёт runtime-роли доступ к новым
предметным таблицам `operations`, `operation_units` и `operation_unit_attempts`
(SELECT, INSERT, UPDATE, DELETE), а также следующие права в схеме `pgboss`, заменив `app_runtime` на
имя своей роли:

```sql
GRANT USAGE ON SCHEMA pgboss TO app_runtime;
GRANT EXECUTE ON FUNCTION public.active_operation_refs() TO app_runtime;
GRANT EXECUTE ON FUNCTION public.cleanup_product_import_staging() TO app_runtime;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA pgboss TO app_runtime;
REVOKE INSERT, UPDATE, DELETE ON pgboss.version, pgboss.bam FROM app_runtime;
GRANT UPDATE (cron_on, flow_on, reindex_on, monitor_backoff_on)
  ON pgboss.version TO app_runtime;
```

Роль runtime не должна владеть таблицами, иметь права миграционной роли или
право записи в `pgboss.bam`. Эти команды нужно повторить после обновления
схемы pg-boss. Если таблицы приложения находятся вне схемы `public`, укажите
её имя в обеих командах GRANT для функций. В контейнере API слушает все
интерфейсы; доступ к нему должен быть ограничен внутренней сетью прокси.
