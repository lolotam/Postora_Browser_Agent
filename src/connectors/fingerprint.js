// The fingerprint of a tool list, and the revision of an approval.
//
// The fingerprint is the SHA-256 over each tool's name, description and input
// schema, sorted by name. Two lists with the same tools in another order have
// the same fingerprint, and a list that changed in one of those three fields
// has another one. It is what the approval of a list is bound to, so a server
// that swaps a description after the approval is caught.
//
// The revision of a pin is the hash of the pin itself: the fingerprint, the
// moment it was approved, the account it was approved for and the tools it
// covered. A change of a tool switch or of a "reads only" mark moves it, so a
// permit that was given for the old pin does not survive it.

/** The SHA-256 of a text, as hexadecimal. */
async function sha256Hex(text) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(String(text ?? '')));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

/**
 * A value in one canonical form: the keys of an object in one order, and the
 * order of a list kept. Two values that are the same value have the same text.
 */
export function stableJson(value) {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value === undefined ? null : value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((entry) => stableJson(entry)).join(',')}]`;
  }
  const keys = Object.keys(value).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${stableJson(value[key])}`).join(',')}}`;
}

/**
 * The fingerprint of a list of tools: `sha256:` and the hash of the sorted
 * tools. The order of the list does not matter, so a server that lists the
 * same tools in another order keeps its approval.
 */
export async function fingerprintTools(tools) {
  const list = Array.isArray(tools) ? tools : [];
  const sorted = [...list].sort((left, right) => {
    const a = String(left?.name ?? '');
    const b = String(right?.name ?? '');
    return a < b ? -1 : a > b ? 1 : 0;
  });
  const text = sorted
    .map((tool) => stableJson({
      name: String(tool?.name ?? ''),
      description: String(tool?.description ?? ''),
      inputSchema: tool?.inputSchema ?? null,
    }))
    .join('\n');
  return `sha256:${await sha256Hex(text)}`;
}

/**
 * The revision of an approval. It moves when the approval moves: a new
 * fingerprint, a new moment, or another choice of the user for a tool.
 */
export async function pinRevisionOf(pin) {
  const text = stableJson({
    fingerprint: String(pin?.fingerprint ?? ''),
    approvedAt: Number(pin?.approvedAt ?? 0),
    ...(Number.isSafeInteger(pin?.authGeneration) && pin.authGeneration > 0 ? { authGeneration: pin.authGeneration } : {}),
    tools: pin?.tools ?? {},
  });
  return `pin_${(await sha256Hex(text)).slice(0, 16)}`;
}

/** The hash of a text, as the other modules of the connectors write it. */
export async function hashText(text) {
  return `sha256:${await sha256Hex(text)}`;
}
