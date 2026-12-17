import { isDeepStrictEqual } from 'node:util';

export function check(condition, message) {
  if (!condition) throw new Error(message);
}

export function id(value, field) {
  check(typeof value === 'string' && value.length > 0 && value === value.trim(), `Invalid ${field}`);
  return value;
}

export function count(value, field, min = 0) {
  check(Number.isSafeInteger(value) && value >= min, `Invalid ${field}`);
  return value;
}

function uniqueItems(items, mapItem) {
  check(Array.isArray(items), 'Expected an array');
  const result = items.map(item => ({ sku: id(item.sku, 'sku'), ...mapItem(item) }));
  check(new Set(result.map(item => item.sku)).size === result.length, 'Duplicate sku');
  return result;
}

export function cart({ channel = 'app', fulfilment = 'pickup', revision, lines }) {
  check(['app', 'visitor_web'].includes(channel), 'Invalid channel');
  check(['pickup', 'desk'].includes(fulfilment) && !(channel === 'visitor_web' && fulfilment === 'desk'),
    'Invalid fulfilment');
  check(lines?.length > 0, 'Empty order');
  return {
    channel, fulfilment, revision: count(revision, 'revision', 1),
    lines: uniqueItems(lines, item => ({ quantity: count(item.quantity, 'quantity', 1) })),
  };
}

// A full POS snapshot replaces the previous menu. The outlet remains the inventory authority.
export function createCatalog() {
  let menu = { revision: 0, items: [] };
  return {
    sync({ revision, items }) {
      const next = {
        revision: count(revision, 'revision', 1),
        items: uniqueItems(items, item => ({
          name: id(item.name, 'name'), pricePaise: count(item.pricePaise, 'pricePaise'),
          stock: count(item.stock, 'stock'),
        })),
      };
      check(revision > menu.revision || isDeepStrictEqual(menu, next), 'Stale or conflicting menu');
      menu = next;
    },
    read: () => structuredClone(menu),
    quote(intent) {
      check(intent.revision === menu.revision, 'Refresh menu before checkout');
      let amountPaise = 0;
      const lines = intent.lines.map(({ sku, quantity }) => {
        const item = menu.items.find(row => row.sku === sku);
        check(item && quantity <= item.stock, 'Item unavailable');
        amountPaise += item.pricePaise * quantity;
        return { sku, quantity, pricePaise: item.pricePaise };
      });
      return { lines, amountPaise: count(amountPaise, 'amountPaise', 1), currency: 'INR' };
    },
  };
}
