import { start } from './server.js';

start().catch((e) => {
  console.error('Không khởi động được:', e);
  process.exit(1);
});
