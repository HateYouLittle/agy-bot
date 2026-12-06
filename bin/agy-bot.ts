#!/usr/bin/env node
import { buildCli } from '../src/cli/index.js';
import { isUserCancelledError } from '../src/cli/prompt-utils.js';

const program = buildCli();
try {
  await program.parseAsync(process.argv);
} catch (err) {
  if (isUserCancelledError(err)) {
    console.log('\n已取消操作。');
    process.exit(err.reason === 'SIGINT' ? 130 : 0);
  }
  throw err;
}
