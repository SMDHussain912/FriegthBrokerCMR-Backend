const pino = require('pino');

const logger = pino({
  level: process.env.LOG_LEVEL || (process.env.NODE_ENV === 'test' ? 'silent' : 'info'),
  redact: {
    paths: [
      'req.headers.authorization',
      'req.headers.cookie',
      'req.headers["x-bff-proxy-secret"]',
      '*.password',
      '*.passwordHash',
      '*.token',
      '*.refreshToken',
      '*.mfaSecret',
      '*.secret',
    ],
    censor: '[REDACTED]',
  },
});

module.exports = logger;
