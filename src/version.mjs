'use strict';
// This package's own version, read from its package.json rather than
// hardcoded — a single source of truth for bin/dalus.mjs's --version,
// install.mjs's "which version am I currently on" check, and
// tunnels.mjs's agent.ready handshake (agent: { name, version }), which
// used to read this itself before those three call sites existed.

import fs from 'fs';

const PACKAGE_NAME = '@cobinar/dalus';

function getPackageVersion() {
  try {
    return JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version || 'unknown';
  } catch {
    return 'unknown';
  }
}

export { getPackageVersion, PACKAGE_NAME };
