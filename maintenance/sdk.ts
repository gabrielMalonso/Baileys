import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { appendFileSync, copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export const repository = 'gabrielMalonso/Baileys'
/** The published package inside the upstream pnpm workspace. */
export const packageDirectory = 'packages/baileys'

export function record(value: unknown): Record<string, unknown> {
	if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Expected a JSON object')
	return value as Record<string, unknown>
}

export function json(path: string): Record<string, unknown> {
	return record(JSON.parse(readFileSync(path, 'utf8')))
}

export function provenance(value: unknown): { version: string; commit: string } {
	const data = record(value)
	if (typeof data.version !== 'string' || !/^\d+\.\d+\.\d+(?:-[\w.-]+)?$/.test(data.version))
		throw new Error('Expected an exact upstream version')
	if (typeof data.commit !== 'string' || !/^[a-f0-9]{40}$/.test(data.commit))
		throw new Error('Expected an exact upstream commit')
	return { version: data.version, commit: data.commit }
}

export function run(root: string, executable: string, args: string[], capture = false): string {
	process.stderr.write(`> ${executable} ${args.join(' ')}\n`)
	const result = spawnSync(executable, args, {
		cwd: root,
		encoding: 'utf8',
		stdio: capture ? ['ignore', 'pipe', 'inherit'] : 'inherit',
		maxBuffer: 32 * 1024 * 1024
	})
	if (result.error) throw result.error
	if (result.status !== 0) throw new Error(`${executable} failed (${result.status})`)
	return result.stdout ?? ''
}

export function writeJson(path: string, data: unknown): void {
	mkdirSync(dirname(path), { recursive: true })
	writeFileSync(path, JSON.stringify(data, null, 2) + '\n')
}

export function output(key: string, value: string): void {
	if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `${key}=${value}\n`)
}

export function forkVersion(upstreamVersion: string, commit: string): string {
	provenance({ version: upstreamVersion, commit })
	return `${upstreamVersion}-gabriel.${commit.slice(0, 12)}`
}

/** Package metadata for the fork release; the workspace dependencies stay for pnpm to pin at pack time. */
export function releasePackage(
	pkg: Record<string, unknown>,
	origin: { version: string; commit: string },
	sourceCommit: string
): Record<string, unknown> {
	if (pkg.name !== 'baileys' || pkg.version !== origin.version)
		throw new Error('SDK package name or version differs from upstream.json')
	return {
		...pkg,
		version: forkVersion(origin.version, sourceCommit),
		repository: { type: 'git', url: `https://github.com/${repository}.git`, directory: packageDirectory },
		baileysFork: { repository, sourceCommit, upstreamVersion: origin.version, upstreamCommit: origin.commit }
	}
}

function pack(root: string): void {
	const sourceCommit = run(root, 'git', ['rev-parse', 'HEAD'], true).trim()
	const origin = provenance(json(join(root, 'upstream.json')))
	const manifest = join(root, packageDirectory, 'package.json')
	const original = readFileSync(manifest, 'utf8')
	const pkg = releasePackage(record(JSON.parse(original)), origin, sourceCommit)
	mkdirSync(join(root, '.tmp'), { recursive: true })
	const packed = mkdtempSync(join(root, '.tmp/package-'))
	const destination = mkdtempSync(join(root, '.tmp/release-'))
	// pnpm replaces workspace: ranges with the sibling packages' published versions while packing.
	writeJson(manifest, pkg)
	try {
		run(join(root, packageDirectory), 'pnpm', ['pack', '--pack-destination', packed])
	} finally {
		writeFileSync(manifest, original)
	}

	const archives = readdirSync(packed).filter(name => name.endsWith('.tgz'))
	if (archives.length !== 1 || !/^[\w.-]+\.tgz$/.test(archives[0]!)) throw new Error('Expected one SDK package')
	copyFileSync(join(packed, archives[0]!), join(destination, 'baileys.tgz'))
	const integrity =
		'sha512-' +
		createHash('sha512')
			.update(readFileSync(join(destination, 'baileys.tgz')))
			.digest('base64')
	writeJson(join(destination, 'sdk-release.json'), {
		repository,
		sourceCommit,
		upstreamVersion: origin.version,
		upstreamCommit: origin.commit,
		version: pkg.version,
		tag: `sdk-${sourceCommit}`,
		integrity,
		tarball: `https://github.com/${repository}/releases/download/sdk-${sourceCommit}/baileys.tgz`
	})
	output('directory', destination)
	process.stdout.write(`SDK package: ${destination}\n`)
}

function release(root: string): void {
	const directory = join(root, '.tmp/release')
	const meta = json(join(directory, 'sdk-release.json'))
	const commit = run(root, 'git', ['rev-parse', 'HEAD'], true).trim()
	const cliCommit = process.env.VALIDATED_CLI_COMMIT
	if (!cliCommit || !/^[a-f0-9]{40}$/.test(cliCommit)) throw new Error('Release requires a validated CLI revision')
	const actual =
		'sha512-' +
		createHash('sha512')
			.update(readFileSync(join(directory, 'baileys.tgz')))
			.digest('base64')
	if (
		meta.repository !== repository ||
		meta.sourceCommit !== commit ||
		meta.tag !== `sdk-${commit}` ||
		actual !== meta.integrity
	)
		throw new Error('Release artifact provenance or integrity mismatch')
	meta.validatedCliCommit = cliCommit
	writeJson(join(directory, 'sdk-release.json'), meta)
	const existing = spawnSync(
		'gh',
		['release', 'view', String(meta.tag), '--repo', repository, '--json', 'assets,isDraft'],
		{ cwd: root, encoding: 'utf8' }
	)
	if (existing.status === 0) {
		const data = record(JSON.parse(existing.stdout))
		if (
			data.isDraft ||
			!Array.isArray(data.assets) ||
			!['baileys.tgz', 'sdk-release.json'].every(name =>
				(data.assets as unknown[]).some(asset => record(asset).name === name)
			)
		)
			throw new Error('Existing release is incomplete; inspect it without replacing its assets')
		process.stdout.write('Validated SDK release already exists; assets preserved.\n')
		return
	}

	run(root, 'gh', [
		'release',
		'create',
		String(meta.tag),
		join(directory, 'baileys.tgz'),
		join(directory, 'sdk-release.json'),
		'--repo',
		repository,
		'--target',
		commit,
		'--title',
		`Baileys ${meta.version}`,
		'--notes',
		`Validated SDK from ${repository} at ${commit}, based on upstream ${meta.upstreamVersion}. CLI compatibility passed at gabrielMalonso/whatscli-next commit ${cliCommit}.`
	])
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
	try {
		if (process.env.GITHUB_ACTIONS === 'true' && process.env.GITHUB_REPOSITORY !== repository)
			throw new Error('This automation only runs in the owned SDK repository')
		switch (process.argv[2]) {
			case 'pack':
				pack(root)
				break
			case 'release':
				release(root)
				break
			default:
				throw new Error('Expected pack or release')
		}
	} catch (error: unknown) {
		process.stderr.write(`${error instanceof Error ? error.message : 'SDK maintenance failed'}\n`)
		process.exitCode = 1
	}
}
