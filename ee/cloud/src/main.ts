import { Cloud } from './cloud';
import { loadCloudConfig, urlFor } from './config';

const config = loadCloudConfig();
const cloud = new Cloud(config);
const server = Bun.serve({ port: config.port, fetch: cloud.fetch });

console.log(`OpenParley Cloud listening on ${server.url}`);
console.log(`  control plane  ${urlFor(config, `cloud.${config.domain}`)}`);
console.log(`  workspaces     ${urlFor(config, `<slug>.${config.domain}`)}  (${cloud.stats().workspaces} provisioned)`);
console.log(`  Team plan      ${config.polar ? `on (Polar at ${config.polar.apiUrl})` : 'off (set POLAR_* to sell it)'}`);
console.log(`  GitHub sign-in  ${config.github ? `on${config.github.webUrl ? ` (${config.github.webUrl})` : ''}` : 'off (set GITHUB_CLIENT_ID/SECRET)'}`);
if (config.polar && !config.mail) console.warn('  warning: no RESEND_API_KEY, so sign-in links are written to this log instead of emailed');

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    server.stop();
    cloud.close();
    process.exit(0);
  });
}
