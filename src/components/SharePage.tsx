import { useEffect, useState } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { Anchor } from "lucide-react";
import type { ShareSnapshot } from "../../shared/types";
import { api, ApiError } from "@/lib/api";

export function SharePage({ token }: { token: string }) {
  const [share, setShare] = useState<ShareSnapshot | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    api
      .getShare(token)
      .then((res) => setShare(res.share))
      .catch((err) => setError(err instanceof ApiError ? err.message : "Could not load the shared conversation."))
      .finally(() => setLoading(false));
  }, [token]);

  return (
    <div className="h-full overflow-y-auto bg-app">
      <div className="mx-auto max-w-[760px] px-4 py-8">
        <div className="mb-6 flex items-center gap-2 text-[13px] text-ink-secondary">
          <span className="flex h-8 w-8 items-center justify-center rounded-xl bg-ink text-app">
            <Anchor size={16} />
          </span>
          Shared from OpenCrew
        </div>
        {loading ? <p className="text-[13px] text-ink-tertiary">Loading…</p> : null}
        {error ? (
          <div className="rounded-xl border border-hairline bg-card p-5">
            <h1 className="text-[17px] font-semibold text-ink">This link cannot be opened</h1>
            <p className="mt-1 text-[13px] text-ink-secondary">{error}</p>
          </div>
        ) : null}
        {share ? (
          <>
            <h1 className="text-[20px] font-semibold tracking-[-0.01em] text-ink">{share.threadTitle}</h1>
            <p className="mt-1 text-[12px] text-ink-tertiary">
              Conversation with {share.botName} · read-only snapshot · expires {new Date(share.expiresAt).toLocaleString()}
            </p>
            <div className="mt-6 flex flex-col gap-4">
              {share.messages.map((m, i) => (
                <div key={i} className={`flex ${m.role === "user" ? "justify-end" : "justify-start"}`}>
                  <div
                    className={
                      m.role === "user"
                        ? "max-w-[86%] rounded-4xl rounded-ee-md bg-bubble-user px-4 py-2.5 text-bubble-user-ink"
                        : "max-w-[86%] rounded-4xl rounded-es-md border border-hairline bg-card px-4 py-2.5 text-ink"
                    }
                    dir="auto"
                  >
                    <div className="chat-md">
                      <ReactMarkdown remarkPlugins={[remarkGfm]}>{m.content}</ReactMarkdown>
                    </div>
                  </div>
                </div>
              ))}
            </div>
          </>
        ) : null}
      </div>
    </div>
  );
}
