const logger = require('../services/logger');

/**
 * Centralized error handling middleware
 * Masks internal 5xx error details from API responses.
 */
const errorHandler = (err, req, res, next) => {
  let statusCode = err.statusCode || err.status || (res.statusCode === 200 ? 500 : res.statusCode);
  let message = err.message || 'Internal Server Error';

  // Handle Mongoose validation errors
  if (err.name === 'ValidationError') {
    statusCode = 400;
    message = 'Invalid request data';
  }

  // Handle Mongoose cast errors (e.g. invalid ObjectId)
  if (err.name === 'CastError') {
    statusCode = 400;
    message = 'Invalid resource identifier';
  }

  // Handle duplicate key error (code 11000)
  if (err.code === 11000) {
    statusCode = 409;
    const field = Object.keys(err.keyValue || {})[0] || 'field';
    message = `A record with this ${field} already exists`;
  }

  if (statusCode >= 500) {
    logger.error({ err, statusCode, path: req?.path, method: req?.method }, 'Unhandled server error');
    message = 'Internal server error';
  }

  res.status(statusCode).json({
    success: false,
    error: message,
    statusCode,
  });
};

module.exports = errorHandler;
