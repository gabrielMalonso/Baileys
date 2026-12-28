import { jest } from '@jest/globals'
import { expandAppStateKeys } from 'baileys-core'
import type { ChatMutation } from '../../Types'
import { chatModificationToAppPatch } from '../../Utils/chat-utils'
import { hmacSign } from '../../Utils/crypto'
import { getBinaryNodeChild } from '../../WABinary'
import { encodedAction, fixture, JID, KEY_DATA, modification, silentLogger, syncResponse } from './fixtures'

// Each test fails if its seam in Socket/chats.ts is gone, runs at another point, or stops calling Owned/app-state.ts.

beforeEach(() => {
	jest.useFakeTimers()
	jest.setSystemTime(1700000100000)
})
afterEach(() => {
	jest.clearAllTimers()
	jest.useRealTimers()
})

const archived = (mutations: ChatMutation[]) =>
	mutations.map(({ index, syncAction }) => [index, syncAction.value?.archiveChatAction?.archived])

describe('seam: notifySync', () => {
	it('announces each saved page, with its version and consolidated actions, before any chat event', async () => {
		const f = fixture()
		try {
			const first = await encodedAction(modification('archive', false))
			const second = await encodedAction(modification('archive', true), first.state)
			const third = await encodedAction(modification('archive', false), second.state)
			f.syncReplies.push(
				syncResponse([first.patch, second.patch], { has_more_patches: 'true' }),
				syncResponse([third.patch])
			)
			await f.sock.resyncAppState(['regular_low'], true)
			f.ev.flush()
			expect(f.sequence).toEqual([
				'iq:sync:v0',
				'persist:v2',
				'notice:sync:v2',
				'iq:sync:v2',
				'persist:v3',
				'notice:sync:v3',
				'emit:chats.update'
			])
			const index = ['archive', JID]
			expect(f.notices).toEqual([
				{ kind: 'sync', collection: 'regular_low', version: 2, initialSync: true, mutations: [expect.anything()] },
				{ kind: 'sync', collection: 'regular_low', version: 3, initialSync: true, mutations: [expect.anything()] }
			])
			expect(f.notices.map(notice => (notice.kind === 'sync' ? archived(notice.mutations) : []))).toEqual([
				[[index, true]],
				[[index, false]]
			])
		} finally {
			f.close()
		}
	})

	it('keeps the evidence of a saved page when the next one fails', async () => {
		const f = fixture()
		try {
			const saved = await encodedAction(modification('archive', true))
			const broken = await encodedAction(modification('archive', false), saved.state)
			broken.patch.patchMac = Buffer.alloc(32)
			f.syncReplies.push(
				syncResponse([saved.patch], { has_more_patches: 'true' }),
				syncResponse([broken.patch]),
				syncResponse([broken.patch])
			)
			await f.sock.resyncAppState(['regular_low'], false)
			f.ev.flush()
			expect(f.sequence.filter(step => step.startsWith('notice'))).toEqual(['notice:sync:v1'])
			expect(f.batches).toEqual([{ 'chats.update': [{ id: JID, archived: true }] }])
		} finally {
			f.close()
		}
	})

	it('says nothing about a page that failed its aggregate MAC, was not saved, or is empty', async () => {
		const tampered = await encodedAction(modification('archive', true))
		const mac = Buffer.from(tampered.patch.snapshotMac!)
		mac[0] = mac[0]! ^ 0xff
		tampered.patch.snapshotMac = mac
		// Keep the patch and record MACs valid, so only the aggregate LTHash check fails.
		const version = Buffer.alloc(8)
		version.writeUInt32BE(tampered.state.version, 4)
		const valueMacs = tampered.patch.mutations!.map(mutation => mutation.record!.value!.blob!.subarray(-32))
		tampered.patch.patchMac = hmacSign(
			Buffer.concat([mac, ...valueMacs, version, Buffer.from('regular_low')]),
			expandAppStateKeys(KEY_DATA).patchMacKey
		)
		const valid = await encodedAction(modification('archive', true))
		for (const [options, patches] of [
			[{}, [tampered.patch]],
			[{ failCommit: true }, [valid.patch]],
			[{}, []]
		] as const) {
			const f = fixture(options)
			try {
				f.syncReplies.push(syncResponse([...patches]), syncResponse([...patches]))
				await f.sock.resyncAppState(['regular_low'], false)
				expect(f.notices).toEqual([])
			} finally {
				f.close()
			}
		}
	})

	it('hands over an initial read action that the chat events discard for its old range', async () => {
		const f = fixture()
		try {
			f.ev.buffer()
			f.ev.emit('chats.upsert', [{ id: JID, lastMessageRecvTimestamp: 1700000001 }])
			f.syncReplies.push(syncResponse([(await encodedAction(modification('read', true))).patch]))
			await f.sock.resyncAppState(['regular_low'], true)
			f.ev.flush()
			expect(f.notices).toEqual([expect.objectContaining({ kind: 'sync', version: 1, initialSync: true })])
			expect(f.batches).toEqual([{ 'chats.upsert': [{ id: JID, lastMessageRecvTimestamp: 1700000001 }] }])
		} finally {
			f.close()
		}
	})
})

describe('seam: observePatch', () => {
	it.each([true, false])(
		'hands over the very patch object, its version and the raw reply before saving, emitOwnEvents=%s',
		async emitOwnEvents => {
			const f = fixture({ emitOwnEvents })
			try {
				const patch = chatModificationToAppPatch(modification('archive', true), JID)
				await f.sock.appPatch(patch)
				expect(f.sequence).toEqual([
					'iq:sync:v0',
					'iq:patch',
					'notice:patch-response:v1',
					'persist:v1',
					...(emitOwnEvents ? ['emit:chats.update'] : [])
				])
				const [notice] = f.notices
				if (notice?.kind !== 'patch-response') throw new Error('Expected the patch response')
				expect(notice.patch).toBe(patch)
				expect(notice.reply.attrs.type).toBe('result')
				const collection = getBinaryNodeChild(getBinaryNodeChild(notice.reply, 'sync'), 'collection')
				expect(collection?.attrs).toMatchObject({ name: 'regular_low', version: '1' })
			} finally {
				f.close()
			}
		}
	)

	it('gives concurrent patches their own object and version, after the preflight sync notice', async () => {
		const f = fixture()
		try {
			f.syncReplies.push(syncResponse([(await encodedAction(modification('archive', false))).patch]))
			const read = chatModificationToAppPatch(modification('read', true), JID)
			const archive = chatModificationToAppPatch(modification('archive', true), JID)
			await Promise.all([f.sock.appPatch(read), f.sock.appPatch(archive)])
			expect(f.notices.map(notice => [notice.version, notice.kind === 'sync' ? 'sync' : notice.patch])).toEqual([
				[1, 'sync'],
				[2, read],
				[3, archive]
			])
		} finally {
			f.close()
		}
	})

	it('keeps the reply as evidence when saving the new version then fails', async () => {
		const f = fixture({ failCommit: true })
		try {
			await expect(f.sock.chatModify(modification('archive', true), JID)).rejects.toThrow('Fictional commit failure')
			expect(f.notices).toEqual([expect.objectContaining({ kind: 'patch-response', version: 1 })])
			expect(await f.version()).toBe(0)
			expect(f.raw).toEqual([])
		} finally {
			f.close()
		}
	})
})

describe('a failing onAppState never changes what the core does', () => {
	it.each([
		[
			'throws',
			() => {
				throw new Error('Fictional private error')
			}
		],
		['rejects', async () => Promise.reject(new Error('Fictional private error'))]
	] as const)('%s', async (_, onAppState) => {
		const f = fixture({ onAppState })
		const warn = jest.spyOn(silentLogger, 'warn')
		try {
			f.syncReplies.push(syncResponse([(await encodedAction(modification('read', true))).patch]))
			await expect(f.sock.chatModify(modification('archive', true), JID)).resolves.toBeUndefined()
			f.ev.flush()
			expect(f.notices).toHaveLength(2)
			expect(await f.version()).toBe(2)
			expect(f.batches).toEqual([{ 'chats.update': [{ id: JID, unreadCount: 0, archived: true }] }])
			expect(warn.mock.calls).toEqual([
				[{ kind: 'sync' }, 'onAppState failed'],
				[{ kind: 'patch-response' }, 'onAppState failed']
			])
		} finally {
			warn.mockRestore()
			f.close()
		}
	})
})

it('marking messages read sends only a receipt, without a notice', async () => {
	const f = fixture()
	try {
		await f.sock.readMessages([{ remoteJid: JID, fromMe: false, id: 'fictional-incoming' }])
		expect(f.sent.map(({ tag }) => tag)).toEqual(['receipt'])
		expect(f.notices).toEqual([])
	} finally {
		f.close()
	}
})
