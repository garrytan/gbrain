import type { CatalogForeignKey } from '../../engine-sql/graduation-catalog.ts';
import { type StoreMember } from './common.ts';
import { capabilityMissing } from '../../engine-capability-errors.ts';
import { RECEIPT_STOP_OWNERS } from '../receipt-stops.ts';

export const listCatalogForeignKeys: StoreMember<[], CatalogForeignKey[]> = async () => {
  const error = capabilityMissing('raw_sql', "listCatalogForeignKeys (the store checks each family's references in code and keeps no list of them)",
    'none');
  const pin = RECEIPT_STOP_OWNERS.listCatalogForeignKeys;
  error.detail += ` owner=${JSON.stringify(pin.owner)} due=${JSON.stringify(pin.due)}`;
  throw error;
};
