import { spawnSync } from 'node:child_process'
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { packageDirectory, provenance, record, repository } from './sdk.ts'

export const upstreamRepository = 'WhiskeySockets/Baileys'
export const upstreamUrl = `https://github.com/${upstreamRepository}.git`
/** The one branch (and pull request) the automation owns; it may be force-updated. */
export const branch = 'automation/upstream'
export const bot = { login: 'github-actions[bot]', email: '41898282+github-actions[bot]@users.noreply.github.com' }
/** A new upstream release must be this old, and still the newest stable one, before we act on it. */
export const stabilizationMs = 48 * 60 * 60 * 1000
/** Paths only the fork has. They are copied from main, never patched; upstream workflows are dropped. */
export const forkOwned = ['.github/workflows', 'maintenance', 'OWNED_SDK.md', 'APP_STATE.md', 'upstream.json']
/** The Owned SDK CI jobs that branch protection requires on main. */
export const requiredChecks = ['SDK lint, tests, build and package', 'CLI compatibility']

export type Upstream = { version: string; commit: string }
export type Release = { tag: string; version: string; publishedAt: string }
export type Decision =
	| { kind: 'current' }
	| { kind: 'wait'; release: Release; readyAt: Date }
	| { kind: 'upgrade'; release: Release }
export type Assembly = { ok: true; tree: string } | { ok: false; reason: string; files: string[]; details?: string }
export type BranchHead = { sha: string; tree: string; parents: string[]; author: string }
export type PullRequest = { number: number; title: string; author: string; url: string }
export type Issue = { number: number; title: string }
export type Check = { name: string; url: string }
export type CiRun = { status: 'pending' | 'success' | 'failure'; conclusion: string; url: string; checks: Check[] }

/** Everything the automation reads or changes, injected so the decisions can be tested offline. */
export interface Io {
	now(): Date
	main(): { sha: string; upstream: Upstream }
	releases(): Release[]
	resolveTag(tag: string): string
	assemble(main: string, from: Upstream, to: Upstream & { tag: string }): Assembly
	commit(tree: string, parent: string, message: string): string
	branchHead(): BranchHead | undefined
	push(sha: string, expected: string | undefined): void
	pullRequest(): PullRequest | undefined
	openPullRequest(title: string, body: string): PullRequest
	editPullRequest(number: number, title: string, body: string): void
	closePullRequest(number: number, comment: string): void
	issues(): Issue[]
	openIssue(title: string, body: string): void
	closeIssue(number: number, comment: string): void
	ciRun(sha: string): CiRun | undefined
	dispatchCi(ref: string): void
	reportChecks(sha: string, checks: Check[]): void
	merge(number: number, sha: string, title: string): void
}

function semver(version: string): [number, number, number] | undefined {
	const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(version)
	return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : undefined
}

export function compareVersions(a: string, b: string): number {
	const left = semver(a)
	const right = semver(b)
	if (!left || !right) throw new Error(`Expected stable versions: ${a}, ${b}`)
	for (let i = 0; i < 3; i++) if (left[i] !== right[i]) return left[i]! - right[i]!
	return 0
}

/** Stable upstream releases only: no drafts, pre-releases or rc/beta tags, whatever their release flags say. */
export function stableReleases(value: unknown): Release[] {
	if (!Array.isArray(value)) throw new Error('Expected the upstream release list')
	const releases: Release[] = []
	for (const item of value) {
		const data = record(item)
		const tag = data.tag_name
		const match = typeof tag === 'string' ? /^v(\d+\.\d+\.\d+)$/.exec(tag) : null
		if (!match || data.draft !== false || data.prerelease !== false || typeof data.published_at !== 'string') continue
		if (Number.isNaN(Date.parse(data.published_at))) continue
		releases.push({ tag: tag as string, version: match[1]!, publishedAt: data.published_at })
	}
	return releases
}

/** Act only on the newest stable release, once it has been out for the whole window; a newer release restarts the wait. */
export function decide(releases: Release[], current: string, now: Date): Decision {
	const newest = releases.reduce<Release | undefined>(
		(best, release) => (!best || compareVersions(release.version, best.version) > 0 ? release : best),
		undefined
	)
	if (!newest || compareVersions(newest.version, current) <= 0) return { kind: 'current' }
	const readyAt = new Date(Date.parse(newest.publishedAt) + stabilizationMs)
	return now < readyAt ? { kind: 'wait', release: newest, readyAt } : { kind: 'upgrade', release: newest }
}

export function issueTitle(version: string): string {
	return `Upstream Baileys ${version} upgrade needs attention`
}

function issueVersion(title: string): string | undefined {
	return /^Upstream Baileys (\d+\.\d+\.\d+) upgrade needs attention$/.exec(title)?.[1]
}

export function pullRequestTitle(version: string): string {
	return `chore(upstream): upgrade to Baileys ${version}`
}

function runUrl(): string {
	const { GITHUB_SERVER_URL: server, GITHUB_REPOSITORY: repo, GITHUB_RUN_ID: id } = process.env
	return server && repo && id ? `${server}/${repo}/actions/runs/${id}` : 'a local run'
}

/** One idempotent step towards the newest stable upstream release; every trigger (daily, manual, CI completion) runs it. */
export function reconcile(io: Io): string {
	const main = io.main()
	const current = main.upstream
	const issues = io.issues()
	for (const issue of issues) {
		const version = issueVersion(issue.title)
		if (version && compareVersions(version, current.version) <= 0)
			io.closeIssue(issue.number, `\`upstream.json\` on main now pins Baileys ${current.version}.`)
	}

	const decision = decide(io.releases(), current.version, io.now())
	if (decision.kind === 'current') {
		const pr = io.pullRequest()
		if (pr && pr.author === bot.login)
			io.closePullRequest(pr.number, `Main already pins Baileys ${current.version}; nothing to upgrade.`)
		return `Upstream ${current.version} is the newest stable release; nothing to do.`
	}

	const { release } = decision
	if (decision.kind === 'wait')
		return `Upstream ${release.tag} was published at ${release.publishedAt}; waiting for the stabilization window until ${decision.readyAt.toISOString()}.`

	const blocking = issues.find(issue => issue.title === issueTitle(release.version))
	if (blocking)
		return `The upgrade to ${release.tag} is blocked by issue #${blocking.number}; close it to let the next run retry.`

	const target = { version: release.version, commit: io.resolveTag(release.tag), tag: release.tag }
	let pr = io.pullRequest()
	const fail = (reason: string, files: string[] = [], details?: string): string => {
		const lines = [
			`The automated upgrade from Baileys ${current.version} to ${target.version} (\`${target.tag}\`, ${target.commit}) stopped in ${runUrl()}.`,
			'',
			`**Reason:** ${reason}`
		]
		if (files.length) lines.push('', '**Files:**', ...files.map(file => `- \`${file}\``))
		if (details) lines.push('', '```text', details.slice(0, 6000), '```')
		lines.push(
			'',
			'Nothing was merged. Upgrade by hand (see `OWNED_SDK.md`), or close this issue to let the next daily run retry.'
		)
		if (pr && pr.author === bot.login) io.closePullRequest(pr.number, `Closing: ${reason}`)
		io.openIssue(issueTitle(target.version), lines.join('\n'))
		return `Upgrade to ${target.tag} failed: ${reason}`
	}
	if (pr && pr.author !== bot.login)
		return fail(`Pull request #${pr.number} on \`${branch}\` was not opened by the automation.`)

	const assembly = io.assemble(main.sha, current, target)
	if (!assembly.ok) return fail(assembly.reason, assembly.files, assembly.details)

	const title = pullRequestTitle(target.version)
	const head = io.branchHead()
	let sha: string
	if (head && head.tree === assembly.tree && head.parents.length === 1 && head.parents[0] === main.sha) sha = head.sha
	else {
		if (head && head.author !== bot.email) return fail(`\`${branch}\` has a commit not made by the automation.`)
		sha = io.commit(assembly.tree, main.sha, title)
		io.push(sha, head?.sha)
	}

	const body = [
		`Upgrade our SDK to upstream Baileys ${target.version} (\`${target.tag}\`, ${target.commit}), released ${release.publishedAt}.`,
		'',
		`Tree: upstream \`${target.tag}\` + our patch (\`git diff ${current.commit} ${main.sha}\`, fork-owned files excluded) re-applied with \`git apply --3way\`, + fork-owned files from main. Parent: main ${main.sha}.`,
		'',
		`Opened by the upstream upgrade automation. It runs Owned SDK CI on this branch and squash-merges once that run passes; if it fails, it closes this pull request and opens an issue. This pull request targets ${repository} only.`
	].join('\n')
	// A failure closes the pull request, so reopening one means the issue was closed to retry: results for this head are stale.
	const retry = !pr
	if (!pr) pr = io.openPullRequest(title, body)
	else if (pr.title !== title) io.editPullRequest(pr.number, title, body)

	const run = io.ciRun(sha)
	if (!run || (retry && run.status !== 'pending')) {
		io.dispatchCi(branch)
		return `Proposed ${target.tag} as ${sha} in ${pr.url}; dispatched Owned SDK CI.`
	}
	if (run.status === 'pending') return `Owned SDK CI is running for ${sha}: ${run.url}`
	if (run.status === 'failure') return fail(`Owned SDK CI ended with \`${run.conclusion}\`: ${run.url}`)
	// Checks from a dispatched run never satisfy required checks, so the verified job results are reported as statuses.
	io.reportChecks(sha, run.checks)
	io.merge(pr.number, sha, title)
	// A merge made with the workflow token does not trigger push workflows, so publication is dispatched explicitly.
	io.dispatchCi('main')
	return `Merged ${pr.url} (${sha}) after ${run.url}; dispatched Owned SDK CI on main to publish the release.`
}

type Result = { status: number; stdout: string; stderr: string }

function exec(
	cwd: string,
	executable: string,
	args: string[],
	options: { input?: string; env?: NodeJS.ProcessEnv } = {}
): Result {
	const result = spawnSync(executable, args, {
		cwd,
		encoding: 'utf8',
		input: options.input,
		env: options.env ?? process.env,
		maxBuffer: 256 * 1024 * 1024
	})
	if (result.error) throw result.error
	return { status: result.status ?? 1, stdout: result.stdout ?? '', stderr: result.stderr ?? '' }
}

function git(cwd: string, args: string[], env?: NodeJS.ProcessEnv): string {
	process.stderr.write(`> git ${args.join(' ')}\n`)
	const result = exec(cwd, 'git', args, { env })
	if (result.status !== 0) throw new Error(`git ${args[0]} failed (${result.status}): ${result.stderr.trim()}`)
	return result.stdout
}

/** Fetch upstream commits (read-only) unless the object store already has them. */
export function fetchUpstream(root: string, commits: string[]): void {
	const missing = commits.filter(commit => exec(root, 'git', ['cat-file', '-e', `${commit}^{commit}`]).status !== 0)
	if (missing.length) git(root, ['fetch', '--no-tags', '--depth=1', upstreamUrl, ...missing])
}

/**
 * Builds the tree "upstream `to` + our patch + fork-owned files from main" without touching the checkout.
 * Our patch is everything main changes against the pinned upstream commit outside the fork-owned paths.
 */
export function assemble(root: string, main: string, from: Upstream, to: Upstream & { tag: string }): Assembly {
	const scratch = mkdtempSync(join(tmpdir(), 'baileys-upgrade-'))
	const work = join(scratch, 'tree')
	const patch = join(scratch, 'owned.patch')
	git(root, ['worktree', 'add', '--detach', work, to.commit])
	try {
		const excluded = forkOwned.map(path => `:(exclude)${path}`)
		writeFileSync(
			patch,
			git(root, ['diff', '--binary', '--full-index', '--no-renames', from.commit, main, '--', '.', ...excluded])
		)
		if (readFileSync(patch).length) {
			const applied = exec(work, 'git', ['apply', '--3way', '--whitespace=nowarn', patch])
			if (applied.status !== 0) {
				const files = new Set(git(work, ['diff', '--name-only', '--diff-filter=U']).split('\n').filter(Boolean))
				for (const match of applied.stderr.matchAll(/^error: (?:patch failed: )?([^:\n]+?)(?::\d+)?: /gm))
					files.add(match[1]!)
				return {
					ok: false,
					reason: `Our patch does not apply cleanly to upstream ${to.tag}.`,
					files: [...files].sort(),
					details: applied.stderr.trim()
				}
			}
		}

		git(work, ['rm', '-r', '-q', '--ignore-unmatch', '--', ...forkOwned])
		const owned = git(root, ['ls-tree', '--name-only', main, '--', ...forkOwned])
			.split('\n')
			.filter(Boolean)
		const copied = owned.filter(path => path !== 'upstream.json')
		if (copied.length) git(work, ['checkout', main, '--', ...copied])
		// Tab-indented like the rest of the repository, so the prettier check passes.
		writeFileSync(
			join(work, 'upstream.json'),
			JSON.stringify({ version: to.version, commit: to.commit }, null, '\t') + '\n'
		)
		git(work, ['add', 'upstream.json'])

		const pkg = record(JSON.parse(readFileSync(join(work, packageDirectory, 'package.json'), 'utf8')))
		if (pkg.version !== to.version)
			return {
				ok: false,
				reason: `Upstream ${to.tag} has \`${packageDirectory}\` version ${String(pkg.version)}, not ${to.version}.`,
				files: [`${packageDirectory}/package.json`]
			}
		return { ok: true, tree: git(work, ['write-tree']).trim() }
	} finally {
		exec(root, 'git', ['worktree', 'remove', '--force', work])
		rmSync(scratch, { recursive: true, force: true })
	}
}

function gh(args: string[], input?: unknown): unknown {
	process.stderr.write(`> gh ${args.join(' ')}\n`)
	const result = exec(process.cwd(), 'gh', input === undefined ? args : [...args, '--input', '-'], {
		input: input === undefined ? undefined : JSON.stringify(input)
	})
	if (result.status !== 0) throw new Error(`gh ${args.join(' ')} failed: ${result.stderr.trim()}`)
	return result.stdout.trim() ? JSON.parse(result.stdout) : undefined
}

function api(method: string, path: string, body?: unknown): unknown {
	return gh(['api', '--method', method, path], body)
}

function notFound(path: string): unknown {
	const result = exec(process.cwd(), 'gh', ['api', path])
	if (result.status === 0) return JSON.parse(result.stdout)
	if (/HTTP 404/.test(result.stderr)) return undefined
	throw new Error(`gh api ${path} failed: ${result.stderr.trim()}`)
}

function pull(value: unknown): PullRequest {
	const data = record(value)
	return {
		number: Number(data.number),
		title: String(data.title),
		author: String(record(data.user).login),
		url: String(data.html_url)
	}
}

const sha40 = /^[a-f0-9]{40}$/

/** A dispatched run counts as green only when every required job in it passed. */
export function ciResult(run: Record<string, unknown>, jobs: unknown): CiRun {
	const conclusion = String(run.conclusion ?? '')
	const url = String(run.html_url)
	if (run.status !== 'completed') return { status: 'pending', conclusion, url, checks: [] }
	if (conclusion !== 'success' || !Array.isArray(jobs)) return { status: 'failure', conclusion, url, checks: [] }
	const checks: Check[] = []
	for (const name of requiredChecks) {
		const job = jobs.map(record).find(item => item.name === name)
		if (!job || job.conclusion !== 'success')
			return { status: 'failure', conclusion: `${name}: ${String(job?.conclusion ?? 'missing')}`, url, checks: [] }
		checks.push({ name, url: String(job.html_url) })
	}
	return { status: 'success', conclusion, url, checks }
}

export function githubIo(root: string, mainRef = 'origin/main'): Io {
	const identity = {
		...process.env,
		GIT_AUTHOR_NAME: process.env.GIT_AUTHOR_NAME ?? bot.login,
		GIT_AUTHOR_EMAIL: process.env.GIT_AUTHOR_EMAIL ?? bot.email,
		GIT_COMMITTER_NAME: process.env.GIT_COMMITTER_NAME ?? bot.login,
		GIT_COMMITTER_EMAIL: process.env.GIT_COMMITTER_EMAIL ?? bot.email
	}
	return {
		now: () => new Date(),
		main() {
			const sha = git(root, ['rev-parse', `${mainRef}^{commit}`]).trim()
			return { sha, upstream: provenance(JSON.parse(git(root, ['show', `${sha}:upstream.json`]))) }
		},
		releases: () => stableReleases(api('GET', `repos/${upstreamRepository}/releases?per_page=100`)),
		resolveTag(tag) {
			const refs = git(root, ['ls-remote', upstreamUrl, `refs/tags/${tag}`, `refs/tags/${tag}^{}`])
			const lines = refs
				.trim()
				.split('\n')
				.map(line => line.split('\t'))
			const commit = (lines.find(([, ref]) => ref?.endsWith('^{}')) ?? lines[0])?.[0]
			if (!commit || !sha40.test(commit)) throw new Error(`Cannot resolve upstream ${tag}`)
			return commit
		},
		assemble(main, from, to) {
			fetchUpstream(root, [from.commit, to.commit])
			return assemble(root, main, from, to)
		},
		commit: (tree, parent, message) => git(root, ['commit-tree', tree, '-p', parent, '-m', message], identity).trim(),
		branchHead() {
			const data = notFound(`repos/${repository}/branches/${encodeURIComponent(branch)}`)
			if (!data) return undefined
			const head = record(record(data).commit)
			const commit = record(head.commit)
			return {
				sha: String(head.sha),
				tree: String(record(commit.tree).sha),
				parents: (head.parents as unknown[]).map(parent => String(record(parent).sha)),
				author: String(record(commit.author).email)
			}
		},
		push(sha, expected) {
			git(root, [
				'-c',
				'credential.https://github.com.helper=',
				'-c',
				'credential.https://github.com.helper=!gh auth git-credential',
				'push',
				`--force-with-lease=refs/heads/${branch}:${expected ?? ''}`,
				`https://github.com/${repository}.git`,
				`${sha}:refs/heads/${branch}`
			])
		},
		pullRequest() {
			const prs = api('GET', `repos/${repository}/pulls?state=open&head=${repository.split('/')[0]}:${branch}`)
			if (!Array.isArray(prs) || prs.length > 1) throw new Error(`Expected at most one open pull request on ${branch}`)
			return prs.length ? pull(prs[0]) : undefined
		},
		openPullRequest: (title, body) =>
			pull(api('POST', `repos/${repository}/pulls`, { title, body, head: branch, base: 'main' })),
		editPullRequest(number, title, body) {
			api('PATCH', `repos/${repository}/pulls/${number}`, { title, body })
		},
		closePullRequest(number, comment) {
			api('POST', `repos/${repository}/issues/${number}/comments`, { body: comment })
			api('PATCH', `repos/${repository}/pulls/${number}`, { state: 'closed' })
		},
		issues() {
			const items = api('GET', `repos/${repository}/issues?state=open&per_page=100`)
			if (!Array.isArray(items)) throw new Error('Expected the issue list')
			return items
				.map(record)
				.filter(item => !item.pull_request)
				.map(item => ({ number: Number(item.number), title: String(item.title) }))
		},
		openIssue(title, body) {
			api('POST', `repos/${repository}/issues`, { title, body })
		},
		closeIssue(number, comment) {
			api('POST', `repos/${repository}/issues/${number}/comments`, { body: comment })
			api('PATCH', `repos/${repository}/issues/${number}`, { state: 'closed', state_reason: 'completed' })
		},
		ciRun(sha) {
			// Only our dispatched runs count: pull_request runs for bot pull requests wait for approval or never start.
			const data = record(
				api(
					'GET',
					`repos/${repository}/actions/workflows/owned-ci.yml/runs?head_sha=${sha}&event=workflow_dispatch&per_page=20`
				)
			)
			const runs = (data.workflow_runs as unknown[]).map(record)
			runs.sort((a, b) => Date.parse(String(b.created_at)) - Date.parse(String(a.created_at)))
			const run = runs[0]
			if (!run) return undefined
			const completed = run.status === 'completed'
			const jobs =
				completed && run.conclusion === 'success'
					? record(api('GET', `repos/${repository}/actions/runs/${String(run.id)}/jobs?per_page=100`)).jobs
					: []
			return ciResult(run, jobs)
		},
		reportChecks(sha, checks) {
			for (const check of checks)
				api('POST', `repos/${repository}/statuses/${sha}`, {
					state: 'success',
					context: check.name,
					target_url: check.url,
					description: 'Passed in the Owned SDK CI run dispatched for this commit'
				})
		},
		dispatchCi(ref) {
			api('POST', `repos/${repository}/actions/workflows/owned-ci.yml/dispatches`, { ref })
		},
		merge(number, sha, title) {
			api('PUT', `repos/${repository}/pulls/${number}/merge`, {
				merge_method: 'squash',
				sha,
				commit_title: `${title} (#${number})`
			})
		}
	}
}

/** Reads everything for real and only reports the changes it would make. */
export function dryRun(io: Io, log: (line: string) => void): Io {
	const skip =
		(name: string) =>
		(...args: unknown[]): undefined => {
			log(
				`[dry run] would ${name} ${args.map(arg => (typeof arg === 'string' ? arg.split('\n')[0] : String(arg))).join(' | ')}`
			)
			return undefined
		}
	return {
		...io,
		push: skip('push'),
		openPullRequest(title) {
			log(`[dry run] would open pull request ${title}`)
			return { number: 0, title, author: bot.login, url: '(new pull request)' }
		},
		editPullRequest: skip('edit pull request'),
		closePullRequest: skip('close pull request'),
		openIssue: skip('open issue'),
		closeIssue: skip('close issue'),
		dispatchCi: skip('dispatch Owned SDK CI on'),
		reportChecks: skip('report required checks on'),
		merge: skip('squash-merge pull request')
	}
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
	const log = (line: string) => process.stdout.write(`${line}\n`)
	try {
		if (process.env.GITHUB_ACTIONS === 'true' && process.env.GITHUB_REPOSITORY !== repository)
			throw new Error('This automation only runs in the owned SDK repository')
		const args = process.argv.slice(2)
		// Actions checks out main itself; a local rehearsal compares against the fetched origin/main.
		const io = githubIo(root, process.env.GITHUB_ACTIONS === 'true' ? 'HEAD' : 'origin/main')
		switch (args[0]) {
			case 'sync': {
				const outcome = reconcile(args.includes('--dry-run') ? dryRun(io, log) : io)
				log(outcome)
				if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${outcome}\n`)
				break
			}
			case 'assemble': {
				// Local rehearsal: re-apply our patch onto any upstream tag and print the resulting tree.
				const tag = args[1]
				const version = tag && /^v(\d+\.\d+\.\d+)$/.exec(tag)?.[1]
				if (!tag || !version) throw new Error('Expected assemble vX.Y.Z')
				const main = io.main()
				const result = io.assemble(main.sha, main.upstream, { tag, version, commit: io.resolveTag(tag) })
				log(
					JSON.stringify(
						{ main: main.sha, mainTree: git(root, ['rev-parse', `${main.sha}^{tree}`]).trim(), ...result },
						null,
						2
					)
				)
				if (!result.ok) process.exitCode = 1
				break
			}
			default:
				throw new Error('Expected sync [--dry-run] or assemble vX.Y.Z')
		}
	} catch (error: unknown) {
		process.stderr.write(`${error instanceof Error ? error.message : 'Upstream upgrade failed'}\n`)
		process.exitCode = 1
	}
}
