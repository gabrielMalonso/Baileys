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
export type PullRequest = { number: number; title: string; author: string; url: string; branch: string }
/** What the coding agent receives. `key` stays the same until main or the target changes, so repeats can be ignored. */
export type AgentRequest = {
	key: string
	version: string
	tag: string
	commit: string
	currentVersion: string
	mainCommit: string
	reason: string
	files: string[]
	pullRequestTitle: string
	runUrl: string
}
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
	/** Open pull requests from branches of this repository; forks cannot influence the automation. */
	pullRequests(): PullRequest[]
	openPullRequest(title: string, body: string): PullRequest
	editPullRequest(number: number, title: string, body: string): void
	closePullRequest(number: number, comment: string): void
	/** Hands an upgrade the automation cannot finish to a coding agent. Throws unless the request was accepted. */
	askAgent(request: AgentRequest): void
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

const titlePrefix = 'chore(upstream): upgrade to Baileys '

export function pullRequestTitle(version: string): string {
	return `${titlePrefix}${version}`
}

function runUrl(): string {
	const { GITHUB_SERVER_URL: server, GITHUB_REPOSITORY: repo, GITHUB_RUN_ID: id } = process.env
	return server && repo && id ? `${server}/${repo}/actions/runs/${id}` : 'a local run'
}

/** One idempotent step towards the newest stable upstream release; every trigger (daily, manual, CI completion) runs it. */
export function reconcile(io: Io): string {
	const main = io.main()
	const current = main.upstream
	const decision = decide(io.releases(), current.version, io.now())
	if (decision.kind === 'current') {
		const pr = io.pullRequests().find(item => item.branch === branch && item.author === bot.login)
		if (pr) io.closePullRequest(pr.number, `Main already pins Baileys ${current.version}; nothing to upgrade.`)
		return `Upstream ${current.version} is the newest stable release; nothing to do.`
	}

	const { release } = decision
	if (decision.kind === 'wait')
		return `Upstream ${release.tag} was published at ${release.publishedAt}; waiting for the stabilization window until ${decision.readyAt.toISOString()}.`

	// One upgrade by an agent or a person at a time, whatever its version: the next one starts from its result.
	const prs = io.pullRequests()
	const manual = prs.find(item => item.author !== bot.login && item.title.startsWith(titlePrefix))
	if (manual) return `The upgrade to ${release.tag} waits for ${manual.url}; merge or close it to continue.`

	const target = { version: release.version, commit: io.resolveTag(release.tag), tag: release.tag }
	let pr = prs.find(item => item.branch === branch)
	const handOver = (reason: string, files: string[] = []): string => {
		io.askAgent({
			key: `${target.version}@${main.sha}`,
			version: target.version,
			tag: target.tag,
			commit: target.commit,
			currentVersion: current.version,
			mainCommit: main.sha,
			reason,
			files,
			pullRequestTitle: pullRequestTitle(target.version),
			runUrl: runUrl()
		})
		return `Asked the agent to upgrade to ${target.tag}: ${reason}`
	}
	if (pr && pr.author !== bot.login)
		return handOver(`Pull request #${pr.number} on \`${branch}\` was not opened by the automation.`)

	const assembly = io.assemble(main.sha, current, target)
	if (!assembly.ok) {
		if (assembly.details) process.stderr.write(`${assembly.details}\n`)
		// An open proposal is for an older release or main; it can no longer be merged.
		if (pr) io.closePullRequest(pr.number, `Closing: ${assembly.reason}`)
		return handOver(assembly.reason, assembly.files)
	}

	const title = pullRequestTitle(target.version)
	const head = io.branchHead()
	let sha: string
	if (head && head.tree === assembly.tree && head.parents.length === 1 && head.parents[0] === main.sha) sha = head.sha
	else {
		if (head && head.author !== bot.email) return handOver(`\`${branch}\` has a commit not made by the automation.`)
		sha = io.commit(assembly.tree, main.sha, title)
		io.push(sha, head?.sha)
	}

	const body = [
		`Upgrade our SDK to upstream Baileys ${target.version} (\`${target.tag}\`, ${target.commit}), released ${release.publishedAt}.`,
		'',
		`Tree: upstream \`${target.tag}\` + our patch (\`git diff ${current.commit} ${main.sha}\`, fork-owned files excluded) re-applied with \`git apply --3way\`, + fork-owned files from main. Parent: main ${main.sha}.`,
		'',
		`Opened by the upstream upgrade automation. It runs Owned SDK CI on this branch and squash-merges once that run passes; if it fails, it leaves this pull request open and asks a coding agent to finish the upgrade. Close it to retry with a new CI run. This pull request targets ${repository} only.`
	].join('\n')
	// No open proposal but a finished run for this head: someone closed the pull request to retry, so that result is stale.
	const retry = !pr
	if (!pr) pr = io.openPullRequest(title, body)
	else if (pr.title !== title) io.editPullRequest(pr.number, title, body)

	const run = io.ciRun(sha)
	if (!run || (retry && run.status !== 'pending')) {
		io.dispatchCi(branch)
		return `Proposed ${target.tag} as ${sha} in ${pr.url}; dispatched Owned SDK CI.`
	}
	if (run.status === 'pending') return `Owned SDK CI is running for ${sha}: ${run.url}`
	// The proposal stays open, so later runs neither rebuild it nor repeat its CI while the agent works.
	if (run.status === 'failure') return handOver(`Owned SDK CI ended with \`${run.conclusion}\`: ${run.url}`)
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
		url: String(data.html_url),
		branch: String(record(data.head).ref)
	}
}

const sha40 = /^[a-f0-9]{40}$/

/**
 * Reads a dispatched run from its required jobs. They decide before the run completes, because the run's own last job
 * is what resumes the upgrade.
 */
export function ciResult(run: Record<string, unknown>, jobs: unknown): CiRun {
	const conclusion = String(run.conclusion ?? '')
	const url = String(run.html_url)
	if (!Array.isArray(jobs)) throw new Error('Expected the CI job list')
	const required = requiredChecks.map(name => ({ name, job: jobs.map(record).find(item => item.name === name) }))
	const failed = required.find(({ job }) => job?.status === 'completed' && job.conclusion !== 'success')
	if (failed)
		return { status: 'failure', conclusion: `${failed.name}: ${String(failed.job!.conclusion)}`, url, checks: [] }
	const waiting = required.find(({ job }) => job?.status !== 'completed')
	if (waiting && run.status !== 'completed') return { status: 'pending', conclusion, url, checks: [] }
	if (waiting) return { status: 'failure', conclusion: `${waiting.name}: missing`, url, checks: [] }
	return {
		status: 'success',
		conclusion: 'success',
		url,
		checks: required.map(({ name, job }) => ({ name, url: String(job!.html_url) }))
	}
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
		pullRequests() {
			const prs = api('GET', `repos/${repository}/pulls?state=open&per_page=100`)
			if (!Array.isArray(prs)) throw new Error('Expected the pull request list')
			return prs
				.map(record)
				.filter(item => {
					const source = record(item.head).repo
					return source !== null && record(source).full_name === repository
				})
				.map(pull)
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
		askAgent(request) {
			const url = process.env.UPGRADE_WEBHOOK_URL
			if (!url) throw new Error(`UPGRADE_WEBHOOK_URL is not set; nobody was told: ${request.reason}`)
			// The URL is a credential: it goes through stdin and never into an error message.
			const config = [`url = ${JSON.stringify(url)}`, `data-raw = ${JSON.stringify(JSON.stringify(request))}`]
			// The status is the last line, after any response body: with `--output /dev/null`, curl 8.5 fails instead of retrying.
			const args = ['--config', '-', '--silent', '--write-out', '\\n%{http_code}']
			const limits = ['--max-time', '30', '--retry', '3', '--header', 'content-type: application/json']
			const { stdout } = exec(process.cwd(), 'curl', [...args, ...limits], { input: config.join('\n') })
			const status = stdout.split('\n').at(-1)!
			if (!/^2\d\d$/.test(status))
				throw new Error(`The agent webhook answered ${status || 'nothing'}; nobody was told: ${request.reason}`)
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
			const jobs = record(api('GET', `repos/${repository}/actions/runs/${String(run.id)}/jobs?per_page=100`)).jobs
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
			return { number: 0, title, author: bot.login, url: '(new pull request)', branch }
		},
		editPullRequest: skip('edit pull request'),
		closePullRequest: skip('close pull request'),
		askAgent: request => log(`[dry run] would ask the agent ${JSON.stringify(request)}`),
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
