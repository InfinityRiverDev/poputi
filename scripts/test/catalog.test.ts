import test from 'node:test';
import assert from 'node:assert/strict';
import {CatalogSchema,McpTokenEnvSchema} from '../tenant-onboarding.js';
const service={id:'walk',title:'Прогулка',description:'Пример',category:'activity',price:0.29,currency:'RUB'};
test('catalog accepts cent precision and rejects invalid currencies, operators and duplicate IDs',()=>{assert(CatalogSchema.safeParse({services:[service]}).success);assert(!CatalogSchema.safeParse({services:[{...service,currency:'USD'}]}).success);assert(!CatalogSchema.safeParse({services:[{...service,price:1.001}]}).success);assert(!CatalogSchema.safeParse({services:[service,service]}).success);assert(!CatalogSchema.safeParse({services:[service],$set:{admin:true}}).success)});


test('token envref follows the gateway format and keeps catalogue pricing modes', () => {
  for (const valid of ['YOOKASSA_MCP_TOKEN', 'YOOKASSA_MCP_TOKEN_AGENCY_B']) {
    assert.equal(McpTokenEnvSchema.safeParse(valid).success, true);
  }
  for (const invalid of ['YOOKASSA_MCP_TOKEN_', 'YOOKASSA_MCP_TOKEN_A__B', 'YOOKASSA_MCP_TOKEN_AGENCY_B_', 'MONGODB_URI']) {
    assert.equal(McpTokenEnvSchema.safeParse(invalid).success, false);
  }
  for (const pricing of ['per_group', 'per_person']) {
    assert.equal(CatalogSchema.parse({ services: [{ ...service, pricing }] }).services[0].pricing, pricing);
  }
  assert.equal(CatalogSchema.parse({ services: [service] }).services[0].pricing, undefined);
});
