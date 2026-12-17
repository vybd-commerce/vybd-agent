import Link from "next/link";
import { listConnectedAgents } from "@/lib/oauth";
import { requireCtx } from "@/lib/session";
import { RevokeAgentForm } from "./revoke-agent-form";

const dateTime = new Intl.DateTimeFormat("en-US", {
  dateStyle: "medium",
  timeStyle: "short",
  timeZone: "UTC",
});

function AgentTime({ date }: { date: Date }) {
  return <time dateTime={date.toISOString()}>{dateTime.format(date)} UTC</time>;
}

export default async function SettingsPage() {
  const { userId } = await requireCtx("/settings");
  const agents = await listConnectedAgents(userId);

  return (
    <main className="h-full overflow-y-auto px-5 py-8 md:px-10">
      <div className="mx-auto max-w-3xl">
        <h1 className="text-2xl font-semibold">Settings</h1>
        <section className="mt-8" aria-labelledby="connected-agents">
          <h2 id="connected-agents" className="text-lg font-semibold">Connected agents</h2>
          {agents.length === 0 ? (
            <p className="mt-3 text-ink-2">
              No agents connected. <Link href="/connect" className="text-accent-text underline">Connect an agent</Link>
            </p>
          ) : (
            <ul className="mt-3 space-y-3">
              {agents.map((agent) => (
                <li key={agent.clientId} className="rounded-xl border border-line bg-bg p-4">
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <h3 className="min-w-0 flex-1 font-medium [overflow-wrap:anywhere]">{agent.name}</h3>
                    <RevokeAgentForm clientId={agent.clientId} name={agent.name} />
                  </div>
                  <dl className="mt-3 grid gap-3 text-sm sm:grid-cols-2">
                    <div>
                      <dt className="text-ink-3">Connected</dt>
                      <dd><AgentTime date={agent.connectedAt} /></dd>
                    </div>
                    <div>
                      <dt className="text-ink-3">Last used</dt>
                      <dd>{agent.lastUsedAt ? <AgentTime date={agent.lastUsedAt} /> : "No use recorded"}</dd>
                    </div>
                    <div className="sm:col-span-2">
                      <dt className="text-ink-3">Scopes</dt>
                      <dd className="mt-1 flex flex-wrap gap-2">
                        {agent.scopes.length ? agent.scopes.map((scope) => (
                          <code key={scope} className="rounded bg-selected px-2 py-0.5 text-xs">{scope}</code>
                        )) : "No recognized scopes"}
                      </dd>
                    </div>
                  </dl>
                </li>
              ))}
            </ul>
          )}
        </section>
      </div>
    </main>
  );
}
