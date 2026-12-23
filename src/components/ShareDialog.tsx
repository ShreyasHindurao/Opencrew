import { useState } from "react";
import { Check, Copy, Link2 } from "lucide-react";
import type { ShareSnapshot } from "../../shared/types";
import { api, ApiError } from "@/lib/api";
import { Modal } from "./base";

export function ShareDialog({
  threadId,
  threadTitle,
  onClose,
  notify,
}: {
  threadId: string;
  threadTitle: string;
  onClose: () => void;
  notify: (message: string) => void;
}) {
  const [share, setShare] = useState<ShareSnapshot | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);
  const link = share?.token ? `${window.location.origin}/share/${share.token}` : "";

  async function create() {
    setBusy(true);
    setError(null);
    try {
      const res = await api.createShare(threadId, 24);
      setShare(res.share);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not create the share link.");
    } finally {
      setBusy(false);
    }
  }

  async function revoke() {
    if (!share) return;
    setBusy(true);
    try {
      await api.revokeShare(share.id);
      notify("Share link revoked");
      onClose();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not revoke the link.");
    } finally {
      setBusy(false);
    }
  }

  async function copy() {
    try {
      await navigator.clipboard.writeText(link);
      setCopied(true);
      setTimeout(() => setCopied(false), 1600);
    } catch {
      notify("Could not copy. Select the link and copy it.");
    }
  }

  return (
    <Modal
      title="Share conversation"
      subtitle={`Read-only snapshot of “${threadTitle}”. Memory, tool output, system prompts and secrets are left out.`}
      onClose={onClose}
      footer={
        share ? (
          <>
            <button type="button" className="ui-button" onClick={revoke} disabled={busy}>
              Revoke link
            </button>
            <button type="button" className="ui-button ui-button-primary" onClick={onClose}>
              Close
            </button>
          </>
        ) : (
          <>
            <button type="button" className="ui-button" onClick={onClose}>
              Cancel
            </button>
            <button type="button" className="ui-button ui-button-primary" onClick={create} disabled={busy}>
              <Link2 size={14} />
              {busy ? "Creating…" : "Create share link"}
            </button>
          </>
        )
      }
    >
      {error ? (
        <p className="rounded-lg border border-danger/40 px-3 py-2 text-[12px] text-danger" role="alert">
          {error}
        </p>
      ) : null}
      {share ? (
        <div className="flex flex-col gap-3">
          <div className="flex items-center gap-2">
            <input className="ui-input flex-1 font-mono text-[12px]" readOnly value={link} onFocus={(e) => e.target.select()} aria-label="Share link" />
            <button type="button" className="ui-button" onClick={copy}>
              {copied ? <Check size={14} /> : <Copy size={14} />}
              {copied ? "Copied" : "Copy"}
            </button>
          </div>
          <p className="text-[12px] text-ink-tertiary">
            Expires {new Date(share.expiresAt).toLocaleString()}. This link only works while this server can be reached from the reader.
          </p>
        </div>
      ) : (
        <p className="text-[13px] text-ink-secondary">
          The snapshot includes visible messages only. Anyone with the link can read it until it expires after 24 hours or you revoke it.
        </p>
      )}
    </Modal>
  );
}
