import { app } from './app.js';
import { runScheduledBackups } from './backups.js';
import { closeCache, connectCache } from './cache.js';
import { config } from './config.js';
import { pool } from './db.js';
import { attachRealtime } from './realtime.js';

await connectCache();
const server = app.listen(config.PORT, () => {
  console.log(`Kyro Retail API listening on port ${config.PORT}`);
  void runScheduledBackups().catch((error: unknown) => {
    console.error('Scheduled backup run failed:', error);
  });
});
server.requestTimeout = 30_000;
server.headersTimeout = 15_000;
server.keepAliveTimeout = 5_000;
attachRealtime(server);

const backupTimer = setInterval(() => {
  void runScheduledBackups().catch((error: unknown) => {
    console.error('Scheduled backup run failed:', error);
  });
}, 60 * 60 * 1000);
backupTimer.unref();

async function shutdown(signal: string): Promise<void> {
  console.log(`${signal} received; shutting down.`);
  server.close(async (error) => {
    if (error) {
      console.error('HTTP server shutdown failed:', error);
      process.exitCode = 1;
    }
    await closeCache();
    await pool.end();
  });
}

process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));
