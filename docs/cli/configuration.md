# 配置与连接

Profile 在 `~/.clickzetta/profiles.toml` 保存连接目标与认证选择，运行时再解析所需的身份和服务上下文。选择顺序为显式 `--profile`、`CZ_PROFILE`、持久默认值；进程内切换与修改持久默认值分别处理。

业务凭据、Analytics Agent 身份与 LLM API key 分别管理，模型配置存放在 `~/.clickzetta/llm.json`。共享上下文或新增查询接口时明确返回字段，不能直接公开配置文件和凭据。

- [Profile 存储](../../packages/cz-cli/src/connection/profile-store.ts)、[进程内选择](../../packages/cz-cli/src/connection/profile-context.ts)。
- [配置合并与认证选择](../../packages/cz-cli/src/connection/config.ts)。
- [运行时连接上下文](../../packages/cz-cli/src/connection/context.ts)。
- [LLM 配置](../../packages/cz-cli/src/llm/native-config.ts)。
- [认证](authentication.md)：当前登录与刷新行为。

## AI gateway model lookup

`cz-cli ai-gateway model list` selects the active ClickZetta entry from `llm.json`
and uses its API key and gateway URL together. A sole ClickZetta entry can be
selected without a pinned model. Multiple entries require a selection or an
explicit entry name. This default lookup works without a connection profile.

`cz-cli ai-gateway model list <ref>` queries the selected connection profile
first, resolving a virtual-key alias or value through its admin API. If the
admin lookup cannot find the key, returns an empty catalog, or returns HTTP 404, the command matches `<ref>`
against a ClickZetta entry name or an exact API key in `llm.json` and queries
that entry's gateway. Authentication and other request failures are reported.

Gateway lookup merges and deduplicates the OpenAI and Anthropic model catalogs,
then applies `--page`, `--limit`, and `--page-size`. Gateway results use model IDs
as names and an empty description because the discovery API supplies IDs.
The output identifies the selected LLM entry and gateway in `ai_message`.
