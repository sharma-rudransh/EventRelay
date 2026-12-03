export async function sampleHealthyUntil(
  sample: () => Promise<{ oldestDueAgeMs: number | null }>,
  report: (age: number | null | undefined) => Promise<boolean>,
) {
  let age: number | null | undefined;
  try {
    age = (await sample()).oldestDueAgeMs;
  } catch {
    age = undefined;
  }
  const observedAt = performance.now();
  return (await report(age)) ? observedAt + 30000 : -Infinity;
}
