import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import {
	type AgentRequest,
	assemble,
	ciResult,
	bot,
	branch,
	type BranchHead,
	type CiRun,
	decide,
	type Io,
	type PullRequest,
	pullRequestTitle,
	reconcile,
	requiredChecks,
	type Release,
	stableReleases
} from './upstream.ts'

const hour = 60 * 60 * 1000
const now = new Date('2026-12-20T12:00:00Z')
const ago = (hours: number) => new Date(now.getTime() - hours * hour).toISOString()
const sha = (c: string) => c.repeat(40)

test('only stable vX.Y.Z releases are candidates', () => {
	const releases = stableReleases([
		{ tag_name: 'v7.3.0', draft: false, prerelease: false, published_at: ago(50) },
		{ tag_name: 'v7.4.0-rc1', draft: false, prerelease: false, published_at: ago(60) },
		{ tag_name: 'v7.4.0', draft: false, prerelease: true, published_at: ago(60) },
		{ tag_name: 'v7.5.0', draft: true, prerelease: false, published_at: null },
		{ tag_name: 'protococktail@3.0.0', draft: false, prerelease: false, published_at: ago(60) }
	])
	assert.deepEqual(releases, [{ tag: 'v7.3.0', version: '7.3.0', publishedAt: ago(50) }])
	assert.throws(() => stableReleases({}))
})

test('the newest stable release must be 48 hours old, and a newer release restarts the wait', () => {
	const r = (version: string, hours: number): Release => ({ tag: `v${version}`, version, publishedAt: ago(hours) })
	assert.deepEqual(decide([], '7.2.0', now), { kind: 'current' })
	assert.deepEqual(decide([r('7.2.0', 100), r('7.1.9', 200)], '7.2.0', now), { kind: 'current' })
	assert.deepEqual(decide([r('7.2.0', 100)], '7.10.0', now), { kind: 'current' })
	assert.equal(decide([r('7.3.0', 47.9)], '7.2.0', now).kind, 'wait')
	assert.deepEqual(decide([r('7.3.0', 48)], '7.2.0', now), { kind: 'upgrade', release: r('7.3.0', 48) })
	// 7.3.0 matured, but 7.3.1 appeared since: wait for 7.3.1 rather than take the superseded release.
	const reset = decide([r('7.3.0', 72), r('7.3.1', 2)], '7.2.0', now)
	assert.equal(reset.kind, 'wait')
	assert.equal(reset.kind === 'wait' && reset.release.version, '7.3.1')
	assert.equal(reset.kind === 'wait' && reset.readyAt.toISOString(), new Date(now.getTime() + 46 * hour).toISOString())
	assert.equal(decide([r('7.10.0', 49), r('7.9.0', 50)], '7.2.0', now).kind === 'upgrade', true)
})

type State = {
	releases: Release[]
	prs?: PullRequest[]
	head?: BranchHead
	ci?: CiRun
	assembly?: ReturnType<Io['assemble']>
	webhookDown?: boolean
}

function fake(state: State) {
	const calls: string[] = []
	const requests: AgentRequest[] = []
	const io: Io = {
		now: () => now,
		main: () => ({ sha: sha('m'), upstream: { version: '7.2.0', commit: sha('a') } }),
		releases: () => state.releases,
		resolveTag: tag => (calls.push(`resolve ${tag}`), sha('b')),
		assemble: (main, from, to) => (
			calls.push(`assemble ${from.commit.slice(0, 1)}->${to.commit.slice(0, 1)} on ${main.slice(0, 1)}`),
			state.assembly ?? { ok: true, tree: sha('t') }
		),
		commit: (tree, parent) => (calls.push(`commit ${tree.slice(0, 1)} ^${parent.slice(0, 1)}`), sha('c')),
		branchHead: () => state.head,
		push: (commit, expected) => void calls.push(`push ${commit.slice(0, 1)} lease ${expected?.slice(0, 1) ?? 'none'}`),
		pullRequests: () => state.prs ?? [],
		openPullRequest: title => (
			calls.push(`open pr ${title}`),
			{ number: 12, title, author: bot.login, url: 'https://example.invalid/pr/12', branch }
		),
		editPullRequest: (n, title) => void calls.push(`edit pr #${n} ${title}`),
		closePullRequest: n => void calls.push(`close pr #${n}`),
		askAgent(request) {
			if (state.webhookDown) throw new Error('The agent webhook answered 500')
			calls.push(`ask ${request.key.slice(0, 7)}`)
			requests.push(request)
		},
		ciRun: commit => (calls.push(`ci ${commit.slice(0, 1)}`), state.ci),
		dispatchCi: ref => void calls.push(`dispatch ${ref}`),
		reportChecks: (commit, checks) =>
			void calls.push(`report ${checks.map(check => check.name).join(', ')} on ${commit.slice(0, 1)}`),
		merge: (n, commit) => void calls.push(`merge #${n} ${commit.slice(0, 1)}`)
	}
	return { io, calls, requests }
}

const mature: Release = { tag: 'v7.3.0', version: '7.3.0', publishedAt: ago(49) }
const botPr: PullRequest = {
	number: 12,
	title: pullRequestTitle('7.3.0'),
	author: bot.login,
	url: 'https://example.invalid/pr/12',
	branch
}
const agentPr: PullRequest = {
	number: 20,
	title: pullRequestTitle('7.3.0'),
	author: 'someone',
	url: 'https://example.invalid/pr/20',
	branch: 'upgrade/7.3.0'
}
const green: CiRun = {
	status: 'success',
	conclusion: 'success',
	url: 'run',
	checks: requiredChecks.map(name => ({ name, url: `job ${name}` }))
}
const ownHead: BranchHead = { sha: sha('c'), tree: sha('t'), parents: [sha('m')], author: bot.email }

test('nothing is written while main is current or the release is in its window', () => {
	const current = fake({ releases: [{ ...mature, tag: 'v7.2.0', version: '7.2.0' }] })
	assert.match(reconcile(current.io), /newest stable release/)
	assert.deepEqual(current.calls, [])

	const waiting = fake({ releases: [{ ...mature, publishedAt: ago(10) }] })
	assert.match(reconcile(waiting.io), /waiting for the stabilization window until 2026-12-22T02:00:00.000Z/)
	assert.deepEqual(waiting.calls, [])
})

test('a leftover bot pull request closes once main is current; others are left alone', () => {
	const { io, calls } = fake({ releases: [], prs: [agentPr, botPr] })
	reconcile(io)
	assert.deepEqual(calls, ['close pr #12'])
})

test('a clean upgrade proposes one commit on main and dispatches CI', () => {
	const { io, calls } = fake({ releases: [mature] })
	assert.match(reconcile(io), /dispatched Owned SDK CI/)
	assert.deepEqual(calls, [
		'resolve v7.3.0',
		'assemble a->b on m',
		'commit t ^m',
		'push c lease none',
		`open pr ${pullRequestTitle('7.3.0')}`,
		'ci c',
		`dispatch ${branch}`
	])
})

test('an unchanged proposal is not pushed again; pending CI waits', () => {
	const { io, calls } = fake({
		releases: [mature],
		prs: [botPr],
		head: ownHead,
		ci: { status: 'pending', conclusion: '', url: 'run', checks: [] }
	})
	assert.match(reconcile(io), /running/)
	assert.deepEqual(calls, ['resolve v7.3.0', 'assemble a->b on m', 'ci c'])
})

test('green CI squash-merges the exact head and dispatches publication on main', () => {
	const { io, calls } = fake({
		releases: [mature],
		prs: [botPr],
		head: ownHead,
		ci: green
	})
	assert.match(reconcile(io), /Merged/)
	assert.deepEqual(calls.slice(-3), [`report ${requiredChecks.join(', ')} on c`, 'merge #12 c', 'dispatch main'])
})

test('main moving on rebuilds the proposal on the new main under a lease', () => {
	const { io, calls } = fake({
		releases: [mature],
		prs: [{ ...botPr, title: pullRequestTitle('7.2.9') }],
		head: { ...ownHead, sha: sha('o'), parents: [sha('p')] },
		ci: green
	})
	reconcile(io)
	assert.deepEqual(calls, [
		'resolve v7.3.0',
		'assemble a->b on m',
		'commit t ^m',
		'push c lease o',
		`edit pr #12 ${pullRequestTitle('7.3.0')}`,
		'ci c',
		`report ${requiredChecks.join(', ')} on c`,
		'merge #12 c',
		'dispatch main'
	])
})

const conflict: ReturnType<Io['assemble']> = {
	ok: false,
	reason: 'Our patch does not apply cleanly.',
	files: ['packages/baileys/src/Utils/chat-utils.ts']
}

test('a conflict closes the bot pull request, pushes nothing and hands the upgrade to the agent', () => {
	const { io, calls, requests } = fake({ releases: [mature], prs: [botPr], assembly: conflict })
	assert.match(reconcile(io), /Asked the agent to upgrade to v7.3.0/)
	assert.deepEqual(calls, ['resolve v7.3.0', 'assemble a->b on m', 'close pr #12', 'ask 7.3.0@m'])
	assert.deepEqual(requests, [
		{
			key: `7.3.0@${sha('m')}`,
			version: '7.3.0',
			tag: 'v7.3.0',
			commit: sha('b'),
			currentVersion: '7.2.0',
			mainCommit: sha('m'),
			reason: conflict.reason,
			files: conflict.files,
			pullRequestTitle: pullRequestTitle('7.3.0'),
			runUrl: requests[0]!.runUrl
		}
	])
})

test('a refused webhook fails the run, and the next run asks again with the same key', () => {
	const state: State = { releases: [mature], assembly: conflict, webhookDown: true }
	const { io, requests } = fake(state)
	assert.throws(() => reconcile(io), /answered 500/)
	state.webhookDown = false
	reconcile(io)
	reconcile(io)
	assert.equal(requests.length, 2)
	assert.equal(requests[0]!.key, requests[1]!.key)
})

test('failed CI keeps the pull request open and asks the agent, without a new push or CI run', () => {
	const { io, calls, requests } = fake({
		releases: [mature],
		prs: [botPr],
		head: ownHead,
		ci: { status: 'failure', conclusion: 'failure', url: 'https://example.invalid/run/9', checks: [] }
	})
	reconcile(io)
	assert.deepEqual(calls, ['resolve v7.3.0', 'assemble a->b on m', 'ci c', 'ask 7.3.0@m'])
	assert.equal(requests[0]!.reason, 'Owned SDK CI ended with `failure`: https://example.invalid/run/9')
})

test('closing the bot pull request retries: a new one gets a fresh CI run for the same head', () => {
	const { io, calls } = fake({
		releases: [mature],
		head: ownHead,
		ci: { status: 'failure', conclusion: 'failure', url: 'old run', checks: [] }
	})
	assert.match(reconcile(io), /dispatched Owned SDK CI/)
	assert.deepEqual(calls.slice(-3), [`open pr ${pullRequestTitle('7.3.0')}`, 'ci c', `dispatch ${branch}`])
	assert.ok(!calls.some(call => /^(push|ask|merge)/.test(call)))
})

test('a dispatched run is green only when every required job passed in it', () => {
	const run = { status: 'completed', conclusion: 'success', html_url: 'run' }
	const job = (name: string, conclusion: string | null = 'success') => ({
		name,
		status: conclusion ? 'completed' : 'in_progress',
		conclusion,
		html_url: `job ${name}`
	})
	assert.deepEqual(
		ciResult(run, [...requiredChecks.map(name => job(name)), job('Publish validated SDK', 'skipped')]),
		green
	)
	assert.equal(ciResult({ ...run, conclusion: 'cancelled' }, []).status, 'failure')
	const missing = ciResult(run, [job(requiredChecks[0]!)])
	assert.deepEqual([missing.status, missing.conclusion], ['failure', `${requiredChecks[1]}: missing`])
	assert.equal(
		ciResult(
			run,
			requiredChecks.map(name => job(name, 'skipped'))
		).status,
		'failure'
	)
})

test('the required jobs decide while the run that resumes the upgrade is still in progress', () => {
	const running = { status: 'in_progress', conclusion: null, html_url: 'run' }
	const [sdk, cli] = requiredChecks
	const job = (name: string, status: string, conclusion: string | null) => ({
		name,
		status,
		conclusion,
		html_url: `job ${name}`
	})
	const resume = job('Resume the upstream upgrade', 'in_progress', null)
	const passed = job(sdk!, 'completed', 'success')
	assert.deepEqual(ciResult(running, [passed, job(cli!, 'completed', 'success'), resume]), green)
	assert.equal(ciResult(running, []).status, 'pending')
	assert.equal(ciResult(running, [passed]).status, 'pending')
	assert.equal(ciResult(running, [passed, job(cli!, 'in_progress', null)]).status, 'pending')
	const failed = ciResult(running, [job(sdk!, 'completed', 'failure'), job(cli!, 'completed', 'skipped'), resume])
	assert.deepEqual([failed.status, failed.conclusion], ['failure', `${sdk}: failure`])
})

test('an open upgrade pull request by an agent or a person, for any version, holds every later run', () => {
	for (const version of ['7.3.0', '7.2.9']) {
		const { io, calls } = fake({
			releases: [mature],
			prs: [botPr, { ...agentPr, title: pullRequestTitle(version) }],
			head: ownHead,
			ci: green
		})
		assert.match(reconcile(io), /waits for https:\/\/example.invalid\/pr\/20/)
		assert.deepEqual(calls, [])
	}
	const unrelated = fake({ releases: [mature], prs: [{ ...agentPr, title: 'fix: something else' }] })
	assert.match(reconcile(unrelated.io), /dispatched Owned SDK CI/)
})

test('human work on the automation branch or pull request is never overwritten', () => {
	const branchWork = fake({
		releases: [mature],
		head: { ...ownHead, parents: [sha('p')], author: 'someone@example.invalid' }
	})
	reconcile(branchWork.io)
	assert.ok(!branchWork.calls.some(call => /^(push|commit|merge)/.test(call)))
	assert.match(branchWork.requests[0]!.reason, /not made by the automation/)

	const humanPr = fake({ releases: [mature], prs: [{ ...botPr, author: 'someone', title: 'Work' }] })
	reconcile(humanPr.io)
	assert.ok(!humanPr.calls.some(call => /^(assemble|push|close pr)/.test(call)))
	assert.match(humanPr.requests[0]!.reason, /not opened by the automation/)
})

test('the webhook gets the request as JSON, and a refusal never reveals its URL', async t => {
	const received: { type?: string; body: string }[] = []
	const server = createServer((request, response) => {
		let body = ''
		request.on('data', chunk => (body += chunk))
		request.on('end', () => {
			received.push({ type: request.headers['content-type'], body })
			// The first call hits a passing outage, which must be retried.
			const status = received.length === 1 ? 503 : request.url === '/accept-token' ? 202 : 404
			response.writeHead(status).end('response body')
		})
	})
	server.listen(0, '127.0.0.1')
	await once(server, 'listening')
	t.after(() => server.close())
	const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
	// Characters that a curl config file or a shell could misread.
	const request = { reason: 'He said "no" \\ `ended`\n$HOME é', files: ['a b.ts'] }
	// A child process, because askAgent blocks its own event loop while the server here must answer.
	const ask = async (url: string) => {
		const script = `
			const { githubIo } = await import(${JSON.stringify(new URL('./upstream.ts', import.meta.url).href)})
			githubIo('.').askAgent(${JSON.stringify(request)})`
		const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
			env: { ...process.env, UPGRADE_WEBHOOK_URL: url }
		})
		let output = ''
		child.stdout.on('data', chunk => (output += chunk))
		child.stderr.on('data', chunk => (output += chunk))
		const [status] = await once(child, 'close')
		return { status, output }
	}

	assert.deepEqual(await ask(`${base}/accept-token`), { status: 0, output: '' })
	assert.equal(received.length, 2)
	assert.equal(received[1]!.type, 'application/json')
	assert.deepEqual(JSON.parse(received[1]!.body), request)

	const refused = await ask(`${base}/refuse-token`)
	assert.notEqual(refused.status, 0)
	assert.match(refused.output, /The agent webhook answered 404/)
	assert.doesNotMatch(refused.output, /refuse-token|127\.0\.0\.1/)

	const unset = await ask('')
	assert.notEqual(unset.status, 0)
	assert.match(unset.output, /UPGRADE_WEBHOOK_URL is not set/)
	assert.equal(received.length, 3)
})

function run(cwd: string, args: string[], env: NodeJS.ProcessEnv = {}): string {
	const result = spawnSync('git', args, {
		cwd,
		encoding: 'utf8',
		env: {
			...process.env,
			GIT_AUTHOR_NAME: 'Fixture',
			GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
			GIT_COMMITTER_NAME: 'Fixture',
			GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
			GIT_CONFIG_GLOBAL: '/dev/null',
			GIT_CONFIG_NOSYSTEM: '1',
			...env
		}
	})
	assert.equal(result.status, 0, result.stderr)
	return result.stdout.trim()
}

function commit(repo: string, files: Record<string, string | null>, parent?: string): string {
	run(repo, ['read-tree', parent ? parent : '--empty'])
	run(repo, ['checkout-index', '-a', '-f'])
	for (const [path, content] of Object.entries(files)) {
		if (content === null) run(repo, ['rm', '-q', '--cached', path])
		else {
			mkdirSync(dirname(join(repo, path)), { recursive: true })
			writeFileSync(join(repo, path), content)
			run(repo, ['add', path])
		}
	}
	const tree = run(repo, ['write-tree'])
	return run(repo, ['commit-tree', tree, ...(parent ? ['-p', parent] : []), '-m', 'fixture'])
}

/** Two edited lines far enough apart to merge independently. */
const lines = (first: number, last: number) =>
	[
		`export const first = ${first}`,
		...Array.from({ length: 8 }, (_, i) => `export const keep${i} = ${i}`),
		`export const last = ${last}`
	].join('\n') + '\n'

const pkg = (version: string) => JSON.stringify({ name: 'baileys', version }, null, 2) + '\n'

test('assembly re-applies our patch onto a new upstream tree with fork-owned files from main', t => {
	const repo = mkdtempSync(join(tmpdir(), 'upgrade-fixture-'))
	t.after(() => rmSync(repo, { recursive: true, force: true }))
	run(repo, ['init', '-q', '-b', 'main'])
	const v1 = commit(repo, {
		'packages/baileys/package.json': pkg('1.0.0'),
		'packages/baileys/src/chat.ts': lines(1, 2),
		'packages/baileys/src/app-state+key.json': '{}\n',
		'.gitignore': 'node_modules\n',
		'.github/workflows/test.yml': 'upstream\n',
		'.github/README.md': 'upstream readme\n'
	})
	const main = commit(
		repo,
		{
			'packages/baileys/src/chat.ts': lines(1, 20),
			'packages/baileys/src/owned.ts': 'export const owned = true\n',
			'.gitignore': 'node_modules\n.tmp/\n',
			'.github/workflows/test.yml': null,
			'.github/workflows/owned-ci.yml': 'ours\n',
			'maintenance/sdk.ts': 'ours\n',
			'OWNED_SDK.md': 'ours\n',
			'upstream.json': JSON.stringify({ version: '1.0.0', commit: v1 }, null, '\t') + '\n'
		},
		v1
	)
	const from = { version: '1.0.0', commit: v1 }

	const same = assemble(repo, main, from, { ...from, tag: 'v1.0.0' })
	assert.deepEqual(same, { ok: true, tree: run(repo, ['rev-parse', `${main}^{tree}`]) })

	const v2 = commit(
		repo,
		{
			'packages/baileys/package.json': pkg('1.1.0'),
			'packages/baileys/src/chat.ts': lines(10, 2),
			'.github/workflows/new.yml': 'new upstream workflow\n',
			'maintenance/upstream-only.txt': 'upstream must not own this path\n'
		},
		v1
	)
	const next = assemble(repo, main, from, { version: '1.1.0', commit: v2, tag: 'v1.1.0' })
	assert.equal(next.ok, true)
	const tree = next.ok ? next.tree : ''
	const show = (path: string) => run(repo, ['show', `${tree}:${path}`])
	assert.equal(show('packages/baileys/src/chat.ts'), lines(10, 20).trimEnd())
	assert.equal(show('packages/baileys/src/owned.ts'), 'export const owned = true')
	assert.equal(show('.gitignore'), 'node_modules\n.tmp/')
	assert.equal(show('.github/README.md'), 'upstream readme')
	assert.equal(run(repo, ['ls-tree', '--name-only', `${tree}:.github/workflows`]), 'owned-ci.yml')
	assert.equal(run(repo, ['ls-tree', '--name-only', `${tree}:maintenance`]), 'sdk.ts')
	assert.deepEqual(JSON.parse(show('upstream.json')), { version: '1.1.0', commit: v2 })

	const conflicting = commit(
		repo,
		{
			'packages/baileys/package.json': pkg('1.2.0'),
			'packages/baileys/src/chat.ts': lines(1, 3)
		},
		v1
	)
	const conflict = assemble(repo, main, from, { version: '1.2.0', commit: conflicting, tag: 'v1.2.0' })
	assert.equal(conflict.ok, false)
	assert.deepEqual(!conflict.ok && conflict.files, ['packages/baileys/src/chat.ts'])

	const mislabeled = assemble(repo, main, from, { version: '1.3.0', commit: v2, tag: 'v1.3.0' })
	assert.equal(mislabeled.ok, false)
	assert.deepEqual(!mislabeled.ok && mislabeled.files, ['packages/baileys/package.json'])
	assert.equal(run(repo, ['worktree', 'list']).split('\n').length, 1)
})
