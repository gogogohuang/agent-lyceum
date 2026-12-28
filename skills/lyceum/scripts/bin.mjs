#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { accessSync, constants, lstatSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';

// Node resolves npm's bin symlink before setting import.meta.url.
const installer = fileURLToPath(new URL('./install.mjs', import.meta.url));
const versionFile = new URL('../VERSION', import.meta.url);

const VERBS = ['install', 'update', 'remove'];
// Config roots must match the ones install.mjs uses.
const HOSTS = {
  codex: () => join(homedir(), '.agents'),
  claude: () => join(homedir(), '.claude'),
};

const HELP = `Usage: npx agent-lyceum-skill@latest <command> [--host codex|claude]

Commands:
  install   Install the skill for each host found on PATH
  update    Update existing installations
  remove    Remove existing installations
  help      Show this help

Options:
  --host <codex|claude>   Target one host, skipping detection
  --version               Show the version
  --help                  Show this help
`;

function parseArgs(args) {
  if (args.length === 1) {
    if (['help', '--help', '-h'].includes(args[0])) return { verb: 'help' };
    if (args[0] === '--version') return { verb: 'version' };
  }
  const [verb, flag, host, ...extra] = args;
  if (!verb) throw new Error('Missing command.');
  if (!VERBS.includes(verb)) throw new Error(`Unknown command: ${verb}`);
  if (flag === undefined) return { verb };
  if (flag !== '--host') throw new Error(`Unexpected argument: ${flag}`);
  if (!Object.hasOwn(HOSTS, host ?? '')) throw new Error('--host must be codex or claude.');
  if (extra.length) throw new Error(`Unexpected argument: ${extra[0]}`);
  return { verb, host };
}

function onPath(name) {
  const suffixes = process.platform === 'win32' ? ['.exe', '.cmd', '.bat', '.com'] : [''];
  return (process.env.PATH ?? '')
    .split(delimiter)
    .filter((dir) => isAbsolute(dir))
    .some((dir) => suffixes.some((suffix) => {
      try {
        const file = join(dir, name + suffix);
        accessSync(file, constants.X_OK);
        return statSync(file).isFile();
      } catch {
        return false;
      }
    }));
}

function entryExists(path) {
  try {
    lstatSync(path); // Does not follow links, so dangling ones count.
    return true;
  } catch (error) {
    // Anything other than "missing" goes to the installer, which reports it.
    return error.code !== 'ENOENT' && error.code !== 'ENOTDIR';
  }
}

function isInstalled(host) {
  const skills = join(HOSTS[host](), 'skills');
  return ['lyceum', '.lyceum-skill-work'].some((name) => entryExists(join(skills, name)));
}

function parseReport(text) {
  try {
    const value = JSON.parse(text);
    return typeof value?.ok === 'boolean' ? value : null;
  } catch {
    return null;
  }
}

function run(verb, host) {
  const child = spawnSync(process.execPath, [installer, verb, '--host', host, '--managed'], {
    encoding: 'utf8',
    shell: false,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const stderr = child.stderr?.trim() ?? '';
  const stderrReport = parseReport(stderr);
  const report = parseReport(child.stdout) ?? stderrReport;

  if (!child.error && child.status === 0 && report?.ok) {
    if (stderr && !stderrReport) console.error(stderr);
    for (const warning of report.data?.warnings ?? []) console.error(warning);
    const { version, target } = report.data ?? {};
    const details = [version, target].filter(Boolean).join(' ');
    console.log(`${host}: ${verb} succeeded${details ? ` (${details})` : ''}`);
    return 0;
  }

  const message = report?.error?.message
    || child.error?.message
    || (child.signal && `installer terminated by ${child.signal}`)
    || stderr
    || (child.status ? `installer exited with status ${child.status}` : 'installer returned an invalid report');
  const code = report?.error?.code;
  console.error(`${host}: ${verb} failed: ${message}${code ? ` [${code}]` : ''}`);
  return child.status || 1;
}

function main() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(`${error.message}\n\n${HELP}`);
    return 2;
  }

  const { verb, host } = options;
  if (verb === 'help') {
    process.stdout.write(HELP);
    return 0;
  }
  if (verb === 'version') {
    console.log(readFileSync(versionFile, 'utf8').trim());
    return 0;
  }

  const detect = verb === 'install' ? onPath : isInstalled;
  const targets = host ? [host] : Object.keys(HOSTS).filter(detect);
  if (!targets.length) {
    if (verb === 'remove') {
      console.log('No existing installations found; nothing to remove.');
      return 0;
    }
    console.error(verb === 'install'
      ? 'Neither codex nor claude was found on PATH. Use --host codex or --host claude to choose one.'
      : 'No existing installations found. Run install first.');
    return 1;
  }

  // Attempt every host, then return the first failure.
  return targets.map((target) => run(verb, target)).find((status) => status !== 0) ?? 0;
}

try {
  process.exitCode = main();
} catch (error) {
  console.error(`agent-lyceum-skill: ${error.message}`);
  process.exitCode = 1;
}
