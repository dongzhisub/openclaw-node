#!/usr/bin/env node
// Thin launcher for the standalone openclaw node host.
// Phase 1: re-exports the runner from the upstream `openclaw` package.
// Phase 3+: this will dispatch into local @openclaw/node-host code.

import { main } from "../dist/cli.js";

main(process.argv.slice(2)).catch((err) => {
  console.error(err?.stack ?? err?.message ?? err);
  process.exit(1);
});
