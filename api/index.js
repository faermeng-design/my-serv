// Vercel: все запросы (мини-апп, API, webhook бота) идут в server.js
process.env.VERCEL = process.env.VERCEL || '1';
module.exports = require('../server.js');
