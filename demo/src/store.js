const orders = new Map([
  ['1001', { id: '1001', customer: 'ada', lines: [{ sku: 'A-1', qty: 2, price: 9.5 }] }],
  ['1002', { id: '1002', customer: 'grace', lines: [{ sku: 'B-7', qty: 1, price: 42 }] }],
  ['1003', { id: '1003', customer: 'alan', lines: [] }],
]);

function find(id) {
  return orders.get(id);
}

function all() {
  return [...orders.values()];
}

function create(order) {
  const id = String(1000 + orders.size + 1);
  const record = { id, ...order };
  orders.set(id, record);
  return record;
}

module.exports = { find, all, create };
