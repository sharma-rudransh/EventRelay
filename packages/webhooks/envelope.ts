export const envelopeBytes = 64 * 1024;

export function deliveryBody(
  type: string,
  data: Record<string, unknown>,
  lab?: { scenario: string; attempt: number },
) {
  return Buffer.from(JSON.stringify({ type, data, lab }));
}
