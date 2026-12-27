import { loadEnv } from '../server/config/env.js';
import { createApp } from '../server/app.js';

loadEnv();
const app = createApp();

export default app;
