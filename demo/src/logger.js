const pino = require('pino');
const { pinoLogMethod } = require('crash-heal-nodesdk');

// The hook forwards every log call untouched; it only watches for an Error at
// error level and above. Child loggers inherit it.
const logger = pino({
  level: process.env.LOG_LEVEL || 'info',
  hooks: { logMethod: pinoLogMethod() },
});

module.exports = logger;
