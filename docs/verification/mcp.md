# MCP ЮKassa: фактическая проверка
Дата: 5 декабря 2026. Среда: только выданный тестовый магазин, https://mcp.yookassa.ru/hackathon. Секреты взяты из серверного .env, сюда не записаны. Использован официальный @modelcontextprotocol/sdk, StreamableHTTPClientTransport.

## Проверено успешно
- Аутентификация, initialize, tools/list. Сервер YooKassa MCP server 1.0.0; 9 инструментов. Полные публичные схемы: packages/integrations/schemas.json.
- Реальные названия: create_payment, get_payment, get_payments, create_invoice, get_invoice, create_refund, get_refund, get_refunds, get_receipts. get_payment/get_invoice/get_refund принимают id, не payment_id. get_receipts фильтруется payment_id/refund_id.
- Создание 10.00 RUB с receipt: payment ID 32a6175b-000f-5001-8000-1c3fc1d4b040. Первый ответ pending. После ручной тестовой оплаты в браузере MCP get_payment подтвердил succeeded.
- Чек оплаты ra-32a617b1-0003-0050-b308-b0dc92e93919 получил succeeded. Тестовая касса имитирует фискализацию, это не настоящий чек.
- Создание/get_invoice с receipt: in-32a617d3-0000-0050-eb6b-29af390e9007, 10 RUB, pending. Счёт не оплачен; succeeded для него не заявляется.
- По отдельному поручению после успешной оплаты проведён частичный тестовый возврат 3 RUB: 32a617ff-0015-5001-8000-1663e02060d0, succeeded.
- Оставшиеся 7 RUB: 32a61800-0015-5001-8000-1bd8bb007174, succeeded. Оба проверены get_refund.
- get_refunds/payment_id после сверки вернул оба возврата; get_receipts/payment_id и отдельный фильтр refund_id подтвердили succeeded обоих чеков возврата.
- Read-only запрос несуществующего payment ID вернул ошибку инструмента (TOOL_FAILED), ложного успеха нет.

## Важные особенности
Сразу после создания возвратов get_refunds вернул пустой список, а чек был pending/второй отсутствовал. Через короткий промежуток оба возврата и все чеки появились и получили succeeded. Поэтому операции и их ID сохраняем локально, остаток возврата не считаем только по немедленному ответу списка. Подтверждаем по ID и повторно сверяем. Само создание не повторяем.

В receipt передавались тестовый контакт poputi-test@example.com, items/amount/quantity=1/vat_code=1/measure=piece/payment_subject=service/payment_mode=full_payment, internet=true, tax_system_code=1. На частичных возвратах стоимость позиции совпадала с возвращаемой суммой. Настройки чека в магазине не отключались.

## Код и проверки
YooKassaMcpClient: отдельный экземпляр на выбранный токен, allowlist, запрет автосписаний, тайм-аут, normalize structured/text content, переподключение только при следующем явном вызове. create_refund по умолчанию запрещён, требуется явное включение на сервере и проверка согласования/прав в API.
Никаких реальных денег и recurring-сценариев. Нагрузка на внешний сервис не проводилась. Ответы сохранены без токенов в packages/integrations/live-verification.json.

Полная авторизация чужих заказов и бизнес-правила должны проверяться в backend, MCP SDK не знает пользователя и заказ приложения. ЮKassa payment succeeded после полного возврата не означает «не возвращён»: учитывать локальные и проверенные refund-записи отдельно.
