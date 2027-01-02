import type { PluginTag } from '@notrecode/runtime-contracts/plugin-tag'

import { AskSorterLocalConfig } from './config.ts'

/**
 * The `ask-sorter-local` built-in entry, as data (see `@notrecode/drop/builtin`). Off by default: it needs a model folder and
 * onnxruntime-node, which notrecode does not install; `notre plugins enable ask-sorter-local` turns it on once both are there.
 */
export const askSorterLocalBuiltin = {
  id: 'ask-sorter-local',
  description: 'Local ask sorter: a small model on this machine finds which of your asks wait for an answer, with no account and no cost per ask.',
  enabledByDefault: false,
  config: AskSorterLocalConfig,
  manifest: {
    tags: ['agents'] as const satisfies ReadonlyArray<PluginTag>,
    area: 'models' as const,
    name: 'Local ask sorter',
    requires: { plugins: ['workstream'] },
    capabilities: { operations: ['workstream.asks.sort'] },
  },
  // Imported lazily: a boot never evaluates the plugin until the entry is enabled.
  load: async (config: AskSorterLocalConfig) => {
    const { askSorterLocalPlugin } = await import('./plugin.ts')
    return [askSorterLocalPlugin(config)]
  },
}
