# @poputi/integrations

Server-only YooKassa hackathon MCP adapter, official MCP SDK Streamable HTTP.

```ts
const mcp = new YooKassaMcpClient({ token: selectedMerchantToken });
const { data } = await mcp.getPayment(paymentId); // get_payment {id}
await mcp.close();
```

No global merchant credential. No automatic call retries. Payment creation timeout/failure may mean the operation happened: `McpIntegrationError.outcomeUnknown === true`. Persist a payment attempt before invoking and never replay automatically. Scope IDs to the merchant and order in the API before calling. API must supply approved catalog amounts and receipt data; adapter does not own order validation.

Default allowlist excludes `create_refund`. To enable authorized refunds, add it explicitly to `DEFAULT_ALLOWED_TOOLS`. Stored payment methods/autopayments always blocked.

Actual server tools use `get_payments`, `get_refunds` (not documentation aliases ending `_list`). Live schema snapshot: `schemas.json`. `normalizeToolResult` supports structuredContent and JSON in text content.

- `npm test`: mocked safety/normalization tests.
- `npm run smoke`: authentication, allowed schema listing, read-only status and receipt reconciliation using existing live verification ID (optional positional payment ID).
- `scripts/live-smoke.mjs`: guarded one-time 10 RUB test creation, never run as routine health check.
- `scripts/invoice-smoke.mjs`: guarded one-time invoice test.
- `scripts/refund-verification.ts`: specifically authorized 3+7 RUB verification of the recorded test payment; not a general refund CLI.

Verification results are genuine test-server responses, not real-money operations. Credentials are never written to snapshots. Do not log transport request headers.
