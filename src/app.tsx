import {
  definePluginApp,
  experimental_useRpcKeyedQuery,
  experimental_useRpcMutation,
  experimental_useRpcQuery,
  useBbNavigate,
  useRealtime,
  type ExperimentalThreadHeaderRowProps,
  type ExperimentalThreadRowMetadataDataInput,
  type ExperimentalThreadRowMetadataProps,
  type ExperimentalThreadTabProps,
  type PluginNavPanelProps,
} from "@get-bb/plugin-sdk/app";
import {
  allianceRpcContract,
  type ThreadRowSummary,
} from "./shared/contracts.js";
import { relativeTime } from "./shared/monitor.js";

function AllianceNavPanel(_props: PluginNavPanelProps) {
  const navigate = useBbNavigate();
  const { data, isLoading, error, refetch } = experimental_useRpcQuery({
    contract: allianceRpcContract,
    method: "rooms.overview",
    input: null,
  });
  const ackMutation = experimental_useRpcMutation({
    contract: allianceRpcContract,
    method: "alerts.ack",
  });

  useRealtime("alliance:changed", () => {
    void refetch();
  });

  if (isLoading && !data) {
    return (
      <div className="p-4 text-sm text-muted-foreground">
        Loading Alliance Work monitor...
      </div>
    );
  }

  if (error && !data) {
    return (
      <div className="p-4 text-sm text-destructive">
        Unable to load Alliance Work monitor: {error.message}
      </div>
    );
  }

  if (!data) {
    return null;
  }

  const activeAlerts = data.alerts.filter((a) => a.ackedAt === null);
  const openObligations = data.obligations.filter((o) => o.state === "open");
  const hostAliasById = new Map<string, string>();
  for (const host of data.fleet?.machines ?? []) {
    if (host.hostId) {
      hostAliasById.set(host.hostId, host.alias);
    }
  }

  return (
    <div className="p-4 space-y-5 text-foreground">
      <div className="flex items-center justify-between border-b border-border pb-3">
        <div>
          <h2 className="text-base font-semibold">Alliance Work</h2>
          <p className="text-xs text-muted-foreground">
            Rooms: {data.rooms.length} · Members: {data.members.length} · Open
            obligations: {openObligations.length} · Active alerts:{" "}
            {activeAlerts.length}
          </p>
        </div>
        <button
          type="button"
          className="px-2.5 py-1 text-xs rounded border border-border bg-card hover:bg-muted"
          onClick={() => {
            void refetch();
          }}
        >
          Refresh
        </button>
      </div>

      {activeAlerts.length > 0 && (
        <section className="space-y-2">
          <h3 className="text-xs font-semibold uppercase tracking-wide text-destructive">
            Active Alerts ({activeAlerts.length})
          </h3>
          <div className="space-y-2">
            {activeAlerts.map((alert) => (
              <div
                key={alert.id}
                className="flex items-start justify-between gap-3 rounded border border-border bg-card p-3"
              >
                <div className="space-y-1">
                  <div className="text-sm font-medium">{alert.title}</div>
                  <div className="text-xs text-muted-foreground">
                    {alert.detail}
                  </div>
                </div>
                <button
                  type="button"
                  disabled={ackMutation.isPending}
                  className="px-2 py-1 text-xs rounded border border-border bg-muted hover:bg-accent"
                  onClick={() => {
                    void ackMutation
                      .mutate({ alertId: alert.id })
                      .then(() => refetch());
                  }}
                >
                  Ack
                </button>
              </div>
            ))}
          </div>
        </section>
      )}

      <section className="space-y-2">
        <h3 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
          Members ({data.members.length})
        </h3>
        {data.members.length === 0 ? (
          <div className="rounded border border-border bg-card p-3 text-xs text-muted-foreground">
            No Alliance members registered yet. Run{" "}
            <code>bb alliance spawn</code> or{" "}
            <code>bb alliance member bind</code>.
          </div>
        ) : (
          <div className="space-y-1.5">
            {data.members.map((m) => (
              <button
                key={m.id}
                type="button"
                className="w-full text-left rounded border border-border bg-card p-2.5 hover:bg-muted transition-colors"
                onClick={() => {
                  navigate.toThread(m.id);
                }}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="text-sm font-medium truncate">
                    [{m.role}] {m.title ?? m.id}
                  </span>
                  <span className="text-xs text-muted-foreground shrink-0">
                    {m.monitorState} · {relativeTime(m.updatedAt)}
                  </span>
                </div>
                <div className="text-xs text-muted-foreground mt-1">
                  {m.hostId
                    ? `host=${hostAliasById.get(m.hostId) ?? m.hostId} · `
                    : ""}
                  decision={m.decision} · phase={m.handbackPhase} · obligations=
                  {m.openObligationCount} · alerts={m.activeAlertCount}
                </div>
              </button>
            ))}
          </div>
        )}
      </section>

      <section className="space-y-2">
        <h3 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
          Open Obligations ({openObligations.length})
        </h3>
        {openObligations.length === 0 ? (
          <div className="text-xs text-muted-foreground">
            No open obligations.
          </div>
        ) : (
          <div className="space-y-1.5">
            {openObligations.map((ob) => (
              <div
                key={ob.key}
                className="rounded border border-border bg-card p-2.5 text-xs"
              >
                <div className="font-medium">
                  {ob.key} (r{ob.revision}) — owner: {ob.ownerId ?? "Human"}
                </div>
                <div className="text-muted-foreground mt-0.5">
                  {ob.nextAction}
                </div>
              </div>
            ))}
          </div>
        )}
      </section>

      {data.fleet && (
        <section className="space-y-2">
          <h3 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
            Fleet ({data.fleet.machines.length} machines)
          </h3>
          <div className="grid grid-cols-1 gap-2">
            {data.fleet.machines.map((host) => (
              <div
                key={host.alias}
                className="rounded border border-border bg-card p-2.5 text-xs flex items-center justify-between"
              >
                <div>
                  <span className="font-medium">{host.alias}</span> (
                  {host.bbName}) [{host.role}/{host.os}]
                </div>
                <span className="text-muted-foreground">
                  {host.status} · providers:{host.readyProviders.length}
                </span>
              </div>
            ))}
          </div>
        </section>
      )}
    </div>
  );
}

function AllianceThreadTab(props: ExperimentalThreadTabProps) {
  const { data, isLoading, refetch } = experimental_useRpcQuery({
    contract: allianceRpcContract,
    method: "rooms.overview",
    input: null,
  });

  useRealtime("alliance:changed", () => {
    void refetch();
  });

  if (isLoading && !data) {
    return (
      <div className="p-4 text-sm text-muted-foreground">
        Loading thread monitor...
      </div>
    );
  }

  const member = data?.members.find((m) => m.id === props.threadId);
  if (!member) {
    return (
      <div className="p-4 text-xs text-muted-foreground">
        Thread {props.threadId} is not registered as an Alliance member.
      </div>
    );
  }

  const threadAlerts =
    data?.alerts.filter(
      (a) => a.memberId === props.threadId && a.ackedAt === null,
    ) ?? [];
  const threadObligations =
    data?.obligations.filter(
      (o) => o.ownerId === props.threadId && o.state === "open",
    ) ?? [];

  const memberHostLabel = member.hostId
    ? (data?.fleet?.machines.find((h) => h.hostId === member.hostId)?.alias ??
      member.hostId)
    : null;

  return (
    <div className="p-4 space-y-4 text-foreground">
      <div className="rounded border border-border bg-card p-3 space-y-1">
        <div className="text-sm font-semibold">
          Role: {member.role.toUpperCase()} · {member.monitorState}
        </div>
        <div className="text-xs text-muted-foreground">
          Room: {member.roomId} · Owner: {member.ownerId ?? "Human"}
          {memberHostLabel ? ` · Host: ${memberHostLabel}` : ""}
        </div>
        <div className="text-xs text-muted-foreground">
          Decision: {member.decision} · Handback: {member.handbackPhase}
        </div>
        {member.cwd && (
          <div className="text-xs text-muted-foreground truncate">
            Checkout: {member.cwd}
          </div>
        )}
      </div>

      {member.needsHumanReason && (
        <div className="rounded border border-border bg-card p-3 text-xs text-destructive">
          Needs Human: {member.needsHumanReason}
        </div>
      )}

      {threadAlerts.length > 0 && (
        <div className="space-y-1.5">
          <div className="text-xs font-semibold uppercase text-destructive">
            Thread Alerts ({threadAlerts.length})
          </div>
          {threadAlerts.map((a) => (
            <div
              key={a.id}
              className="rounded border border-border bg-card p-2.5 text-xs"
            >
              <div className="font-medium">{a.title}</div>
              <div className="text-muted-foreground">{a.detail}</div>
            </div>
          ))}
        </div>
      )}

      <div className="space-y-1.5">
        <div className="text-xs font-semibold uppercase text-muted-foreground">
          Open Obligations ({threadObligations.length})
        </div>
        {threadObligations.length === 0 ? (
          <div className="text-xs text-muted-foreground">None</div>
        ) : (
          threadObligations.map((ob) => (
            <div
              key={ob.key}
              className="rounded border border-border bg-card p-2.5 text-xs"
            >
              <div className="font-medium">
                {ob.key} (r{ob.revision})
              </div>
              <div className="text-muted-foreground">{ob.nextAction}</div>
            </div>
          ))
        )}
      </div>
    </div>
  );
}

type ThreadMetadataRecord = Record<string, ThreadRowSummary | null>;

function useThreadRowMetadataData(
  input: ExperimentalThreadRowMetadataDataInput,
): ThreadMetadataRecord {
  const keys = input.threads.map((t) => t.id);
  const query = experimental_useRpcKeyedQuery({
    contract: allianceRpcContract,
    method: "threads.metadata",
    keys,
    enabled: keys.length > 0,
  });
  return query.data ?? {};
}

function AllianceThreadRowBadge(
  props: ExperimentalThreadRowMetadataProps<ThreadMetadataRecord>,
) {
  const summary = props.data[props.thread.id];
  if (!summary) return null;

  return (
    <span
      className={
        summary.needsHuman || summary.activeAlertCount > 0
          ? "text-xs text-destructive font-medium"
          : "text-xs text-muted-foreground"
      }
      title={
        summary.latestAlertTitle ??
        `Alliance ${summary.role} (${summary.handbackPhase}, ${summary.decision})`
      }
    >
      [{summary.role}
      {summary.handbackPhase !== "active" ? ` · ${summary.handbackPhase}` : ""}
      {summary.activeAlertCount > 0 ? ` · !${summary.activeAlertCount}` : ""}]
    </span>
  );
}

function AllianceThreadHeaderBanner(props: ExperimentalThreadHeaderRowProps) {
  const keys = [props.threadId];
  const query = experimental_useRpcKeyedQuery({
    contract: allianceRpcContract,
    method: "threads.metadata",
    keys,
  });
  const summary = query.data?.[props.threadId];
  if (!summary || (!summary.needsHuman && summary.activeAlertCount === 0)) {
    return null;
  }

  return (
    <div className="px-4 py-1.5 border-b border-border bg-muted text-xs text-destructive flex items-center justify-between">
      <span>
        [{summary.role}]{" "}
        {summary.latestAlertTitle ??
          "Human decision or attention required for this lane."}
      </span>
      <span className="text-muted-foreground">
        alerts={summary.activeAlertCount}
      </span>
    </div>
  );
}

export default definePluginApp((app) => {
  app.slots.navPanel({
    id: "alliance",
    title: "Alliance Work",
    icon: "Shield",
    path: "alliance",
    component: AllianceNavPanel,
  });

  app.slots.experimental_tab({
    context: { kind: "thread" },
    availability: "fixed",
    id: "monitor",
    title: "Monitor",
    icon: "Shield",
    component: AllianceThreadTab,
  });

  app.slots.experimental_threadRowMetadata({
    id: "alliance-role",
    order: 10,
    useData: useThreadRowMetadataData,
    component: AllianceThreadRowBadge,
  });

  app.slots.experimental_threadHeaderRow({
    id: "alliance-alert",
    order: 10,
    component: AllianceThreadHeaderBanner,
  });
});
