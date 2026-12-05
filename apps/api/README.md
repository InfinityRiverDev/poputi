# API «По пути»

Fastify и MongoDB хранят поездки, каталог, пользователей и сессии. Публичный контракт приложения начинается с `/api`. Групповые приглашения, расчёт, согласование и оплата личных долей описаны ниже.

## Запуск и документация

Из корня приложения выполните `npm run dev -w @poputi/api`. API слушает `127.0.0.1:3001` по умолчанию. При смене порта обновите цель Vite proxy. `PORT` имеет приоритет над `API_PORT`. `APP_ORIGIN` или `WEB_ORIGIN` задаёт точный origin интерфейса. По умолчанию это `http://127.0.0.1:4180`. MongoDB настраивается через `MONGODB_URI` и `MONGODB_DB`. `DEFAULT_AGENCY_ID` выбирает турфирму на стороне сервера.

Swagger UI доступен на `/docs`, схема — на `/docs/json`. Изменяющие запросы требуют точного Origin приложения и JSON. Для операции без полей отправляйте `{}`. Если Swagger открыт напрямую на порту API, используйте его для чтения схемы. Приложение вызывает мутации через прокси со своего разрешённого origin.

## Работающие маршруты

| Область | Маршруты | Запросы и данные |
|---|---|---|
| Состояние | `GET /api/health` | `{ ok: true }` после ping MongoDB |
| Сессия | `POST /api/auth/register`, `POST /api/auth/login`, `POST /api/auth/logout`, `GET /api/auth/me` | Регистрация принимает `{ name, email, password }`, вход — `{ email, password }`, выход — `{}`. Для гостя `/me` возвращает `{ user: null }`. |
| Профиль | `GET/PATCH /api/profile`, `GET/PATCH /api/preferences` | Профиль возвращает `{ user }`, настройка — `{ preferences }`. Изменения принимают только поля соответствующей схемы. |
| Каталог | `GET /api/catalog` | `{ services, version, kind }` для текущей турфирмы. Каталог импортируется отдельно. |
| Поездки | `GET/POST /api/trips`, `GET/PATCH /api/trips/:id` | Список возвращает `{ trips }`, остальные операции — `{ trip }`. Создание принимает `{ request }` и ставит задачу генерации в очередь. PATCH принимает поля заголовка, даты, запроса, архива, отмены и версии. |
| Группы | `POST /api/trips/:id/invitations`, `POST /api/trips/:id/invitations/revoke`, `POST /api/trips/:id/members/join`, `GET /api/trips/:id/group` | Владелец выдаёт или отзывает приглашение по `{ participantEmail }`. Пользователь той же турфирмы принимает его через `{ token }`. Просмотр доступен владельцу и присоединившимся. |
| Расчёт | `POST /api/trips/:id/quote` | Владелец передаёт `{ version, selections: [{ catalogItemId, startsAt, endsAt, participantIds }] }`. API возвращает новую версию в `{ trip, quote }` с позициями и долями в копейках. |
| Гид и согласование | `POST /api/trips/:id/messages`, `POST /api/trips/:id/approve`, `POST /api/trips/:id/copy` | Сообщение принимает `{ text }`, согласование — `{ version }`, копирование — `{ date? }`. Каждый возвращает `{ trip }`. |
| Оплата | `POST /api/trips/:id/payments`, `GET /api/trips/:id/payments/current`, `GET /api/trips/:id/receipts` | Создание принимает `{ version, confirmTestPayment: true }`. Повторный запрос использует состояние сохранённой попытки. Маршрут статуса выполняет сверку известного платежа. |
| Групповой заказ | `POST /api/trips/:id/group/approve`, `POST /api/trips/:id/orders` | Оба запроса принимают `{ version }`. Участник согласует свою долю. Владелец фиксирует заказ после согласия всех участников. |
| Доля участника | `POST /api/orders/:id/payments/me`, `GET /api/orders/:id/payments/me` | POST принимает `{ confirmTestPayment: true }`. Возвращаются `{ paymentRequired, payment, paymentSummary }`. При нулевой доле `paymentRequired: false`, платёж не создаётся. |
| Избранное | `GET/POST /api/favorites`, `DELETE /api/favorites/:id` | Избранное привязано к пользователю и турфирме. |
| Уведомления | `GET /api/notices`, `PATCH /api/notices/:id`, `POST /api/notices/read-all` | Список возвращает `{ notices }`, PATCH принимает `{ read }`. |

Публичная ошибка содержит `{ error: { code, message, requestId } }`. Сессия использует cookie `HttpOnly`, `SameSite=Lax` и `Secure` для HTTPS. В MongoDB хранятся хеш токена и срок действия. Уникальность пары «турфирма и email» обеспечивается индексом. Для чтения и изменения поездки проверяются и владелец, и турфирма.

Приглашение привязано к турфирме и email аккаунта. Проверка владения почтовым ящиком в MVP отсутствует. Организатор передаёт ссылку вручную. После отказа провайдера с неизвестным результатом попытка остаётся заблокированной до ручной сверки, API не создаёт дубликат.

После создания или изменения программа может иметь состояние `queued`, `running`, `needs_input`, `ready`, `error` или `canceled`. Клиент опрашивает `GET /api/trips/:id`. После перезапуска прерванные задачи текущей турфирмы переходят в `error`. Для повторной генерации пользователь отправляет уточнение. При этом состояние оплаты и блокировка сохраняются. Режим рассчитан на один процесс API на турфирму.

Для локальной проверки используйте `npm test -w @poputi/api`. В тестах подключается адаптер БД в памяти и подменяется генератор. Для живых MongoDB, DeepSeek и MCP действует отдельный тестовый сценарий.
