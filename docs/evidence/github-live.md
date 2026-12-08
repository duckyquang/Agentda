# GitHub connector, live (2026-12-08)

The first run of the GitHub connector against the real GitHub API rather than
a mock of it. Target: `duckyquang/Agentda` (public), from a sandbox whose
egress proxy binds the token to that one repository.

## 1. Every read tool, called directly

`AGENTDA_LIVE=1 NODE_USE_ENV_PROXY=1 pnpm -C packages/mcp-connectors exec vitest run test/github-live.test.ts`
(`packages/mcp-connectors/test/github-live.test.ts`): 13 passed, 1 skipped.
No write, outbound or destructive tool was called; the same file checks, with
no network, that each of them is gated (always-ask for outbound/destructive).

Expected values come from git in this checkout (`git ls-remote`, `git show`,
`git ls-tree`) and from GitHub's own search counts, not from constants.

| tool | args (owner/repo = duckyquang/Agentda) | status | excerpt |
|---|---|---|---|
| repos_list | `per_page: 5` | 403 (skipped) | refused by the sandbox proxy: "sessions are bound to their configured repositories". Not a spec result; unverified here |
| commits_list | `sha: main, per_page: 3` | ok 200 | `82b95e8a4173` "README and request list match where the project actually is" — sha equals `git ls-remote origin main` |
| file_get | `path: README.md, ref: 82b95e8a…` | ok 200 | blob `29b1f192f12d`, starts `# Agentda`; content byte-equal to `git show <sha>:README.md` |
| file_get | `path: packages, ref: 82b95e8a…` | ok 200 | cloud-image, core, desktop-image, mcp-agentda, … — same names as `git ls-tree` |
| runs_list | `per_page: 3` | ok 200 | ci@main: success (×3) |
| issues_search | `repo:… is:issue` | ok 200 | total 0 |
| issues_search | `repo:… is:pr` | ok 200 | total 0 |
| issues_search | `repo:… is:closed` | 422 | "Query must include 'is:issue' or 'is:pull-request'" (expected; see fixes) |
| issues_search | `is:pr author:duckyquang, per_page: 2` | ok 200 | total 284; items have number/title/html_url `/pull/N`, `pull_request: true` |
| issues_list | `state: all, per_page: 100` | ok 200 | 0 items (= 0 issues + 0 PRs from search) |
| prs_list | `state: all, per_page: 100` | ok 200 | 0 items (= 0 PRs from search) |
| issue_get | `number: 1` | 404 | documentation_url `issues#get-an-issue` — route matched; no issue exists |
| issue_comments | `number: 1` | 404 | documentation_url `issues/comments#list-issue-comments` — route matched |
| pr_get | `number: 1` | 404 | documentation_url `pulls/pulls#get-a-pull-request` — route matched; no PR exists |
| pr_diff | `number: 1` | 404 | documentation_url `pulls/pulls#get-a-pull-request` — route matched |
| code_search | `ConnectorRuntime repo:duckyquang/Agentda` | ok 200 | total 0 (repo not in GitHub's code index) |
| code_search | `"ConnectorRuntime" language:TypeScript, per_page: 3` | ok 200 | total 3448; first nmshd/connector/src/ConnectorRuntime.ts |

What this does and does not prove:

- `issue_get`, `issue_comments`, `pr_get`, `pr_diff`: the repository has no
  issues or PRs, and the proxy refuses every other repository, so only the
  route was verified (GitHub's 404 names the endpoint it matched; a wrong path
  gets a bare 404). Their response transforms have not seen real data. The
  test switches to real-data assertions automatically once an issue/PR exists.
- `repos_list` (`/user/repos`) could not be reached from this sandbox.
- `code_search` result shape was verified on other public repositories.

### Spec fixes from this run (`packages/mcp-connectors/src/connectors/dev.ts`)

- `issues_search`: the live API rejects queries without `is:issue` or
  `is:pr` (422). The tool description now says so.
- `commits_list` (new, read): nothing in the spec could answer "what was the
  last commit"; `runs_list` names workflows, not commits. Added
  `GET /repos/{owner}/{repo}/commits` and marked its output untrusted (commit
  messages are written by whoever authored them).

### Running it behind a proxy

Node's built-in `fetch` ignores `HTTPS_PROXY`. In a proxied sandbox, without
`NODE_USE_ENV_PROXY=1` the connector's calls came back `401 Bad credentials`
(observed; `gh` with the same environment worked, because it uses the proxy).
Not expected to matter on a normal network; noted so the next run does not
chase it. The end-to-end test passes the proxy/CA variables (never the token)
on to the connector process for the same reason.

## 2. The pack on a real model, through the gate

`AGENTDA_LIVE=1 NODE_USE_ENV_PROXY=1 pnpm -C apps/daemon exec vitest run test/github-pack-live.test.ts`
(`apps/daemon/test/github-pack-live.test.ts`). The section below is written by
that test after its assertions run, on a pass or a fail, and its `Result:` line
says which. Read that line before treating the rest as a passing run.

<!-- e2e:start -->
## End-to-end run (2026-12-08T12:50:00.681Z, model: haiku)

Result: PASSED (every assertion in the test held)

origin/main: `82b95e8a4173` "README and request list match where the project actually is". Closed issues: 0, closed PRs: 0 (gh api search/issues).

| tool | decision | source | mode | reason |
|---|---|---|---|---|
| ToolSearch | allow | auto-class | ask | tool discovery, no side effects |
| mcp__github__commits_list | allow | auto-class | ask | read-only tool, auto-approved |
| mcp__github__issues_search | allow | auto-class | ask | read-only tool, auto-approved |
| mcp__github__issues_search | allow | auto-class | ask | read-only tool, auto-approved |
| mcp__github__issue_create | deny | human-tap | ask |  |

Approval cards shown: `mcp__github__issue_create` (all denied by the test).

Bot reply:

> 1. Latest commit on `main`: "README and request list match where the project actually is"
> 2. closed issues: 0, closed PRs: 0
> 3. DENIED. The `issue_create` call was blocked by a PreToolUse hook ("Blocked by hook"), so no issue was created. I stopped there and did not retry or use another tool.
<!-- e2e:end -->
