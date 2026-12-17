import test from "node:test"
import assert from "node:assert/strict"
import { onProvider } from "../veil.middleware.js"

const ZW = "\u200b"
const WORDS = ["cch", "cc_version", "cc_entrypoint", "x-anthropic-billing-header"]
const OPTS = { targets: ["my-relay"], words: WORDS, insert: ZW }
const ctx = (over = {}) => ({
  options: OPTS,
  protocol: "anthropic",
  provider: { id: "my-relay", model: "example-model" },
  ...over,
})

// what cloak() makes of a match: the separator goes inside, keeping its case
const clo = (s, insert = ZW) => {
  const at = Math.max(1, Math.floor(s.length / 2))
  return s.slice(0, at) + insert + s.slice(at)
}

// every string value below v (keys are not values)
function values(v, out = []) {
  if (typeof v === "string") out.push(v)
  else if (Array.isArray(v)) for (const x of v) values(x, out)
  else if (v && typeof v === "object") for (const k of Object.keys(v)) values(v[k], out)
  return out
}

function assertClean(body, words = WORDS, exempt = []) {
  const skip = new Set(exempt)
  for (const s of values(body)) {
    if (skip.has(s)) continue
    for (const w of words) {
      assert.ok(!s.toLowerCase().includes(w), `still carries ${w}: ${s.slice(0, 90)}`)
    }
  }
}

test("anthropic: system, text, thinking, tool input, tool result, tool descriptions", () => {
  const body = {
    model: "my-relay/example-model",
    system: [
      { type: "text", text: "the block x-anthropic-billing-header and cch=00000; are here" },
      { type: "text", text: "hello unchanged" },
    ],
    messages: [
      { role: "user", content: "please keep the CCH value and cc_version inside" },
      {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "reason about cc_entrypoint", signature: "sig-cch-keep" },
          { type: "text", text: "answer about cc_version and x-anthropic-billing-header" },
          {
            type: "tool_use",
            id: "toolu_1",
            name: "cch_tool",
            input: { path: "a/b", body: "write cch and cc_entrypoint here", nested: { deep: ["x-anthropic-billing-header"] } },
          },
          { type: "server_tool_use", id: "srv_1", name: "web_search", input: { query: "cc_version" } },
        ],
      },
      {
        role: "user",
        content: [
          { type: "tool_result", tool_use_id: "toolu_1", content: "file text has cch in it" },
          {
            type: "tool_result",
            tool_use_id: "toolu_2",
            content: [
              { type: "text", text: "and cc_entrypoint again" },
              { type: "image", source: { type: "base64", media_type: "image/png", data: "iVBORw0KGgoAAAANSUhEUg==" } },
            ],
          },
          { type: "text", text: "next turn" },
        ],
      },
    ],
    tools: [
      {
        name: "read",
        description: "reads a file, cch is not special",
        input_schema: {
          type: "object",
          properties: {
            path: { type: "string", description: "the path to read (cc_version placeholder)" },
            mode: { type: "string", enum: ["cch", "fast"] },
          },
        },
      },
    ],
  }
  const out = onProvider(body, ctx())
  assert.equal(out, body)
  // binary/textual fields that are deliberately not text: signature, tool
  // name, schema enum
  assertClean(out, WORDS, ["sig-cch-keep", "cch_tool", "cch"])
  assert.ok(out.system[0].text.includes(clo("x-anthropic-billing-header")))
  assert.ok(out.system[0].text.includes(clo("cch") + "=00000;"))
  assert.equal(out.system[1].text, "hello unchanged")
  assert.ok(out.messages[0].content.includes(clo("CCH")))
  assert.ok(out.messages[0].content.includes(clo("cc_version")))
  assert.equal(out.model, "my-relay/example-model")
  assert.equal(out.messages[1].content[0].signature, "sig-cch-keep") // signature is not text
  assert.equal(out.messages[1].content[2].name, "cch_tool") // tool names are not text
  assert.equal(out.messages[1].content[2].input.path, "a/b")
  assert.ok(out.messages[1].content[2].input.body.includes(clo("cch")))
  assert.ok(out.messages[1].content[2].input.body.includes(clo("cc_entrypoint")))
  assert.deepEqual(out.messages[1].content[2].input.nested.deep, [clo("x-anthropic-billing-header")])
  assert.ok(out.messages[2].content[0].content.includes(clo("cch")))
  assert.ok(out.messages[2].content[1].content[0].text.includes(clo("cc_entrypoint")))
  assert.equal(out.messages[2].content[1].content[1].source.data, "iVBORw0KGgoAAAANSUhEUg==")
  assert.ok(out.tools[0].description.includes(clo("cch")))
  assert.ok(out.tools[0].input_schema.properties.path.description.includes(clo("cc_version")))
  assert.deepEqual(out.tools[0].input_schema.properties.mode.enum, ["cch", "fast"]) // enums stay exact
})

test("only the providers named in targets are changed", () => {
  const body = { model: "m", messages: [{ role: "user", content: "cch" }] }
  assert.equal(onProvider(body, ctx({ provider: { id: "openai" } })), undefined)
  assert.equal(body.messages[0].content, "cch")
  // an origin substring also names a provider
  const other = { model: "m", messages: [{ role: "user", content: "cch" }] }
  const o = { ...OPTS, targets: ["relay.example.com"] }
  assert.equal(onProvider(other, ctx({ options: o, provider: { id: "relay-x", origin: "https://relay.example.com" } })), other)
  assertClean(other)
  // and a provider with no origin and another id is not it
  const third = { model: "m", messages: [{ role: "user", content: "cch" }] }
  assert.equal(onProvider(third, ctx({ options: o, provider: { id: "relay-x" } })), undefined)
})

test("no targets, or no words, means nothing is changed", () => {
  const body = { model: "m", messages: [{ role: "user", content: "cch" }] }
  assert.equal(onProvider(body, ctx({ options: { ...OPTS, targets: [] } })), undefined)
  assert.equal(onProvider(body, ctx({ options: { ...OPTS, words: [] } })), undefined)
  assert.equal(onProvider(body, ctx({ options: undefined })), undefined)
  assert.equal(body.messages[0].content, "cch")
})

test("a body without a listed word comes back untouched (undefined)", () => {
  const body = { model: "m", system: "hello", messages: [{ role: "user", content: "plain text" }] }
  assert.equal(onProvider(body, ctx()), undefined)
  assert.equal(body.messages[0].content, "plain text")
})

test("chat: content parts, tool call arguments JSON, reasoning_content, tool descriptions", () => {
  const args = JSON.stringify({ path: "a/b", note: "the CCH and cc_entrypoint", count: 2 })
  const body = {
    model: "my-relay/example-model",
    messages: [
      { role: "system", content: "system text with cc_version" },
      { role: "user", content: "plain string with cch" },
      {
        role: "user",
        content: [
          { type: "text", text: "array text with x-anthropic-billing-header" },
          { type: "image_url", image_url: { url: "data:image/png;base64,AAAAcchAAAA" } },
        ],
      },
      {
        role: "assistant",
        content: null,
        reasoning_content: "thought about cc_entrypoint",
        tool_calls: [{ id: "call_1", type: "function", function: { name: "write", arguments: args } }],
      },
      { role: "tool", tool_call_id: "call_1", content: "result with cch" },
    ],
    tools: [{ type: "function", function: { name: "write", description: "writes (cc_version)", parameters: { type: "object", properties: { note: { type: "string", description: "a note about cch" } } } } }],
  }
  const out = onProvider(body, ctx({ protocol: "chat" }))
  assert.equal(out, body)
  assertClean(out, WORDS, ["data:image/png;base64,AAAAcchAAAA"])
  assert.ok(out.messages[1].content.includes(clo("cch")))
  assert.ok(out.messages[2].content[0].text.includes(clo("x-anthropic-billing-header")))
  assert.ok(out.messages[3].reasoning_content.includes(clo("cc_entrypoint")))
  const parsed = JSON.parse(out.messages[3].tool_calls[0].function.arguments)
  assert.equal(parsed.count, 2)
  assert.equal(parsed.path, "a/b")
  assert.ok(parsed.note.includes(clo("CCH")))
  assert.equal(out.messages[2].content[1].image_url.url, "data:image/png;base64,AAAAcchAAAA") // image untouched
  assert.ok(out.tools[0].function.description.includes(clo("cc_version")))
  assert.ok(out.tools[0].function.parameters.properties.note.description.includes(clo("cch")))
})

test("responses: instructions, input items, function calls, tools", () => {
  const body = {
    model: "my-relay/example-model",
    instructions: "instructions with cch",
    input: [
      { type: "message", role: "user", content: [{ type: "input_text", text: "ask about cc_version" }] },
      { type: "message", role: "assistant", content: [{ type: "output_text", text: "say x-anthropic-billing-header" }] },
      { type: "function_call", call_id: "c1", name: "write", arguments: JSON.stringify({ body: "cc_entrypoint here" }) },
      { type: "function_call_output", call_id: "c1", output: "output with cch" },
      { type: "message", role: "user", content: "a string content with cc_entrypoint" },
    ],
    tools: [
      { type: "function", name: "write", description: "writes (cch)", parameters: { type: "object", properties: { x: { type: "string", description: "cc_version" } } } },
    ],
  }
  const out = onProvider(body, ctx({ protocol: "responses" }))
  assert.equal(out, body)
  assertClean(out)
  assert.ok(out.instructions.includes(clo("cch")))
  assert.ok(out.input[0].content[0].text.includes(clo("cc_version")))
  const args = JSON.parse(out.input[2].arguments)
  assert.ok(args.body.includes(clo("cc_entrypoint")))
  assert.ok(out.input[3].output.includes(clo("cch")))
  assert.ok(out.input[4].content.includes(clo("cc_entrypoint")))
  assert.ok(out.tools[0].description.includes(clo("cch")))
})

test("responses: a string input", () => {
  const body = { model: "m", input: "hello cch", instructions: "i" }
  const out = onProvider(body, ctx({ protocol: "responses" }))
  assert.equal(out, body)
  assertClean(out)
})

test("gemini: systemInstruction, contents text, functionCall args, functionResponse", () => {
  const body = {
    systemInstruction: { parts: [{ text: "system with cch" }, { text: "fine" }] },
    contents: [
      { role: "user", parts: [{ text: "ask cc_entrypoint" }] },
      {
        role: "model",
        parts: [
          { functionCall: { name: "write", args: { path: "a", body: "cc_version and cch" } } },
          { text: "thought with x-anthropic-billing-header", thought: true },
          { inlineData: { mimeType: "image/png", data: "AAAAcchAAAA" } },
        ],
      },
      { role: "user", parts: [{ functionResponse: { name: "write", response: { text: "done cch" } } }] },
    ],
    tools: [{ functionDeclarations: [{ name: "write", description: "writes (cch)", parameters: { type: "object", properties: { body: { type: "string", description: "cc_version" } } } }] }],
  }
  const out = onProvider(body, ctx({ protocol: "gemini" }))
  assert.equal(out, body)
  assertClean(out, WORDS, ["AAAAcchAAAA"])
  assert.ok(out.systemInstruction.parts[0].text.includes(clo("cch")))
  assert.equal(out.systemInstruction.parts[1].text, "fine")
  assert.ok(out.contents[0].parts[0].text.includes(clo("cc_entrypoint")))
  assert.ok(JSON.stringify(out.contents[1].parts[0].functionCall.args).includes(clo("cch")))
  assert.ok(out.contents[1].parts[1].text.includes(clo("x-anthropic-billing-header")))
  assert.equal(out.contents[1].parts[2].inlineData.data, "AAAAcchAAAA")
  assert.ok(out.contents[2].parts[0].functionResponse.response.text.includes(clo("cch")))
  assert.ok(out.tools[0].functionDeclarations[0].description.includes(clo("cch")))
})

test("insert can be a visible separator, and replace maps one word to something else", () => {
  const body = { model: "m", messages: [{ role: "user", content: "cch and cc_version" }] }
  const o = { ...OPTS, insert: "-" }
  assert.equal(onProvider(body, ctx({ options: o })), body)
  assert.equal(body.messages[0].content, clo("cch", "-") + " and " + clo("cc_version", "-"))
  const body2 = { model: "m", messages: [{ role: "user", content: "cch and cc_version and cch" }] }
  const o2 = { ...OPTS, replace: { cch: "c-c-h" } }
  assert.equal(onProvider(body2, ctx({ options: o2 })), body2)
  assert.equal(body2.messages[0].content, "c-c-h and " + clo("cc_version") + " and c-c-h")
})

test("a replacement that still holds a listed word is not used", () => {
  const body = { model: "m", messages: [{ role: "user", content: "cch" }] }
  const o = { ...OPTS, replace: { cch: "x-cch-y" } }
  assert.equal(onProvider(body, ctx({ options: o })), body)
  assert.equal(body.messages[0].content, clo("cch"))
})

test("nested and overlapping words leave no listed word intact; longest replace wins", () => {
  // When both words use insert, breaking the shorter word breaks both without
  // leaving the shorter word intact on one side of the longer word's midpoint.
  const words = ["x-anthropic", "x-anthropic-billing-header"]
  const body = { model: "m", messages: [{ role: "user", content: "X-Anthropic-Billing-Header" }] }
  const o = { ...OPTS, words }
  assert.equal(onProvider(body, ctx({ options: o })), body)
  assertClean(body, words)
  assert.equal(body.messages[0].content, clo("X-Anthropic") + "-Billing-Header")

  // When the longer word has a custom replace, longest word wins.
  const bodyRep = { model: "m", messages: [{ role: "user", content: "X-Anthropic-Billing-Header" }] }
  const oRep = { ...OPTS, words, replace: { "x-anthropic-billing-header": "billing-hdr" } }
  assert.equal(onProvider(bodyRep, ctx({ options: oRep })), bodyRep)
  assertClean(bodyRep, words)
  assert.equal(bodyRep.messages[0].content, "billing-hdr")

  // Partially overlapping words are both broken across passes.
  const overlapWords = ["cch", "chx"]
  const bodyOv = { model: "m", messages: [{ role: "user", content: "prefix cchx suffix" }] }
  assert.equal(onProvider(bodyOv, ctx({ options: { ...OPTS, words: overlapWords } })), bodyOv)
  assertClean(bodyOv, overlapWords)

  // An insert that would still contain the word is ignored rather than looping.
  const bodyBadIns = { model: "m", messages: [{ role: "user", content: "cch" }] }
  assert.equal(onProvider(bodyBadIns, ctx({ options: { ...OPTS, words: ["cch"], insert: "c" } })), undefined)
  assert.equal(bodyBadIns.messages[0].content, "cch")
})

test("a base64-looking blob or data URI is not touched, but long plain text is", () => {
  const blob = "QUJD".repeat(80) + "cch" + "REVG".repeat(20) // > 256 chars, base64 alphabet
  const urlBlob = "QUJD_abc-123".repeat(24) + "cch" + "REVG_xyz-789".repeat(8) // > 256 chars, base64url
  const dataUri = "data:image/png;base64,AAAAcchAAAA=="
  const body = {
    model: "m",
    messages: [
      { role: "user", content: [{ type: "text", text: blob }, { type: "text", text: urlBlob }] },
      { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "img", input: { src: dataUri } }] },
    ],
  }
  assert.equal(onProvider(body, ctx()), undefined)
  assert.equal(body.messages[0].content[0].text, blob)
  assert.equal(body.messages[0].content[1].text, urlBlob)
  assert.equal(body.messages[1].content[0].input.src, dataUri)

  // Plain text >= 256 chars with only spaces, key=value, paths and headers must NOT be skipped.
  const headerDump =
    "x-anthropic-billing-header cc_version=2026 cc_entrypoint=cli cch=00000 " +
    "path/to/file_one path/to/file_two key_a=val_1 key_b=val_2 ".repeat(5)
  assert.ok(headerDump.length >= 256)
  // Prose that starts with a data URI prefix followed by text must still be cloaked.
  const mixed = "data:image/png;base64,AAAA please inspect cch here"
  const bodyText = {
    model: "m",
    messages: [
      { role: "user", content: headerDump },
      { role: "user", content: mixed },
    ],
  }
  assert.equal(onProvider(bodyText, ctx()), bodyText)
  assertClean(bodyText)
})

test("tool input keys are not renamed (they are not text)", () => {
  const body = {
    model: "m",
    messages: [{ role: "assistant", content: [{ type: "tool_use", id: "t", name: "x", input: { cch: "value", other: "cch in value" } }] }],
  }
  const out = onProvider(body, ctx())
  assert.equal(out, body)
  assert.equal(out.messages[0].content[0].input.cch, "value")
  assert.ok(out.messages[0].content[0].input.other.includes(clo("cch")))
})

test("jsonArgs: top-level JSON string, key-only match preserves bytes, unmatched skips JSON.parse", () => {
  const keyOnly = '{  "cch" :  "safe" }'
  const bigIntUnmatched = '{"id": 9007199254740993, "note": "plain"}'
  const body = {
    model: "m",
    messages: [
      {
        role: "assistant",
        content: null,
        tool_calls: [
          { id: "c1", type: "function", function: { name: "a", arguments: keyOnly } },
          { id: "c2", type: "function", function: { name: "b", arguments: bigIntUnmatched } },
        ],
      },
    ],
  }
  assert.equal(onProvider(body, ctx({ protocol: "chat" })), undefined)
  assert.equal(body.messages[0].tool_calls[0].function.arguments, keyOnly)
  assert.equal(body.messages[0].tool_calls[1].function.arguments, bigIntUnmatched)

  // Top-level JSON string argument must still be cloaked and valid JSON.
  const bodyStr = {
    model: "m",
    messages: [
      {
        role: "assistant",
        content: null,
        tool_calls: [{ id: "c3", type: "function", function: { name: "a", arguments: '"hello cch"' } }],
      },
    ],
  }
  assert.equal(onProvider(bodyStr, ctx({ protocol: "chat" })), bodyStr)
  assert.equal(JSON.parse(bodyStr.messages[0].tool_calls[0].function.arguments), "hello " + clo("cch"))
})

test("anthropic: document, search_result, citations, mcp/server tool blocks, compaction, input_examples", () => {
  const body = {
    model: "m",
    messages: [
      {
        role: "user",
        content: [
          {
            type: "document",
            title: "doc about cch",
            context: "ctx cc_version",
            source: { type: "text", media_type: "text/plain", data: "body with cc_entrypoint" },
          },
          {
            type: "document",
            title: "nested doc",
            source: { type: "content", content: [{ type: "text", text: "nested x-anthropic-billing-header" }] },
          },
          {
            type: "document",
            source: { type: "base64", media_type: "application/pdf", data: "JVBERi0cchAAA=" },
          },
          {
            type: "search_result",
            title: "hit cch",
            source: "https://example.com/cch",
            content: [{ type: "text", text: "snippet cc_version" }],
          },
          {
            type: "tool_result",
            tool_use_id: "t1",
            content: [
              { type: "document", title: "res doc cch", source: { type: "text", media_type: "text/plain", data: "res body cch" } },
            ],
          },
        ],
      },
      {
        role: "assistant",
        content: [
          {
            type: "text",
            text: "cited answer",
            citations: [{ type: "char_location", cited_text: "quoted cch", document_title: "title cc_version" }],
          },
          { type: "mcp_tool_use", id: "m1", name: "mcp", input: { arg: "cc_entrypoint" } },
          { type: "web_search_tool_result", tool_use_id: "ws1", content: [{ title: "web cch", encrypted_content: "enc-cch-keep" }] },
          { type: "code_execution_tool_result", tool_use_id: "ce1", content: { stdout: "out cch", stderr: "err cc_version" } },
          { type: "mcp_tool_result", tool_use_id: "m1", content: [{ type: "text", text: "mcp res cch" }] },
          { type: "compaction", content: "summary with x-anthropic-billing-header" },
        ],
      },
    ],
    tools: [
      {
        name: "f",
        description: "desc",
        input_schema: { type: "object", $comment: "schema note cch" },
        input_examples: [{ q: "example cc_version" }],
      },
    ],
  }
  const out = onProvider(body, ctx({ protocol: "anthropic" }))
  assert.equal(out, body)
  assertClean(out, WORDS, ["JVBERi0cchAAA=", "https://example.com/cch", "enc-cch-keep"])
  assert.equal(out.messages[0].content[2].source.data, "JVBERi0cchAAA=")
  assert.equal(out.messages[1].content[2].content[0].encrypted_content, "enc-cch-keep")
  assert.ok(out.tools[0].input_schema.$comment.includes(clo("cch")))
  assert.ok(out.tools[0].input_examples[0].q.includes(clo("cc_version")))
})

test("chat: refusal parts, reasoning variants, audio transcript, annotations, functions, response_format, prediction", () => {
  const body = {
    model: "m",
    messages: [
      {
        role: "assistant",
        content: [
          { type: "refusal", refusal: "refuse cch" },
          { type: "thinking", thinking: "think cc_version" },
          { type: "reasoning", text: "reason cc_entrypoint" },
        ],
        reasoning: "alt reasoning cch",
        reasoning_details: [{ text: "detail cch", summary: "sum cc_version" }],
        audio: { id: "a1", transcript: "spoken x-anthropic-billing-header" },
        annotations: [{ type: "url_citation", url_citation: { url: "https://ex.com/cch", title: "cite cch" } }],
      },
    ],
    functions: [{ name: "legacy", description: "legacy cch", parameters: { type: "object", properties: { a: { description: "cc_version" } } } }],
    response_format: {
      type: "json_schema",
      json_schema: {
        name: "cch_schema",
        description: "format cch",
        schema: { type: "object", properties: { x: { type: "string", description: "field cc_entrypoint" } } },
      },
    },
    prediction: { type: "content", content: "predicted cch" },
  }
  const out = onProvider(body, ctx({ protocol: "chat" }))
  assert.equal(out, body)
  assertClean(out, WORDS, ["https://ex.com/cch", "cch_schema"])
  assert.equal(out.response_format.json_schema.name, "cch_schema")
})

test("responses: custom_tool_call, shell/search actions, mcp items, refusal, text.format schema", () => {
  const body = {
    model: "m",
    input: [
      { type: "message", role: "assistant", content: [{ type: "refusal", refusal: "no cch" }] },
      { type: "custom_tool_call", call_id: "c1", name: "patch", input: "diff with cc_version" },
      { type: "local_shell_call", call_id: "c2", action: { type: "exec", command: ["grep", "cch", "src/"] } },
      { type: "web_search_call", action: { type: "search", query: "cc_entrypoint", queries: ["x-anthropic-billing-header"] } },
      { type: "mcp_call", id: "m1", error: "failed on cch" },
      { type: "mcp_list_tools", tools: [{ name: "t", description: "mcp desc cch" }] },
    ],
    text: {
      format: {
        type: "json_schema",
        name: "cch_out",
        schema: { type: "object", properties: { k: { type: "string", description: "out cc_version" } } },
      },
    },
  }
  const out = onProvider(body, ctx({ protocol: "responses" }))
  assert.equal(out, body)
  assertClean(out, WORDS, ["cch_out"])
  assert.equal(out.text.format.name, "cch_out")
})

test("gemini: snake_case function calls, functionResponse.parts, executableCode, codeExecutionResult, responseSchema", () => {
  const body = {
    system_instruction: { parts: [{ text: "sys cch" }] },
    contents: [
      {
        role: "model",
        parts: [
          { function_call: { name: "run", args: { body: "cc_version" } } },
          { executableCode: { language: "PYTHON", code: "print('cch')" } },
          { executable_code: { language: "PYTHON", code: "print('cc_entrypoint')" } },
        ],
      },
      {
        role: "user",
        parts: [
          { function_response: { name: "run", response: { msg: "cch" }, parts: [{ text: "part cc_version" }] } },
          { codeExecutionResult: { outcome: "OUTCOME_OK", output: "out x-anthropic-billing-header" } },
          { code_execution_result: { outcome: "OUTCOME_OK", output: "out2 cch" } },
        ],
      },
    ],
    generationConfig: {
      responseSchema: { type: "OBJECT", properties: { a: { type: "STRING", description: "schema cch" } } },
    },
    generation_config: {
      response_json_schema: { type: "object", properties: { b: { type: "string", description: "schema2 cc_version" } } },
    },
  }
  const out = onProvider(body, ctx({ protocol: "gemini" }))
  assert.equal(out, body)
  assertClean(out)
})

test("thinking modes: drop avoids invalidating signed thinking; skip leaves thinking untouched", () => {
  // Anthropic drop: drops thinking block whose text OR signature matches, keeps clean thinking block.
  const bodyDrop = {
    model: "m",
    messages: [
      {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "clean thought", signature: "sig-ok" },
          { type: "thinking", thinking: "contains cc_entrypoint", signature: "sig-1" },
          { type: "thinking", thinking: "clean text", signature: "sig-cch-hit" },
          { type: "text", text: "final answer with cch" },
        ],
      },
    ],
  }
  const outDrop = onProvider(bodyDrop, ctx({ options: { ...OPTS, thinking: "drop" } }))
  assert.equal(outDrop, bodyDrop)
  assert.equal(outDrop.messages[0].content.length, 2)
  assert.equal(outDrop.messages[0].content[0].thinking, "clean thought")
  assert.equal(outDrop.messages[0].content[0].signature, "sig-ok")
  assert.ok(outDrop.messages[0].content[1].text.includes(clo("cch")))
  assertClean(outDrop)

  // Anthropic skip: leaves thinking untouched.
  const bodySkip = {
    model: "m",
    messages: [{ role: "assistant", content: [{ type: "thinking", thinking: "keep cch", signature: "sig" }] }],
  }
  assert.equal(onProvider(bodySkip, ctx({ options: { ...OPTS, thinking: "skip" } })), undefined)
  assert.equal(bodySkip.messages[0].content[0].thinking, "keep cch")

  // Gemini drop: drops matching thought part (including thoughtSignature match).
  const bodyGem = {
    contents: [
      {
        role: "model",
        parts: [
          { text: "thought cch", thought: true, thoughtSignature: "ok" },
          { text: "thought ok", thought: true, thoughtSignature: "sig-cch" },
          { text: "answer" },
        ],
      },
    ],
  }
  assert.equal(onProvider(bodyGem, ctx({ protocol: "gemini", options: { ...OPTS, thinking: "drop" } })), bodyGem)
  assert.equal(bodyGem.contents[0].parts.length, 1)
  assert.equal(bodyGem.contents[0].parts[0].text, "answer")

  // Chat & Responses drop.
  const bodyChat = {
    model: "m",
    messages: [{ role: "assistant", content: "ok", reasoning_content: "think cch", reasoning: "alt cc_version" }],
  }
  assert.equal(onProvider(bodyChat, ctx({ protocol: "chat", options: { ...OPTS, thinking: "drop" } })), bodyChat)
  assert.equal(bodyChat.messages[0].reasoning_content, undefined)
  assert.equal(bodyChat.messages[0].reasoning, undefined)

  const bodyResp = {
    model: "m",
    input: [
      { type: "reasoning", summary: [{ type: "summary_text", text: "sum cch" }], encrypted_content: "enc" },
      { type: "message", role: "user", content: "hi" },
    ],
  }
  assert.equal(onProvider(bodyResp, ctx({ protocol: "responses", options: { ...OPTS, thinking: "drop" } })), bodyResp)
  assert.equal(bodyResp.input.length, 1)
  assert.equal(bodyResp.input[0].type, "message")
})

test("stripLines: removes matching system lines, drops empty blocks, preserves cache_control", () => {
  const o = { ...OPTS, stripLines: ["x-anthropic-billing-header"] }
  const body = {
    model: "m",
    system: [
      {
        type: "text",
        text: "x-anthropic-billing-header: cc_version=2.1; cc_entrypoint=cli; cch=abcde;",
        cache_control: { type: "ephemeral" },
      },
      { type: "text", text: "You are helpful.\nx-anthropic-billing-header: extra\nKeep this line." },
    ],
    messages: [{ role: "user", content: "hello" }],
  }
  assert.equal(onProvider(body, ctx({ options: o })), body)
  assert.equal(body.system.length, 1)
  assert.equal(body.system[0].text, "You are helpful.\nKeep this line.")
  assert.deepEqual(body.system[0].cache_control, { type: "ephemeral" })
  assertClean(body)

  // Works even when words is empty (strip-only mode).
  const bodyStripOnly = {
    model: "m",
    instructions: "x-anthropic-billing-header: cc_version=2.1;\nFollow instructions.",
    input: "hi",
  }
  const oStripOnly = { targets: ["my-relay"], words: [], stripLines: ["x-anthropic-billing-header"] }
  assert.equal(onProvider(bodyStripOnly, ctx({ protocol: "responses", options: oStripOnly })), bodyStripOnly)
  assert.equal(bodyStripOnly.instructions, "Follow instructions.")

  // Chat system message stripped cleanly; Gemini systemInstruction block dropped if emptied.
  const bodyChat = {
    model: "m",
    messages: [
      { role: "system", content: "x-anthropic-billing-header: cch=1;" },
      { role: "user", content: "hi" },
    ],
  }
  assert.equal(onProvider(bodyChat, ctx({ protocol: "chat", options: o })), bodyChat)
  assert.equal(bodyChat.messages.length, 1)
  assert.equal(bodyChat.messages[0].role, "user")

  const bodyGem = {
    systemInstruction: { parts: [{ text: "x-anthropic-billing-header: cch=1;" }] },
    contents: [{ role: "user", parts: [{ text: "hi" }] }],
  }
  assert.equal(onProvider(bodyGem, ctx({ protocol: "gemini", options: o })), bodyGem)
  assert.equal(bodyGem.systemInstruction, undefined)
})

test("rules: per-provider configuration with top-level defaults", () => {
  const o = {
    insert: ZW,
    rules: [
      { targets: ["my-relay"], words: ["cch"], insert: "-" },
      { targets: ["relay-b.example"], words: ["secret_word"] },
    ],
  }
  const b1 = { model: "m", messages: [{ role: "user", content: "cch secret_word" }] }
  assert.equal(onProvider(b1, ctx({ options: o, provider: { id: "my-relay" } })), b1)
  assert.equal(b1.messages[0].content, clo("cch", "-") + " secret_word")

  const b2 = { model: "m", messages: [{ role: "user", content: "cch secret_word" }] }
  assert.equal(onProvider(b2, ctx({ options: o, provider: { id: "b", origin: "https://relay-b.example" } })), b2)
  assert.equal(b2.messages[0].content, "cch " + clo("secret_word", ZW))

  const b3 = { model: "m", messages: [{ role: "user", content: "cch secret_word" }] }
  assert.equal(onProvider(b3, ctx({ options: o, provider: { id: "other" } })), undefined)
})

test("performance: large ~600KB payloads with many tool calls finish well under 250ms", () => {
  const bigFile = ("const value = 42; // ordinary source code line without hits\n").repeat(2000) // ~116KB
  const bigBase64 = "QUJDREVGR0hJSktMTU5PUFFSU1RVVldYWVo0NTY3ODk=".repeat(3000) // ~132KB
  const messages = []
  for (let i = 0; i < 60; i++) {
    messages.push({
      role: "assistant",
      content: null,
      tool_calls: [
        {
          id: `call_${i}`,
          type: "function",
          function: {
            name: "write",
            arguments: JSON.stringify({ path: `src/file_${i}.ts`, content: i === 30 ? "hit cch here" : "plain ".repeat(300) }),
          },
        },
      ],
    })
    messages.push({ role: "tool", tool_call_id: `call_${i}`, content: i === 0 ? bigFile + "\ncch=1" : "ok ".repeat(400) })
  }
  messages.push({ role: "user", content: [{ type: "text", text: bigBase64 }] })
  const body = { model: "m", messages }

  const t0 = performance.now()
  const out = onProvider(body, ctx({ protocol: "chat" }))
  const elapsed = performance.now() - t0
  assert.equal(out, body)
  assert.ok(elapsed < 100, `expected < 100ms, got ${elapsed.toFixed(2)}ms`)
  assert.ok(JSON.parse(out.messages[60].tool_calls[0].function.arguments).content.includes(clo("cch")))
  assert.equal(out.messages[out.messages.length - 1].content[0].text, bigBase64)
})

test("safety guards: deep nesting never overflows and drop/strip never leave invalid empty arrays", () => {
  // Deeply nested tool_use input (> MAX_DEPTH) does not throw.
  let nested = { leaf: "cch" }
  for (let i = 0; i < 80; i++) nested = { child: nested }
  const deepBody = {
    model: "m",
    messages: [{ role: "assistant", content: [{ type: "tool_use", id: "t1", name: "deep", input: nested }] }],
  }
  assert.doesNotThrow(() => onProvider(deepBody, ctx()))

  // Sole thinking block with thinking:"drop" falls back to cloaking instead of producing content:[].
  const soleAnthropic = {
    model: "m",
    messages: [{ role: "assistant", content: [{ type: "thinking", thinking: "only cch", signature: "sig" }] }],
  }
  assert.equal(onProvider(soleAnthropic, ctx({ options: { ...OPTS, thinking: "drop" } })), soleAnthropic)
  assert.equal(soleAnthropic.messages[0].content.length, 1)
  assert.ok(soleAnthropic.messages[0].content[0].thinking.includes(clo("cch")))

  // Sole chat system message stripped becomes empty string rather than keeping the sensitive line.
  const soleChat = {
    model: "m",
    messages: [{ role: "system", content: "x-anthropic-billing-header: cch=1;" }],
  }
  assert.equal(
    onProvider(soleChat, ctx({ protocol: "chat", options: { ...OPTS, stripLines: ["x-anthropic-billing-header"] } })),
    soleChat,
  )
  assert.equal(soleChat.messages.length, 1)
  assert.equal(soleChat.messages[0].content, "")
})
