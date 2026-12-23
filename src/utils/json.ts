/**
 * Extract the first JSON object/array from an LLM response, tolerating
 * ```json fences and surrounding prose. Throws if nothing parses.
 */
export function extractJson<T = unknown>(raw: string): T {
  const trimmed = raw.trim()

  // Strip a ```json ... ``` (or bare ```) fence if present.
  const fenced = /```(?:json)?\s*([\s\S]*?)\s*```/i.exec(trimmed)
  const candidate = fenced?.[1]?.trim() ?? trimmed

  // Fast path: whole thing is valid JSON.
  try {
    return JSON.parse(candidate) as T
  } catch {
    // Fall through to bracket slicing.
  }

  // Slice from the first { or [ to its matching last } or ].
  const firstObj = candidate.indexOf('{')
  const firstArr = candidate.indexOf('[')
  const start =
    firstObj === -1 ? firstArr : firstArr === -1 ? firstObj : Math.min(firstObj, firstArr)
  if (start === -1) throw new Error('No JSON found in model response')

  const openChar = candidate[start]
  const closeChar = openChar === '{' ? '}' : ']'
  const end = candidate.lastIndexOf(closeChar)
  if (end <= start) throw new Error('Malformed JSON in model response')

  return JSON.parse(candidate.slice(start, end + 1)) as T
}

/**
 * The complete objects in a JSON array (e.g. `"facts": [...]`) of a reply that was cut off
 * mid-way (output limit) or broken after the array. Objects that don't parse are skipped.
 */
export function salvageArrayObjects(raw: string, key: string): Array<Record<string, unknown>> {
  const at = raw.indexOf(`"${key}"`)
  const open = at === -1 ? -1 : raw.indexOf('[', at)
  if (open === -1) return []
  const out: Array<Record<string, unknown>> = []
  let depth = 0
  let start = -1
  let inString = false
  let escaped = false
  for (let i = open + 1; i < raw.length; i += 1) {
    const ch = raw[i]
    if (inString) {
      if (escaped) escaped = false
      else if (ch === '\\') escaped = true
      else if (ch === '"') inString = false
      continue
    }
    if (ch === '"') inString = true
    else if (ch === '{') {
      if (depth === 0) start = i
      depth += 1
    } else if (ch === '}') {
      depth -= 1
      if (depth === 0 && start !== -1) {
        try {
          out.push(JSON.parse(raw.slice(start, i + 1)) as Record<string, unknown>)
        } catch {
          // a broken object: skip it
        }
        start = -1
      }
    } else if (ch === ']' && depth === 0) break
  }
  return out
}
