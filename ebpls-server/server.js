const app = require('./src/app');
const env = require('./src/config/env');
const { startDailyExpiryCron, stopDailyExpiryCron } = require('./src/services/expiry-monitor.service');

const PORT = env.PORT || 5000;

const server = app.listen(PORT);
server.once('listening', () => {
  console.log(`🚀 Server running in ${env.NODE_ENV} mode on port ${PORT}`);
  if (env.NODE_ENV !== 'test') startDailyExpiryCron();
});

// Graceful shutdown handling
process.on('SIGTERM', () => {
  stopDailyExpiryCron();
  console.log('SIGTERM signal received: closing HTTP server');
  server.close(() => {
    console.log('HTTP server closed');
    process.exit(0);
  });
});
