// Veil — magpie gateway middleware.
//
// Some relays put a case-insensitive substring filter in front of the models
// they serve and reject requests whose text hits a blocked term (often without
// naming which word matched). This middleware breaks the words you list where
// they appear in requests going to providers you name, so naive substring
// filters no longer match them. By default the break is a zero-width space
// (U+200B) put inside the word so the model still reads the word cleanly.
//
// It is the reverse of Word Guard: Word Guard keeps words out of your own
// requests, this one gets them through a relay that turns them away.
//
// Options, in Plugins > Installed > Options or `magpie plugin options
// magpie-veil '<json>'`:
//
//   { "targets": ["my-relay"],
//     "words": ["cch", "cc_version", "cc_entrypoint", "x-anthropic-billing-header"],
//     "insert": "\u200b",
//     "replace": {},
//     "stripLines": [],
//     "thinking": "cloak",
//     "verbose": false }
//
// Per-provider rules are also supported via "rules": [{ "targets": [...], ... }].
//
// targets: provider ids (e.g. "my-relay"), or substrings of a provider's
// upstream origin (e.g. "relay.example.com"), this acts on. Empty means it does
// nothing: a provider must be named, so no request to a provider you did not
// mean goes changed.
// words: matched anywhere in a text, ignoring case. A match is broken between
// two of its characters.
// insert: the string put inside a match; default a zero-width space (U+200B).
// Give "-" or "·" if a relay ever reads past zero-width characters.
// replace: per-word replacement (lower-case word as key) instead of insert.
// stripLines: optional list of case-insensitive substrings; lines matching any
// of them are removed from system/instructions before cloaking (e.g.
// ["x-anthropic-billing-header"]).
// thinking: how to handle thinking/reasoning blocks: "cloak" (default), "drop"
// (drop matching thinking blocks so signed thinking is never invalidated), or
// "skip" (leave thinking blocks untouched).
// verbose: console.log one line per request with the number of matches, and
// no text.
//
// Only text is read: system prompts, messages (text, thinking, tool input,
// tool results, documents, search results), tool/schema descriptions. JSON
// keys, model names, tool names, enum values, ids, signatures, and binary
// blocks (images, audio, files, data URIs) are never touched, nor is the reply.

const ZWSP = "\u200b"
const MAX_DEPTH = 64
const MAX_PASSES = 4

export function onProvider(body, ctx) {
  if (!body || typeof body !== "object" || !ctx || typeof ctx !== "object") return
  const rule = resolveRule(ctx.options, ctx.provider)
  if (!rule) return
  const cloak = cloaker(rule)
  if (!cloak) return
  let n = 0
  const count = () => n
  const bump = (delta) => {
    n += delta
  }
  const sub = (s) => {
    if (typeof s !== "string" || s === "" || !cloak.re) return s
    if (!cloak.hasRe.test(s)) return s
    if (looksBinary(s)) return s
    let cur = s
    for (let pass = 0; pass < MAX_PASSES; pass++) {
      const next = cur.replace(cloak.re, (hit) => {
        const to = cloak.rep(hit)
        if (to !== hit) n++
        return to
      })
      if (next === cur) break
      cur = next
      if (!cloak.hasRe.test(cur)) break
    }
    return cur
  }
  const run = {
    hasRe: cloak.hasRe,
    stripRe: cloak.stripRe,
    thinking: rule.thinking === "drop" || rule.thinking === "skip" ? rule.thinking : "cloak",
    count,
    bump,
  }
  switch (ctx.protocol) {
    case "anthropic":
      anthropicText(body, sub, run)
      break
    case "chat":
      chatText(body, sub, run)
      break
    case "responses":
      responsesText(body, sub, run)
      break
    case "gemini":
      geminiText(body, sub, run)
      break
    default:
      return
  }
  if (n === 0) return
  if (rule.verbose) console.log(`veil: ${n} match(es) cloaked for ${(ctx.provider && ctx.provider.id) || "provider"}`)
  return body
}

// resolveRule picks the matching per-provider rule from options.rules, or
// falls back to top-level options. No matching targets, no change.
function resolveRule(o, provider) {
  if (!o || typeof o !== "object") return null
  if (Array.isArray(o.rules)) {
    for (const r of o.rules) {
      if (!r || typeof r !== "object") continue
      if (targeted(r.targets, provider)) {
        return {
          words: r.words !== undefined ? r.words : o.words,
          insert: r.insert !== undefined ? r.insert : o.insert,
          replace: r.replace !== undefined ? r.replace : o.replace,
          stripLines: r.stripLines !== undefined ? r.stripLines : o.stripLines,
          thinking: r.thinking !== undefined ? r.thinking : o.thinking,
          verbose: r.verbose !== undefined ? r.verbose : o.verbose,
        }
      }
    }
  }
  if (targeted(o.targets, provider)) return o
  return null
}

// targeted says whether this provider is one the options name: its id, or its
// upstream origin holding one of the strings. No targets, no change.
function targeted(targets, provider) {
  if (!Array.isArray(targets) || targets.length === 0 || !provider) return false
  const id = typeof provider.id === "string" ? provider.id.toLowerCase() : ""
  const origin = typeof provider.origin === "string" ? provider.origin.toLowerCase() : ""
  for (const t of targets) {
    if (typeof t !== "string" || t.trim() === "") continue
    const k = t.trim().toLowerCase()
    if (id !== "" && id === k) return true
    if (origin !== "" && origin.includes(k)) return true
  }
  return false
}

// Matchers are kept between requests of one runtime, bounded to avoid growth
// when multiple per-provider rules are configured.
const cache = new Map()

function cloaker(o) {
  const key = JSON.stringify([o.words, o.insert, o.replace, o.stripLines])
  if (cache.has(key)) return cache.get(key)
  const value = build(o)
  if (cache.size >= 16) cache.delete(cache.keys().next().value)
  cache.set(key, value)
  return value
}

function build(o) {
  const stripLines = []
  if (Array.isArray(o.stripLines)) {
    const seenStrip = new Set()
    for (const s of o.stripLines) {
      if (typeof s !== "string" || s === "") continue
      const lower = s.toLowerCase()
      if (seenStrip.has(lower)) continue
      seenStrip.add(lower)
      stripLines.push(lower)
    }
  }
  const stripRe = stripLines.length > 0 ? new RegExp(stripLines.map(escapeRe).join("|"), "i") : null

  const words = []
  const seen = new Set()
  if (Array.isArray(o.words)) {
    for (const w of o.words) {
      if (typeof w !== "string" || w === "") continue
      const lower = w.toLowerCase()
      if (seen.has(lower)) continue
      seen.add(lower)
      words.push(lower)
    }
  }

  const ins = typeof o.insert === "string" ? o.insert : ZWSP
  const custom = o.replace && typeof o.replace === "object" && !Array.isArray(o.replace) ? o.replace : {}
  const byWord = new Map()
  for (const w of words) {
    let rep = null
    if (Object.prototype.hasOwnProperty.call(custom, w) && typeof custom[w] === "string") rep = custom[w]
    else {
      for (const k of Object.keys(custom)) {
        if (k.toLowerCase() === w && typeof custom[k] === "string") {
          rep = custom[k]
          break
        }
      }
    }
    // A replacement that carries a listed word (or is the word itself) would
    // be turned away just the same; drop it and insert instead.
    if (rep !== null && words.some((x) => rep.toLowerCase().includes(x))) rep = null
    let canInsert = false
    if (ins !== "" && w.length >= 2) {
      const at = Math.max(1, Math.floor(w.length / 2))
      const broken = (w.slice(0, at) + ins + w.slice(at)).toLowerCase()
      canInsert = !broken.includes(w)
    }
    if (rep === null && !canInsert) continue
    byWord.set(w, rep)
  }

  // If a longer word uses insert (not a custom replace) and already contains a
  // shorter active word, breaking the shorter word breaks both; keeping the
  // longer word first would only split at its own midpoint and could leave the
  // shorter word intact on one side.
  const active = [...byWord.keys()]
  for (const w of active) {
    if (byWord.get(w) !== null) continue
    if (active.some((u) => u.length < w.length && w.includes(u))) {
      byWord.delete(w)
    }
  }

  if (byWord.size === 0 && !stripRe) return null

  let re = null
  let hasRe = null
  if (byWord.size > 0) {
    const list = [...byWord.keys()].sort((a, b) => b.length - a.length)
    const pattern = list.map(escapeRe).join("|")
    re = new RegExp(pattern, "gi")
    hasRe = new RegExp(pattern, "i")
  }
  return {
    re,
    hasRe,
    stripRe,
    rep(hit) {
      const rep = byWord.get(hit.toLowerCase())
      if (rep !== null && rep !== undefined) return rep
      const at = Math.max(1, Math.floor(hit.length / 2))
      return hit.slice(0, at) + ins + hit.slice(at)
    },
  }
}

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")

// looksBinary recognizes base64 data URIs and raw base64/base64url blobs (an
// image, a file): no text a model reads, and a break put inside it would
// corrupt it. Uses negated character classes for zero-allocation early exit,
// and rejects spaces or mid-string '=' so header/env/path lists are never
// mistaken for base64.
const DATA_URI_B64 = /^data:[^;,\s]{1,128}(?:;[^;,\s]{1,64})*;base64,/i
const NON_B64 = /[^A-Za-z0-9+/=\r\n]/
const NON_B64URL = /[^A-Za-z0-9_=-]/

function looksBinary(s) {
  if (s.length >= 20 && (s[0] === "d" || s[0] === "D")) {
    const m = DATA_URI_B64.exec(s)
    if (m) {
      const rest = s.slice(m[0].length)
      if (rest.length > 0 && (!NON_B64.test(rest) || !NON_B64URL.test(rest))) return true
    }
  }
  if (s.length < 256) return false
  if (!NON_B64.test(s)) {
    const eq = s.indexOf("=")
    return eq === -1 || eq >= s.length - 4
  }
  if (!NON_B64URL.test(s)) {
    const eq = s.indexOf("=")
    return eq === -1 || eq >= s.length - 2
  }
  return false
}

// stripSystemString removes lines matching stripRe from system/instructions
// text. Returns { text, removed }.
function stripSystemString(s, stripRe) {
  if (!stripRe || typeof s !== "string" || s === "" || !stripRe.test(s)) return { text: s, removed: 0 }
  const lines = s.split(/\r?\n/)
  const kept = []
  let removed = 0
  for (const line of lines) {
    if (stripRe.test(line)) removed++
    else kept.push(line)
  }
  if (removed === 0) return { text: s, removed: 0 }
  return { text: kept.join("\n"), removed }
}

// textBlocks rewrites the text of each block that has one. Blocks of images,
// audio, files and redacted thinking have none and are left as they are.
function textBlocks(list, sub) {
  if (!Array.isArray(list)) return
  for (const b of list) {
    if (b && typeof b === "object" && typeof b.text === "string") b.text = sub(b.text)
  }
}

// systemBlocks applies optional stripLines then sub to an array of text blocks
// (Anthropic system or Gemini systemInstruction.parts). If stripping empties a
// block completely, the block is dropped so no invalid empty text block is
// emitted; any cache_control on a dropped block is carried over to a neighbor.
function systemBlocks(list, sub, run) {
  if (!Array.isArray(list)) return false
  let dropped = false
  const kept = []
  let pendingCache = null
  for (const b of list) {
    if (!b || typeof b !== "object" || typeof b.text !== "string") {
      kept.push(b)
      continue
    }
    if (run.stripRe) {
      const r = stripSystemString(b.text, run.stripRe)
      if (r.removed > 0) {
        run.bump(r.removed)
        if (r.text.trim() === "") {
          dropped = true
          if (b.cache_control !== undefined) {
            if (kept.length > 0 && kept[kept.length - 1] && kept[kept.length - 1].cache_control === undefined) {
              kept[kept.length - 1].cache_control = b.cache_control
            } else {
              pendingCache = b.cache_control
            }
          }
          continue
        }
        b.text = r.text
      }
    }
    if (pendingCache !== null && b.cache_control === undefined) {
      b.cache_control = pendingCache
      pendingCache = null
    }
    b.text = sub(b.text)
    kept.push(b)
  }
  if (dropped) {
    list.length = 0
    for (const b of kept) list.push(b)
  }
  return dropped && list.length === 0
}

// deepStrings rewrites every string value below v, never a key: tool input and
// arguments are free JSON. Binary fields keep their own names (data, url...) but
// their bytes are not text and are passed through untouched.
function deepStrings(v, sub, depth) {
  if (depth > MAX_DEPTH) return v
  if (typeof v === "string") return sub(v)
  if (Array.isArray(v)) {
    for (let i = 0; i < v.length; i++) {
      const u = deepStrings(v[i], sub, depth + 1)
      if (u !== v[i]) v[i] = u
    }
    return v
  }
  if (v && typeof v === "object") {
    for (const k of Object.keys(v)) {
      const u = deepStrings(v[k], sub, depth + 1)
      if (u !== v[k]) v[k] = u
    }
    return v
  }
  return v
}

// jsonArgs rewrites the strings inside a tool call's arguments, which are a
// JSON text of their own. Its keys stay; when nothing matched the text is kept
// byte for byte, as the agent wrote it, with no JSON.parse overhead.
function jsonArgs(s, sub, run) {
  if (typeof s !== "string" || s === "" || !run.hasRe) return s
  if (!run.hasRe.test(s)) return s
  let v
  try {
    v = JSON.parse(s)
  } catch {
    return sub(s)
  }
  const before = run.count()
  v = deepStrings(v, sub, 0)
  return run.count() === before ? s : JSON.stringify(v)
}

// descriptions rewrites every "description" and "$comment" string at any depth
// of a tools or schema structure; schema keys, enum values and names are left
// as they are.
function descriptions(v, sub, depth) {
  if (depth > MAX_DEPTH) return
  if (Array.isArray(v)) {
    for (const x of v) descriptions(x, sub, depth + 1)
    return
  }
  if (!v || typeof v !== "object") return
  for (const k of Object.keys(v)) {
    const x = v[k]
    if ((k === "description" || k === "$comment") && typeof x === "string") {
      v[k] = sub(x)
    } else if (x && typeof x === "object") {
      descriptions(x, sub, depth + 1)
    }
  }
}

function hasTextMatch(list, hasRe) {
  if (!hasRe || !Array.isArray(list)) return false
  for (const b of list) {
    if (b && typeof b === "object" && typeof b.text === "string" && hasRe.test(b.text)) return true
  }
  return false
}

// anthropic: system (text or blocks), messages' own content and blocks: text
// (incl. citations), thinking, tool_use / server_tool_use / mcp_tool_use input,
// tool_result / server tool results, document (text/content), search_result,
// compaction. Binary images/documents, tool names, signatures and ids stay.
function anthropicText(body, sub, run) {
  if (typeof body.system === "string") {
    const r = stripSystemString(body.system, run.stripRe)
    if (r.removed > 0) {
      run.bump(r.removed)
      if (r.text.trim() === "") delete body.system
      else body.system = sub(r.text)
    } else {
      body.system = sub(body.system)
    }
  } else if (Array.isArray(body.system)) {
    if (systemBlocks(body.system, sub, run)) delete body.system
  }
  const msgs = Array.isArray(body.messages) ? body.messages : []
  for (const m of msgs) {
    if (!m || typeof m !== "object") continue
    if (typeof m.content === "string") {
      m.content = sub(m.content)
      continue
    }
    if (Array.isArray(m.content)) {
      anthropicBlocks(m.content, sub, run, 0)
    }
  }
  if (Array.isArray(body.tools)) {
    descriptions(body.tools, sub, 0)
    for (const t of body.tools) {
      if (t && typeof t === "object" && Array.isArray(t.input_examples)) {
        deepStrings(t.input_examples, sub, 0)
      }
    }
  }
}

function anthropicBlocks(list, sub, run, depth) {
  if (depth > MAX_DEPTH || !Array.isArray(list)) return
  let dropCount = 0
  const kept = []
  for (const b of list) {
    if (anthropicBlock(b, sub, run, depth)) {
      dropCount++
      continue
    }
    kept.push(b)
  }
  if (dropCount > 0) {
    if (kept.length > 0) {
      list.length = 0
      for (const b of kept) list.push(b)
      run.bump(dropCount)
    } else {
      // Never leave an assistant message with empty content: []; fall back to
      // cloaking thinking text when it is the sole block.
      for (const b of list) {
        if (b && b.type === "thinking" && typeof b.thinking === "string") {
          b.thinking = sub(b.thinking)
        }
      }
    }
  }
}

function anthropicBlock(b, sub, run, depth) {
  if (!b || typeof b !== "object" || depth > MAX_DEPTH) return false
  switch (b.type) {
    case "text":
      if (typeof b.text === "string") b.text = sub(b.text)
      if (Array.isArray(b.citations)) {
        for (const c of b.citations) {
          if (!c || typeof c !== "object") continue
          if (typeof c.cited_text === "string") c.cited_text = sub(c.cited_text)
          if (typeof c.document_title === "string") c.document_title = sub(c.document_title)
        }
      }
      return false
    case "thinking":
      if (run.thinking === "skip") return false
      if (run.thinking === "drop") {
        if (!run.hasRe) return false
        return (
          (typeof b.thinking === "string" && run.hasRe.test(b.thinking)) ||
          (typeof b.signature === "string" && run.hasRe.test(b.signature))
        )
      }
      if (typeof b.thinking === "string") b.thinking = sub(b.thinking)
      return false
    case "tool_use":
    case "server_tool_use":
    case "mcp_tool_use":
      b.input = deepStrings(b.input, sub, depth + 1)
      return false
    case "tool_result":
      if (typeof b.content === "string") b.content = sub(b.content)
      else if (Array.isArray(b.content)) anthropicBlocks(b.content, sub, run, depth + 1)
      return false
    case "document":
      if (typeof b.title === "string") b.title = sub(b.title)
      if (typeof b.context === "string") b.context = sub(b.context)
      if (b.source && typeof b.source === "object") {
        if (b.source.type === "text" && typeof b.source.data === "string") {
          b.source.data = sub(b.source.data)
        } else if (b.source.type === "content" && Array.isArray(b.source.content)) {
          anthropicBlocks(b.source.content, sub, run, depth + 1)
        }
      }
      return false
    case "search_result":
      if (typeof b.title === "string") b.title = sub(b.title)
      textBlocks(b.content, sub)
      return false
    case "compaction":
      if (typeof b.content === "string") b.content = sub(b.content)
      return false
    case "web_search_tool_result":
    case "web_fetch_tool_result":
    case "code_execution_tool_result":
    case "mcp_tool_result":
      if (typeof b.content === "string") {
        b.content = sub(b.content)
      } else if (Array.isArray(b.content)) {
        for (const x of b.content) {
          if (!x || typeof x !== "object") continue
          if (x.type === "text" || x.type === "document" || x.type === "search_result") {
            anthropicBlock(x, sub, run, depth + 1)
          } else {
            if (typeof x.title === "string") x.title = sub(x.title)
            if (typeof x.text === "string") x.text = sub(x.text)
            if (typeof x.stdout === "string") x.stdout = sub(x.stdout)
            if (typeof x.stderr === "string") x.stderr = sub(x.stderr)
          }
        }
      } else if (b.content && typeof b.content === "object") {
        const x = b.content
        if (typeof x.title === "string") x.title = sub(x.title)
        if (typeof x.text === "string") x.text = sub(x.text)
        if (typeof x.stdout === "string") x.stdout = sub(x.stdout)
        if (typeof x.stderr === "string") x.stderr = sub(x.stderr)
        if (Array.isArray(x.content)) {
          anthropicBlocks(x.content, sub, run, depth + 1)
        } else if (x.content && typeof x.content === "object") {
          anthropicBlock(x.content, sub, run, depth + 1)
        }
      }
      return false
  }
  return false
}

// chat: system, message content (text, refusal, thinking parts), assistant tool
// calls' arguments, reasoning_content / reasoning / reasoning_details, audio
// transcript, annotations, tools, legacy functions, response_format schema,
// prediction.
function chatText(body, sub, run) {
  if (typeof body.system === "string") {
    const r = stripSystemString(body.system, run.stripRe)
    if (r.removed > 0) {
      run.bump(r.removed)
      if (r.text.trim() === "") delete body.system
      else body.system = sub(r.text)
    } else {
      body.system = sub(body.system)
    }
  }
  const msgs = Array.isArray(body.messages) ? body.messages : []
  const keptMsgs = []
  let droppedMsgs = false
  for (const m of msgs) {
    if (!m || typeof m !== "object") {
      keptMsgs.push(m)
      continue
    }
    const isSys = m.role === "system" || m.role === "developer"
    if (typeof m.content === "string") {
      if (isSys && run.stripRe) {
        const r = stripSystemString(m.content, run.stripRe)
        if (r.removed > 0) {
          run.bump(r.removed)
          if (r.text.trim() === "") {
            m.content = ""
            droppedMsgs = true
            continue
          }
          m.content = r.text
        }
      }
      m.content = sub(m.content)
    } else if (Array.isArray(m.content)) {
      const keptParts = []
      let droppedThinking = 0
      let droppedSysParts = false
      for (const p of m.content) {
        if (!p || typeof p !== "object") {
          keptParts.push(p)
          continue
        }
        if (p.type === "thinking" && typeof p.thinking === "string") {
          if (run.thinking === "drop") {
            if (run.hasRe && (run.hasRe.test(p.thinking) || (typeof p.signature === "string" && run.hasRe.test(p.signature)))) {
              droppedThinking++
              continue
            }
          } else if (run.thinking === "cloak") {
            p.thinking = sub(p.thinking)
          }
        } else if (p.type === "refusal" && typeof p.refusal === "string") {
          p.refusal = sub(p.refusal)
        } else if (
          typeof p.text === "string" &&
          (p.type === undefined || p.type === "text" || p.type === "input_text" || p.type === "output_text" || p.type === "reasoning")
        ) {
          if (p.type === "reasoning" && run.thinking === "skip") {
            keptParts.push(p)
            continue
          }
          if (p.type === "reasoning" && run.thinking === "drop") {
            if (run.hasRe && run.hasRe.test(p.text)) {
              droppedThinking++
              continue
            }
          }
          if (isSys && run.stripRe) {
            const r = stripSystemString(p.text, run.stripRe)
            if (r.removed > 0) {
              run.bump(r.removed)
              if (r.text.trim() === "") {
                droppedSysParts = true
                continue
              }
              p.text = r.text
            }
          }
          p.text = sub(p.text)
        }
        keptParts.push(p)
      }
      if (droppedThinking > 0 || droppedSysParts) {
        if (keptParts.length > 0) {
          m.content = keptParts
          if (droppedThinking > 0) run.bump(droppedThinking)
        } else if (isSys) {
          m.content = ""
          droppedMsgs = true
          continue
        } else {
          // Never leave a non-system message with empty content: []; fall back
          // to cloaking the dropped thinking/reasoning parts.
          for (const p of m.content) {
            if (!p || typeof p !== "object") continue
            if (p.type === "thinking" && typeof p.thinking === "string") p.thinking = sub(p.thinking)
            else if (p.type === "reasoning" && typeof p.text === "string") p.text = sub(p.text)
          }
        }
      }
    }
    if (Array.isArray(m.tool_calls)) {
      for (const tc of m.tool_calls) {
        if (tc && tc.function && typeof tc.function.arguments === "string") {
          tc.function.arguments = jsonArgs(tc.function.arguments, sub, run)
        }
      }
    }
    if (m.function_call && typeof m.function_call.arguments === "string") {
      m.function_call.arguments = jsonArgs(m.function_call.arguments, sub, run)
    }
    chatReasoning(m, sub, run)
    if (typeof m.refusal === "string") m.refusal = sub(m.refusal)
    if (m.audio && typeof m.audio === "object" && typeof m.audio.transcript === "string") {
      m.audio.transcript = sub(m.audio.transcript)
    }
    if (Array.isArray(m.annotations)) {
      for (const a of m.annotations) {
        if (a && a.url_citation && typeof a.url_citation.title === "string") {
          a.url_citation.title = sub(a.url_citation.title)
        }
      }
    }
    keptMsgs.push(m)
  }
  if (droppedMsgs && keptMsgs.length > 0) {
    body.messages = keptMsgs
  }
  if (Array.isArray(body.tools)) descriptions(body.tools, sub, 0)
  if (Array.isArray(body.functions)) descriptions(body.functions, sub, 0)
  if (body.response_format && typeof body.response_format === "object" && body.response_format.json_schema) {
    descriptions(body.response_format.json_schema, sub, 0)
  }
  if (body.prediction && typeof body.prediction === "object") {
    if (typeof body.prediction.content === "string") body.prediction.content = sub(body.prediction.content)
    else textBlocks(body.prediction.content, sub)
  }
}

function chatReasoning(m, sub, run) {
  if (run.thinking === "skip") return
  for (const k of ["reasoning_content", "reasoning"]) {
    if (typeof m[k] !== "string") continue
    if (run.thinking === "drop") {
      if (run.hasRe && run.hasRe.test(m[k])) {
        delete m[k]
        run.bump(1)
      }
    } else {
      m[k] = sub(m[k])
    }
  }
  if (Array.isArray(m.reasoning_details)) {
    if (run.thinking === "drop") {
      const kept = []
      let dropped = 0
      for (const d of m.reasoning_details) {
        const hit =
          run.hasRe &&
          d &&
          typeof d === "object" &&
          ((typeof d.text === "string" && run.hasRe.test(d.text)) ||
            (typeof d.summary === "string" && run.hasRe.test(d.summary)) ||
            (typeof d.data === "string" && run.hasRe.test(d.data)))
        if (hit) dropped++
        else kept.push(d)
      }
      if (dropped > 0) {
        m.reasoning_details = kept
        run.bump(dropped)
      }
    } else {
      for (const d of m.reasoning_details) {
        if (!d || typeof d !== "object") continue
        if (typeof d.text === "string") d.text = sub(d.text)
        if (typeof d.summary === "string") d.summary = sub(d.summary)
      }
    }
  }
}

// responses: instructions, input (a string or items: messages' text/refusal,
// function_call arguments, custom_tool_call input, function_call_output output,
// reasoning summary/content, mcp_call error, mcp_list_tools, shell/search
// actions), tools, text.format schema.
function responsesText(body, sub, run) {
  if (typeof body.instructions === "string") {
    const r = stripSystemString(body.instructions, run.stripRe)
    if (r.removed > 0) {
      run.bump(r.removed)
      if (r.text.trim() === "") delete body.instructions
      else body.instructions = sub(r.text)
    } else {
      body.instructions = sub(body.instructions)
    }
  }
  if (typeof body.input === "string") {
    body.input = sub(body.input)
  } else if (Array.isArray(body.input)) {
    const input = body.input
    const kept = []
    let dropped = 0
    for (let i = 0; i < input.length; i++) {
      const it = input[i]
      if (typeof it === "string") {
        kept.push(sub(it))
        continue
      }
      if (!it || typeof it !== "object") {
        kept.push(it)
        continue
      }
      if (it.type === "reasoning") {
        if (run.thinking === "skip") {
          kept.push(it)
          continue
        }
        if (run.thinking === "drop") {
          const hit =
            run.hasRe &&
            (hasTextMatch(it.summary, run.hasRe) ||
              hasTextMatch(it.content, run.hasRe) ||
              (typeof it.encrypted_content === "string" && run.hasRe.test(it.encrypted_content)))
          if (hit) {
            dropped++
            continue
          }
          kept.push(it)
          continue
        }
        textBlocks(it.content, sub)
        textBlocks(it.summary, sub)
        kept.push(it)
        continue
      }
      if (typeof it.content === "string") {
        it.content = sub(it.content)
      } else {
        responseBlocks(it.content, sub)
        textBlocks(it.summary, sub)
      }
      if (typeof it.text === "string") it.text = sub(it.text)
      if (typeof it.arguments === "string") it.arguments = jsonArgs(it.arguments, sub, run)
      if (it.type === "custom_tool_call" && it.input !== undefined) {
        it.input = deepStrings(it.input, sub, 0)
      }
      if (typeof it.output === "string") it.output = sub(it.output)
      else responseBlocks(it.output, sub)
      if (typeof it.error === "string") it.error = sub(it.error)
      if (Array.isArray(it.tools)) descriptions(it.tools, sub, 0)
      if (it.action && typeof it.action === "object") {
        if (Array.isArray(it.action.command)) {
          for (let j = 0; j < it.action.command.length; j++) {
            if (typeof it.action.command[j] === "string") it.action.command[j] = sub(it.action.command[j])
          }
        }
        if (typeof it.action.query === "string") it.action.query = sub(it.action.query)
        if (Array.isArray(it.action.queries)) {
          for (let j = 0; j < it.action.queries.length; j++) {
            if (typeof it.action.queries[j] === "string") it.action.queries[j] = sub(it.action.queries[j])
          }
        }
      }
      kept.push(it)
    }
    if (dropped > 0) {
      if (kept.length > 0) {
        body.input = kept
        run.bump(dropped)
      } else {
        for (const it of input) {
          if (it && typeof it === "object" && it.type === "reasoning") {
            textBlocks(it.content, sub)
            textBlocks(it.summary, sub)
          }
        }
      }
    } else {
      for (let i = 0; i < input.length; i++) input[i] = kept[i]
    }
  }
  if (Array.isArray(body.tools)) descriptions(body.tools, sub, 0)
  if (body.text && typeof body.text === "object" && body.text.format && typeof body.text.format === "object") {
    descriptions(body.text.format, sub, 0)
  }
}

function responseBlocks(list, sub) {
  if (!Array.isArray(list)) return
  for (const b of list) {
    if (!b || typeof b !== "object") continue
    if (typeof b.text === "string") b.text = sub(b.text)
    if (b.type === "refusal" && typeof b.refusal === "string") b.refusal = sub(b.refusal)
  }
}

// gemini: systemInstruction's parts, contents' parts (text, functionCall.args,
// functionResponse.response/parts, executableCode, codeExecutionResult), tools,
// generationConfig responseSchema. inlineData and fileData are binary and
// skipped.
function geminiText(body, sub, run) {
  for (const k of ["systemInstruction", "system_instruction"]) {
    const s = body[k]
    if (typeof s === "string") {
      const r = stripSystemString(s, run.stripRe)
      if (r.removed > 0) {
        run.bump(r.removed)
        if (r.text.trim() === "") delete body[k]
        else body[k] = sub(r.text)
      } else {
        body[k] = sub(s)
      }
    } else if (s && typeof s === "object" && Array.isArray(s.parts)) {
      if (systemBlocks(s.parts, sub, run)) delete body[k]
    }
  }
  const contents = Array.isArray(body.contents) ? body.contents : []
  for (const c of contents) {
    if (!c || !Array.isArray(c.parts)) continue
    const kept = []
    let dropped = 0
    for (const p of c.parts) {
      if (!p || typeof p !== "object") {
        kept.push(p)
        continue
      }
      if (p.thought === true) {
        if (run.thinking === "skip") {
          kept.push(p)
          continue
        }
        if (run.thinking === "drop") {
          const sig = typeof p.thoughtSignature === "string" ? p.thoughtSignature : typeof p.thought_signature === "string" ? p.thought_signature : ""
          const hit = run.hasRe && ((typeof p.text === "string" && run.hasRe.test(p.text)) || (sig !== "" && run.hasRe.test(sig)))
          if (hit) {
            dropped++
            continue
          }
          kept.push(p)
          continue
        }
      }
      if (typeof p.text === "string") p.text = sub(p.text)
      for (const fk of ["functionCall", "function_call"]) {
        if (p[fk] && typeof p[fk] === "object" && p[fk].args !== undefined) {
          p[fk].args = deepStrings(p[fk].args, sub, 0)
        }
      }
      for (const rk of ["functionResponse", "function_response"]) {
        if (p[rk] && typeof p[rk] === "object") {
          if (p[rk].response !== undefined) p[rk].response = deepStrings(p[rk].response, sub, 0)
          textBlocks(p[rk].parts, sub)
        }
      }
      for (const ek of ["executableCode", "executable_code"]) {
        if (p[ek] && typeof p[ek] === "object" && typeof p[ek].code === "string") {
          p[ek].code = sub(p[ek].code)
        }
      }
      for (const ck of ["codeExecutionResult", "code_execution_result"]) {
        if (p[ck] && typeof p[ck] === "object" && typeof p[ck].output === "string") {
          p[ck].output = sub(p[ck].output)
        }
      }
      kept.push(p)
    }
    if (dropped > 0) {
      if (kept.length > 0) {
        c.parts = kept
        run.bump(dropped)
      } else {
        for (const p of c.parts) {
          if (p && p.thought === true && typeof p.text === "string") p.text = sub(p.text)
        }
      }
    }
  }
  if (Array.isArray(body.tools)) descriptions(body.tools, sub, 0)
  for (const gk of ["generationConfig", "generation_config"]) {
    const g = body[gk]
    if (!g || typeof g !== "object") continue
    for (const sk of ["responseSchema", "response_schema", "responseJsonSchema", "response_json_schema"]) {
      if (g[sk] && typeof g[sk] === "object") descriptions(g[sk], sub, 0)
    }
  }
}
