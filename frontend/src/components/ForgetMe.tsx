// Forget me.
//
// The one control here that cannot be taken back, so it is the one that asks
// twice — a typed phrase, not a checkbox, because a checkbox is ticked by the
// same reflex that tapped the button.
//
// It also says what does NOT go. Somebody deleting their farm should not be
// left wondering whether they have also destroyed their balance: they have
// not, they remain a patron, and saying so is the difference between a control
// people can use and one they avoid.

import { useState } from "react";
import { getStoredNpub, logOut } from "@tollbooth-dpyc/web";
import { forgetSavedTerrain } from "../lib/terrainStore";
import { FORGET_PHRASE, forgetMyGround } from "../lib/mcp";
import { clear as clearUndo } from "../lib/undo";
import { tour } from "../lib/tour/targets";
import { Tx } from "@tollbooth-dpyc/web/react";
import { useT, WORDS } from "../i18n";
import FaultText from "./FaultText";

export default function ForgetMe({ onForgotten }: { onForgotten: () => void }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const [typed, setTyped] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");

  const ready = typed.trim().toUpperCase() === FORGET_PHRASE;

  async function forget() {
    setBusy(true); setErr("");
    try {
      const r = await forgetMyGround(FORGET_PHRASE);
      if (!r.success) { setErr(r.error || t("ui.forgetMe.unreachable")); return; }
      // The server has forgotten. This browser must too, or the next render
      // reads a cache describing ground that no longer exists.
      try {
        clearUndo();
        window.localStorage.removeItem(`goodearth:regions:v1:${getStoredNpub()}`);
        window.localStorage.removeItem(`goodearth:active-region:v1:${getStoredNpub()}`);
        forgetSavedTerrain();
      } catch { /* a browser that refuses storage has nothing cached anyway */ }
      logOut();
      onForgotten();
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="rounded-xl border border-clay/40 bg-panel px-4 py-3" {...tour("account.forget")}>
      <div className="eyebrow mb-1 text-clay">{t("ui.forgetMe.title")}</div>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
      <p className="min-w-[14rem] flex-1 text-[0.78125rem] leading-snug text-ink-soft">
        <Tx ns={WORDS} k="ui.forgetMe.what" components={{ b: <b className="text-ink" /> }} />
      </p>

      {!open && (
        <button onClick={() => { setOpen(true); setErr(""); }}
          className="min-h-11 shrink-0 rounded-full border border-clay px-4 text-[0.8125rem] font-semibold text-clay">
          {t("ui.forgetMe.open")}
        </button>
      )}
      </div>
      {open && (
        <>
          <div className="mt-2 flex flex-wrap items-end gap-2">
          <label className="block min-w-[12rem] flex-1 text-[0.75rem] text-ink-soft">
            <Tx ns={WORDS} k="ui.forgetMe.type" components={{ phrase: <b className="data text-ink">{FORGET_PHRASE}</b> }} />
            <input
              autoFocus value={typed} onChange={(e) => setTyped(e.target.value)}
              onKeyDown={(e) => { if (e.key === "Escape") { setOpen(false); setTyped(""); } }}
              className="data mt-1 h-11 w-full rounded border border-rule bg-white px-2.5 text-[0.9375rem] focus:border-clay focus:outline-none"
            />
          </label>
            <button onClick={() => { setOpen(false); setTyped(""); setErr(""); }}
              disabled={busy}
              className="min-h-11 rounded-full border border-rule px-4 text-[0.8125rem] font-medium text-ink-soft disabled:opacity-40">
              {t("ui.forgetMe.keep")}
            </button>
            <button onClick={() => void forget()} disabled={!ready || busy}
              className="min-h-11 rounded-full border-[1.5px] border-clay bg-clay px-4 text-[0.8125rem] font-semibold text-paper disabled:opacity-40">
              {busy ? t("ui.forgetMe.forgetting") : t("ui.forgetMe.forget")}
            </button>
          </div>
          {err && <p className="mt-2 text-[0.78125rem] text-clay"><FaultText>{err}</FaultText></p>}
        </>
      )}
    </div>
  );
}
