#!/usr/bin/env node
// MCP server: the same read-only export as the CLI. Secret values are never returned.
import { runMcp } from 'paas-export-core';
import adapter from './lib.mjs';
await runMcp(adapter);
