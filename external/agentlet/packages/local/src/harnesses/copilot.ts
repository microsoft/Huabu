import { defineCommandHarness } from './common/define-command-harness.js';

export const copilotHarness = defineCommandHarness({
  id: 'copilot',
  displayName: 'GitHub Copilot',
  command: 'copilot',
  acpArgs: ['--acp'],
  autoApproveArgs: ['--allow-all'],
  modelArgs: (model) => ['--model', model],
  thoughtLevelArgs: (thoughtLevel) => ['--reasoning-effort', thoughtLevel],
  installHint: 'npm install -g @github/copilot',
});
