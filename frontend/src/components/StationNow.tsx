// "Now at <station>": what a plot's chosen FieldData station reports, above the
// charts, in the same tiles and marks as today's forecast. It reads through the
// page cache, so a report warmed from the Dashboard is on screen at once;
// a plot with no station shows nothing at all.

import { useEffect, useState, type ReactNode } from "react";
import { formatDateTime, getStoredNpub } from "@tollbooth-dpyc/web";
import { useTimezone } from "@tollbooth-dpyc/web/react";
import { type PlotConditions } from "../lib/mcp";
import { loadConditions, loadStation } from "../lib/pageLoads";
import { readingLine, reportAge, tileReadings, windSpeed } from "../lib/stationNow";
import { tour } from "../lib/tour/targets";
import Barometer from "./Barometer";
import PlotStation, { needsConnect } from "./PlotStation";
import { Pill } from "./ui";
import { useUnits } from "./Units";
import { useT } from "../i18n";
import FaultText from "./FaultText";

export function Stat({ emoji, label, value, sub }: {
  emoji: ReactNode; label: string; value: string; sub?: string;
}) {
  return (
    <div className="px-1 text-center">
      <div className="text-[1.625rem] leading-none">{emoji}</div>
      <b className="figure mt-1.5 block text-[1.1875rem] leading-tight">{value}</b>
      <div className="mt-0.5 text-[0.75rem] leading-snug text-ink-soft">{label}</div>
      {sub && <div className="data mt-0.5 text-[0.65625rem] leading-snug text-ink-soft">{sub}</div>}
    </div>
  );
}

export default function StationNow({ block }: { block: string }) {
  const t = useT();
  const u = useUnits();
  const [, zone] = useTimezone();
  const [report, setReport] = useState<PlotConditions | null>(null);
  const [name, setName] = useState("");
  const [problem, setProblem] = useState("");
  const [changing, setChanging] = useState(false);
  const [chosenCount, setChosenCount] = useState(0);

  useEffect(() => {
    let live = true;
    setReport(null);
    setName("");
    setProblem("");
    // A guest has no plots of their own to have chosen a station for.
    if (!getStoredNpub()) return;
    (async () => {
      const station = await loadStation(block);
      if (!live || !station) return;
      setName(station.name);
      const answer = await loadConditions(block);
      if (live) setReport(answer);
    })().catch((e: Error) => { if (live) setProblem(e.message); });
    return () => { live = false; };
  }, [block, chosenCount]);

  if (!name) return null;
  return (
    <section className="mb-4 rounded-md border border-rule bg-panel px-4 py-3" {...tour("almanac.station")}>
      <div className="flex flex-wrap items-baseline gap-2">
        <h2 className="figure text-[0.9375rem] font-semibold">{t("ui.stationNow.nowAt", { name })}</h2>
        {!changing && <Pill onClick={() => setChanging(true)}>{t("ui.stationNow.change")}</Pill>}
        {report && (
          <dl className="data ml-auto grid grid-cols-[auto_auto] gap-x-2 text-right text-[0.8125rem]">
            <dt className="text-ink-soft">{t("ui.stationNow.read")}</dt>
            <dd>{report.read_at ? formatDateTime(report.read_at, zone) : "—"}</dd>
            <dt className="text-ink-soft">{t("ui.stationNow.observed")}</dt>
            <dd>{report.observed_at ? `${formatDateTime(report.observed_at, zone)} · ${reportAge(report.observed_at, Date.now())}` : "—"}</dd>
          </dl>
        )}
      </div>
      {changing && (
        <PlotStation block={block} opened
          onChosen={() => { setChanging(false); setChosenCount((n) => n + 1); }}
          onKeep={() => { setChanging(false); if (problem) setChosenCount((n) => n + 1); }} />
      )}
      {problem && !changing && (
        <div className="mt-1 flex flex-wrap items-center gap-2 text-[0.78125rem] text-clay">
          <FaultText>{problem}</FaultText>
          {needsConnect(problem) && <Pill active onClick={() => setChanging(true)}>{t("ui.stationNow.connect")}</Pill>}
        </div>
      )}
      {!report && !problem && <p className="mt-1 text-[0.78125rem] text-ink-soft" aria-busy="true">{t("ui.stationNow.reading")}</p>}
      {report && (
        <div className="mt-2.5 grid grid-cols-2 gap-x-2 gap-y-3.5 sm:grid-cols-4 lg:grid-cols-8">
          {tileReadings(report.readings).map((r) => {
            if (r === "wind") {
              return report.wind && (
                <Stat key="wind" emoji={report.wind.emoji} label={t("ui.stationNow.wind")} value={windSpeed(report.readings, u.unit)}
                  sub={report.wind.from ? t("ui.stationNow.windFrom", { arrow: String(report.wind.arrow), from: report.wind.from }) : undefined} />
              );
            }
            const line = readingLine(r, u.unit);
            return <Stat key={`${r.sensor_kind}-${r.channel}`} emoji={line.emoji === "barometer" ? <Barometer /> : line.emoji} label={line.label} value={line.value} />;
          })}
        </div>
      )}
    </section>
  );
}
