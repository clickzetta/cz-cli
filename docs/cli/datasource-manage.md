# Datasource create, delete and upload-file

`datasource create`, `delete` and `upload-file` manage datasources of the current workspace. Credentials pass through these commands, so the handling below is part of the contract; change it together with the tests.

## create

`datasource create <name> --type <type> --params-file <file> [--description <text>]`

- The datasource is bound to the current workspace only. It is not opened to other workspaces.
- Pass a JSON file path with `--params-file <file>` or pipe JSON to stdin with `--params-file -` or `--params-file=-`. The command reads the JSON from the file or stdin, keeping credentials out of shell history and process lists.
- `dsName` and `dsDesc` in the params file are replaced by the command's name and description, so the top-level fields and the connection params of one request never disagree. The description is also written into the connection params, because the Studio edit page fills its form from them.
- The command does not test connectivity. Run `datasource test` afterwards.

### Credential handling

- The CLI sends credentials as given and the backend stores them unencrypted. The Studio web page encrypts credentials before saving them as `ENCv2:` values. The backend uses a value as given when it lacks the `ENCv2:` prefix and decryption fails. Encryption in the CLI would require the datasource public key from the OpenAPI `getPublicKey` call, which requires an AK/SK. [Maintainer review](https://github.com/clickzetta/cz-cli/pull/217#pullrequestreview-6126292390)
- When the params contain credential fields, the command writes a warning to stderr. The warning never contains a value.
- `--debug` logs the request path and headers but not the body (`body=<redacted>`). The request itself is unchanged.
- A params file that is not a JSON object fails with `INVALID_PARAMS` and a fixed message. The parser's own error is never shown, because it can quote the value it stopped at.
- `datasource list` masks credentials by default; `--show-secrets` shows them.

## delete

`datasource delete <datasource> [-y]` requires an exact datasource name or a numeric ID. A name with no exact match returns `DATASOURCE_NOT_FOUND` before a delete request, even with `-y`. If multiple datasources share the exact name, use the numeric ID.

The command asks for confirmation unless `-y` is given. The backend refuses when tasks still use the datasource. In the dev environment the admin service returns 404 for the task-usage check, so delete fails there due to a backend deployment issue.

## upload-file

`datasource upload-file <path> [--expire-seconds <n>]` uploads a file such as a CA certificate and prints its URL, for the file fields of a datasource (for example `truststorePath`).

Only the base name of the local file goes over the wire. The file's bytes are copied into the upload: a `File` wrapped around a `BunFile` is sent under the full local path on Bun 1.3.14. The SDK sends `FormData` bodies as multipart, without the JSON content type.

Sources: [commands](../../packages/cz-cli/src/commands/datasource.ts), [debug redaction](../../packages/clickzetta-sdk/src/studio/client.ts), [command tests](../../packages/cz-cli/test/datasource-create-command.test.ts), [upload on the wire](../../packages/cz-cli/test/datasource-upload-wire.test.ts), [multipart](../../packages/clickzetta-sdk/test/multipart.test.ts).
