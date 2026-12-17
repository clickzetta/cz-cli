import { expect, test } from "bun:test"
import { chmodSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { load } from "js-yaml"

test("only the default-branch reviewer consumes the credential-free PR signal", async () => {
  const signal = load(await Bun.file(new URL("../../workflows/codex-review-signal.yml", import.meta.url)).text()) as {
    permissions: unknown
    jobs: { signal: Record<string, unknown> }
  }
  expect(signal).toMatchObject({
    name: "Codex Review Signal",
    on: { pull_request: { types: ["opened", "synchronize", "reopened", "ready_for_review", "edited"] } },
  })
  expect(signal.permissions).toStrictEqual({})
  expect(signal.jobs.signal).not.toHaveProperty("permissions")
  expect(signal.jobs.signal).not.toHaveProperty("environment")
  expect(signal.jobs.signal.steps).toStrictEqual([{ run: "true" }])
  const workflow = load(await Bun.file(new URL("../../workflows/claude-review.yml", import.meta.url)).text()) as {
    jobs: { resolve: { if: string; steps: { run: string }[] } }
  }
  expect(workflow).toMatchObject({
    on: { workflow_run: { workflows: ["Codex Review Signal"], types: ["completed"] }, workflow_dispatch: {} },
  })
  expect(workflow.jobs.resolve.if).toContain("github.ref == format('refs/heads/{0}', github.event.repository.default_branch)")
  expect(workflow.jobs.resolve.if).toContain("github.event.workflow_run.event == 'pull_request'")
  expect(workflow.jobs.resolve.if).toContain("github.event.workflow_run.conclusion == 'success'")

  const directory = mkdtempSync(path.join(tmpdir(), "review-trigger-"))
  try {
    const gh = path.join(directory, "gh")
    await Bun.write(gh, `#!${process.execPath}
const endpoint = process.argv[3];
if (endpoint === 'repos/example/repo/pulls/289') console.log(process.env.FIXTURE_PR);
else if (endpoint === 'repos/example/repo/actions/runs/10/attempts/2/jobs') console.log(process.env.FIXTURE_JOBS);
else process.exit(1);
`)
    chmodSync(gh, 0o700)
    const head = "a".repeat(40)
    const base = "b".repeat(40)
    const repository = { id: 1, full_name: "example/repo" }
    const associated = { number: 289, head: { sha: head, repo: repository }, base: { sha: base, ref: "main", repo: repository } }
    const run = {
      id: 10,
      run_attempt: 2,
      path: ".github/workflows/codex-review-signal.yml",
      head_sha: head,
      head_repository: repository,
      pull_requests: [associated],
    }
    const open = { ...associated, draft: false, state: "open" }
    const eligible = `number=289\nhead=${head}\nbase=${base}\n`
    const cases = [
      { name: "eligible", expected: eligible },
      { name: "fork signal", run: { ...run, head_repository: { id: 2 } } },
      { name: "missing association", run: { ...run, pull_requests: [] } },
      { name: "ambiguous association", run: { ...run, pull_requests: [associated, associated] } },
      { name: "other workflow file", run: { ...run, path: ".github/workflows/other.yml" } },
      { name: "stale run", run: { ...run, head_sha: "c".repeat(40) } },
      { name: "skipped signal", conclusion: "skipped" },
      { name: "fork PR", pr: { ...open, head: { ...open.head, repo: { id: 2, full_name: "fork/repo" } } } },
      { name: "advanced head", pr: { ...open, head: { ...open.head, sha: "c".repeat(40) } } },
      { name: "advanced base", pr: { ...open, base: { ...open.base, sha: "c".repeat(40) } } },
      { name: "retargeted PR at same base SHA", pr: { ...open, base: { ...open.base, ref: "release" } } },
      { name: "draft", pr: { ...open, draft: true } },
      { name: "closed", pr: { ...open, state: "closed" } },
      { name: "manual review", manual: true, expected: eligible },
      { name: "manual dry run on closed PR", manual: true, dryRun: true, pr: { ...open, state: "closed" }, expected: eligible },
    ]
    const eventFile = path.join(directory, "event.json")
    const output = path.join(directory, "output")
    for (const fixture of cases) {
      await Bun.write(eventFile, JSON.stringify({ repository, workflow_run: fixture.manual ? undefined : fixture.run ?? run }))
      await Bun.write(output, "")
      const child = Bun.spawnSync(["bash", "-e", "-c", workflow.jobs.resolve.steps[0].run], {
        env: {
          PATH: `${directory}:${process.env.PATH}`,
          GITHUB_EVENT_NAME: fixture.manual ? "workflow_dispatch" : "workflow_run",
          GITHUB_EVENT_PATH: eventFile,
          GITHUB_REPOSITORY: repository.full_name,
          GITHUB_OUTPUT: output,
          MANUAL_NUMBER: fixture.manual ? "289" : "",
          DRY_RUN: String(fixture.dryRun ?? false),
          FIXTURE_PR: JSON.stringify(fixture.pr ?? open),
          FIXTURE_JOBS: JSON.stringify({ jobs: [{ name: "signal", conclusion: fixture.conclusion ?? "success" }] }),
        },
      })
      expect(child.stderr.toString(), fixture.name).toBe("")
      expect(child.exitCode, fixture.name).toBe(0)
      expect(await Bun.file(output).text(), fixture.name).toBe(fixture.expected ?? "")
    }
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})
