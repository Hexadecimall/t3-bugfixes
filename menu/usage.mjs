export async function refreshUsage(api, signal, view) {
  const options = { ...api.parseArgs([]), usageDiagnostics: true };
  const origin = await api.readRuntime(options);
  return api.withSession(options, async (token) => {
    const client = await api.connect(origin, token);
    const stop = () => client.close();
    signal.addEventListener('abort', stop, { once: true });
    try {
      signal.throwIfAborted();
      view.stage('Refreshing provider limits');
      await client.call('server.refreshProviders', { limitsOnly: true, fresh: true });
      const config = await client.call('server.getConfig', {});
      if (!Array.isArray(config?.providers)) throw new Error('T3 returned an unsupported provider response.');
      const providers = config.providers.map((p) => ({
        id: p.instanceId,
        limits: !p.enabled ? 'disabled' : p.auth?.status === 'unauthenticated' ? 'need sign-in'
          : p.usageLimits?.unavailable ? 'unavailable'
          : p.usageLimits ? 'reported' : 'not reported',
      }));
      for (const { id, limits } of providers) view.line(`${id}: limits ${limits}`);

      view.stage('Rescanning usage history');
      view.line('Scanning the last 30 days across providers, using T3’s existing usage permissions.');
      const end = new Date();
      const start = new Date(end);
      start.setUTCDate(end.getUTCDate() - 29);
      const history = await client.call('server.getUsageSummary', {
        sinceDay: start.toISOString().slice(0, 10), untilDay: end.toISOString().slice(0, 10),
        timeZone: 'UTC', awaitRefresh: true,
      });
      if (!Array.isArray(history?.sources)) throw new Error('T3 returned an unsupported usage summary.');
      const sources = history.sources.map((source) => ({
        name: source.fingerprint?.provider || 'Provider',
        status: source.status,
        sessions: source.distinctSessions,
      }));
      for (const { name, status, sessions } of sources) view.line(`${name}: history ${status}, ${sessions} session(s)`);
      for (const access of history.accessRequests ?? []) {
        view.line(`${access.instanceId}: allow usage access in T3 to include this provider.`, true);
      }
      return { checkedAt: end.toISOString(), providers, sources };
    } finally {
      signal.removeEventListener('abort', stop);
      client.close();
    }
  });
}
