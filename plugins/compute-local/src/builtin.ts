import { LocalComputeSettings } from './options.ts'

import type { PluginTag } from '@notrecode/runtime-contracts/plugin-tag'
/** The `compute-local` built-in entry, as data: provider `local`, fleet workers as processes on this machine. */
export const computeLocalBuiltin = {
  id: 'compute-local',
  description: 'Lets NOTREcode start temporary workers on this machine, so jobs and tests can run here without a remote machine or a cloud account.',
  enabledByDefault: false,
  profiles: ['server'] as const,
  config: LocalComputeSettings,
  manifest: {
    tags: ['remote'] as const satisfies ReadonlyArray<PluginTag>,
    area: 'advanced' as const,
    name: 'Local compute',
    requires: { plugins: ['compute'] },
    capabilities: { operations: [], permissions: ['process', 'fs'] as const },
  },
  load: async (config: LocalComputeSettings) => {
    const { localComputePlugin } = await import('@notrecode/compute-local')
    return [localComputePlugin(config)]
  },
}
