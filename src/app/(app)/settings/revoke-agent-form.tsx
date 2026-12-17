"use client";

import { useActionState } from "react";
import { revokeConnectedAgentAction } from "@/app/actions";

export function RevokeAgentForm({ clientId, name }: { clientId: string; name: string }) {
  const [error, action, pending] = useActionState(revokeConnectedAgentAction.bind(null, clientId), null);

  return (
    <form
      action={action}
      onSubmit={(event) => {
        if (!window.confirm(`Revoke access for ${name}? It will need your approval to connect again.`)) {
          event.preventDefault();
        }
      }}
    >
      <button
        type="submit"
        disabled={pending}
        aria-label={pending ? `Revoking access for ${name}` : `Revoke access for ${name}`}
        className="min-h-9 rounded-lg border border-line-strong px-3 text-sm font-medium hover:bg-selected disabled:opacity-50"
      >
        {pending ? "Revoking…" : "Revoke"}
      </button>
      {error && <p role="alert" className="mt-2 text-sm text-danger">{error}</p>}
    </form>
  );
}
