import { CopyCommand } from "@/components/copy-command";
import { appUrl } from "@/lib/stripe";
import { requireCtx } from "@/lib/session";
import { AGENT_NAMES, listConnections } from "@/lib/oauth";

const rtf = new Intl.RelativeTimeFormat("en", { numeric: "auto" });
function ago(d: Date) {
  const mins = Math.round((d.getTime() - Date.now()) / 60000);
  if (mins > -60) return rtf.format(mins, "minute");
  const hours = Math.round(mins / 60);
  if (hours > -24) return rtf.format(hours, "hour");
  return rtf.format(Math.round(hours / 24), "day");
}

export default async function ConnectPage() {
  const ctx = await requireCtx("/connect");
  const connections = await listConnections(ctx.userId);
  const url = `${appUrl()}/api/mcp`;
  return (
    <div className="h-full overflow-y-auto">
      <div className="mx-auto max-w-[640px] px-4 py-10 md:px-6">
        <h1 className="text-[26px] font-display font-normal tracking-[-0.015em]">Use Vybd in Claude, Codex, ChatGPT or Cursor</h1>
        <p className="mt-2 text-ink-2">
          Connect Vybd as a custom connector and keep working on your brands from any AI assistant. It’s the same account:
          a brief you shape in Claude shows up here, and the other way round.
        </p>
        <section className="mt-8">
          <h2 className="font-medium">Your connections</h2>
          {connections.length ? (
            <ul className="mt-2 divide-y divide-line rounded-lg border border-line">
              {connections.map((c) => (
                <li key={c.agent} className="flex items-center justify-between gap-3 px-3 py-2">
                  <span className="flex items-center gap-2">
                    <span className="size-2 rounded-full bg-green-500" aria-hidden />
                    {AGENT_NAMES[c.agent]}
                    {c.agent === "other" && c.clientName ? <span className="text-ink-2">({c.clientName})</span> : null}
                  </span>
                  <span className="text-[13px] text-ink-2">signed in {ago(c.lastSeen)}</span>
                </li>
              ))}
            </ul>
          ) : (
            <p className="mt-2 text-ink-2">No agent connected yet. Set one up below; it shows up here once you sign in.</p>
          )}
        </section>
        <section className="mt-8">
          <p className="text-[13px] text-ink-2">Connector URL</p>
          <CopyCommand text={url} />
        </section>
        <section className="mt-8 space-y-4">
          <div>
            <h2 className="font-medium">Claude</h2>
            <p className="text-ink-2">Settings → Connectors → Add custom connector. Paste the URL and sign in with this account when asked.</p>
            <FirstPrompt text="Use Vybd to list my brands, then tell me the one next step for the most recent one." />
          </div>
          <div>
            <h2 className="font-medium">Claude Code</h2>
            <p className="text-ink-2">
              Add the server, then run <code className="font-mono text-[13px]">/mcp</code> inside Claude Code and choose Vybd to sign in. Try{" "}
              <code className="font-mono text-[13px]">/mcp__vybd__brand_status</code> or{" "}
              <code className="font-mono text-[13px]">/mcp__vybd__run_market_snapshot</code>.
            </p>
            <Cmd>{`claude mcp add --transport http vybd ${url}`}</Cmd>
            <FirstPrompt text="/mcp__vybd__brand_status" />
          </div>
          <div>
            <h2 className="font-medium">Codex CLI</h2>
            <p className="text-ink-2">Add the server, then sign in. A browser window opens for this account.</p>
            <Cmd>{`codex mcp add vybd --url ${url}\ncodex mcp login vybd`}</Cmd>
            <FirstPrompt text="Use the vybd tools to list my brands and summarise where the most recent one stands." />
          </div>
          <div>
            <h2 className="font-medium">ChatGPT</h2>
            <p className="text-ink-2">Settings → Connectors → Create. Paste the URL, choose OAuth, and sign in with this account.</p>
            <FirstPrompt text="Using Vybd, start a brand interview for my idea: <describe it in one sentence>" />
          </div>
          <div>
            <h2 className="font-medium">Cursor</h2>
            <p className="text-ink-2">
              Settings → MCP → Add new MCP server, or paste this into <code className="font-mono text-[13px]">~/.cursor/mcp.json</code>.
              Then click Needs login next to vybd and sign in with this account.
            </p>
            <Cmd>{JSON.stringify({ mcpServers: { vybd: { url } } }, null, 2)}</Cmd>
            <FirstPrompt text="Use the vybd MCP tools to list my brands and show me the brief for the most recent one." />
          </div>
          <div>
            <h2 className="font-medium">Then</h2>
            <p className="text-ink-2">
              Ask it to start a brand interview, or to list your brands. Paid work always comes back as a checkout link you open yourself; nothing is charged from inside the assistant.
            </p>
          </div>
        </section>
      </div>
    </div>
  );
}

function FirstPrompt({ text }: { text: string }) {
  return (
    <>
      <p className="mt-3 text-[13px] text-ink-2">Try this first</p>
      <CopyCommand text={text} />
    </>
  );
}

function Cmd({ children }: { children: string }) {
  return <CopyCommand text={children} />;
}
