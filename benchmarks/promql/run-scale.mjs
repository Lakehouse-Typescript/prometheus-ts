import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify, parseArgs } from 'node:util';

const { values } = parseArgs({ options: {
  build: { type: 'string', default: 'dist' },
  series: { type: 'string', default: '10000,25000,50000,100000' },
  samples: { type: 'string', default: '16' },
  'duration-ms': { type: 'string', default: '10000' },
  'scrape-ms': { type: 'string', default: '2000' },
  'max-rss-mib': { type: 'string', default: '3072' },
  workloads: {
    type: 'string', default: 'tiny,regex,sum,topk,count,histogram,range',
  },
  transport: { type: 'string', default: 'direct' },
} });

const series = values.series.split(',').map(Number);
if (!series.length || series.some((value, index) =>
  !Number.isSafeInteger(value) || value < 3 ||
  (index > 0 && value <= series[index - 1]))) {
  throw new Error('--series must contain increasing integers of at least 3');
}
const run = promisify(execFile);
const benchmark = fileURLToPath(
  new URL('./run-performance.mjs', import.meta.url),
);
const results = [];
for (const count of series) {
  process.stderr.write(`Measuring ${count} series\n`);
  try {
    const { stdout } = await run(process.execPath, ['--expose-gc', benchmark,
      '--build', values.build, '--series', String(count),
      '--samples', values.samples,
      '--runs', '1', '--scrape-ms', values['scrape-ms'], '--time-step-ms', '1',
      '--duration-ms', values['duration-ms'],
      '--max-rss-mib', values['max-rss-mib'],
      '--workloads', values.workloads, '--transport', values.transport,
      '--gc-stages'],
    { maxBuffer: 16 * 1024 * 1024 });
    results.push({ series: count, ...JSON.parse(stdout) });
  } catch (error) {
    results.push({ series: count, error: error.stderr || error.message });
    process.exitCode = 1;
    break;
  }
}
console.log(JSON.stringify(results, null, 2));
