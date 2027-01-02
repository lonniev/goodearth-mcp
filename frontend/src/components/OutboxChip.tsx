// What is waiting for signal — in the header, so a grower who recorded a cut
// in the far field can see it has not gone yet, and see it go.
//
// It is also what sends it: when the signal comes back, when the app is looked
// at again, and every half minute while anything waits. Nothing shows when
// nothing waits.

import { useEffect, useState } from "react";
import { discard, entries, subscribe, type Pending } from "../lib/outbox";
import { getStoredNpub } from "@tollbooth-dpyc/web";
import { useTimezone } from "@tollbooth-dpyc/web/react";
import { clockTime } from "../lib/clock";
import { flushOutbox } from "../lib/mcp";
import { tr, useT } from "../i18n";
import type { MessageKey } from "../i18n/en";
import FaultText from "./FaultText";

/// A record kind's count, as a key read with `{ count }`.
const KIND: Record<string, MessageKey> = {
  planting: "ui.outboxChip.planting",
  pest: "ui.outboxChip.pest",
  wildlife: "ui.outboxChip.fauna",
  observation: "ui.outboxChip.note",
};

/// Called at render, so the words follow the language on screen.
function describe(p: Pending): string {
  const a = p.args;
  if (p.tool === "task_save") return tr("ui.outboxChip.task", { title: String(a.title ?? "") });
  if (p.tool === "task_set_done") return a.done ? tr("ui.outboxChip.ticked") : tr("ui.outboxChip.unticked");
  if (p.tool === "task_delete") return tr("ui.outboxChip.taskRemoved");
  const kind = KIND[String(a.kind)] ?? "ui.outboxChip.entry";
  const saved = (a.items as unknown[] | undefined)?.length ?? 0;
  const gone = (a.retire_ids as unknown[] | undefined)?.length ?? 0;
  if (gone && !saved) return tr("ui.outboxChip.removed", { what: tr(kind, { count: gone }) });
  return tr(kind, { count: saved });
}

export default function OutboxChip() {
  const t = useT();
  const [list, setList] = useState<Pending[]>(() => entries());
  const [open, setOpen] = useState(false);
  const [, zone] = useTimezone();
  useEffect(() => subscribe(setList), []);

  const npub = getStoredNpub();
  const mine = list.filter((p) => p.npub === npub);
  const waitingN = mine.filter((p) => !p.refused).length;
  const refusedN = mine.length - waitingN;

  useEffect(() => {
    if (!waitingN) return;
    const go = () => { if (navigator.onLine !== false) void flushOutbox(); };
    go();
    window.addEventListener("online", go);
    document.addEventListener("visibilitychange", go);
    const timer = window.setInterval(go, 30_000);
    return () => {
      window.removeEventListener("online", go);
      document.removeEventListener("visibilitychange", go);
      window.clearInterval(timer);
    };
  }, [waitingN]);

  useEffect(() => { if (!mine.length) setOpen(false); }, [mine.length]);
  if (!mine.length) return null;

  return (
    <div className="relative">
      <button
        onClick={() => setOpen((o) => !o)}
        aria-expanded={open}
        title={t("ui.outboxChip.title")}
        className="flex min-h-11 shrink-0 items-center gap-1.5 rounded-full border-[1.5px] border-honey px-3 text-[0.75rem] text-ink active:bg-band"
      >
        {waitingN > 0 && (
          <span>⇡ {waitingN}<span className="hidden sm:inline">{t("ui.outboxChip.waiting")}</span></span>
        )}
        {refusedN > 0 && <span className="text-clay">{t("ui.outboxChip.notSavedN", { n: refusedN })}</span>}
      </button>
      {open && (
        <div className="absolute right-0 top-12 z-30 w-72 max-w-[calc(100vw-2rem)] rounded-md border border-rule bg-panel p-3 text-[0.78125rem] shadow-lg">
          <p className="mb-2 text-ink-soft">
            {t("ui.outboxChip.lede")}
          </p>
          <ul className="space-y-1.5">
            {mine.map((p) => (
              <li key={p.id} className="flex items-start justify-between gap-2">
                <span>
                  {describe(p)}
                  <span className="text-ink-soft"> · {clockTime(p.queuedAt, zone)}</span>
                  {p.refused && <span className="block text-clay"><FaultText>{t("ui.outboxChip.notSaved", { why: p.refused })}</FaultText></span>}
                </span>
                {p.refused && (
                  <button onClick={() => discard(p.id)}
                    className="shrink-0 rounded border border-rule px-2 py-0.5 text-[0.71875rem] active:bg-band">
                    {t("ui.outboxChip.discard")}
                  </button>
                )}
              </li>
            ))}
          </ul>
          {waitingN > 0 && (
            <button onClick={() => void flushOutbox()}
              className="mt-3 min-h-9 w-full rounded-md bg-ink px-3 text-[0.78125rem] text-paper">
              {t("ui.outboxChip.send")}
            </button>
          )}
        </div>
      )}
    </div>
  );
}
