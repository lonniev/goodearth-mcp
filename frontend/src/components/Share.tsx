// The share button in the top bar, and the sheet it opens.
//
// A page says what it has to give with `useShare(sheet)`; the button beside
// the (?) appears while a page has something, and opens the same dialog
// whatever the page: a preview of the table, braces to copy it as JSON, two
// pages to copy it as text. The Almanac had this on its own terms — a
// paper-plane button in its heading that opened a prose summary with one
// copy control — and nothing else exported at all.
//
// Two contexts rather than one. A view only ever SETS the sheet and the
// button only ever READS it; sharing one value would re-render every view
// each time it published, and a view that rebuilt its sheet on render would
// then publish again — a loop with a frame in it.

import { createContext, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { sheetJSON, sheetText, type Sheet } from "../lib/exports";
import { tour } from "../lib/tour/targets";
import { Glyph, ICON } from "./ui";
import { tr, useT } from "../i18n";

const Read = createContext<Sheet | null>(null);
/// Where this page is, as a permalink; `ownerOnly` when it names a plot.
const Link = createContext<{ link?: string; ownerOnly?: boolean }>({});
const Set_ = createContext<(s: Sheet | null) => void>(() => {});

export function ShareProvider({ children, link, ownerOnly }: {
  children: ReactNode; link?: string; ownerOnly?: boolean;
}) {
  const [sheet, setSheet] = useState<Sheet | null>(null);
  const at = useMemo(() => ({ link, ownerOnly }), [link, ownerOnly]);
  return (
    <Set_.Provider value={setSheet}>
      <Read.Provider value={sheet}><Link.Provider value={at}>{children}</Link.Provider></Read.Provider>
    </Set_.Provider>
  );
}

/// What this page has to give, or null while it has nothing yet. Pass a
/// memoised sheet: it is published whenever it changes and withdrawn when
/// the page leaves.
export function useShare(sheet: Sheet | null) {
  const set = useContext(Set_);
  useEffect(() => { set(sheet); }, [sheet, set]);
  useEffect(() => () => set(null), [set]);
}

export function ShareButton() {
  const sheet = useContext(Read);
  const [open, setOpen] = useState(false);
  const t = useT();
  if (!sheet) return null;
  const label = t("ui.share.share", { title: sheet.title });
  return (
    <>
      <button type="button" aria-label={label} title={label} {...tour("shell.share")}
        onClick={() => setOpen(true)}
        className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full border-[1.5px] border-rule text-ink-soft active:bg-band">
        <Glyph path={ICON.shareUp} />
      </button>
      {open && <ShareSheet sheet={sheet} onClose={() => setOpen(false)} />}
    </>
  );
}

/// Put text on the clipboard, or fail honestly. A write can be refused — an
/// insecure context, a browser that wants a fresher gesture — and a tick
/// that lies is worse than a prompt the grower can copy from by hand.
export async function toClipboard(text: string, what: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    window.prompt(tr("ui.share.copyPrompt", { what }), text);
    return false;
  }
}

function ShareSheet({ sheet, onClose }: { sheet: Sheet; onClose: () => void }) {
  const box = useRef<HTMLDivElement>(null);
  const [done, setDone] = useState<"text" | "json" | "link" | null>(null);
  const t = useT();
  const { link, ownerOnly } = useContext(Link);

  useEffect(() => { box.current?.focus(); }, []);
  useEffect(() => {
    const esc = (e: KeyboardEvent) => { if (e.key === "Escape") onClose(); };
    window.addEventListener("keydown", esc);
    return () => window.removeEventListener("keydown", esc);
  }, [onClose]);

  async function copy(kind: "text" | "json" | "link") {
    const ok = kind === "link"
      ? await toClipboard(link ?? "", t("ui.share.whatLink", { title: sheet.title }))
      : kind === "json"
      ? await toClipboard(sheetJSON(sheet), t("ui.share.whatJson", { title: sheet.title }))
      : await toClipboard(sheetText(sheet), t("ui.share.whatTable", { title: sheet.title }));
    if (!ok) return;
    setDone(kind);
    setTimeout(() => setDone(null), 1600);
  }

  // A function, not a component: a component declared in render remounts
  // each time, which would drop the tick mid-way.
  const copyButton = (kind: "text" | "json" | "link", path: string, label: string) => (
    <button onClick={() => void copy(kind)} title={label} aria-label={label}
      className="inline-flex h-11 w-11 shrink-0 items-center justify-center rounded border border-rule text-ink-soft active:bg-band">
      {done === kind
        ? <span className="text-[1rem] text-growth" aria-hidden="true">✓</span>
        : <Glyph path={path} size={20} />}
    </button>
  );

  return (
    <div
      className="fixed inset-0 z-[900] flex items-end justify-center bg-ink/40 p-0 sm:items-center sm:p-6"
      onClick={onClose}
      role="dialog"
      aria-modal="true"
      aria-label={t("ui.share.share", { title: sheet.title })}
    >
      <div
        ref={box}
        tabIndex={-1}
        onClick={(e) => e.stopPropagation()}
        className="flex max-h-[88vh] w-full max-w-2xl flex-col rounded-t-xl border border-rule bg-panel p-5 shadow-xl outline-none sm:rounded-xl"
      >
        <div className="flex items-start gap-3">
          <span className="text-[1.875rem] leading-none" aria-hidden="true">{sheet.emoji}</span>
          <div className="min-w-0 flex-1">
            <div className="eyebrow">{sheet.eyebrow}</div>
            <h2 className="figure text-[1.25rem] font-semibold leading-tight">{sheet.title}</h2>
          </div>
          {link && copyButton("link", ICON.link, t("ui.share.copyLink"))}
          {copyButton("json", ICON.braces, t("ui.share.copyJson"))}
          {copyButton("text", ICON.copy, t("ui.share.copyTable"))}
          <button onClick={onClose} aria-label={t("ui.share.close")}
            className="inline-flex h-11 w-11 shrink-0 items-center justify-center text-[1.125rem] text-ink-soft active:text-ink">×</button>
        </div>

        {link && ownerOnly && (
          <p className="mt-2 text-[0.75rem] text-ink-soft">{t("ui.share.ownerOnly")}</p>
        )}

        {/* The preview is the table, as the copy will read. On a phone a
            table with a prose column at the far right is a screen of empty
            cells beside the text, so there each row is one labelled card
            instead; the copy is the same either way. */}
        {sheet.rows.length ? (
          <div className="mt-4 min-h-0 overflow-auto">
            <ul className="divide-y divide-rule sm:hidden">
              {sheet.rows.map((r, i) => (
                <li key={i} className="py-2.5">
                  <b className="text-[0.84375rem]">{String(r[0] ?? "")}</b>
                  {r.slice(1).map((c, j) => (c == null || c === "" ? null : (
                    <div key={j} className="mt-1 flex gap-2 text-[0.78125rem] leading-snug">
                      <span className="data w-[5.5rem] shrink-0 pt-0.5 text-[0.625rem] uppercase tracking-[.1em] text-ink-soft">{sheet.head[j + 1]}</span>
                      <span className={`min-w-0 text-ink-soft ${String(c).length > 40 ? "" : "data"}`}>{String(c)}</span>
                    </div>
                  )))}
                </li>
              ))}
            </ul>
            <table className="hidden w-full border-collapse text-[0.78125rem] sm:table">
              <thead>
                <tr>
                  {sheet.head.map((h) => (
                    <th key={h} className="data sticky top-0 border-b-[1.5px] border-ink bg-panel px-2 py-1.5 text-left text-[0.625rem] font-medium uppercase tracking-[.1em] whitespace-nowrap text-ink-soft">
                      {h}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {sheet.rows.map((r, i) => (
                  <tr key={i} className="border-b border-rule last:border-b-0 align-top">
                    {r.map((c, j) => (
                      <td key={j} className={`px-2 py-1.5 ${j === 0 ? "font-medium" : "data text-ink-soft"} ${
                        typeof c === "string" && c.length > 40 ? "min-w-[18rem] max-w-[28rem]" : "whitespace-nowrap"}`}>
                        {c == null || c === "" ? "" : String(c)}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <p className="mt-4 text-[0.8125rem] text-ink-soft">{t("ui.share.nothing")}</p>
        )}

        {sheet.foot && (
          <p className="mt-3 shrink-0 text-[0.71875rem] text-ink-soft">{sheet.foot}</p>
        )}
      </div>
    </div>
  );
}
