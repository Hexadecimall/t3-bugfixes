import { actions, fixNumber, groups, productName } from './actions.mjs';

export const enterScreen = '\x1b[?1049h\x1b[?25l\x1b[?1000h\x1b[?1006h';
export const leaveScreen = '\x1b[?1006l\x1b[?1000l\x1b[?25h\x1b[?1049l';

export function render({ width, height, selected, color, last, dropdown }) {
  const cols = Math.max(1, Math.min(width - 1, 82));
  const compact = width < 58 || height < (dropdown ? 26 : 24);
  const paint = (style, s) => color ? `\x1b[${style}m${s}\x1b[0m` : s;
  const lines = [];
  const hit = new Map();
  const line = (s = '', style, index) => {
    if (lines.length >= height) return;
    const clipped = s.length > cols ? s.slice(0, Math.max(0, cols - 1)) + '…' : s;
    lines.push(style ? paint(style, clipped) : clipped);
    if (index !== undefined) hit.set(lines.length, { index, maxX: clipped.length });
  };
  const title = `  ${productName}`;
  const row = (action, index, description) => {
    const active = index === selected;
    const label = `  ${active ? '▸' : ' '} ${fixNumber(index)}  ${action.title}`;
    line(active && color ? label.padEnd(cols) : label, active ? '1;30;106' : '97', index);
    if (description) line(`        ${action.detail}`, active ? '96' : '90', index);
    if (active && dropdown) {
      const apply = dropdown.choice === 'apply';
      line(`        ${apply ? '▸' : ' '} Apply`, apply ? '1;96' : '97', 'apply');
      const hint = dropdown.canUndo ? '' : action.reversible ? ' (apply first)' : ' (not available)';
      line(`        ${apply || !dropdown.canUndo ? ' ' : '▸'} Unapply${hint}`,
        dropdown.canUndo ? (apply ? '97' : '1;96') : '90', dropdown.canUndo ? 'unapply' : undefined);
    }
  };

  // Keep the selected action visible even in a short split pane.
  if (height < (dropdown ? 17 : 15)) {
    const room = Math.max(1, height - (dropdown ? 5 : 3));
    const start = Math.max(0, Math.min(selected - Math.floor(room / 2), actions.length - room));
    line(title, '1;96');
    actions.slice(start, start + room).forEach((action, offset) => row(action, start + offset, false));
    line(last ? `  Last run  ·  ${last}` : '', '90');
    line(dropdown ? '  ↑↓ select · Enter confirm · Q close' : '  ↑↓ / click · Enter open · L log · Q quit', '90');
  } else {
    line();
    line(title, '1;96');
    if (!compact) line('  Provider maintenance and usage tools', '90');
    line('  ' + '─'.repeat(Math.max(0, cols - 2)), '36');
    let index = 0;
    for (const group of groups) {
      line(`  ${group.title}`, '1;36');
      for (const action of group.actions) row(action, index++, !compact);
      if (!compact) line();
    }
    if (compact) line(`  ${actions[selected].detail}`, '90');
    if (last) line(`  Last run  ·  ${last}`, '90');
    line(dropdown ? '  ↑↓ select   Enter or click confirm   Q close' : '  ↑↓ move   Enter or click open   L log   Q quit', '90');
  }
  return { frame: '\x1b[H\x1b[2J' + lines.join('\r\n'), hit };
}

export function renderRun({ width, height, color, job, viewing, scroll }) {
  const cols = Math.max(1, width - 1);
  const paint = (style, s) => color ? `\x1b[${style}m${s}\x1b[0m` : s;
  const line = (s, style) => paint(style, s.length > cols ? s.slice(0, cols - 1) + '…' : s);
  const title = line(`  ${productName}`, '1;96');
  if (height < 2) return '\x1b[H\x1b[2J' + title;
  const header = [
    title,
    line(`  ${job.label}  ·  ${job.action.title}`, viewing ? (job.code ? '1;93' : '1;92') : '1;96'),
  ];
  const footer = viewing ? '  ↑↓ scroll   Enter or Q back' : '  ↑↓ scroll   Ctrl+C stop';
  const window = Math.max(0, height - header.length - 1);
  const body = [];
  const wrap = (text, error) => {
    const chunk = Math.max(1, cols - 2);
    if (!text) body.push('');
    for (let i = 0; i < text.length; i += chunk) {
      body.push(line('  ' + text.slice(i, i + chunk), error ? '93' : '97'));
    }
  };
  for (const { text, error } of job.lines) wrap(text, error);
  for (const [stream, text] of Object.entries(job.partial)) if (text) wrap(text, stream === 'stderr');
  const offset = Math.min(scroll, Math.max(0, body.length - window));
  const end = body.length - offset;
  const start = Math.max(0, end - window);
  return '\x1b[H\x1b[2J' + [
    ...header, ...(window ? body.slice(start, end) : []), ...(height > 2 ? [line(footer, '90')] : []),
  ].join('\r\n');
}

export function inputDecoder() {
  let pending = '';
  return (chunk) => {
    pending += chunk;
    const events = [];
    while (pending.length) {
      if (pending.startsWith('\x1b')) {
        if (pending === '\x1b') break;
        if (!pending.startsWith('\x1b[') && !pending.startsWith('\x1bO')) {
          pending = pending.slice(1);
          continue;
        }
        const seq = /^\x1b(?:\[[0-?]*[ -/]*[@-~]|O[A-Za-z])/.exec(pending)?.[0];
        if (!seq) {
          if (pending.length <= 40 && /^\x1b(?:\[[0-?]*[ -/]*|O)$/.test(pending)) break;
          pending = pending.slice(1);
          continue;
        }
        pending = pending.slice(seq.length);
        if (/^\x1b[\[O]A$/.test(seq)) events.push({ type: 'move', by: -1 });
        else if (/^\x1b[\[O]B$/.test(seq)) events.push({ type: 'move', by: 1 });
        else {
          const mouse = /^\x1b\[<(\d+);(\d+);(\d+)M$/.exec(seq);
          if (mouse?.[1] === '0') events.push({ type: 'click', x: Number(mouse[2]), y: Number(mouse[3]) });
          if (mouse?.[1] === '64' || mouse?.[1] === '65') {
            events.push({ type: 'move', by: mouse[1] === '64' ? -1 : 1 });
          }
        }
      } else {
        const key = pending[0];
        pending = pending.slice(1);
        if (key === 'q' || key === 'Q' || key === '\x04') events.push({ type: 'quit' });
        else if (key === '\x03') events.push({ type: 'interrupt' });
        else if (key === 'l' || key === 'L') events.push({ type: 'log' });
        else if (key === '\r' || key === '\n') events.push({ type: 'run' });
        else if (key === 'j' || key === 'k') events.push({ type: 'move', by: key === 'j' ? 1 : -1 });
        else if (key >= '1' && key <= String(actions.length)) events.push({ type: 'select', index: Number(key) - 1 });
      }
    }
    return events;
  };
}
