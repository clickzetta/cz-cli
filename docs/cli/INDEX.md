# cli

`packages/cz-cli` 和 `packages/clickzetta-sdk`：命令、输出、认证和 ClickZetta API。cz-cli 如何接入上游 opencode 见 [opencode](../opencode/INDEX.md)。

改动前先读 [cli 容易踩的坑](pitfalls.md)。

- [配置与连接](configuration.md)：Profile、运行时上下文和模型配置。
- [认证](authentication.md)：登录、凭据刷新和 OAuth。
- [SQL](sql.md)：执行、取消和资源清理。
- [作业信息](jobs.md)：Job profile 的展示、原始输出和文件导出。
- [文件操作](filesystem.md)：Volume 路径、传输和命令边界。
- [技能加载与外部客户端接入](skills.md)：发布期技能打包、本地 skill 加载、旧外部技能清理与 `cz-cli mcp init`。
- [Datasource create, delete, and upload-file](datasource-manage.md) covers JSON from files or stdin, credential handling, exact delete targets, and upload filenames.
- [Datasource list](datasource-list.md) covers workspace filtering, the `scope` field, reported totals, tenant and instance assertions, and credential masking.
- [Task cdc lookup](task-cdc-lookup.md)：按数据源、库、表查参与同步的任务，输出字段与状态码口径。
- [Analytics Agent](analytics-agent.md)：服务配置、知识库与对话。
- [Data Agent](data-agent.md)：data_engineer 提示词、skill 加载和写操作门。
- [输出](output.md)：输出格式、错误结构和退出码。

- [Task scheduling](task-scheduling.md): schedule activation modes and preservation.
- [Realtime CDC](cdc.md): MySQL/PG mirrors and merges, preview/save, table additions and lifecycle.
- [Task content](task-content.md) covers script saves and runtime parameters.
- [Studio tasks](studio-tasks.md): current behavior, implemented locally; Elasticsearch to Lakehouse single-table setup.
