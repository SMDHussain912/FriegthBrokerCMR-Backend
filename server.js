require('dotenv').config();
const app = require('./app');
const { connectDB } = require('./config/db');
const { validateEnv } = require('./config/env');
const logger = require('./services/logger');

const PORT = process.env.PORT || 5000;

process.on('unhandledRejection', (reason) => {
  logger.error({ err: reason }, 'Unhandled promise rejection');
});

process.on('uncaughtException', (err) => {
  logger.fatal({ err }, 'Uncaught exception');
  process.exit(1);
});

const startServer = async () => {
  validateEnv();
  await connectDB();

  try {
    await app.initializeDatabaseState();
  } catch (initError) {
    logger.fatal({ err: initError }, 'Database state initialization failed');
    process.exit(1);
  }

  const server = app.listen(PORT, '0.0.0.0', () => {
    logger.info({ port: PORT, env: process.env.NODE_ENV || 'development' }, 'Server listening');
  });

  const shutdown = async (signal) => {
    logger.info({ signal }, 'Gracefully closing HTTP server and MongoDB pool');
    server.close(async () => {
      const mongoose = require('mongoose');
      await mongoose.connection.close();
      logger.info('Shutdown complete');
      process.exit(0);
    });
  };

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
};

if (require.main === module) {
  startServer().catch((err) => {
    logger.fatal({ err }, 'Server startup failed');
    process.exit(1);
  });
}

module.exports = { startServer };
