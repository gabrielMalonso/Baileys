import { jest } from '@jest/globals'
import { proto } from 'protococktail'
import { MAX_MUTATIONS, MAX_PATCH_BYTES } from '../../Owned/app-patches'
import type { ChatModification, WAPatchCreate } from '../../Types'
import { chatModificationToAppPatch } from '../../Utils/chat-utils'
import { encodedAction, fixture, JID, modification, syncResponse } from './fixtures'

// Everything here goes through `sock.appPatches`, so it fails if the seam in Socket/chats.ts is gone.

beforeEach(() => {
	jest.useFakeTimers()
	jest.setSystemTime(1700000100000)
})
afterEach(() => {
	jest.clearAllTimers()
	jest.useRealTimers()
})

const change = (mod: ChatModification, jid = JID) => chatModificationToAppPatch(mod, jid)
const archive = (value = true) => change(modification('archive', value))
const read = (value = true) => change(modification('read', value))
const chat = (number: number) => `1202555${String(number).padStart(4, '0')}@s.whatsapp.net`
const CONFLICT = { output: { statusCode: 409 }, data: { appPatches: 'conflict', synced: true } }

type Options = NonNullable<Parameters<typeof fixture>[0]>

/** A socket whose collection is already at version 1, with `archived: false` for the chat. */
async function synced(options: Options = {}) {
	const f = fixture(options)
	const remote = await encodedAction(modification('archive', false))
	f.syncReplies.push(syncResponse([remote.patch]))
	await f.sock.resyncAppState(['regular_low'], false)
	f.ev.flush()
	for (const log of [f.sequence, f.raw, f.batches, f.notices]) log.length = 0
	return f
}

/** Our submitted patch as the server gives it back. */
const stored = (f: ReturnType<typeof fixture>, version: number) => {
	const patch = f.submitted()
	patch.version = { version }
	return patch
}

const actions = (f: ReturnType<typeof fixture>) =>
	f.notices.flatMap(notice => (notice.kind === 'sync' ? notice.mutations.map(({ index }) => index) : []))

describe('seam: appPatches', () => {
	it.each([true, false])(
		'sends a list in one request, with no sync before it, emitOwnEvents=%s',
		async emitOwnEvents => {
			const f = await synced({ emitOwnEvents })
			const secrets = jest.spyOn(f.sock.messageSecretStore, 'applySyncAction')
			try {
				const patches = [archive(), change({ pin: false }), read()]
				await f.sock.appPatches(patches)
				expect(f.sequence).toEqual([
					'iq:patch',
					'notice:patch-response:v2',
					'notice:patch-response:v2',
					'notice:patch-response:v2',
					'persist:v2',
					...(emitOwnEvents ? Array(3).fill('emit:chats.update') : [])
				])
				const replies = f.notices.map(notice => (notice.kind === 'patch-response' ? notice : undefined))
				replies.forEach((notice, i) => {
					expect(notice!.patch).toBe(patches[i])
					expect(notice!.reply).toBe(replies[0]!.reply)
				})
				expect(secrets.mock.calls.map(([{ index }]) => index)).toEqual(patches.map(({ index }) => index))

				// Another device, which validates every MAC, reads the bytes that left and ends in the saved state.
				const other = await synced()
				other.syncReplies.push(syncResponse([stored(f, 2)]))
				await other.sock.resyncAppState(['regular_low'], false)
				expect(actions(other)).toEqual(patches.map(({ index }) => index))
				expect(await other.version()).toBe(2)
				other.close()
			} finally {
				f.close()
			}
		}
	)

	it('one patch looks the same as `appPatch`, but for its sync', async () => {
		const [one, core] = [await synced(), await synced()]
		try {
			const patch = archive()
			await one.sock.appPatches([patch])
			await core.sock.appPatch(patch)
			expect(['iq:sync:v1', ...one.sequence]).toEqual(core.sequence)
			expect(one.notices).toEqual([
				{
					...core.notices[0],
					reply: expect.objectContaining({
						content: core.notices[0]!.kind === 'patch-response' && core.notices[0]!.reply.content
					})
				}
			])
			expect(one.raw).toEqual(core.raw)
		} finally {
			one.close()
			core.close()
		}
	})

	it('shares the lock of `appPatch`: calls at the same time get one version each', async () => {
		const f = await synced()
		try {
			const [first, second, third] = [archive(), read(), change({ pin: true })]
			await Promise.all([f.sock.appPatches([first]), f.sock.appPatch(second), f.sock.appPatches([third])])
			expect(f.notices.map(notice => notice.kind === 'patch-response' && [notice.patch, notice.version])).toEqual([
				[first, 2],
				[second, 3],
				[third, 4]
			])
		} finally {
			f.close()
		}
	})
})

describe('conflict', () => {
	it('syncs, tells what changed and rejects without sending again; the next call goes through', async () => {
		const options: Options = {}
		const f = await synced(options)
		try {
			options.patchReply = 'conflict'
			const remote = await encodedAction(modification('read', false), await f.state())
			f.syncReplies.push(syncResponse([remote.patch]))
			await expect(f.sock.appPatches([archive(), read()])).rejects.toMatchObject(CONFLICT)
			expect(f.sequence).toEqual(['iq:patch', 'iq:sync:v1', 'persist:v2', 'notice:sync:v2', 'emit:chats.update'])
			expect(actions(f)).toEqual([['markChatAsRead', JID]])

			options.patchReply = 'accepted'
			await f.sock.appPatches([archive()])
			expect(await f.version()).toBe(3)
		} finally {
			f.close()
		}
	})

	it('rejects before sending when a sync it waited for brought a change', async () => {
		const f = await synced()
		try {
			const remote = await encodedAction(modification('archive', false), await f.state())
			f.syncReplies.push(syncResponse([remote.patch]))
			const resync = f.sock.resyncAppState(['regular_low'], false)
			await expect(f.sock.appPatches([archive()])).rejects.toMatchObject(CONFLICT)
			await resync
			expect(f.sequence).toEqual(['iq:sync:v1', 'persist:v2', 'notice:sync:v2', 'emit:chats.update'])
			// One that brings nothing does not stop the call.
			await Promise.all([f.sock.resyncAppState(['regular_low'], false), f.sock.appPatches([archive()])])
			expect(await f.version()).toBe(3)
		} finally {
			f.close()
		}
	})

	it('says when the collection could not be synced after it', async () => {
		const options: Options = {}
		const f = await synced(options)
		try {
			options.patchReply = 'conflict'
			const broken = await encodedAction(modification('read', false), await f.state())
			broken.patch.patchMac = Buffer.alloc(32)
			f.syncReplies.push(syncResponse([broken.patch]), syncResponse([broken.patch]))
			await expect(f.sock.appPatches([archive()])).rejects.toMatchObject({
				data: { appPatches: 'conflict', synced: false }
			})
			expect(await f.version()).toBe(1)
		} finally {
			f.close()
		}
	})
})

describe('an answer that proves nothing leaves the state, and the next call recovers', () => {
	const unconfirmed = (attrs?: Record<string, string>) => syncResponse([], attrs)
	it.each<[string, Options['patchReply'], string]>([
		['lost answer', 'missing', 'Timed out'],
		['transport error', 'transport-error', 'Fictional transport failure'],
		['another version', unconfirmed({ version: '1' }), 'does not confirm'],
		['another collection', unconfirmed({ name: 'regular', version: '2' }), 'does not confirm'],
		['no collection', { tag: 'iq', attrs: { type: 'result' } }, 'does not confirm']
	])('%s', async (kind, patchReply, message) => {
		const options: Options = {}
		const f = await synced(options)
		try {
			const before = await f.state()
			options.patchReply = patchReply
			const lost = expect(f.sock.appPatches([archive(), read()])).rejects.toThrow(message)
			await jest.advanceTimersByTimeAsync(kind === 'lost answer' ? 60_000 : 0)
			await lost
			expect(await f.state()).toBe(before)
			expect(f.raw).toEqual([])
			if (kind === 'transport error') return

			// The server had accepted it.
			const own = stored(f, 2)
			f.notices.length = 0
			options.patchReply = 'conflict'
			f.syncReplies.push(syncResponse([own]))
			await expect(f.sock.appPatches([change({ pin: true })])).rejects.toMatchObject(CONFLICT)
			expect(f.notices).toEqual([expect.objectContaining({ kind: 'sync', version: 2 })])
			expect(actions(f)).toEqual([
				['archive', JID],
				['markChatAsRead', JID]
			])

			options.patchReply = 'accepted'
			await f.sock.appPatches([change({ pin: true })])
			expect(await f.version()).toBe(3)
		} finally {
			f.close()
		}
	})

	it.each(['before the answer', 'with the answer', 'while waiting in line'])('connection closed %s', async when => {
		let answer!: () => void
		const patchGate = new Promise<void>(resolve => {
			answer = resolve
		})
		const options: Options = {}
		const f = await synced(options)
		try {
			if (when === 'with the answer') options.onAppState = () => f.close()
			else options.patchGate = patchGate
			const calls = [f.sock.appPatches([archive()])]
			if (when === 'while waiting in line') calls.push(f.sock.appPatches([read()]))
			const closed = Promise.all(calls.map(call => expect(call).rejects.toMatchObject({ output: { statusCode: 428 } })))
			await jest.advanceTimersByTimeAsync(0)
			f.close()
			answer()
			await closed
			expect(await f.version()).toBe(1)
			expect(f.sequence.filter(step => step === 'iq:patch')).toHaveLength(1)
			expect(f.raw).toEqual([])
		} finally {
			f.close()
		}
	})

	it('passes any other error of the server through, with its code', async () => {
		const reply = syncResponse([], { type: 'error' })
		const sync = (reply.content as { content: { content: unknown }[] }[])[0]!
		sync.content[0]!.content = [{ tag: 'error', attrs: { code: '400', text: 'bad-request' } }]
		const options: Options = {}
		const f = await synced(options)
		try {
			options.patchReply = reply
			await expect(f.sock.appPatches([archive()])).rejects.toMatchObject({ message: 'bad-request', data: 400 })
			expect(f.sequence).toEqual(['iq:patch'])
		} finally {
			f.close()
		}
	})
})

describe('a collection that must sync first', () => {
	it('never synced and empty: syncs, then sends', async () => {
		const f = fixture()
		try {
			await f.sock.appPatches([archive(), read()])
			expect(f.sequence.slice(0, 2)).toEqual(['iq:sync:v0', 'iq:patch'])
			expect(await f.version()).toBe(1)
		} finally {
			f.close()
		}
	})

	it('never synced, with changes the caller had not seen: a conflict, and nothing is sent', async () => {
		const f = fixture()
		try {
			f.syncReplies.push(syncResponse([(await encodedAction(modification('archive', false))).patch]))
			await expect(f.sock.appPatches([archive()])).rejects.toMatchObject(CONFLICT)
			expect(f.sequence).not.toContain('iq:patch')
			await f.sock.appPatches([archive()])
			expect(await f.version()).toBe(2)
		} finally {
			f.close()
		}
	})

	it('one the core refuses for a missing key: tries to sync it, and rejects', async () => {
		const f = await synced()
		try {
			const unknown = await encodedAction(modification('read', false), await f.state())
			const id = Buffer.from('another-key')
			unknown.patch.mutations![0]!.record!.keyId = { id }
			const reply = () => syncResponse([proto.SyncdPatch.fromObject(unknown.patch)])
			f.syncReplies.push(reply(), reply(), reply(), reply())
			await f.sock.resyncAppState(['regular_low'], false)
			f.sequence.length = 0
			await expect(f.sock.appPatches([archive()])).rejects.toMatchObject({
				message: 'app-state collection is not synchronized',
				output: { statusCode: 409 }
			})
			expect(f.sequence).toEqual(['iq:sync:v1', 'iq:sync:v1'])
		} finally {
			f.close()
		}
	})
})

describe('what a list may hold', () => {
	it('nothing: resolves without a request', async () => {
		const f = await synced()
		try {
			await f.sock.appPatches([])
			expect(f.sequence).toEqual([])
		} finally {
			f.close()
		}
	})

	it('two changes of one index: sends the last, and answers for both', async () => {
		const f = await synced()
		try {
			const patches = [archive(true), read(), archive(false)]
			await f.sock.appPatches(patches)
			expect(f.submitted().mutations).toHaveLength(2)
			expect(f.notices.map(notice => notice.kind === 'patch-response' && notice.patch)).toEqual(patches)
			expect(f.raw).toEqual([[{ id: JID, unreadCount: 0 }], [{ id: JID, archived: false }]])
		} finally {
			f.close()
		}
	})

	const assignment = (action: string): WAPatchCreate => ({ ...archive(), type: 'regular', index: [action, JID] })
	const many = (count: number, mod: ChatModification) => Array.from({ length: count }, (_, i) => change(mod, chat(i)))
	it.each<[string, WAPatchCreate[], object]>([
		['two collections', [archive(), change({ mute: null })], { output: { statusCode: 400 } }],
		['a chat assignment', [assignment('agentChatAssignment')], { output: { statusCode: 400 } }],
		['an agent', [assignment('deviceAgent')], { output: { statusCode: 400 } }],
		['too many changes', many(MAX_MUTATIONS + 1, { pin: true }), { data: { appPatches: 'too-large' } }],
		['too many bytes', many(MAX_MUTATIONS, modification('archive', true)), { data: { appPatches: 'too-large' } }]
	])('refuses %s before sending', async (_, patches, error) => {
		const f = await synced()
		try {
			await expect(f.sock.appPatches(patches)).rejects.toMatchObject(error)
			expect(f.sequence).toEqual([])
		} finally {
			f.close()
		}
	})

	it('one change over the size limit still goes, as with `appPatch`', async () => {
		const f = await synced()
		try {
			const [message] = modification('archive', true).lastMessages.messages
			const messages = Array.from({ length: 200 }, () => message!)
			await f.sock.appPatches([change({ archive: true, lastMessages: { lastMessageTimestamp: 1700000000, messages } })])
			expect(proto.SyncdPatch.encode(f.submitted()).finish().length).toBeGreaterThan(MAX_PATCH_BYTES)
		} finally {
			f.close()
		}
	})

	it.each([undefined, 'b3RoZXI='])('refuses without the key to encrypt, id=%s', async id => {
		const f = await synced()
		try {
			f.sock.authState.creds.myAppStateKeyId = id
			await expect(f.sock.appPatches([archive()])).rejects.toMatchObject(
				id ? { data: { isMissingKey: true } } : { output: { statusCode: 400 } }
			)
			expect(f.sequence).toEqual([])
			expect(await f.version()).toBe(1)
		} finally {
			f.close()
		}
	})
})
