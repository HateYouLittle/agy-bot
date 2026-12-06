#!/usr/bin/env node
import { buildCli } from '../src/cli/index.js';

const program = buildCli();
await program.parseAsync(process.argv);
