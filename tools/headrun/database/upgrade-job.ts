import { UpgradeFailure, upgradeInput, upgradePilotAuth } from './upgrade.ts';

async function main() {
  const { config, operation } = upgradeInput(process.env);
  const result = await upgradePilotAuth(config, operation);
  console.log('Headrun pilot_auth account schema', result.status);
}

main().catch(error => {
  console.error(error instanceof UpgradeFailure ? error.message : 'Check Headrun auth upgrade job input.');
  process.exitCode = 1;
});
