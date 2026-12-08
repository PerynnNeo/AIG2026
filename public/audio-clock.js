// The browser can estimate hardware presentation from its rendering and performance clocks.
// This estimate is distinct from the source start call or a listener hearing the call.
export function estimateOutputMs(context, scheduledContextTime) {
  try {
    const stamp = context.getOutputTimestamp?.();
    if (!stamp || !(stamp.performanceTime > 0) || !Number.isFinite(stamp.contextTime) ||
        !Number.isFinite(scheduledContextTime)) return undefined;
    return stamp.performanceTime + (scheduledContextTime - stamp.contextTime) * 1000;
  } catch { return undefined; }
}
