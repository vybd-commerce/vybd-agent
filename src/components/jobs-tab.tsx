"use client";

import { useState, useTransition } from "react";
import { acceptJobAction, editBriefFieldAction, postJobMessageAction, updateJobSpecAction } from "@/app/actions";
import type { CustomerResearchResult } from "@/lib/jobs/customer-research";
import type { SuppliersResult } from "@/lib/jobs/find-suppliers";
import type { NamingResult } from "@/lib/jobs/naming";
import type { PositioningResult } from "@/lib/jobs/positioning";
import type { JobView } from "@/lib/services/jobs";
import { formatEta, formatPrice, jobStatusLine } from "./format";
import { JobStatusCard, QuoteCard } from "./job-cards";
import { ProgressList } from "./progress-list";

const SPEC_LABELS: Record<string, string> = { moq: "MOQ", targetUnitCost: "Target unit cost", mustHaves: "Must-haves" };

function humanize(key: string) {
  if (SPEC_LABELS[key]) return SPEC_LABELS[key];
  const s = key.replace(/([A-Z])/g, " $1").toLowerCase();
  return s.charAt(0).toUpperCase() + s.slice(1);
}

// Spec fields Vybd keeps for itself: not shown and not editable. The edit keeps their current values.
const INTERNAL_SPEC_KEYS = new Set(["productIds"]);

const SUPPLIER_OVERRIDE_FIELDS = new Set(["materials", "moq", "targetUnitCost"]);

export function SpecView({
  spec,
  showSupplierOverrides = false,
}: {
  spec: Record<string, unknown>;
  showSupplierOverrides?: boolean;
}) {
  const entries = Object.entries(spec)
    .filter(([key, value]) => !INTERNAL_SPEC_KEYS.has(key) && (Array.isArray(value) ? value.length : value !== "" && value != null))
    .map(([key, value]) => ({
      key,
      value,
      isOverride: showSupplierOverrides && SUPPLIER_OVERRIDE_FIELDS.has(key) && typeof value === "string" && value.trim() !== "",
    }));

  return (
    <>
      {entries.some(({ isOverride }) => isOverride) && (
        <p className="mb-2 text-[12px] text-ink-2">
          Quote-wide overrides take precedence over values in individual product lines.
        </p>
      )}
      <dl className="space-y-2">
        {entries.map(({ key, value, isOverride }) => (
          <div key={key}>
            <dt className="text-[12px] text-ink-3">
              {humanize(key)}{isOverride && " (quote-wide override)"}
            </dt>
            {/* One item per line, as the spec editor takes them: product lines are long and carry their own commas. */}
            <dd className="whitespace-pre-line">{Array.isArray(value) ? value.join("\n") : String(value)}</dd>
          </div>
        ))}
      </dl>
    </>
  );
}

function SpecEditor({ job, onDone }: { job: JobView; onDone: () => void }) {
  const [draft, setDraft] = useState<Record<string, string>>(() =>
    Object.fromEntries(Object.entries(job.spec).filter(([k]) => !INTERNAL_SPEC_KEYS.has(k)).map(([k, v]) => [k, Array.isArray(v) ? v.join("\n") : String(v ?? "")])),
  );
  const [pending, start] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const isList = (k: string) => Array.isArray(job.spec[k]);

  const save = () =>
    start(async () => {
      const spec = Object.fromEntries(
        Object.entries(draft).map(([k, v]) => [k, isList(k) ? v.split("\n").map((s) => s.trim()).filter(Boolean) : v.trim()]),
      );
      const res = await updateJobSpecAction(job.id, spec);
      if (!res.ok) return setError(res.error);
      onDone();
    });

  return (
    <div className="space-y-3">
      {Object.keys(draft).map((k) => (
        <label key={k} className="block">
          <span className="mb-1 block text-[12px] text-ink-3">
            {humanize(k)}
            {isList(k) && " (one per line)"}
          </span>
          <textarea
            value={draft[k]}
            rows={isList(k) ? 3 : 1}
            onChange={(e) => setDraft((d) => ({ ...d, [k]: e.target.value }))}
            className="w-full resize-y rounded-lg border border-line px-2.5 py-1.5 outline-none focus:border-focus"
          />
        </label>
      ))}
      {error && <p className="text-[13px] text-danger">{error}</p>}
      <div className="flex gap-2">
        <button onClick={save} disabled={pending} className="h-8 rounded-full bg-accent px-3 text-[13px] font-medium text-accent-ink disabled:opacity-60">
          Save spec
        </button>
        <button onClick={onDone} className="h-8 rounded-lg px-3 text-[13px] text-ink-2 hover:bg-subtle">
          Cancel
        </button>
      </div>
    </div>
  );
}

function CustomerResearchResultView({ result }: { result: CustomerResearchResult }) {
  const { low, high, sweetSpot, rationale } = result.willingnessToPay;
  return (
    <div className="space-y-4">
      <div className="rounded-xl border border-line p-3">
        <p className="text-[12px] text-ink-3">Willingness to pay</p>
        <p className="mt-0.5 font-mono text-[14px] font-medium">
          ${low}–${high}
          {sweetSpot != null ? ` · sweet spot $${sweetSpot}` : ""}
        </p>
        {rationale && <p className="mt-1 text-[13px] text-ink-2">{rationale}</p>}
      </div>
      <div>
        <p className="mb-2 text-[12px] text-ink-3">Segments ({result.segments.length})</p>
        <ul className="space-y-2">
          {result.segments.map((s, i) => (
            <li key={i} className="rounded-xl border border-line p-3">
              <div className="flex items-baseline justify-between gap-2">
                <p className="font-medium">{s.name}</p>
                {s.willingnessToPay && <span className="shrink-0 font-mono text-[12px] text-ink-2">{s.willingnessToPay}</span>}
              </div>
              <p className="mt-1 text-[13px] text-ink-2">{s.who}</p>
              <p className="mt-1 text-[13px]"><span className="text-ink-3">Why they buy:</span> {s.whyTheyBuy}</p>
            </li>
          ))}
        </ul>
      </div>
      <div>
        <p className="mb-2 text-[12px] text-ink-3">Pains in customers’ words ({result.pains.length})</p>
        <ul className="space-y-2">
          {result.pains.map((p, i) => (
            <li key={i} className="rounded-xl border border-line p-3">
              <p className="text-[13px]">“{p.quote}”</p>
              <p className="mt-1 text-[12px] text-ink-3">
                {/^https?:\/\//i.test(p.sourceUrl) ? (
                  <a href={p.sourceUrl} target="_blank" rel="noreferrer" className="hover:text-accent-text hover:underline">
                    {p.source}
                  </a>
                ) : (
                  p.source
                )}
              </p>
            </li>
          ))}
        </ul>
      </div>
      <div>
        <p className="mb-2 text-[12px] text-ink-3">Alternatives used today ({result.alternatives.length})</p>
        <ul className="space-y-2">
          {result.alternatives.map((a, i) => (
            <li key={i} className="rounded-xl border border-line p-3">
              <div className="flex items-baseline justify-between gap-2">
                <p className="font-medium">{a.name}</p>
                {a.typicalPrice && <span className="shrink-0 font-mono text-[12px] text-ink-2">{a.typicalPrice}</span>}
              </div>
              <p className="mt-1 text-[13px] text-ink-2">{a.shortcoming}</p>
            </li>
          ))}
        </ul>
      </div>
    </div>
  );
}

function SourceLink({ href, children }: { href: string; children: React.ReactNode }) {
  return /^https?:\/\//i.test(href) ? (
    <a href={href} target="_blank" rel="noreferrer" className="hover:text-accent-text hover:underline">
      {children}
    </a>
  ) : (
    <>{children}</>
  );
}

function PositioningResultView({ result }: { result: PositioningResult }) {
  return (
    <div className="space-y-4">
      <div className="rounded-xl border border-line p-3">
        <p className="text-[12px] text-ink-3">Recommendation</p>
        <p className="mt-0.5">{result.recommendation}</p>
      </div>
      <div>
        <p className="mb-2 text-[12px] text-ink-3">Options ({result.options.length}). Apply one from the chat.</p>
        <ul className="space-y-2">
          {result.options.map((o, i) => (
            <li key={i} className="rounded-xl border border-line p-3">
              <p className="font-medium">{o.name}</p>
              <p className="mt-1">{o.statement}</p>
              <p className="mt-2 text-[13px]"><span className="text-ink-3">Gains:</span> {o.gains}</p>
              <p className="mt-1 text-[13px]"><span className="text-ink-3">Gives up:</span> {o.givesUp}</p>
            </li>
          ))}
        </ul>
      </div>
      <div>
        <p className="mb-2 text-[12px] text-ink-3">Proof you’d need ({result.proofPoints.length})</p>
        <ul className="space-y-2">
          {result.proofPoints.map((p, i) => (
            <li key={i} className="rounded-xl border border-line p-3">
              <p className="font-medium">{p.claim}</p>
              <p className="mt-1 text-[13px] text-ink-2">{p.howToProve}</p>
            </li>
          ))}
        </ul>
      </div>
      <div>
        <p className="mb-2 text-[12px] text-ink-3">Competitor map ({result.competitors.length})</p>
        <ul className="space-y-2">
          {result.competitors.map((c, i) => (
            <li key={i} className="rounded-xl border border-line p-3">
              <p className="font-medium">
                <SourceLink href={c.sourceUrl}>{c.name}</SourceLink>
              </p>
              <p className="mt-1 text-[13px] text-ink-2">{c.position}</p>
              <p className="mt-1 text-[13px]"><span className="text-ink-3">Gap:</span> {c.gap}</p>
            </li>
          ))}
        </ul>
      </div>
      <div>
        <p className="mb-2 text-[12px] text-ink-3">Sources ({result.sources.length})</p>
        <ul className="space-y-1 text-[13px]">
          {result.sources.map((s, i) => (
            <li key={i}>
              <SourceLink href={s.url}>{s.title}</SourceLink>
            </li>
          ))}
        </ul>
      </div>
    </div>
  );
}

const DOMAIN_STATUS_LABEL = {
  likely_available: ".com likely available",
  likely_taken: ".com likely taken",
  uncertain: ".com uncertain",
} as const;

const CONFLICT_STATUS_LABEL = {
  none_obvious: "No obvious conflict",
  possible_conflict: "Possible conflict",
  conflict_found: "Conflict found",
} as const;

function NamingResultView({
  result,
  brandId,
  initialShortlist,
}: {
  result: NamingResult;
  brandId?: string;
  initialShortlist?: string[];
}) {
  const nameByLower = new Map(
    result.directions.flatMap((d) => d.candidates.map((c) => [c.name.toLowerCase(), c.name] as const)),
  );
  const otherBriefNames = (initialShortlist ?? []).filter((n) => !nameByLower.has(n.toLowerCase()));
  const matchedInitial = [...new Set((initialShortlist ?? []).map((n) => nameByLower.get(n.toLowerCase())).filter((n): n is string => Boolean(n)))];
  const initialKey = matchedInitial.join("\0");
  const [prevKey, setPrevKey] = useState(initialKey);
  const [shortlist, setShortlist] = useState<string[]>(matchedInitial);
  const [pending, start] = useTransition();
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const dirty = shortlist.length !== matchedInitial.length || shortlist.some((n, i) => n !== matchedInitial[i]);
  if (initialKey !== prevKey) {
    setPrevKey(initialKey);
    if (!dirty && !pending) setShortlist(matchedInitial);
  }

  const toggle = (name: string) => {
    setSaved(false);
    setShortlist((prev) => (prev.includes(name) ? prev.filter((n) => n !== name) : [...prev, name]));
  };

  const canSave = Boolean(brandId) && (shortlist.length > 0 || matchedInitial.length > 0);

  const saveShortlist = () => {
    if (!brandId || !canSave) return;
    start(async () => {
      const res = await editBriefFieldAction(brandId, "nameDirections", [...otherBriefNames, ...shortlist]);
      if (!res.ok) {
        setError(res.error);
        setSaved(false);
        return;
      }
      setError(null);
      setSaved(true);
    });
  };

  return (
    <div className="space-y-4">
      <div className="rounded-xl border border-line bg-subtle p-3 text-[12px] text-ink-2">
        <p className="font-mono text-[11px] font-medium tracking-wide text-ink uppercase">Not legal advice</p>
        <p className="mt-0.5">{result.disclaimer}</p>
      </div>
      <div className="rounded-xl border border-line p-3">
        <p className="text-[12px] text-ink-3">Recommendation</p>
        <p className="mt-0.5">{result.recommendation}</p>
      </div>
      {result.directions.map((d, di) => (
        <div key={di} className="space-y-2">
          <div>
            <p className="font-medium">{d.name}</p>
            <p className="text-[12px] text-ink-2">{d.rationale}</p>
          </div>
          <ul className="space-y-2">
            {d.candidates.map((c, ci) => {
              const checked = shortlist.includes(c.name);
              return (
                <li key={ci} className="rounded-xl border border-line p-3">
                  <label className="flex cursor-pointer items-start gap-2.5">
                    <input
                      type="checkbox"
                      checked={checked}
                      disabled={pending}
                      onChange={() => toggle(c.name)}
                      aria-label={`Shortlist ${c.name}`}
                      className="mt-1 h-4 w-4 rounded border-line accent-accent disabled:opacity-50"
                    />
                    <div className="min-w-0 flex-1">
                      <p className="font-medium">{c.name}</p>
                      <p className="mt-0.5 text-[13px] text-ink-2">{c.rationale}</p>
                      <div className="mt-2 flex flex-wrap gap-1.5 font-mono text-[11px]">
                        <span className="rounded bg-subtle px-2 py-0.5 text-ink-2">
                          {c.domainHint.domain}: {DOMAIN_STATUS_LABEL[c.domainHint.status]}
                        </span>
                        <span
                          className={`rounded px-2 py-0.5 ${
                            c.conflictCheck.status === "none_obvious"
                              ? "bg-accent-soft text-accent-text"
                              : "bg-subtle text-danger"
                          }`}
                        >
                          {CONFLICT_STATUS_LABEL[c.conflictCheck.status]}
                        </span>
                      </div>
                      <p className="mt-1.5 text-[12px] text-ink-3">{c.domainHint.note}</p>
                      <p className="mt-0.5 text-[12px] text-ink-3">
                        {c.conflictCheck.note}
                        {c.conflictCheck.sourceUrl && (
                          <>
                            {" "}
                            <SourceLink href={c.conflictCheck.sourceUrl}>(source)</SourceLink>
                          </>
                        )}
                      </p>
                    </div>
                  </label>
                </li>
              );
            })}
          </ul>
        </div>
      ))}
      {brandId && (
        <div className="space-y-1.5">
          <button
            type="button"
            disabled={pending || !canSave}
            onClick={saveShortlist}
            className="h-8 rounded-full bg-accent px-3 text-[13px] font-medium text-accent-ink disabled:opacity-50"
          >
            {pending ? "Saving…" : `Save shortlist to brief (${shortlist.length})`}
          </button>
          {saved && <p className="text-[12px] text-accent-text">Shortlist saved to brief.</p>}
          {error && <p className="text-[12px] text-danger">{error}</p>}
        </div>
      )}
      <div>
        <p className="mb-2 text-[12px] text-ink-3">Sources ({result.sources.length})</p>
        <ul className="space-y-1 text-[13px]">
          {result.sources.map((s, i) => (
            <li key={i}>
              <SourceLink href={s.url}>{s.title}</SourceLink>
            </li>
          ))}
        </ul>
      </div>
    </div>
  );
}

function SuppliersResultView({ result }: { result: SuppliersResult }) {
  return (
    <div className="space-y-3">
      {result.summary && <p className="text-ink-2">{result.summary}</p>}
      <ul className="space-y-3">
        {result.suppliers.map((s, i) => (
          <li key={i} className="rounded-xl border border-line p-3">
            <div className="flex items-baseline justify-between gap-2">
              <p className="font-medium">
                {s.url ? (
                  <a href={s.url} target="_blank" rel="noreferrer" className="hover:text-accent-text hover:underline">
                    {s.name}
                  </a>
                ) : (
                  s.name
                )}
              </p>
              <span className="shrink-0 text-[12px] text-ink-3">{s.location}</span>
            </div>
            <p className="mt-0.5 text-[13px] break-words text-ink-2">{s.contact}</p>
            <dl className="mt-2 grid grid-cols-2 gap-x-3 gap-y-1.5 font-mono text-[12px]">
              {(
                [
                  ["MOQ", s.moq],
                  ["Unit price", s.unitPrice],
                  ["Lead time", s.leadTime],
                  ["Sample", s.sampleCost],
                ] as const
              ).map(([label, v]) => (
                <div key={label}>
                  <dt className="font-sans text-[11px] text-ink-3">{label}</dt>
                  <dd>{v}</dd>
                </div>
              ))}
            </dl>
            {s.notes && <p className="mt-2 border-t border-line pt-2 text-[13px]">{s.notes}</p>}
          </li>
        ))}
      </ul>
    </div>
  );
}

export function JobThread({ job, asOperator, viewerId }: { job: JobView; asOperator?: boolean; viewerId?: string }) {
  const [text, setText] = useState("");
  const [pending, start] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const messages = job.events.filter((e) => e.kind === "message");
  return (
    <section>
      <p className="mb-2 text-[12px] text-ink-3">{asOperator ? "Thread with the team" : "Message your operator"}</p>
      {messages.length > 0 && (
        <ul className="mb-3 space-y-2">
          {messages.map((m) => {
            const isStaff = m.actor === "operator";
            const isMine = asOperator ? isStaff : m.actor === "user" && (!viewerId || m.actorId === viewerId);
            const author = isStaff ? "Operator" : (m.authorName ?? (m.actorId ? "Former member" : "Founder"));
            return (
              <li key={m.id} className={`flex ${isMine ? "justify-end" : ""}`}>
                <div className={`max-w-[85%] rounded-xl px-3 py-1.5 ${isMine ? "bg-subtle" : "border border-line"}`}>
                  <p className="flex items-center gap-1.5 text-[11px] text-ink-3">
                    <span>{author}</span>
                    {isStaff && (
                      <span className="rounded bg-accent-soft px-1.5 py-0.5 font-mono text-[10px] font-medium tracking-wide text-accent-text uppercase">
                        Vybd staff
                      </span>
                    )}
                  </p>
                  <p className="whitespace-pre-wrap">{String(m.payload.text)}</p>
                </div>
              </li>
            );
          })}
        </ul>
      )}
      <form
        onSubmit={(e) => {
          e.preventDefault();
          const t = text.trim();
          if (!t) return;
          start(async () => {
            const res = await postJobMessageAction(job.id, t, { asOperator });
            if (!res.ok) return setError(res.error);
            setText("");
            setError(null);
          });
        }}
        className="flex gap-2"
      >
        <input
          value={text}
          onChange={(e) => setText(e.target.value)}
          placeholder={asOperator ? "Message the team" : "Ask a question about this job"}
          aria-label="Message"
          className="h-9 min-w-0 flex-1 rounded-lg border border-line px-3 outline-none focus:border-focus"
        />
        <button disabled={pending || !text.trim()} className="h-9 rounded-lg border border-line px-3 text-[13px] font-medium hover:bg-subtle disabled:opacity-50">
          Send
        </button>
      </form>
      {error && <p className="mt-1 text-[13px] text-danger">{error}</p>}
    </section>
  );
}

function JobDetail({
  job,
  brandId,
  nameDirections,
  viewerId,
  isOwner,
  editingSpec,
  setEditingSpec,
  onBack,
  onOpenSnapshot,
}: {
  job: JobView;
  brandId?: string;
  nameDirections?: string[];
  viewerId: string;
  isOwner: boolean;
  editingSpec: boolean;
  setEditingSpec: (v: boolean) => void;
  onBack: () => void;
  onOpenSnapshot: () => void;
}) {
  const [pending, start] = useTransition();
  const [acceptError, setAcceptError] = useState<string | null>(null);
  const finished = job.status === "delivered" || job.status === "accepted";
  const notes: Record<string, string> = {};
  for (const e of job.events) {
    if (e.kind !== "progress" || !e.payload.step || !e.payload.note) continue;
    const label = job.steps.find((st) => st.key === e.payload.step)?.label.toLowerCase();
    const note = String(e.payload.note);
    // Skip notes that just repeat the step name ("Operator assigned", "Delivered").
    if (note.toLowerCase() !== label && note !== "Delivered") notes[String(e.payload.step)] = note;
  }
  const latestNote = job.events.filter((e) => e.kind === "progress" && e.payload.note).at(-1);

  return (
    <div className="space-y-5">
      <button onClick={onBack} className="text-[13px] text-ink-2 hover:text-ink">
        ‹ All jobs
      </button>
      <div>
        <p className="text-[16px] font-semibold">{job.title}</p>
        <p className="font-mono text-[11px] text-ink-3">{jobStatusLine(job)}</p>
        <p className="mt-1 font-mono text-[11px] text-ink-3">
          {formatPrice(job.priceCents)} · {formatEta(job.etaDays)}
        </p>
      </div>

      {job.status === "quoted" && !editingSpec && <QuoteCard job={job} isOwner={isOwner} onEditSpec={() => setEditingSpec(true)} />}

      <section>
        <div className="mb-2 flex items-baseline justify-between">
          <p className="text-[12px] text-ink-3">Spec</p>
          {job.status === "quoted" && !editingSpec && (
            <button onClick={() => setEditingSpec(true)} className="text-[12px] text-accent-text">
              Edit spec
            </button>
          )}
        </div>
        {editingSpec ? <SpecEditor job={job} onDone={() => setEditingSpec(false)} /> : <SpecView spec={job.spec} />}
      </section>

      {!["quoted", "cancelled", "draft"].includes(job.status) && (
        <section>
          <p className="mb-2 text-[12px] text-ink-3">Progress</p>
          <ProgressList steps={job.steps} reached={job.reachedStep} finished={finished} notes={notes} />
          {!finished && latestNote && <p className="mt-2 text-[13px] text-ink-3">Latest: {String(latestNote.payload.note)}</p>}
          {job.awaitingHost && (
            <p className="mt-3 rounded-lg bg-accent-soft px-3 py-2 text-[13px] text-accent-text">
              This runs in your own assistant. In Claude or Codex, say “run my {job.title.toLowerCase()}”.{" "}
              <a href="/connect" className="font-medium underline">
                Connect Vybd
              </a>
            </p>
          )}
        </section>
      )}

      {job.result && (
        <section>
          <p className="mb-2 text-[12px] text-ink-3">Result</p>
          {job.type === "find_suppliers" ? (
            <SuppliersResultView result={job.result as unknown as SuppliersResult} />
          ) : job.type === "customer_research" ? (
            <CustomerResearchResultView result={job.result as unknown as CustomerResearchResult} />
          ) : job.type === "positioning" ? (
            <PositioningResultView result={job.result as unknown as PositioningResult} />
          ) : job.type === "naming" ? (
            <NamingResultView
              key={job.id}
              result={job.result as unknown as NamingResult}
              brandId={brandId}
              initialShortlist={nameDirections}
            />
          ) : job.type === "market_snapshot" ? (
            <button onClick={onOpenSnapshot} className="text-accent-text hover:underline">
              Open the snapshot
            </button>
          ) : job.type === "brand_research" ? (
            <div className="max-h-[60vh] overflow-y-auto rounded-[12px] border border-line p-3 text-[13px] whitespace-pre-wrap">
              {String(job.result.reportMd ?? "")}
            </div>
          ) : (
            <pre className="overflow-x-auto rounded-lg bg-subtle p-2 text-[12px]">{JSON.stringify(job.result, null, 2)}</pre>
          )}
          {job.status === "delivered" &&
            (isOwner ? (
              <>
                <button
                  disabled={pending}
                  onClick={() =>
                    start(async () => {
                      const res = await acceptJobAction(job.id);
                      setAcceptError(res.ok ? null : res.error);
                    })
                  }
                  className="mt-3 h-8 rounded-full bg-accent px-3 text-[13px] font-medium text-accent-ink disabled:opacity-60"
                >
                  Accept delivery
                </button>
                {acceptError && <p className="mt-1 text-[13px] text-danger">{acceptError}</p>}
              </>
            ) : (
              <p className="mt-3 text-[12px] text-ink-3">Only the brand owner can accept delivery.</p>
            ))}
        </section>
      )}

      {job.fulfiller !== "agent" && !["cancelled", "draft"].includes(job.status) && <JobThread job={job} viewerId={viewerId} />}
    </div>
  );
}

export function JobsTab(props: {
  jobs: JobView[];
  brandId?: string;
  nameDirections?: string[];
  viewerId: string;
  isOwner: boolean;
  selectedId: string | null;
  setSelectedId: (id: string | null) => void;
  editingSpec: boolean;
  setEditingSpec: (v: boolean) => void;
  onOpenSnapshot: () => void;
}) {
  const selected = props.jobs.find((j) => j.id === props.selectedId);
  if (selected) {
    return (
      <JobDetail
        job={selected}
        brandId={props.brandId}
        nameDirections={props.nameDirections}
        viewerId={props.viewerId}
        isOwner={props.isOwner}
        editingSpec={props.editingSpec}
        setEditingSpec={props.setEditingSpec}
        onBack={() => props.setSelectedId(null)}
        onOpenSnapshot={props.onOpenSnapshot}
      />
    );
  }
  if (props.jobs.length === 0) {
    return (
      <div>
        <p className="font-medium">No jobs yet</p>
        <p className="mt-0.5 text-[13px] text-ink-2">
          When you ask for a market snapshot or suppliers, the quote and progress show up here. Nothing costs anything until you approve.
        </p>
      </div>
    );
  }
  return (
    <ul className="space-y-2">
      {props.jobs.map((j) => (
        <li key={j.id}>
          <JobStatusCard job={j} onView={props.setSelectedId} />
        </li>
      ))}
    </ul>
  );
}
