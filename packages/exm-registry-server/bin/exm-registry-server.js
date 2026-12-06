#!/usr/bin/env node
import process from 'node:process';
import { main } from '../lib/cli.js';

process.exitCode = await main();
