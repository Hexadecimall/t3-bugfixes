import { spawn } from 'node:child_process';
import { existsSync, renameSync } from 'node:fs';
import { createInterface } from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import { actions } from './actions.mjs';
import { enterScreen, inputDecoder, leaveScreen, render } from './screen.mjs';

const [base, mode, id, ...extra] = process.argv.slice(2);
const input = process.stdin;
const output = process.stdout;
const color = output.isTTY && process.env.NO_COLOR === undefined && process.env.TERM !== 'dumb';
const paint = (style, s) => color ? `\x1b[${style}m${s}\x1b[0m` : s;
const list = () => {
  actions.forEach((action, index) => console.log(`  ${index + 1}. ${action.title}  [${action.id}]`));
};

function run(file, args, stdio = 'inherit') {
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, { stdio });
    child.once('error', reject);
    child.once('close', (code, signal) => resolve({ code, signal }));
  });
}

async function runAction(action, args, { banner = false } = {}) {
  let interrupted = false;
  // The foreground terminal also delivers Ctrl+C to the child. Keep the menu alive and
  // wait for the fix to finish its cleanup before accepting another action.
  const markInterrupted = () => { interrupted = true; };
  if (banner) process.on('SIGINT', markInterrupted);
  try {
    if (banner) {
      console.log(`\n${paint('1;96', 'T3 FIXES')}  /  ${action.title}\n${action.detail}`);
      if (action.watch) console.log('Press Ctrl+C to stop watching and return to the menu.');
      console.log();
    }
    const script = fileURLToPath(new URL(`../${action.file}`, import.meta.url));
    if (!existsSync(script)) {
      if (banner) console.log('Downloading fix…');
      const download = await run('curl', [
        '-fsSL', '--connect-timeout', '10', '--max-time', '45', `${base}/${action.file}`, '-o', `${script}.download`,
      ], ['ignore', 'inherit', 'inherit']);
      if (interrupted || download.signal === 'SIGINT') return { code: 130, label: 'Stopped' };
      if (download.code !== 0) {
        return { code: download.code ?? 1, label: 'Download failed' };
      }
      renameSync(`${script}.download`, script);
    }
    const interpreter = action.file.endsWith('.mjs') ? process.execPath : 'bash';
    const result = await run(interpreter, [script, ...action.args, ...args]);
    if (interrupted || result.signal === 'SIGINT' || result.code === 130) return { code: 130, label: 'Stopped' };
    if (result.code !== 0) return { code: result.code ?? 1, label: `Failed (${result.code ?? result.signal})` };
    return { code: 0, label: 'Done' };
  } catch (error) {
    console.error(`Could not start fix: ${error.message}`);
    return { code: 1, label: 'Launch failed' };
  } finally {
    if (banner) process.removeListener('SIGINT', markInterrupted);
  }
}

function choose(selected, last) {
  return new Promise((resolve, reject) => {
    const originalRaw = input.isRaw;
    const decode = inputDecoder();
    let hit;
    let inScreen = false;
    let done = false;
    const finish = (choice, error) => {
      if (done) return;
      done = true;
      output.off('resize', draw);
      input.off('data', onData);
      input.off('end', stop);
      process.off('SIGINT', stop);
      process.off('SIGTERM', terminate);
      if (inScreen) output.write(leaveScreen);
      if (input.isRaw !== originalRaw) input.setRawMode(originalRaw);
      input.pause();
      if (error) reject(error);
      else resolve(choice);
    };
    const stop = () => finish(null);
    const terminate = () => { process.exitCode = 143; stop(); };
    const draw = () => {
      const screen = render({
        width: output.columns || 80, height: output.rows || 24, selected, last, color,
      });
      hit = screen.hit;
      output.write(screen.frame);
    };
    const onData = (chunk) => {
      for (const event of decode(chunk.toString())) {
        if (event.type === 'quit') return stop();
        if (event.type === 'run') return finish(selected);
        if (event.type === 'move') selected = (selected + event.by + actions.length) % actions.length;
        if (event.type === 'select') selected = event.index;
        if (event.type === 'click') {
          const target = hit.get(event.y);
          if (target && event.x >= 1 && event.x <= target.maxX) return finish(target.index);
        }
      }
      draw();
    };
    try {
      input.setRawMode(true);
      input.on('data', onData);
      input.once('end', stop);
      process.once('SIGINT', stop);
      process.once('SIGTERM', terminate);
      output.on('resize', draw);
      output.write(enterScreen);
      inScreen = true;
      draw();
      input.resume();
    } catch (error) {
      finish(null, error);
    }
  });
}

function waitForMenu() {
  return new Promise((resolve) => {
    const originalRaw = input.isRaw;
    const decode = inputDecoder();
    const finish = (back) => {
      input.off('data', onData);
      input.off('end', quit);
      process.off('SIGINT', quit);
      process.off('SIGTERM', quit);
      input.setRawMode(originalRaw);
      input.pause();
      resolve(back);
    };
    const quit = () => finish(false);
    const onData = (chunk) => {
      for (const event of decode(chunk.toString())) {
        if (event.type === 'quit') return quit();
        if (event.type === 'run') return finish(true);
      }
    };
    input.setRawMode(true);
    input.on('data', onData);
    input.once('end', quit);
    process.once('SIGINT', quit);
    process.once('SIGTERM', quit);
    input.resume();
  });
}

async function plainChoice() {
  console.log('\nT3 FIXES\n');
  list();
  const prompt = createInterface({ input, output });
  try {
    while (true) {
      const answer = (await prompt.question('Enter a fix number, or q to quit: ')).trim().toLowerCase();
      if (answer === 'q' || !answer) return null;
      if (/^\d+$/.test(answer) && actions[Number(answer) - 1]) return Number(answer) - 1;
    }
  } finally {
    prompt.close();
  }
}

async function main() {
  if (mode === '--help' || mode === '-h') {
    console.log('T3 Fixes\n\nUsage: bash fixes.sh [--list | --run <fix-id> [fix-options]]');
    return;
  }
  if (mode === '--list') return list();
  if (mode === '--run') {
    const action = actions.find((candidate) => candidate.id === id);
    if (!action) throw new Error('Unknown fix. Use --list to see available IDs.');
    const { code } = await runAction(action, extra);
    process.exitCode = code;
    return;
  }
  if (mode) throw new Error('Unknown option. Use --help.');
  if (!input.isTTY || !output.isTTY) throw new Error('The menu needs an interactive terminal. Use --list or --run without one.');

  const plain = !process.env.TERM || process.env.TERM === 'dumb';
  let selected = 0;
  let last;
  while (true) {
    const next = await (plain ? plainChoice() : choose(selected, last));
    if (next === null) break;
    selected = next;
    const action = actions[selected];
    const { code, label } = await runAction(action, [], { banner: true });
    console.log(`\n${paint(code === 0 ? '1;92' : code === 130 ? '1;93' : '1;91', label)}  ·  ${action.title}`);
    last = `${action.title} — ${label}`;
    if (!plain) {
      output.write('Enter to return to the menu, or Q to quit. ');
      const back = await waitForMenu();
      console.log();
      if (!back) break;
    }
  }
}

main().catch((error) => {
  console.error(`T3 Fixes: ${error.message}`);
  process.exitCode = 1;
});
