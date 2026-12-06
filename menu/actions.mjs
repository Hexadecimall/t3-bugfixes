export const productName = 'T3-Bugfixes';
export const fixNumber = (index) => String(index + 1).padStart(2, '0');

export const groups = [
  {
    title: 'PROVIDER MODELS',
    actions: [
      {
        id: 'refresh-models', title: 'Refresh provider model lists',
        detail: 'Ask every enabled provider for its latest models.',
        file: 'update-for-new-models.mjs', args: [],
      },
      {
        id: 'update-providers', title: 'Update runtimes and refresh models',
        detail: 'Install available provider updates through T3, then reload models.',
        file: 'update-for-new-models.mjs', args: ['--update-providers'],
      },
      {
        id: 'watch-models', title: 'Watch provider model lists',
        detail: 'Refresh now and every 30 minutes. Ctrl+C returns to the menu.',
        file: 'update-for-new-models.mjs', args: ['--watch'], watch: true,
      },
      {
        id: 'watch-updates', title: 'Watch models and update runtimes',
        detail: 'Also install available runtime updates on each pass.',
        file: 'update-for-new-models.mjs', args: ['--watch', '--update-providers'], watch: true,
      },
    ],
  },
  {
    title: 'PROVIDER USAGE',
    actions: [
      {
        id: 'check-usage', title: 'Check provider usage statistics',
        detail: 'Show the last scan and inspect the Antigravity workaround.',
        file: 'usage-fix.sh', args: ['--check'], usageCheck: true,
      },
      {
        id: 'fix-usage', title: 'Fix missing provider usage statistics',
        detail: 'Rescan usage history and refresh limits across providers.',
        file: 'usage-fix.sh', args: [], reversible: true, usage: true,
      },
    ],
  },
];

export const actions = groups.flatMap((group) => group.actions);
export const commandActions = [...actions, {
  id: 'undo-usage', title: 'Undo usage fix', file: 'usage-fix.sh', args: ['--undo'],
}];
