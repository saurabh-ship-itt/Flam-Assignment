'use strict';

const { statusSummary } = require('../lib/jobs');
const { listWorkers } = require('../lib/worker-manager');

function registerStatus(program) {
  program
    .command('status')
    .description('Show summary of all job states & active workers')
    .action(() => {
      const summary = statusSummary();
      const workers = listWorkers();

      console.log('Job states:');
      console.log(`  pending:    ${summary.pending}`);
      console.log(`  processing: ${summary.processing}`);
      console.log(`  completed:  ${summary.completed}`);
      console.log(`  failed:     ${summary.failed}`);
      console.log(`  dead (DLQ): ${summary.dead}`);
      console.log('');
      console.log(`Active workers: ${workers.length}`);
      for (const w of workers) console.log(`  pid=${w.pid}  started=${w.startedAt}`);
    });
}

module.exports = registerStatus;
