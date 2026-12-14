import { registerHooks } from 'node:module';

// Check the modules actually loaded by Node, including transitive imports.
registerHooks({
  load(url, context, next) {
    if (
      /\/(?:better-auth|@better-auth|stripe)\/|\/dist\/(?:.*\/)?(?:auth\/|(?:cloud-)?app\.module|.*\.controller|ws\.gateway|(?:bots|chat-delivery|sandbox|models)\.module)/.test(
        url,
      )
    ) {
      throw Error('Forbidden worker import ' + url);
    }
    return next(url, context);
  },
});
const interval = globalThis.setInterval;
globalThis.setInterval = (...args) => {
  const site = new Error().stack.split('\n')[2];
  if (site.includes('/orchestrator/dist/') && !site.includes('worker-health.service')) {
    throw Error('Unexpected application timer ' + site);
  }
  return interval(...args);
};
