import { createProvisioner } from './provision.js';
import { createTurnRuleHandler } from './turn-rule.js';
import { normalizePluginConfig, type OpenClawPluginApi } from './types.js';

export const PLUGIN_ID = 'gbrain';
export const PLUGIN_NAME = 'GBrain';
export const PLUGIN_VERSION = '0.1.0';
export const PLUGIN_DESCRIPTION =
  'Local keyless GBrain memory for OpenClaw over supervised loopback HTTP MCP (zero Bun, zero API keys).';

const gbrainPlugin = {
  id: PLUGIN_ID,
  name: PLUGIN_NAME,
  version: PLUGIN_VERSION,
  description: PLUGIN_DESCRIPTION,
  register(api: OpenClawPluginApi): void {
    const pluginConfig = normalizePluginConfig(api.pluginConfig);
    const mcpServers = (api.config?.mcp as { servers?: Record<string, unknown> } | undefined)?.servers;
    let mcpReady = Boolean(mcpServers && Object.prototype.hasOwnProperty.call(mcpServers, 'gbrain') && mcpServers.gbrain);

    const provisioner = createProvisioner({
      api,
      pluginConfig,
      initialMcpReady: mcpReady,
      onMcpReadyChange: (ready) => {
        mcpReady = ready;
      },
    });

    api.registerService({
      id: 'gbrain-mcp-bootstrap',
      start: async (ctx) => {
        await provisioner.start(ctx);
      },
      stop: async (ctx) => {
        await provisioner.stop(ctx);
      },
    });

    if (pluginConfig.brainFirstHook) {
      api.on(
        'before_prompt_build',
        createTurnRuleHandler({
          enabled: true,
          isMcpReady: () => mcpReady,
          getConfig: () => api.runtime?.config?.loadConfig?.() ?? api.config,
        }),
      );
    }
  },
};

export default gbrainPlugin;
