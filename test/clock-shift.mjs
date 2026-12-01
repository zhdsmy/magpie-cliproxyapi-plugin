const installed = Symbol.for("magpie.test.clockShiftInstalled");
const raw = process.env.CLOCK_SHIFT_DAYS ?? process.env.CLOCK_SHIFT_DEFAULT_DAYS;

if (!globalThis[installed] && raw !== undefined && raw.trim() !== "") {
  const days = Number(raw);
  if (!Number.isFinite(days)) {
    throw new RangeError(`Invalid CLOCK_SHIFT_DAYS: ${raw}`);
  }
  const offsetMs = days * 86_400_000;
  if (offsetMs !== 0) {
    const RealDate = globalThis.Date;
    const shiftedNow = () => RealDate.now() + offsetMs;
    const ShiftedDate = new Proxy(RealDate, {
      apply() {
        return new RealDate(shiftedNow()).toString();
      },
      construct(target, args, newTarget) {
        const effectiveNewTarget = newTarget === ShiftedDate ? target : newTarget;
        return Reflect.construct(target, args.length === 0 ? [shiftedNow()] : args, effectiveNewTarget);
      },
      get(target, prop, receiver) {
        if (prop === "now") return shiftedNow;
        return Reflect.get(target, prop, receiver);
      },
    });
    globalThis.Date = ShiftedDate;
    globalThis[installed] = true;
  }
}
