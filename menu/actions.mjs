export const groups = [
  {
    title: 'PROVIDER MODELS',
    actions: [
      {
        id: 'refresh-models', title: 'Refresh model lists',
        detail: 'Ask every enabled provider for its latest models.',
        file: 'update-for-new-models.mjs', args: [],
      },
      {
        id: 'update-providers', title: 'Update runtimes + refresh',
        detail: 'Install available provider updates through T3, then reload models.',
        file: 'update-for-new-models.mjs', args: ['--update-providers'],
      },
      {
        id: 'watch-models', title: 'Watch for new models',
        detail: 'Refresh now and every 30 minutes. Ctrl+C returns to the menu.',
        file: 'update-for-new-models.mjs', args: ['--watch'], watch: true,
      },
      {
        id: 'watch-updates', title: 'Watch with runtime updates',
        detail: 'Also install available runtime updates on each pass.',
        file: 'update-for-new-models.mjs', args: ['--watch', '--update-providers'], watch: true,
      },
    ],
  },
  {
    title: 'ANTIGRAVITY USAGE',
    actions: [
      {
        id: 'check-usage', title: 'Check usage fix',
        detail: 'Inspect settings and sign-in status without changing anything.',
        file: 'usage-fix.sh', args: ['--check'],
      },
      {
        id: 'fix-usage', title: 'Fix missing usage limits',
        detail: 'Back up settings and enable per-profile token storage.',
        file: 'usage-fix.sh', args: [],
      },
      {
        id: 'undo-usage', title: 'Undo usage fix',
        detail: 'Back up settings and remove the token-storage override.',
        file: 'usage-fix.sh', args: ['--undo'],
      },
    ],
  },
];

export const actions = groups.flatMap((group) => group.actions);
