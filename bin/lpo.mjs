#!/usr/bin/env node
// Point d'entrée de la CLI logposeOps (`lpo`).
import { main } from '../src/main.mjs';

process.exitCode = await main(process.argv.slice(2), { env: process.env, stdout: process.stdout, stderr: process.stderr, stdin: process.stdin });
