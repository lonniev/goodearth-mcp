// What a permalink gets when its plot is not the signed-in npub's.

import { useT } from "../i18n";

export default function LinkMiss({ onSwitch, onDismiss }: {
  onSwitch: () => void;
  onDismiss: () => void;
}) {
  const t = useT();
  return (
    <div role="status" className="mb-4 flex flex-wrap items-center gap-x-3 gap-y-2 rounded border border-rule bg-panel px-3 py-2">
      <p className="min-w-[14rem] flex-1 text-[0.8125rem] text-ink">{t("ui.linkMiss.notYours")}</p>
      <button onClick={onSwitch}
        className="min-h-11 rounded border-[1.5px] border-ink px-3 text-[0.8125rem] font-semibold active:bg-ink active:text-paper">
        {t("ui.linkMiss.switch")}
      </button>
      <button onClick={onDismiss} aria-label={t("ui.share.close")}
        className="inline-flex h-11 w-11 items-center justify-center text-[1.125rem] text-ink-soft active:text-ink">×</button>
    </div>
  );
}
