/**
 * Tolerant JSON extraction for model responses. Providers with native schema
 * enforcement rarely emit prose around the document; the prompt-embedded-schema
 * path (OpenCode) does, so bare `JSON.parse` call sites must try the plausible
 * candidates before failing.
 */
export function extractJSONCandidates(text) {
  const candidates = [];
  const fenceRe = /```(?:json)?\s*([\s\S]*?)```/g;
  let m;
  while ((m = fenceRe.exec(text))) {
    if (m[1].trim()) candidates.push(m[1].trim());
  }
  const braceMatch = text.match(/\{[\s\S]*\}/);
  if (braceMatch) candidates.push(braceMatch[0]);
  candidates.push(text.trim());
  return [...new Set(candidates)].sort((a, b) => b.length - a.length);
}

export function parseJSONResponse(text, label = "Model") {
  for (const candidate of extractJSONCandidates(text)) {
    try { return JSON.parse(candidate); } catch {}
  }
  throw new Error(`${label} response was not valid JSON (${String(text).slice(0, 120)}…)`);
}
