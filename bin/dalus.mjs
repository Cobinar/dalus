#!/usr/bin/env node
'use strict';

import { loginCommand } from '../src/commands/login.mjs';
import { forgeCommand } from '../src/commands/forge.mjs';
import { initCommand } from '../src/commands/init.mjs';
import { tunnelCommand } from '../src/commands/tunnels.mjs';
import { installCommand } from '../src/commands/install.mjs';
import { proxyCommand } from '../src/commands/proxy.mjs';
import { getPackageVersion, PACKAGE_NAME } from '../src/version.mjs';

const HELP = `dalus — deploy Cobinar projects from the command line

Usage:
  dalus login [--api-base <url>] [--token <token>]
  dalus whoami
  dalus logout
  dalus install [<version>|--latest]
  dalus init [--force]
  dalus forge [--pages] [--workers] [--storage] [--database] [--vault]
              [--env <name>] [--name <resourceName>] [--yes]
  dalus tunnel --start <TUNNEL_TOKEN> --port <localhost:8080> [--api-base <url>]
  dalus tunnel --status
  dalus tunnel --stop
  dalus proxy [on <url>|off|clear]
  dalus --version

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

  "dalus proxy" controls which HTTP(S) proxy dalus's own network calls use
  (the tunnel agent's own connection included). With nothing set, dalus
  reads HTTPS_PROXY/HTTP_PROXY/NO_PROXY from your environment already, same
  as curl and git — run "dalus proxy --help" for the on/off/clear commands.

  "dalus install" with no arguments lists recently published versions and
  lets you pick one (Enter installs the latest); "dalus install --latest"
  or "dalus install <version>" skips straight to installing that one.

Examples:
  dalus forge --pages
  dalus forge --workers --env staging
  dalus forge
  dalus install --latest
`;

async function main() {
  const [, , command, ...args] = process.argv;

  switch (command) {
    case 'login':
      await loginCommand(args);
      break;
    // whoami/logout used to be reachable only as "dalus login --whoami"/
    // "--logout" — that old form still works below (loginCommand itself
    // still checks for both flags first, unchanged), since nothing about
    // adding these two top-level cases needs it to stop working.
    case 'whoami':
      await loginCommand(['--whoami', ...args]);
      break;
    case 'logout':
      await loginCommand(['--logout', ...args]);
      break;
    case 'install':
      await installCommand(args);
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
    case 'proxy':
      await proxyCommand(args);
      break;
    case '--version':
    case '-v':
    case 'version':
      console.log(`${PACKAGE_NAME}@${getPackageVersion()}`);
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