import { useEffect, useRef, useState } from "react";
import { Search } from "lucide-react";
import type { SearchHit } from "../../shared/types";
import { api, ApiError } from "@/lib/api";
import { Modal } from "./base";

function Snippet({ text }: { text: string }) {
  // Server wraps matches in <mark>. Split and render as text, never as HTML.
  const parts = text.split(/(<mark>.*?<\/mark>)/g);
  return (
    <>
      {parts.map((p, i) => {
        const m = /^<mark>(.*?)<\/mark>$/.exec(p);
        if (m) {
          return (
            <mark key={i} className="rounded-sm bg-accent/35 px-0.5 text-ink">
              {m[1]}
            </mark>
          );
        }
        return <span key={i}>{p}</span>;
      })}
    </>
  );
}

export function SearchDialog({ onClose, onOpenHit }: { onClose: () => void; onOpenHit: (hit: SearchHit) => void }) {
  const [q, setQ] = useState("");
  const [hits, setHits] = useState<SearchHit[]>([]);
  const [loading, setLoading] = useState(false);
  const [searched, setSearched] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const seq = useRef(0);

  useEffect(() => {
    if (timer.current) clearTimeout(timer.current);
    if (!q.trim()) {
      setHits([]);
      setSearched(false);
      setError(null);
      return;
    }
    setLoading(true);
    timer.current = setTimeout(async () => {
      const mySeq = ++seq.current;
      try {
        const res = await api.search({ q: q.trim() });
        if (mySeq !== seq.current) return;
        setHits(res.hits);
        setSearched(true);
        setError(null);
      } catch (err) {
        if (mySeq !== seq.current) return;
        setError(err instanceof ApiError ? err.message : "Search failed. Try again.");
      } finally {
        if (mySeq === seq.current) setLoading(false);
      }
    }, 220);
    return () => {
      if (timer.current) clearTimeout(timer.current);
    };
  }, [q]);

  return (
    <Modal title="Search messages" subtitle="Search across every bot and thread." onClose={onClose} wide>
      <div className="relative">
        <Search size={15} className="pointer-events-none absolute start-3 top-1/2 -translate-y-1/2 text-ink-tertiary" />
        <input
          className="ui-input ps-9"
          autoFocus
          value={q}
          onChange={(e) => setQ(e.target.value)}
          placeholder="Search transcripts…"
          dir="auto"
        />
      </div>
      {error ? (
        <p className="mt-3 text-[12px] text-danger" role="alert">
          {error}
        </p>
      ) : null}
      <div className="mt-3 min-h-[120px]">
        {loading && hits.length === 0 ? <p className="py-4 text-center text-[13px] text-ink-tertiary">Searching…</p> : null}
        {!loading && searched && hits.length === 0 ? (
          <p className="py-4 text-center text-[13px] text-ink-tertiary">No messages match “{q.trim()}”.</p>
        ) : null}
        {!q.trim() ? (
          <p className="py-4 text-center text-[13px] text-ink-tertiary">Type words to find messages.</p>
        ) : null}
        {hits.length > 0 ? (
          <ul className="flex flex-col gap-1">
            {hits.map((h) => (
              <li key={h.messageId}>
                <button
                  type="button"
                  className="w-full rounded-lg px-3 py-2 text-start hover:bg-ink/[0.06]"
                  onClick={() => {
                    onOpenHit(h);
                    onClose();
                  }}
                >
                  <span className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[12px] text-ink-tertiary">
                    <span className="font-medium text-ink">{h.botName}</span>
                    <span>·</span>
                    <span className="truncate">{h.threadTitle}</span>
                    <span>·</span>
                    <span>{h.role === "user" ? "You" : "Bot"}</span>
                    <span>·</span>
                    <span>{new Date(h.createdAt).toLocaleDateString()}</span>
                  </span>
                  <span className="mt-0.5 block text-[13px] leading-[19px] text-ink-secondary" dir="auto">
                    <Snippet text={h.snippet} />
                  </span>
                </button>
              </li>
            ))}
          </ul>
        ) : null}
      </div>
    </Modal>
  );
}
