"use client";

/**
 * EO-VIS-1: an ADMIN/OWNER picks which shared and agent mailboxes, and which
 * agents, one member may use. A member always keeps their own personal
 * mailboxes; a personal mailbox is never grantable (the server never lists one
 * and refuses one). Managing access reads no mail.
 */

import { useEffect, useState } from "react";
import { Button } from "@/components/ui";
import { ApiError } from "@/lib/api";
import {
  getMemberGrants,
  setMemberGrants,
  type MemberGrantsView,
} from "@/lib/workspacesApi";

function toggle(list: string[], id: string): string[] {
  return list.includes(id) ? list.filter((x) => x !== id) : [...list, id];
}

export function MemberGrantsPanel({
  workspaceId,
  userKey,
  name,
}: {
  workspaceId: string;
  userKey: string;
  name: string;
}) {
  const [view, setView] = useState<MemberGrantsView | null>(null);
  const [mailboxIds, setMailboxIds] = useState<string[]>([]);
  const [agentIds, setAgentIds] = useState<string[]>([]);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);

  useEffect(() => {
    let live = true;
    getMemberGrants(workspaceId, userKey)
      .then((v) => {
        if (!live) return;
        setView(v);
        setMailboxIds(v.mailbox_ids);
        setAgentIds(v.agent_ids);
      })
      .catch((err) => {
        if (live)
          setError(
            err instanceof ApiError ? err.message : "Could not load access.",
          );
      });
    return () => {
      live = false;
    };
  }, [workspaceId, userKey]);

  async function save() {
    setSaving(true);
    setError(null);
    setSaved(false);
    try {
      const next = await setMemberGrants(workspaceId, userKey, {
        mailbox_ids: mailboxIds,
        agent_ids: agentIds,
      });
      setView(next);
      setMailboxIds(next.mailbox_ids);
      setAgentIds(next.agent_ids);
      setSaved(true);
    } catch (err) {
      setError(
        err instanceof ApiError ? err.message : "Could not save access.",
      );
    } finally {
      setSaving(false);
    }
  }

  if (!view) {
    return (
      <div className="px-2 pb-2 text-[11px] text-muted">
        {error ?? `Loading access for ${name}...`}
      </div>
    );
  }

  return (
    <div
      className="space-y-2 rounded-token border border-subtle px-3 py-2"
      aria-label={`Access for ${name}`}
    >
      <p className="text-[11px] text-muted">
        {name} always keeps their own mailboxes. Pick the shared mailboxes and
        agents they may use.
      </p>
      <fieldset className="space-y-1">
        <legend className="text-[11px] font-medium text-secondary">
          Shared and agent mailboxes
        </legend>
        {view.grantable_mailboxes.length === 0 && (
          <p className="text-[11px] text-muted">
            No shared or agent mailboxes yet.
          </p>
        )}
        {view.grantable_mailboxes.map((m) => (
          <label
            key={m.id}
            className="flex items-center gap-2 text-xs text-primary"
          >
            <input
              type="checkbox"
              checked={mailboxIds.includes(m.id)}
              onChange={() => setMailboxIds((cur) => toggle(cur, m.id))}
            />
            <span className="font-mono text-[11px]">{m.email_address}</span>
            <span className="text-[10px] text-muted">{m.owner_kind}</span>
          </label>
        ))}
      </fieldset>
      <fieldset className="space-y-1">
        <legend className="text-[11px] font-medium text-secondary">
          Agents
        </legend>
        {view.grantable_agents.length === 0 && (
          <p className="text-[11px] text-muted">No agents yet.</p>
        )}
        {view.grantable_agents.map((a) => (
          <label
            key={a.id}
            className="flex items-center gap-2 text-xs text-primary"
          >
            <input
              type="checkbox"
              checked={agentIds.includes(a.id)}
              onChange={() => setAgentIds((cur) => toggle(cur, a.id))}
            />
            <span>{a.display_name}</span>
            <span className="font-mono text-[10px] text-muted">{a.key}</span>
          </label>
        ))}
      </fieldset>
      <div className="flex items-center gap-2">
        <Button size="sm" disabled={saving} onClick={() => void save()}>
          {saving ? "Saving..." : "Save access"}
        </Button>
        {saved && <span className="text-[11px] text-muted">Saved.</span>}
        {error && <span className="text-[11px] text-danger">{error}</span>}
      </div>
    </div>
  );
}
