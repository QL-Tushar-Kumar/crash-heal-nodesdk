const express = require('express');
const { expressErrorHandler } = require('crash-heal-nodesdk');

const logger = require('./logger');
const orders = require('./orders');

const app = express();

app.get('/health', (req, res) => res.json({ ok: true }));
app.use('/orders', orders);

// Reports the error, then hands it straight on — the app still renders its own
// response. Must come before the application's error handler.
app.use(expressErrorHandler());

app.use((err, req, res, next) => {
  // Deliberately no `err` in the log. expressErrorHandler() above already reported
  // it with the route and method attached; passing the error here too would capture
  // the same failure a second time through the pino hook, and whichever delivery
  // landed first would decide whether the payload carried HTTP context or log
  // context. Log the fact, not the error.
  logger.error({ path: req.originalUrl, status: 500 }, 'request failed');
  res.status(500).json({ error: 'internal error' });
});

const port = Number(process.env.PORT || 3000);
app.listen(port, () => logger.info(`orders-api listening on :${port}`));
