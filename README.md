<div align="center">

<img src="https://raw.githubusercontent.com/elaina-agi/magpie-veil/main/assets/logo.svg" width="96" height="96" alt="Magpie Veil logo" />

# Magpie Veil

**把被中转站敏感词过滤误杀的词在出站请求中无感打散，让对话顺畅发出去。**

*A lightweight, deterministic gateway middleware for [Magpie](https://usemagpie.ai) that veils relay-blocked words in outbound requests.*

[![npm version](https://img.shields.io/npm/v/magpie-veil?style=flat-square&color=06B6D4)](https://www.npmjs.com/package/magpie-veil)
[![License: MIT](https://img.shields.io/badge/License-MIT-0891B2?style=flat-square)](https://github.com/elaina-agi/magpie-veil/blob/main/LICENSE)
[![Runtime: moejs](https://img.shields.io/badge/Runtime-moejs%20%C2%B7%20Zero%20Deps-2563EB?style=flat-square)](#设计约定与注意事项)
[![Protocols](https://img.shields.io/badge/Protocols-Anthropic%20%7C%20Chat%20%7C%20Responses%20%7C%20Gemini-4338CA?style=flat-square)](#协议覆盖与安全边界)
[![Tests](https://img.shields.io/badge/Tests-23%20passing-10B981?style=flat-square)](#开发与测试)

</div>

---

## 为什么需要 Veil？

部分第三方中转站会对出站请求执行**忽略大小写的纯子串过滤**，命中即返回 HTTP 500 且不指明具体词汇，导致整个 Coding Agent / 对话会话卡死（例如某些客户端自带的计费头字段 `x-anthropic-billing-header`、`cc_version`、`cc_entrypoint`、`cch`，其中短词甚至会误伤普通英文单词或代码标识符）。

和 **Word Guard**（把词挡在请求之外）相反，**Veil** 只作用于你显式点名的 provider，在发往上游前将命中词**打散或剥离**——模型读起来仍是原意，而纯子串过滤器不再匹配：

```mermaid
flowchart LR
  A["Client / Agent"] --> B["Magpie Gateway"]
  B --> C{"Veil · 命中 targets?"}
  C -- "否" --> D["原样直出"]
  C -- "是" --> E["stripLines / 打散 / replace"]
  E --> F["Relay Filter · 200 OK"]
  F --> G["Upstream LLM"]
```

| 原始文本 | 策略 | 发往中转站的结果 | 适用场景 |
| :--- | :--- | :--- | :--- |
| `cch` | 默认 `insert: "\u200b"` | `c`&#8203;`ch`（插入零宽空格） | 短子串，保持视觉与阅读无感 |
| `cch` | 可见分隔 `insert: "·"` | `c·ch` | 中转站归一化零宽字符时的回退方案 |
| `cc_version` | 自定义 `replace` | `client_ver` | 专用字段词，彻底避免不可见字符 |
| `x-anthropic-billing-header: ...` | `stripLines` | 整行移除（空块自动清理） | 对上游无用的客户端元信息头 |

---

## 核心特性

- **精准定向**：默认不做任何修改，必须显式配置 `targets`（provider id 或 origin 子串），并支持按 provider 独立配置 `rules`。
- **四协议全覆盖**：完整遍历 **Anthropic**、**OpenAI Chat**、**OpenAI Responses**、**Google Gemini** 的消息、扩展块、工具参数 JSON 与 Schema 说明。
- **严格安全边界**：绝不修改 JSON key、模型名、工具名、ID、enum、`signature`、图片/音频/文件二进制、纯 Base64 与 Data URI。
- **签名与缓存友好**：确定性变换不破坏常规前缀缓存；提供 `thinking: "drop"` 避免篡改带签名 `thinking` 块；`stripLines` 删空系统块时自动顺移 `cache_control`。
- **零依赖高性能**：纯 ES 模块运行于 Magpie 内置 `moejs` 沙箱，未命中参数零解析短路，600 KB 级长会话请求约 **2 ms** 完成；任何异常自动 fail-open，且不干预流式回包。

---

## 快速开始

### 1. 安装插件

```sh
# 方式一：从 npm 安装（推荐）
magpie plugin add npm:magpie-veil

# 方式二：直接从 GitHub 安装
magpie plugin add github:elaina-agi/magpie-veil

# 方式三：从本地目录安装
magpie plugin add ./magpie-veil
```

### 2. 配置选项

在 Magpie 界面 **Plugins › Installed › Options** 中粘贴 JSON，或通过 CLI 设置：

```sh
magpie plugin options magpie-veil '{
  "targets": ["my-relay"],
  "words": ["cch", "cc_version", "cc_entrypoint", "x-anthropic-billing-header"]
}'
```

<details>
<summary><strong>进阶配置示例（推荐组合 / 签名保护 / 多中转站独立规则）</strong></summary>

#### 场景 A：计费头整行移除 + 签名安全模式
若中转站允许移除客户端计费头行，且该 provider 上会使用校验 `thinking.signature` 的模型：

```json
{
  "targets": ["my-relay"],
  "stripLines": ["x-anthropic-billing-header"],
  "words": ["cch", "cc_version", "cc_entrypoint", "x-anthropic-billing-header"],
  "insert": "\u200b",
  "thinking": "drop",
  "verbose": false
}
```

#### 场景 B：多个中转站使用不同词表与分隔符

```json
{
  "insert": "\u200b",
  "rules": [
    {
      "targets": ["my-relay", "relay.example.com"],
      "stripLines": ["x-anthropic-billing-header"],
      "words": ["cch", "cc_version", "cc_entrypoint", "x-anthropic-billing-header"]
    },
    {
      "targets": ["strict-relay.example.com"],
      "words": ["blocked_term"],
      "insert": "·",
      "replace": { "blocked_term": "safe_term" },
      "thinking": "drop"
    }
  ]
}
```

</details>

---

## 配置选项

| 选项 | 类型 | 默认值 | 说明 |
| :--- | :--- | :--- | :--- |
| `targets` | `string[]` | `[]` | 生效范围：provider id（精确匹配）或上游 origin 子串。**为空则不生效** |
| `words` | `string[]` | `[]` | 敏感词列表，忽略大小写子串匹配。嵌套/重叠词会自动保证最终文本无残留 |
| `insert` | `string` | `"\u200b"` | 打散插入字符。若上游归一化零宽字符，可改为 `"·"` 或 `"-"` |
| `replace` | `Record<string, string>` | `{}` | 按词自定义替换（key 小写，优先于 `insert`）；若替换串仍含任一敏感词则退回 `insert` |
| `stripLines` | `string[]` | `[]` | 忽略大小写子串列表；先从 `system` / `instructions` 整行删除命中行，空块自动移除并顺移 `cache_control` |
| `thinking` | `"cloak" \| "drop" \| "skip"` | `"cloak"` | `thinking` / `reasoning` 处理方式：打散正文 / 命中正文或签名时整块丢弃 / 跳过不碰 |
| `rules` | `Rule[]` | — | 按 provider 独立规则数组，首个命中规则生效，省略字段继承顶层默认值 |
| `verbose` | `boolean` | `false` | 为 `true` 时在 magpie 日志输出单行命中计数（不打印原文） |

> [!NOTE]
> 当 `insert`、`replace`、`stripLines` 全部为空时，中间件不会改动任何请求内容。

---

## 协议覆盖与安全边界

| 协议 | 会读取并改写的文本位置 | 绝不触碰的字段 |
| :--- | :--- | :--- |
| **Anthropic** | `system`、`text`（含 `citations`）、`thinking`、`tool_use` / `server_tool_use` / `mcp_tool_use` 的 `input` 字符串、`tool_result`、server tool results、`document`（仅 `text`/`content` 源、`title`/`context`）、`search_result`、`compaction`、`tools` 的 `description`/`$comment`/`input_examples` | JSON key、`model`、工具名、`id`、`type`、`enum`、`signature`、`encrypted_content`、图片/PDF `base64` 源 |
| **OpenAI Chat** | `system`/`developer`/普通消息文本与 parts（含 `refusal`/`thinking`/`reasoning`）、`tool_calls[].function.arguments` 与 `function_call.arguments`（JSON 字符串值）、`reasoning_content`/`reasoning`/`reasoning_details`、`audio.transcript`、`annotations`、`tools`/`functions`/`response_format.json_schema` 描述、`prediction` | JSON key、`model`、工具名、`id`、`enum`、`image_url`、`input_audio`、`file` 二进制 |
| **OpenAI Responses** | `instructions`、`input` 文本与 `refusal`、`function_call.arguments`、`custom_tool_call.input`、`function_call_output.output`、`reasoning`（`summary`/`content`）、`mcp_call.error`、`mcp_list_tools.tools`、shell/search `action`、`tools` 与 `text.format` schema 描述 | JSON key、`model`、工具名、`call_id`、`enum`、`encrypted_content` |
| **Google Gemini** | `systemInstruction`/`system_instruction`、`contents[].parts` 文本、`functionCall.args`、`functionResponse.response` & `parts`、`executableCode.code`、`codeExecutionResult.output`（兼容 camelCase 与 snake_case）、`tools` 与 `generationConfig.responseSchema` 描述 | JSON key、函数名、`enum`、`thoughtSignature`、`inlineData`、`fileData` |

此外，任意文本字段中若出现纯 Base64 / Base64URL 长串（≥ 256 字符、无空格且无中间 `=`）或纯 `data:...;base64,...` Data URI，均会自动跳过保护。

---

## 设计约定与注意事项

- **单钩子设计**：仅注册 `onProvider(body, ctx)`，每个 provider 尝试前独立执行，互不影响；无 `onEvent` / `onResponse`，不缓冲流式回包。
- **Fail-open**：不调用 `ctx.reject`、不触发重试；抛错或超 250 ms 时由网关原样放行。
- **递归上限**：深度嵌套对象/数组限制在 64 层以内，防止嵌入式 JS 引擎栈溢出。

> [!TIP]
> 在 Coding Agent（如 Claude Code）场景下，若中转站允许直接删除客户端计费头行，优先启用 `"stripLines": ["x-anthropic-billing-header"]`——不仅能避免零宽字符被模型复述进 `Edit`/`Write` 工具参数，还可能提升前缀 Prompt Cache 命中率。

> [!WARNING]
> - 词出现在 **JSON key**、**图片 Base64** 或 **签名密文** 中时无法通过打散改写（会破坏协议或二进制）。
> - 若上游会严格校验 Anthropic `thinking.signature` 或 Gemini `thoughtSignature`，请将 `thinking` 设为 `"drop"`，避免改写正文导致 `400 Invalid signature`。
> - 词表需手动维护；若上游新增过滤词或开始归一化零宽字符，请更新 `words` 或将 `insert` 切换为可见分隔符（`"·"` / `"-"`）。

---

## 开发与测试

```sh
npm test
# 或
node --test test/veil.test.mjs
```

内置 **23 条单元测试**，覆盖四种协议（含扩展块与 schema）、`targets`/`rules` 路由、嵌套与重叠词、Base64 / Data URI 保护、长纯文本防误跳过、`jsonArgs` 零解析短路、`thinking` 三模式、`stripLines` 顺移缓存标记、递归深度护栏及 600 KB 性能压测。

---

## License

[MIT](https://github.com/elaina-agi/magpie-veil/blob/main/LICENSE) © 2026 elaina-agi

<details>
<summary><strong>English Summary</strong></summary>

**Magpie Veil** is a zero-dependency gateway middleware for Magpie (`onProvider` hook). For the providers you explicitly list in `targets` (or per-provider `rules`), it veils relay-blocked words in outbound requests—by default inserting a zero-width space (`U+200B`) inside each match—or strips matching header lines from system prompts via `stripLines`, while leaving JSON keys, model/tool names, IDs, enums, cryptographic signatures, binary blocks, and responses untouched.

Supports **Anthropic**, **OpenAI Chat**, **OpenAI Responses**, and **Google Gemini**. Options: `targets`, `words`, `insert`, `replace`, `stripLines`, `thinking` (`"cloak"` | `"drop"` | `"skip"`), `rules`, `verbose`.

</details>
