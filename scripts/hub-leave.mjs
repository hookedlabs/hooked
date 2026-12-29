#!/usr/bin/env node
// Leave the hub this machine is enrolled with (`mise run hub-leave`). Logic: scripts/hub/enroll.js.
import { runLeave } from './hub/enroll.js';

process.exitCode = await runLeave(process.argv.slice(2));
