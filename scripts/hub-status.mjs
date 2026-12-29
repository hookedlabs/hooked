#!/usr/bin/env node
// This machine's hub enrollment and tunnel state (`mise run hub-status`). Logic: scripts/hub/enroll.js.
import { runStatus } from './hub/enroll.js';

process.exitCode = await runStatus(process.argv.slice(2));
