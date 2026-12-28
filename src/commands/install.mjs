'use strict';
// `dalus install` — switch the global install to a specific published
// version, or the latest one. dalus is just an npm global install
// (publish-dalus.bat's own "npm install -g @cobinar/dalus@latest --force"
// is the manual version of exactly this), so this is a thin, friendlier
// front end over that same command rather than a separate update
// mechanism of its own: fetch what's actually published from the npm
// registry, let the user pick (or skip straight to a version named on the
// command line), then run the same npm install.

import { spawn } from 'child_process';
import readline from 'readline';
import { getPackageVersion, PACKAGE_NAME } from '../version.mjs';
import { dispatcherFor } from '../proxy.mjs';

const REGISTRY_URL = `https://registry.npmjs.org/${PACKAGE_NAME}`;
const REGISTRY_TIMEOUT_MS = 8000;
const LIST_COUNT = 12; // most recent versions shown in the interactive picker

const USAGE = `Usage:
  dalus install              interactive: pick a version to install (Enter = latest)
  dalus install --latest     install the latest published version
  dalus install <version>    install that exact version, e.g. dalus install 0.1.15
`;

function ask(question) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    rl.question(question, (answer) => {
      rl.close();
      resolve(answer.trim());
    });
  });
}

/** Registry metadata for the package: { latest, versions } where versions
 * is every published version, newest first by its actual publish time
 * (not the registry's own key order, which isn't guaranteed to match it). */
async function fetchRegistryInfo() {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REGISTRY_TIMEOUT_MS);
  let res;
  try {
    res = await fetch(REGISTRY_URL, { signal: controller.signal, dispatcher: dispatcherFor(REGISTRY_URL) });
  } catch (err) {
    throw new Error(`Could not reach the npm registry (${err.message}). Check your connection and try again.`);
  } finally {
    clearTimeout(timer);
  }
  if (!res.ok) {
    throw new Error(`The npm registry returned ${res.status} for ${PACKAGE_NAME}.`);
  }
  const body = await res.json();
  const latest = body['dist-tags'] && body['dist-tags'].latest;
  const allVersions = Object.keys(body.versions || {});
  if (!latest || allVersions.length === 0) {
    throw new Error(`The npm registry's response for ${PACKAGE_NAME} didn't include any published versions.`);
  }
  const time = body.time || {};
  const versions = allVersions.sort((a, b) => {
    const ta = time[a] ? Date.parse(time[a]) : 0;
    const tb = time[b] ? Date.parse(time[b]) : 0;
    return tb - ta;
  });
  return { latest, versions, time };
}

function formatPublishDate(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return d.toISOString().slice(0, 10);
}

/** Runs the actual install and streams npm's own output straight through —
 * this can take a little while and npm's progress output is more useful
 * shown live than buffered and dumped at the end. --force: a reinstall of
 * the version already in place (picking the version you're already on, to
 * repair a broken install) would otherwise be a silent no-op. */
function npmInstall(version) {
  return new Promise((resolve, reject) => {
    const spec = `${PACKAGE_NAME}@${version}`;
    console.log(`\nInstalling ${spec}...\n`);
    const child = spawn('npm', ['install', '-g', spec, '--force'], { stdio: 'inherit', shell: process.platform === 'win32' });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`npm install exited with code ${code}.`));
    });
  });
}

async function installCommand(args) {
  if (args.includes('--help') || args.includes('-h')) {
    console.log(USAGE);
    return;
  }

  let info;
  try {
    info = await fetchRegistryInfo();
  } catch (err) {
    console.error(err.message);
    process.exitCode = 1;
    return;
  }

  const current = getPackageVersion();
  let chosen;

  if (args.includes('--latest')) {
    chosen = info.latest;
  } else {
    const positional = args.find((a) => !a.startsWith('-'));
    if (positional) {
      if (!info.versions.includes(positional)) {
        console.error(`${positional} isn't a published version of ${PACKAGE_NAME}. Run "dalus install" with no arguments to see what's available.`);
        process.exitCode = 1;
        return;
      }
      chosen = positional;
    } else {
      console.log(`Currently installed: ${current}\n`);
      console.log('Recent versions:');
      for (const v of info.versions.slice(0, LIST_COUNT)) {
        const tags = [v === info.latest ? 'latest' : null, v === current ? 'current' : null].filter(Boolean);
        const suffix = tags.length ? ` (${tags.join(', ')})` : '';
        const date = formatPublishDate(info.time[v]);
        console.log(`  ${v}${date ? ` — ${date}` : ''}${suffix}`);
      }
      const answer = await ask(`\nVersion to install [${info.latest}]: `);
      chosen = answer || info.latest;
      if (!info.versions.includes(chosen)) {
        console.error(`${chosen} isn't a published version of ${PACKAGE_NAME}.`);
        process.exitCode = 1;
        return;
      }
    }
  }

  if (chosen === current) {
    console.log(`${PACKAGE_NAME}@${current} is already installed — reinstalling to repair it, in case that's what you're after.`);
  }

  try {
    await npmInstall(chosen);
  } catch (err) {
    console.error(`\n${err.message}`);
    process.exitCode = 1;
    return;
  }

  console.log(`\nInstalled ${PACKAGE_NAME}@${chosen}. Open a new terminal (or re-run your shell's hash/rehash) before using "dalus" again, in case your current session is still holding the old one in memory.`);
}

export { installCommand, fetchRegistryInfo };
