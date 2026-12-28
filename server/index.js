import fs from 'node:fs';
import { loadEnv } from './config/env.js';
import { createApp, FRONTEND_DIST, FRONTEND_INDEX } from './app.js';
import { createAutonomousScheduler } from './services/scheduler.js';

const env = loadEnv();
const app = createApp();

app.listen(env.PORT, '0.0.0.0', () => {
  console.log(`Real Estate Acquisition OS v4 listening on http://0.0.0.0:${env.PORT} (${env.NODE_ENV})`);
  if (fs.existsSync(FRONTEND_INDEX)) {
    console.log(`Serving React frontend from ${FRONTEND_DIST}`);
  } else {
    console.warn(`WARNING: Frontend build not found at ${FRONTEND_INDEX}. Run "npm run build" before starting.`);
  }

  if (env.NODE_ENV !== 'test' && String(process.env.ENABLE_INTERNAL_SCHEDULER || 'true') !== 'false') {
    const scheduler = createAutonomousScheduler();
    scheduler.start();
    console.log('[scheduler] Built-in autonomous agent loop active (boot + every 20m, multi-city discovery every 3h).');
  }
});
