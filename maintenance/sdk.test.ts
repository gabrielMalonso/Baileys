import assert from 'node:assert/strict'
import { test } from 'node:test'
import { forkVersion, packageDirectory, provenance, releasePackage, repository } from './sdk.ts'

const upstream = { version: '7.2.0', commit: 'b'.repeat(40) }
const source = 'a'.repeat(40)

test('release provenance requires exact versions and commits', () => {
	assert.deepEqual(provenance(upstream), upstream)
	assert.equal(forkVersion('7.2.0', source), '7.2.0-gabriel.aaaaaaaaaaaa')
	assert.throws(() => provenance({ version: 'latest', commit: source }))
	assert.throws(() => forkVersion('7.2.0', '../outside'))
})

test('the released package identifies our source and keeps workspace ranges for pnpm to pin', () => {
	const pkg = { name: 'baileys', version: '7.2.0', dependencies: { libsignal: 'workspace:^' } }
	const released = releasePackage(pkg, upstream, source)
	assert.equal(released.version, '7.2.0-gabriel.aaaaaaaaaaaa')
	assert.deepEqual(released.repository, {
		type: 'git',
		url: `https://github.com/${repository}.git`,
		directory: packageDirectory
	})
	assert.deepEqual(released.baileysFork, {
		repository,
		sourceCommit: source,
		upstreamVersion: upstream.version,
		upstreamCommit: upstream.commit
	})
	assert.deepEqual(released.dependencies, pkg.dependencies)
	assert.equal(pkg.version, '7.2.0')
	assert.throws(() => releasePackage({ ...pkg, version: '7.1.1' }, upstream, source))
	assert.throws(() => releasePackage({ ...pkg, name: 'other' }, upstream, source))
})
