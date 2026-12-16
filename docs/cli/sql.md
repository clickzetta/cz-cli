# SQL

SQL 维护同时检查 CLI 命令与 SDK 执行链，关注提交、轮询、取消、超时及退出后的资源清理。

- [取消与生命周期设计](../../specs/sql-cancellation.md)：取消语义、实现路径和验收范围。
- [SQL 命令](../../packages/cz-cli/src/commands/sql.ts)。
- [CLI 生命周期](../../packages/cz-cli/src/commands/sql-lifecycle.ts)。
- [SDK 提交](../../packages/clickzetta-sdk/src/sql/submit.ts)、[轮询](../../packages/clickzetta-sdk/src/sql/poll.ts)、[取消](../../packages/clickzetta-sdk/src/sql/cancel.ts)。
- [CLI 回归验证](../../packages/cz-cli/test/sql-cancellation.test.ts)、[SDK 取消验证](../../packages/clickzetta-sdk/test/cancel.test.ts)。

## SQL input

The input order for `cz-cli sql` is the positional statement, operands after `--`, `-e`/`--execute`, `-f`/`--file`, then stdin. A positional statement combined with operands after `--` is an error. The CLI reads stdin when `--stdin` is supplied or stdin is non-interactive, provided no higher-priority source supplies SQL.

The CLI reads stdin to EOF as UTF-8, preserving SQL text across read boundaries, including multibyte characters. Piped SQL goes through the same validation and submission as positional and file input. See [SQL stdin tests](../../packages/cz-cli/test/sql-stdin.test.ts).

## Polled result downloads

When a poll returns a presigned result URL, the download inherits the caller’s cancellation signal and the remaining polling timeout, even if the job still reports `RUNNING`. A read-only waiter stops downloading without cancelling the remote job. See [poll timeout tests](../../packages/clickzetta-sdk/test/poll-timeout.test.ts).

## Result masking

`cz-cli sql` masks string values in sensitive result columns by default. Pass `--no-mask` to display those values for a single invocation, including each result emitted by `--batch`. The option applies across output formats and to values selected by `--field`. Field truncation is controlled separately by `--no-truncate`. A later `cz-cli job result` still masks sensitive result values.

## 认证恢复与提交边界

`execSqlWithRetry` 只在提交被结构化 HTTP 401 拒绝、尚未成功接纳时，通过当前上下文自己的 token source 轮换并重试一次。提交成功后，轮询的认证恢复只由 SDK transport 在同一 Job ID 上处理；恢复失败时保留 `AUTH_ERROR` 并执行原作业的清理，不因轮询、结果解析或 Volume 传输的 401 重新提交 SQL。即使取消尚未确认，也不得创建另一作业。transport `maxRetries: 0` 时轮询 401 直接失败；默认重试允许轮换凭据后继续查询原作业。

回归验证：[认证错误与提交边界](../../packages/cz-cli/test/exec-auth-error.test.ts)。

## 写入审批

`cz-cli sql` 在执行前做字符串级检查，只用于防止误写，不能证明 SQL 无副作用。需要用户批准后加 `--write` 的情况：

- 识别出的写入语句，返回 `WRITE_NOT_ALLOWED`。
- 改变服务端词法的设置：`cz.sql.string.literal.escape.mode`、`cz.sql.translation.mode`、`cz.sql.double.quoted.identifiers`，来自 `--set` 或脚本中的 `SET`；以及无法归一为普通点分键的 `SET` 目标。
- 本地扫描无法跟踪的记号：`$$` 引号、`#`、游离的 `\` 或 `*/`、独立的 `r'…'`/`e'…'` 前缀字符串。

后两类返回 `SQL_READONLY_UNKNOWN`；加 `--dry-run` 时改为直接返回 `SQL_NOT_READONLY`。普通查询、优化器 hint（`/*+ … */`）、其他查询设置和无法分类的 SQL 不再因无法识别而要求 `--write`。`--write` 不绕过无 `WHERE` 的 `DELETE`/`UPDATE` 拦截。`--dry-run` 只接受识别为只读的查询。

`DELETE`/`UPDATE` 的 `WHERE` 必须位于写语句自身的括号层级；CTE、子查询、字符串、注释或引用标识符里的 `WHERE` 不算。带双引号或反引号的 CTE 名及列名列表不影响这一判断；整段输入中的任一无约束写入都会在提交前被拒绝。CLI 消费 SDK 的掩码文本时，必须保留代表引用内容的 `?` 占位记号，避免丢失 CTE 名。

来源：[检查与审批](../../packages/cz-cli/src/commands/sql.ts) 中的 `validateSqlInput`、[SDK 分类](../../packages/clickzetta-sdk/src/sql/readonly.ts)、[扫描](../../packages/clickzetta-sdk/src/sql/scan.ts)、[CLI 验证](../../packages/cz-cli/test/sql-readonly.test.ts)，引入于 PR #126。

验证命令与证据要求见[开发与验证](../engineering/verification.md)。
