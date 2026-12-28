import { jest } from '@jest/globals'
import { encodedAction, fixture, JID, modification, syncResponse } from './fixtures'

beforeEach(() => {
	jest.useFakeTimers()
	jest.setSystemTime(1700000100000)
})
afterEach(() => {
	jest.clearAllTimers()
	jest.useRealTimers()
})

// A per-collection mutex serializes patches, so a follow-up started from inside a notice must queue, not deadlock.
it('commits a follow-up chatModify started from a preflight sync notice', async () => {
	let followup: Promise<void> | undefined
	const f = fixture({
		emitOwnEvents: false,
		onAppState(notice) {
			if (notice.kind === 'sync') followup ??= f.sock.chatModify(modification('archive', false), JID)
		}
	})
	try {
		const remote = await encodedAction(modification('archive', false))
		f.syncReplies.push(syncResponse([remote.patch]))
		await f.sock.chatModify(modification('archive', true), JID)
		expect(followup).toBeDefined()
		await followup
		expect(f.notices.map(({ kind, version }) => [kind, version])).toEqual([
			['sync', 1],
			['patch-response', 2],
			['patch-response', 3]
		])
		// Both calls resolved and version 3 was acknowledged, so the key store must contain it.
		expect(await f.version()).toBe(3)
	} finally {
		f.close()
	}
})

it('retains a committed preflight sync when the outgoing patch fails', async () => {
	const f = fixture({ patchReply: 'conflict' })
	try {
		const remote = await encodedAction(modification('archive', false))
		f.syncReplies.push(syncResponse([remote.patch]))
		await expect(f.sock.chatModify(modification('archive', true), JID)).rejects.toMatchObject({ data: 409 })
		expect(await f.version()).toBe(1)
		expect(f.notices).toEqual([expect.objectContaining({ kind: 'sync', version: 1 })])
	} finally {
		f.close()
	}
})

it('does not submit a patch or announce sync actions when the preflight commit fails', async () => {
	const f = fixture({ failCommit: true })
	try {
		const remote = await encodedAction(modification('archive', false))
		// 7.2.0 retries a failed page once; a real server re-delivers the same uncommitted patch.
		f.syncReplies.push(syncResponse([remote.patch]), syncResponse([remote.patch]))
		await expect(f.sock.chatModify(modification('archive', true), JID)).rejects.toMatchObject({
			message: 'app-state collection is not synchronized',
			output: { statusCode: 409 }
		})
		expect(f.sequence).toEqual(['iq:sync:v0', 'iq:sync:v0'])
		expect(f.notices).toEqual([])
		expect(await f.version()).toBe(0)
	} finally {
		f.close()
	}
})
