import { pilotHost } from './config.ts';
import { InstallFailure, installPilot } from './install.ts';

async function main() {
  const config = JSON.parse(process.env.HEADRUN_DATABASE_CONFIG ?? '{}');
  if (config.host !== pilotHost || 'adminPassword' in config) throw new Error('Invalid job input');
  const result = await installPilot({ ...config, adminPassword: process.env.HEADRUN_DATABASE_ADMIN_PASSWORD });
  console.log('Headrun fresh installation verified', result);
}

main().catch(error => {
  // Parsing, local filesystem and transport errors may contain sensitive input.
  console.error(error instanceof InstallFailure ? error.message : 'Headrun installation failed. Check job configuration and bundle.');
  process.exitCode = 1;
});
