#!/usr/bin/env node
// Enroll this machine with a hooked hub (`mise run hub-join`). Logic: scripts/hub/enroll.js.
import { runJoin } from './hub/enroll.js';

process.exitCode = await runJoin(process.argv.slice(2));
