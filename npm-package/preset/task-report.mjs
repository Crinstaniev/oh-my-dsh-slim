// Read a single uncompressed DSH v4 parent Session log, without contacting DSH.
import { createReadStream } from 'node:fs';
import { createInterface } from 'node:readline';
import { RECORD_TYPE, readTaskLedger, aggregateTaskLedger } from './task-metrics.js';

async function report(path) {
  if (!path || process.argv.length !== 3) throw new Error('Usage: node task-report.mjs parent-session.jsonl');
  let header, n = 0;
  const events = [];
  const stream = createReadStream(path, {encoding:'utf8'});
  const lines = createInterface({input:stream, crlfDelay:Infinity});
  try {
    for await (const line of lines) {
      n++;
      let row;
      try { row = JSON.parse(line); } catch { throw new Error('Invalid JSON at line '+n); }
      if (n === 1) {
        if (row?.type !== 'session' || row.version !== 4 || typeof row.id !== 'string' || !row.id) throw new Error('Expected a DSH v4 Session JSONL header');
        header = row;
      } else if (row?.type === RECORD_TYPE && row.data?.ownerSessionId === header.id) events.push(row);
    }
    if (!header) throw new Error('Empty Session log');
    const records = readTaskLedger({id:header.id,ownEvents:()=>events});
    return {sessionId:header.id,records, ...aggregateTaskLedger(records)};
  } finally { lines.close(); stream.destroy(); }
}
try { console.log(JSON.stringify(await report(process.argv[2]),null,2)); }
catch (error) { console.error(error.message); process.exitCode = 1; }
