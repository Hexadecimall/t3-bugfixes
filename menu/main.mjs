import { spawn } from 'node:child_process';
import { existsSync, renameSync } from 'node:fs';
import { createInterface } from 'node:readline/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { stripVTControlCharacters } from 'node:util';
import { actions, commandActions, fixNumber, productName } from './actions.mjs';
import { usageState } from './state.mjs';
import { refreshUsage } from './usage.mjs';
import { enterScreen, inputDecoder, leaveScreen, render, renderRun } from './screen.mjs';

const [base, mode, id, ...extra] = process.argv.slice(2);
const input = process.stdin;
const output = process.stdout;
const color = output.isTTY && process.env.NO_COLOR === undefined && process.env.TERM !== 'dumb';
const paint = (style, s) => color ? `\x1b[${style}m${s}\x1b[0m` : s;
const list = () => {
  actions.forEach((action, index) => console.log(`  ${fixNumber(index)}: ${action.title}  [${action.id}]`));
};

function run(file, args, stdio = 'inherit', view) {
  return new Promise((resolve, reject) => {
    const group = !!view && process.platform !== 'win32';
    const child = spawn(file, args, { stdio: view ? ['ignore', 'pipe', 'pipe'] : stdio, detached: group });
    const stop = () => {
      try {
        if (group && child.pid) process.kill(-child.pid, 'SIGINT');
        else child.kill('SIGINT');
      } catch (error) {
        if (error.code !== 'ESRCH') view.line(error.message, true);
      }
    };
    if (view) {
      for (const stream of ['stdout', 'stderr']) {
        child[stream].setEncoding('utf8').on('data', (text) => view.chunk(stream, text));
      }
      view.signal.addEventListener('abort', stop, { once: true });
      if (view.signal.aborted) stop();
    }
    child.once('error', reject);
    child.once('close', (code, signal) => {
      view?.signal.removeEventListener('abort', stop);
      view?.flush();
      resolve({ code, signal });
    });
  });
}

async function ensureScript(file, view) {
  const script = fileURLToPath(new URL(`../${file}`, import.meta.url));
  if (!existsSync(script)) {
    view?.stage('Downloading fix');
    const download = await run('curl', [
      '-fsSL', '--connect-timeout', '10', '--max-time', '45', `${base}/${file}`, '-o', `${script}.download`,
    ], ['ignore', 'inherit', 'inherit'], view);
    if (download.signal === 'SIGINT' || view?.signal.aborted) throw new Error('Download stopped.');
    if (download.code !== 0) throw new Error('Could not download the fix.');
    renameSync(`${script}.download`, script);
  }
  return script;
}

async function runAction(action, args, { banner = false, view } = {}) {
  let interrupted = false;
  // The foreground terminal also delivers Ctrl+C to the child. Keep the menu alive and
  // wait for the fix to finish its cleanup before accepting another action.
  const markInterrupted = () => { interrupted = true; };
  if (banner) process.on('SIGINT', markInterrupted);
  try {
    if (banner) {
      console.log(`\n${paint('1;96', productName)}  /  ${action.title}\n${action.detail}`);
      if (action.watch) console.log('Press Ctrl+C to stop watching and return to the menu.');
      console.log();
    }
    if (view?.signal.aborted) return { code: 130, label: 'Stopped' };
    const script = await ensureScript(action.file, view);
    view?.stage('Running');
    const interpreter = action.file.endsWith('.mjs') ? process.execPath : 'bash';
    const result = await run(interpreter, [script, ...action.args, ...args], 'inherit', view);
    if (interrupted || view?.signal.aborted || result.signal === 'SIGINT' || result.code === 130) return { code: 130, label: 'Stopped' };
    if (result.code !== 0) return { code: result.code ?? 1, label: `Failed (${result.code ?? result.signal})` };
    return { code: 0, label: 'Done' };
  } catch (error) {
    if (view?.signal.aborted || interrupted) return { code: 130, label: 'Stopped' };
    if (view) view.line(error.message, true);
    else console.error(`Could not start fix: ${error.message}`);
    return { code: 1, label: 'Launch failed' };
  } finally {
    if (banner) process.removeListener('SIGINT', markInterrupted);
  }
}

async function perform(action, choice, state, view) {
  if (choice === 'unapply') {
    let result = { code: 0, label: 'Unapplied' };
    for (const id of state.owned()) {
      const undone = await runAction({ ...action, args: ['--undo'] }, ['--instance', id], { view });
      if (undone.code) result = undone;
      if (view.signal.aborted) break;
    }
    state.afterUnapply(result.code === 0 && !view.signal.aborted);
    if (result.code === 0 && !view.signal.aborted) {
      view.line('Cleared the menu’s cached scan results. T3’s usage history was kept.');
    }
    return result;
  }
  if (action.usageCheck) state.showScan(view.line);
  if (!action.usage) return runAction(action, [], { view });
  let partial = false;
  for (const id of state.beforeApply().targets) {
    const before = state.beforeApply();
    if (!before.targets.includes(id)) continue;
    view.line(`Applying the Antigravity sign-in workaround to ${id}.`);
    const result = await runAction(action, ['--instance', id], { view });
    state.afterApply(before, id);
    if (view.signal.aborted) return { code: 130, label: 'Stopped' };
    partial ||= result.code !== 0;
  }
  const updater = await ensureScript('update-for-new-models.mjs', view);
  const api = await import(pathToFileURL(updater).href);
  const scan = await refreshUsage(api, view.signal, view);
  state.recordScan(scan);
  partial ||= scan.sources.some(({ status }) => status === 'failed' || status === 'partial');
  return partial ? { code: 1, label: 'Partially applied' } : { code: 0, label: 'Done' };
}

function runMenu() {
  const state = usageState();
  const originalRaw = input.isRaw;
  const decode = inputDecoder();
  let selected = 0;
  let dropdown, running, last, timer;
  let scroll = 0;
  let viewing = false;
  let closing = false;
  let hit = new Map();

  return new Promise((resolve) => {
    const draw = () => {
      clearTimeout(timer);
      timer = undefined;
      const size = { width: output.columns || 80, height: output.rows || 24, color };
      if (running || viewing) {
        output.write(renderRun({ ...size, job: running || last, viewing, scroll }));
      } else {
        const screen = render({
          ...size, selected, dropdown, last: last && `${last.action.title} — ${last.label}`,
        });
        hit = screen.hit;
        output.write(screen.frame);
      }
    };
    const repaint = () => { timer ??= setTimeout(draw, 25); };
    const clean = (text) => stripVTControlCharacters(text.replace(/\t/g, '    '))
      .replace(/[\x00-\x1f\x7f-\x9f]/g, '').slice(-2048);
    const finish = () => {
      clearTimeout(timer);
      input.off('data', onData);
      input.off('end', close);
      output.off('resize', draw);
      process.off('SIGINT', interrupt);
      process.off('SIGTERM', terminate);
      output.write(leaveScreen);
      input.setRawMode(originalRaw);
      input.pause();
      resolve();
    };
    const close = () => {
      if (!running) return finish();
      closing = true;
      interrupt();
    };
    const terminate = () => { process.exitCode = 143; close(); };
    const interrupt = () => {
      if (!running) return finish();
      running.label = 'Stopping';
      running.controller.abort();
      draw();
    };
    const open = (index) => {
      selected = index;
      let canUndo = false;
      try { canUndo = Boolean(actions[index].reversible && state.canUnapply()); }
      catch { /* Invalid cache cannot authorize an undo. */ }
      dropdown = { choice: 'apply', canUndo };
      draw();
    };
    const start = async (choice) => {
      if (choice === 'unapply' && !dropdown.canUndo) return;
      dropdown = undefined;
      scroll = 0;
      const job = {
        action: actions[selected], label: 'Preparing', lines: [], partial: {}, controller: new AbortController(),
      };
      running = job;
      const stage = (label) => { job.label = label; repaint(); };
      const line = (text, error = false) => {
        job.lines.push({ text: clean(String(text)), error });
        if (job.lines.length > 300) job.lines.shift();
        repaint();
      };
      const chunk = (stream, text) => {
        const parts = ((job.partial[stream] || '') + text).split(/\r\n|[\r\n]/);
        job.partial[stream] = clean(parts.pop());
        for (const part of parts) line(part, stream === 'stderr');
        repaint();
      };
      const flush = () => {
        for (const [stream, text] of Object.entries(job.partial)) if (text) line(text, stream === 'stderr');
        job.partial = {};
      };
      draw();
      let result;
      try {
        result = await perform(job.action, choice, state, { stage, line, chunk, flush, signal: job.controller.signal });
      } catch (error) {
        line(error.message, true);
        result = { code: 1, label: 'Failed' };
      }
      if (job.controller.signal.aborted) result = { code: 130, label: 'Stopped' };
      Object.assign(job, result);
      draw();
      last = job;
      running = undefined;
      if (closing) finish();
      else draw();
    };
    const onData = (bytes) => {
      for (const event of decode(bytes.toString())) {
        if (running || viewing) {
          if (event.type === 'interrupt' && running) return interrupt();
          if (event.type === 'move') {
            scroll = Math.max(0, scroll + (event.by < 0 ? 1 : -1));
            draw();
          }
          if (viewing && ['quit', 'interrupt', 'run', 'log'].includes(event.type)) {
            viewing = false;
            draw();
          }
          continue;
        }
        if (event.type === 'quit' || event.type === 'interrupt') {
          if (!dropdown) return finish();
          dropdown = undefined;
          draw();
        }
        if (event.type === 'log' && last) {
          viewing = true;
          scroll = 0;
          draw();
        }
        if (event.type === 'run') return dropdown ? void start(dropdown.choice) : open(selected);
        if (event.type === 'move') {
          if (dropdown) dropdown.choice = event.by > 0 && dropdown.canUndo ? 'unapply' : 'apply';
          else selected = (selected + event.by + actions.length) % actions.length;
          draw();
        }
        if (event.type === 'select') {
          selected = event.index;
          dropdown = undefined;
          draw();
        }
        if (event.type === 'click') {
          const target = hit.get(event.y);
          if (!target || event.x < 1 || event.x > target.maxX) continue;
          if (typeof target.index === 'number') open(target.index);
          else if (dropdown) return void start(target.index);
        }
      }
    };
    input.setRawMode(true);
    input.on('data', onData);
    input.once('end', close);
    process.on('SIGINT', interrupt);
    process.once('SIGTERM', terminate);
    output.on('resize', draw);
    output.write(enterScreen);
    draw();
    input.resume();
  });
}

async function plainChoice() {
  console.log(`\n${productName}\n`);
  list();
  const prompt = createInterface({ input, output });
  try {
    while (true) {
      const answer = (await prompt.question('Enter a fix number, or q to quit: ')).trim().toLowerCase();
      if (answer === 'q' || !answer) return null;
      const action = /^\d+$/.test(answer) && actions[Number(answer) - 1];
      if (!action) continue;
      let canUndo = false;
      try { canUndo = Boolean(action.reversible && usageState().canUnapply()); }
      catch { /* Invalid cache cannot authorize an undo. */ }
      console.log(`\n${action.title}\n  1. Apply\n  2. Unapply${canUndo ? '' : ' (unavailable)'}`);
      const choice = (await prompt.question('Choose an action, or Enter to go back: ')).trim();
      if (choice === '1' || (choice === '2' && canUndo)) return { action, choice: choice === '1' ? 'apply' : 'unapply' };
      list();
    }
  } finally {
    prompt.close();
  }
}

async function main() {
  if (mode === '--help' || mode === '-h') {
    console.log(`${productName}\n\nUsage: bash fixes.sh [--list | --run <fix-id> [fix-options]]`);
    return;
  }
  if (mode === '--list') return list();
  if (mode === '--run') {
    const action = commandActions.find((candidate) => candidate.id === id);
    if (!action) throw new Error('Unknown fix. Use --list to see available IDs.');
    if (action.usage || action.usageCheck) {
      if (extra.length) throw new Error('Provider-wide usage actions take no options. Use usage-fix.sh for Antigravity-specific options.');
      process.exitCode = (await runUsageInConsole(action, 'apply')).code;
      return;
    }
    const { code } = await runAction(action, extra);
    process.exitCode = code;
    return;
  }
  if (mode) throw new Error('Unknown option. Use --help.');
  if (!input.isTTY || !output.isTTY) throw new Error('The menu needs an interactive terminal. Use --list or --run without one.');

  if (process.env.TERM && process.env.TERM !== 'dumb') return runMenu();
  while (true) {
    const next = await plainChoice();
    if (next === null) break;
    const { action, choice } = next;
    const { code, label } = action.usage || action.usageCheck ? await runUsageInConsole(action, choice)
      : await runAction(action, [], { banner: true });
    console.log(`\n${paint(code === 0 ? '1;92' : code === 130 ? '1;93' : '1;91', label)}  ·  ${action.title}`);
  }
}

async function runUsageInConsole(action, choice) {
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.on('SIGINT', stop);
  try {
    return await perform(action, choice, usageState(), {
      stage: console.log, line: (text, error) => (error ? console.error : console.log)(text),
      chunk: (stream, text) => process[stream].write(text), flush() {}, signal: controller.signal,
    });
  } catch (error) {
    if (controller.signal.aborted) return { code: 130, label: 'Stopped' };
    throw error;
  } finally {
    process.off('SIGINT', stop);
  }
}

main().catch((error) => {
  console.error(`${productName}: ${error.message}`);
  process.exitCode = 1;
});
