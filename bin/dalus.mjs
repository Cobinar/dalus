#!/usr/bin/env node
'use strict';

import { loginCommand } from '../src/commands/login.mjs';
import { forgeCommand } from '../src/commands/forge.mjs';
import { initCommand } from '../src/commands/init.mjs';
import { tunnelCommand } from '../src/commands/tunnels.mjs';

const HELP = `dalus — deploy Cobinar projects from the command line

Usage:
  dalus login [--api-base <url>] [--token <token>]
  dalus login --whoami
  dalus login --logout
  dalus init [--force]
  dalus forge [--pages] [--workers] [--storage] [--database] [--vault]
              [--env <name>] [--name <resourceName>] [--yes]
  dalus tunnel --start <TUNNEL_TOKEN> --port <localhost:8080> [--api-base <url>]
  dalus tunnel --status
  dalus tunnel --stop

  Bare "dalus forge" deploys every resource in dalus.jsonc / dalus.toml /
  dalus.json found in the current directory. Passing one or more of
  --pages/--workers/--storage/--database/--vault narrows it to just
  those kinds. --env <name> deploys the [env.<name>] block instead of
  the top-level config. --name <resourceName> deploys just the one
  resource with that name. --yes skips interactive secret prompts
  (secrets with no matching environment variable are left unset).

  "dalus tunnel --start" exposes a service running on this machine (loopback
  targets only) at your Cobinar tunnel hostname. Run "dalus tunnel --help"
  for the supported targets.

Examples:
  dalus forge --pages
  dalus forge --workers --env staging
  dalus forge
`;

async function main() {
  const [, , command, ...args] = process.argv;

  switch (command) {
    case 'login':
      await loginCommand(args);
      break;
    case 'forge':
      await forgeCommand(args);
      break;
    case 'init':
      initCommand(args);
      break;
    case 'tunnel':
      await tunnelCommand(args);
      break;
    case '--help':
    case '-h':
    case undefined:
      console.log(HELP);
      break;
    default:
      console.error(`Unknown command: ${command}\n`);
      console.log(HELP);
      process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error(err.message || err);
  process.exitCode = 1;
});