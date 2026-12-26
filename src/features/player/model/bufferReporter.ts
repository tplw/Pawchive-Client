import { api } from "../../../shared/api";

// A registration already knows the file size. Give it the effective running
// time so it can estimate demand even when the decoder reads in bursts.
export function bufferReporter(source: string) {
  let lastBand = -1;
  let lastDuration: number | undefined;
  return (ahead: number, duration: number, speed: number) => {
    const band = ahead >= 20 ? 2 : ahead >= 4 ? 1 : 0;
    const seconds = Math.round(duration / speed);
    const effective = Number.isFinite(seconds) && seconds > 0 ? seconds : undefined;
    if (lastBand === band && lastDuration === effective) return;
    lastBand = band;
    lastDuration = effective;
    const level = Math.min(254, ahead);
    const report = effective
      ? api.reportMediaBuffer(source, level, effective)
      : api.reportMediaBuffer(source, level);
    void report.catch(() => { lastBand = -1; });
  };
}
