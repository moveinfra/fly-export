#!/usr/bin/env node
import { runCli } from 'paas-export-core';
import adapter from './lib.mjs';
await runCli(adapter);
