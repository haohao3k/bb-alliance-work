import policyJson from "../../config/bb-plugins.json";
import {
  type PluginPolicy,
  type PluginPolicyAudit,
  type PluginPolicyDriftItem,
  PluginPolicySchema,
} from "./contracts.js";

export interface InstalledPluginView {
  pluginId: string;
  enabled: boolean;
}

export function getPluginPolicy(): PluginPolicy {
  return PluginPolicySchema.parse(policyJson);
}

export function auditPluginPolicy(
  installedPlugins: readonly InstalledPluginView[],
  providerSettingsByPlugin: Readonly<Record<string, Record<string, unknown>>>,
  appliedChanges: readonly string[] = [],
): PluginPolicyAudit {
  const policy = getPluginPolicy();
  const byId = new Map(installedPlugins.map((p) => [p.pluginId, p]));
  const drift: PluginPolicyDriftItem[] = [];

  for (const entry of policy.plugins) {
    const installed = byId.get(entry.pluginId);
    if (!installed) {
      if (entry.decision === "enable") {
        drift.push({
          pluginId: entry.pluginId,
          kind: "plugin_state",
          desired: "enabled",
          actual: "missing",
        });
      }
      continue;
    }
    const desiredEnabled = entry.decision === "enable";
    if (installed.enabled !== desiredEnabled) {
      drift.push({
        pluginId: entry.pluginId,
        kind: "plugin_state",
        desired: desiredEnabled ? "enabled" : "disabled",
        actual: installed.enabled ? "enabled" : "disabled",
      });
    }
  }

  for (const [providerId, desiredValues] of Object.entries(
    policy.providerSettings,
  )) {
    const installed = byId.get(providerId);
    const actualValues = providerSettingsByPlugin[providerId];
    if (!actualValues) {
      if (installed?.enabled) {
        for (const [key, desired] of Object.entries(desiredValues)) {
          drift.push({
            pluginId: `${providerId}.${key}`,
            kind: "provider_setting",
            desired: String(desired),
            actual: "unavailable",
          });
        }
      }
      continue;
    }
    for (const [key, desired] of Object.entries(desiredValues)) {
      if (actualValues[key] !== desired) {
        drift.push({
          pluginId: `${providerId}.${key}`,
          kind: "provider_setting",
          desired: String(desired),
          actual: String(actualValues[key]),
        });
      }
    }
  }

  const totalChecks =
    policy.plugins.length +
    Object.values(policy.providerSettings).reduce(
      (sum, settings) => sum + Object.keys(settings).length,
      0,
    );

  return {
    bbVersion: policy.bbVersion,
    totalPolicyEntries: policy.plugins.length,
    compliantCount: Math.max(0, totalChecks - drift.length),
    drift,
    appliedChanges: [...appliedChanges],
  };
}
