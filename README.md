# Veil

把中转站敏感词过滤器会拒绝的词，在你发往该中转站的请求里**打散**——词还在，模型读起来还是原词，
但过滤器匹配不到。magpie 网关中间件，只作用于你点名的 provider，不碰任何别的东西。

背景：部分第三方中转站会对出站请求做敏感词/关键字过滤，命中后直接返回 HTTP 500 拒绝请求且不提示命中的具体词汇，导致整个对话卡死。典型的过滤规则为**忽略大小写的纯子串匹配**（例如某些客户端自带的计费头字段 `cch`、`cc_version`、`cc_entrypoint`、`x-anthropic-billing-header`，且子串会误伤普通单词或代码片段），并且通常**只过滤请求、不过滤回复**。

和 Word Guard 正相反：Word Guard 是「把词挡在你的请求之外」，Veil 是
「让被中转站挡住的词发得出去」。

## 安装

```sh
magpie plugin add ./magpie-veil
```

或安装单文件：`magpie plugin add ./magpie-veil/veil.middleware.js`。

设置选项（Plugins › Installed › Options 里贴 JSON，或命令行）：

```sh
magpie plugin options magpie-veil '{"targets":["my-relay"],"words":["cch","cc_version","cc_entrypoint","x-anthropic-billing-header"]}'
```

## 选项

```json
{ "targets": ["my-relay"],
  "words": ["cch", "cc_version", "cc_entrypoint", "x-anthropic-billing-header"],
  "insert": "\u200b",
  "replace": {},
  "stripLines": [],
  "thinking": "cloak",
  "verbose": false }
```

| 选项 | 含义 |
| --- | --- |
| `targets` | 生效范围：provider id（如 `my-relay`），或上游 origin 的子串（如 `relay.example.com`）。**为空则什么都不做**——必须显式点名 provider，免得误改发往别处的请求 |
| `words` | 敏感词，忽略大小写的子串匹配。嵌套/重叠词会自动保证最终文本不残留任一词；带自定义 `replace` 的长词优先 |
| `insert` | 打散用的分隔符，默认零宽空格 `\u200b`（可绕过纯子串过滤器，模型/人看着还是原词）。若对方归一化零宽字符，改成 `"-"` 或 `"·"` 即可 |
| `replace` | 按词指定替换文本（key 用小写）。优先于 `insert`。若替换文本里仍含某个敏感词，该条忽略，退回用 `insert` |
| `stripLines` | 可选：忽略大小写的子串列表；在打散之前，从 `system` / `instructions` 里整行删除命中的行（例如 `["x-anthropic-billing-header"]`）。若整个 system 块被删空，会自动移除空块并将 `cache_control` 顺移给相邻块 |
| `thinking` | 可选：对 `thinking` / `reasoning` / Gemini `thought` 的处理方式：`"cloak"`（默认，打散正文）、`"drop"`（命中敏感词或签名含敏感词时整块丢弃，避免破坏 Anthropic `signature` / Gemini `thoughtSignature` 校验）、`"skip"`（跳过不碰） |
| `rules` | 可选：按 provider 独立配置的规则数组 `[{ "targets": [...], "words": [...], ... }]`，首个命中的规则生效，未填字段继承顶层默认值 |
| `verbose` | 可选：每次请求在 magpie 日志里打一行「打散了几处」，不带原文 |

`insert`、`replace`、`stripLines` 全部为空则不做任何修改。

## 它读什么、不动什么

- **读**：system / instructions / developer 消息；消息正文（含 `thinking`、`reasoning_content`、`reasoning`、`reasoning_details`、`refusal`、`citations`、`audio.transcript`、`annotations`、`compaction`）；
  `document`（仅 `source.type` 为 `text` / `content`，含 `title` / `context`）与 `search_result`；
  `tool_use.input` / `server_tool_use.input` / `mcp_tool_use.input` 里的字符串；`tool_result` 与 server tool result 文本；
  Chat 的 `tool_calls[].function.arguments`（先正则预检，命中才解析 JSON 改字符串值再序列化，未命中零解析原样保留）、`functions`、`response_format.json_schema`、`prediction`；
  Responses 的 `function_call.arguments` / `custom_tool_call.input` / `function_call_output.output` / `mcp_call.error` / `mcp_list_tools.tools` / shell & search `action` / `text.format.schema`；
  Gemini 的 `functionCall.args` / `functionResponse.response` & `parts` / `executableCode.code` / `codeExecutionResult.output`（兼容 camelCase 与 snake_case）/ `generationConfig.responseSchema`；
  tools 的 `description`、`$comment` 与 `input_examples`。
- **不动**：JSON key（重命名会改语义）、`model`、工具名、`id`、`type`、enum 值、
  `signature`、`encrypted_content`、以及图片/音频/文件等二进制块（`source.data`、`inlineData`、`image_url`）。
  Base64 Data URI（`data:...;base64,...`）与纯 Base64/Base64URL 长串（≥256 字符、无空格且无中间 `=`）也会跳过，不破坏图片也不误跳过普通长文本。
- **不动回复**：只处理出站请求，没有 `onEvent` / `onResponse`，不增加流式开销。

## 行为约定

- 只有一个钩子 `onProvider(body, ctx)`：在每个 provider **尝试**发送前跑，`ctx.provider`
  告诉它 `id` / `name` / `origin` / `model`。每个 provider 一次，各次互不影响。
- 不拦截请求（不打 `ctx.reject`），不流式缓存，不重试。
- 遵循中间件的 fail-open：钩子抛错、超 250ms 或返回非法值，原样发送。
- 只支持 `ctx.protocol` 为 `anthropic` / `chat` / `responses` / `gemini` 的请求；
  其它协议原样放行。

## 限制

- 词表需要**手动配置**，不会自动发现；如果上游新增过滤词，需自行确认后补充到 `words`。
- 词出现在 **JSON key**、**图片 Base64** 或 **签名密文** 里时不会改写（改写会损坏协议或二进制）；若上游校验 `thinking.signature`，请将 `thinking` 设为 `"drop"`。
- 如果中转站对 `x-anthropic-billing-header` 这类计费头直接接受删除，推荐配 `"stripLines": ["x-anthropic-billing-header"]`，减少零宽字符进入上下文和被模型复述进代码/工具调用的几率。
- 如果中转站以后对零宽字符做归一化，把 `insert` 换成可见分隔符（`"·"` / `"-"`），或给个别词
  用 `replace` 换说法。
- 只改发往 `targets` 里 provider 的请求，回包、其它 provider 一律不动。

## 测试

```sh
node --test test/veil.test.mjs
```

覆盖四个协议（含扩展块与 schema）、targets / rules 过滤、空 options 不生效、分隔符/自定义替换、嵌套与重叠词、Base64 / Data URI 保护、长纯文本不误跳过、`jsonArgs` 边界、`thinking` 模式、`stripLines`、递归深度保护与 600KB 性能压测共 23 条。

---

English: **Veil** is a magpie gateway middleware. For the providers you name, it breaks
listed words in the request about to be sent (default: inserts a zero-width space inside each
match), so a relay's sensitive-word filter no longer matches them while the model still reads
the word. It reads text only (system, messages, thinking, tool input/results, tool
descriptions); keys, model/tool names, ids, enums, signatures and binary blocks are untouched.
The reply is not modified. Options: `targets` (provider ids or origin substrings; empty = do
nothing), `words`, `insert`, `replace`, `stripLines`, `thinking` (`"cloak"` | `"drop"` |
`"skip"`), `rules` (per-provider overrides), `verbose`.
