'use strict';

const { getConfig, setConfig, getAllConfig } = require('../lib/config');

const ALLOWED_KEYS = ['max-retries', 'backoff-base'];

function registerConfig(program) {
  const config = program.command('config').description('Manage configuration (retry, backoff, etc.)');

  config
    .command('set <key> <value>')
    .description(`Set a config value. Keys: ${ALLOWED_KEYS.join(', ')}`)
    .action((key, value) => {
      if (!ALLOWED_KEYS.includes(key)) {
        console.error(`Error: unknown config key "${key}". Valid keys: ${ALLOWED_KEYS.join(', ')}`);
        process.exitCode = 1;
        return;
      }
      if (isNaN(Number(value))) {
        console.error(`Error: value for "${key}" must be numeric`);
        process.exitCode = 1;
        return;
      }
      setConfig(key, value);
      console.log(`Config updated: ${key} = ${value}`);
    });

  config
    .command('get <key>')
    .description('Get a config value')
    .action((key) => {
      const value = getConfig(key);
      if (value === undefined) {
        console.error(`Error: no config value set for "${key}"`);
        process.exitCode = 1;
        return;
      }
      console.log(`${key} = ${value}`);
    });

  config
    .command('list')
    .description('List all config values')
    .action(() => {
      const all = getAllConfig();
      for (const [k, v] of Object.entries(all)) console.log(`${k} = ${v}`);
    });
}

module.exports = registerConfig;
