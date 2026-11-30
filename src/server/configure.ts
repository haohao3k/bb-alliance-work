import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { auditPluginPolicy, getPluginPolicy } from "../shared/bb-plugins.js";
import type { PluginPolicyAudit } from "../shared/contracts.js";

export async function runConfigure(
  bb: BbPluginApi,
  options: { apply: boolean },
): Promise<PluginPolicyAudit> {
  const policy = getPluginPolicy();
  const initialList = await bb.sdk.plugins.list();
  const initialPlugins = initialList.plugins.map((p) => ({
    pluginId: p.id,
    enabled: p.enabled,
  }));

  const readProviderSettings = async (
    installed: readonly { pluginId: string; enabled: boolean }[],
  ): Promise<Record<string, Record<string, unknown>>> => {
    const out: Record<string, Record<string, unknown>> = {};
    const byId = new Map(installed.map((p) => [p.pluginId, p]));
    for (const providerId of Object.keys(policy.providerSettings)) {
      const pluginState = byId.get(providerId);
      if (!pluginState || !pluginState.enabled) continue;
      try {
        const resp = await bb.sdk.plugins.getSettings({ pluginId: providerId });
        out[providerId] = { ...resp.values };
      } catch {
        continue;
      }
    }
    return out;
  };

  const beforeSettings = await readProviderSettings(initialPlugins);
  const beforeAudit = auditPluginPolicy(initialPlugins, beforeSettings);
  if (!options.apply) {
    return beforeAudit;
  }

  const appliedChanges: string[] = [];
  const installedById = new Map(initialPlugins.map((p) => [p.pluginId, p]));
  const postToggleEnabled = new Map(
    initialPlugins.map((p) => [p.pluginId, p.enabled]),
  );

  for (const entry of policy.plugins) {
    const installed = installedById.get(entry.pluginId);
    if (!installed) continue;
    const shouldEnable = entry.decision === "enable";
    if (installed.enabled === shouldEnable) continue;
    if (shouldEnable) {
      await bb.sdk.plugins.enable({ pluginId: entry.pluginId });
      postToggleEnabled.set(entry.pluginId, true);
      appliedChanges.push(`enabled ${entry.pluginId}`);
    } else {
      await bb.sdk.plugins.disable({ pluginId: entry.pluginId });
      postToggleEnabled.set(entry.pluginId, false);
      appliedChanges.push(`disabled ${entry.pluginId}`);
    }
  }

  const midPlugins = initialPlugins.map((p) => ({
    pluginId: p.pluginId,
    enabled: postToggleEnabled.get(p.pluginId) ?? p.enabled,
  }));
  const needsSettingsRefresh = Object.keys(policy.providerSettings).some(
    (providerId) =>
      postToggleEnabled.get(providerId) === true &&
      !(providerId in beforeSettings),
  );
  const currentSettings = needsSettingsRefresh
    ? await readProviderSettings(midPlugins)
    : beforeSettings;

  for (const [providerId, desiredValues] of Object.entries(
    policy.providerSettings,
  )) {
    const current = currentSettings[providerId];
    if (!current) continue;
    const patch: Record<string, boolean> = {};
    for (const [key, desired] of Object.entries(desiredValues)) {
      if (current[key] !== desired) {
        patch[key] = desired;
      }
    }
    if (Object.keys(patch).length > 0) {
      await bb.sdk.plugins.updateSettings({
        pluginId: providerId,
        values: patch,
      });
      appliedChanges.push(
        `updated ${providerId}: ${Object.entries(patch)
          .map(([k, v]) => `${k}=${String(v)}`)
          .join(", ")}`,
      );
    }
  }

  const afterList = await bb.sdk.plugins.list();
  const afterPlugins = afterList.plugins.map((p) => ({
    pluginId: p.id,
    enabled: p.enabled,
  }));
  const afterSettings = await readProviderSettings(afterPlugins);
  return auditPluginPolicy(afterPlugins, afterSettings, appliedChanges);
}
