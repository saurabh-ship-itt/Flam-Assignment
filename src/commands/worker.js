'use strict';

const { startWorkers, stopWorkers, listWorkers } = require('../lib/worker-manager');

function registerWorker(program) {
  const worker = program.command('worker').description('Manage worker processes');

  worker
    .command('start')
    .description('Start one or more worker processes')
    .option('--count <n>', 'number of workers to start', (v) => parseInt(v, 10), 1)
    .action((opts) => {
      const started = startWorkers(opts.count);
      console.log(`Started ${started.length} worker(s):`);
      for (const w of started) console.log(`  pid=${w.pid}`);
    });

  worker
    .command('stop')
    .description('Stop running workers gracefully (finishes in-flight jobs first)')
    .option('--timeout <ms>', 'max time to wait for graceful shutdown', (v) => parseInt(v, 10), 30000)
    .action(async (opts) => {
      console.log('Stopping workers gracefully...');
      const result = await stopWorkers({ timeoutMs: opts.timeout });
      if (result.stopped) {
        console.log(`Stopped ${result.stopped.length} worker(s).`);
        if (result.forceKilled && result.forceKilled.length > 0) {
          console.log(`Force-killed ${result.forceKilled.length} worker(s) that exceeded the timeout.`);
        }
      } else {
        console.log('No running workers found.');
      }
    });

  worker
    .command('list')
    .description('List currently running worker processes')
    .action(() => {
      const workers = listWorkers();
      if (workers.length === 0) {
        console.log('No workers running.');
        return;
      }
      console.log(`${workers.length} worker(s) running:`);
      for (const w of workers) console.log(`  pid=${w.pid}  started=${w.startedAt}`);
    });
}

module.exports = registerWorker;
