import test from 'node:test';
import assert from 'node:assert/strict';
import {CatalogSchema} from '../tenant-onboarding.js';
const service={id:'walk',title:'Прогулка',description:'Пример',category:'activity',price:0.29,currency:'RUB'};
test('catalog accepts cent precision and rejects invalid currencies, operators and duplicate IDs',()=>{assert(CatalogSchema.safeParse({services:[service]}).success);assert(!CatalogSchema.safeParse({services:[{...service,currency:'USD'}]}).success);assert(!CatalogSchema.safeParse({services:[{...service,price:1.001}]}).success);assert(!CatalogSchema.safeParse({services:[service,service]}).success);assert(!CatalogSchema.safeParse({services:[service],$set:{admin:true}}).success)});
