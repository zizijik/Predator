#!/usr/bin/env node
// predator 명령줄: node cli.js [scan | tick | verify | status]
import { tick } from './lib/tick.js';
import { runScan } from './lib/scan.js';
import { verifyAll } from './lib/installer.js';
import { readState } from './lib/store.js';

const cmd = process.argv[2] || 'status';
if (cmd === 'scan') console.log(JSON.stringify(await runScan({ trigger: 'manual', onProgress: (m) => console.error('·', m) }), null, 1));
else if (cmd === 'tick') console.log(JSON.stringify(await tick('scheduler')));
else if (cmd === 'verify') console.log(JSON.stringify(await verifyAll(), null, 1));
else if (cmd === 'status') { const s = readState(); console.log(JSON.stringify({ scan: s.scan.runs?.[0], lastSuccess: s.scan.lastSuccess, recommendations: Object.keys(s.recommendations).length, history: s.history.length }, null, 1)); }
else console.error('사용법: node cli.js [scan | tick | verify | status]');
process.exit(0);
