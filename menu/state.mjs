import { randomUUID } from 'node:crypto';
import { readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';

const flag = 'AGY_CLI_FORCE_FILE_TOKEN_STORAGE';
const exact = (entry) => entry.name === flag && entry.value === '1' &&
  entry.sensitive === false && Object.keys(entry).length === 3;

function readJson(file, fallback) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return fallback;
    throw error;
  }
}

export function usageState(env = process.env) {
  const dir = path.resolve(env.T3CODE_HOME || path.join(homedir(), '.t3'), 'userdata');
  const settings = path.join(dir, 'settings.json');
  const cache = path.join(dir, 't3-bugfixes-state.json');

  function overrides() {
    const instances = readJson(settings, {})?.providerInstances ?? {};
    const profiles = new Map();
    for (const [id, instance] of Object.entries(instances)) {
      if (instance?.driver !== 'antigravity') continue;
      const method = instance.config?.authMethod?.trim() || 'oauth-personal';
      if (method !== 'oauth-personal') continue;
      const entries = (instance.environment || []).filter((entry) => entry?.name?.toUpperCase() === flag);
      if (entries.length) profiles.set(id, entries.length === 1 && exact(entries[0]));
    }
    return profiles;
  }

  function owned() {
    const ids = readJson(cache, {})?.usage ?? [];
    if (!Array.isArray(ids) || !ids.every((id) => typeof id === 'string')) {
      throw new Error('Invalid T3-Bugfixes state file.');
    }
    if (!ids.length) return [];
    const current = overrides();
    return [...new Set(ids.filter((id) => current.get(id) === true))];
  }

  function save(ids) {
    write({ ...readJson(cache, {}), usage: ids });
  }

  function write(state) {
    const temporary = `${cache}.${randomUUID()}.tmp`;
    writeFileSync(temporary, JSON.stringify(state) + '\n', { mode: 0o600, flag: 'wx' });
    try { renameSync(temporary, cache); }
    catch (error) {
      unlinkSync(temporary);
      throw error;
    }
  }

  return {
    owned,
    canUnapply() {
      return Boolean(owned().length || readJson(cache, {})?.lastScan);
    },
    showScan(line) {
      const last = readJson(cache, {})?.lastScan;
      if (!last || !Array.isArray(last.providers)) return line('No provider usage scan has been cached yet.');
      line(`Last provider usage scan: ${last.checkedAt}`);
      for (const { id, limits } of last.providers) line(`  ${id}: limits ${limits}`);
      for (const { name, status, sessions } of last.sources ?? []) {
        line(`  ${name}: history ${status}, ${sessions} session(s)`);
      }
    },
    recordScan(scan) { write({ ...readJson(cache, {}), lastScan: scan }); },
    beforeApply() {
      const before = overrides();
      const targets = Object.entries(readJson(settings, {})?.providerInstances ?? {}).filter(
        ([id, instance]) => !before.has(id) && instance?.driver === 'antigravity' && instance.enabled !== false &&
          (!instance.config?.authMethod || instance.config.authMethod === 'oauth-personal'),
      ).map(([id]) => id);
      return { before, tracked: owned(), targets };
    },
    afterApply({ before, tracked }, id) {
      if (!before.has(id) && overrides().get(id) === true) save([...new Set([...tracked, id])]);
    },
    afterUnapply(clearScan) {
      const cached = { ...readJson(cache, {}), usage: owned() };
      if (clearScan) delete cached.lastScan;
      write(cached);
    },
  };
}
