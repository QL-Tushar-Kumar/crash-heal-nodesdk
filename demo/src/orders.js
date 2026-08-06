const express = require('express');

const store = require('./store');
const logger = require('./logger');

const router = express.Router();

function total(order) {
  return order.lines.reduce((sum, line) => sum + line.qty * line.price, 0);
}

router.get('/', (req, res) => {
  res.json(store.all().map((order) => ({ id: order.id, total: total(order) })));
});

router.get('/:id', (req, res) => {
  const order = store.find(req.params.id);
  // Missing existence check — an unknown id throws here rather than 404ing.
  res.json({ id: order.id, customer: order.customer, total: total(order) });
});

router.get('/:id/summary', (req, res) => {
  const order = store.find(req.params.id);
  if (!order) return res.status(404).json({ error: 'no such order' });

  // Empty line lists are legal but unhandled.
  res.json({ id: order.id, firstSku: order.lines[0].sku });
});

router.post('/', express.json(), (req, res, next) => {
  try {
    const order = store.create({ customer: req.body.customer, lines: req.body.lines });
    res.status(201).json(order);
  } catch (err) {
    next(err);
  }
});

router.get('/:id/receipt', (req, res) => {
  const order = store.find(req.params.id);
  if (!order) return res.status(404).json({ error: 'no such order' });

  let cached;
  try {
    cached = JSON.parse(req.query.cached || '{ malformed');
  } catch (err) {
    // Caught, logged, handled — the request still succeeds. The pino hook sees it
    // through the pino hook; nothing else in the process would.
    logger.error({ err, orderId: order.id }, 'cached receipt was unreadable, rebuilding');
    cached = null;
  }

  res.json({ id: order.id, total: total(order), fromCache: Boolean(cached) });
});

module.exports = router;
