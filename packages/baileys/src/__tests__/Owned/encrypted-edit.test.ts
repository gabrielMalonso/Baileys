import { jest } from '@jest/globals'
import { pino } from 'pino'
import { proto } from 'protococktail'
import type { SignalRepositoryWithLIDStore } from '../../Types'
import { decryptMessageNode } from '../../Utils/decode-wa-message'
import { fixture } from './fixtures'

const author = '123450001@lid'
const messageSecret = Buffer.alloc(32, 7)

afterEach(() => {
	jest.useRealTimers()
})

// Seam: isRealMessage in Utils/process-message.ts. The unread count and the unarchive both follow it.
it.each([
	['a text raises the unread count', { conversation: 'Fictional text' }, 1],
	[
		'an encrypted edit does not count as a new message',
		{
			secretEncryptedMessage: {
				secretEncType: proto.Message.SecretEncryptedMessage.SecretEncType.MESSAGE_EDIT,
				targetMessageKey: { remoteJid: author, id: 'fictional-original', fromMe: false },
				encIv: Buffer.alloc(12, 8),
				encPayload: Buffer.alloc(32, 9)
			}
		},
		undefined
	]
] as const)('%s', async (_, message, unreadCount) => {
	jest.useFakeTimers()
	const f = fixture()
	try {
		await f.sock.upsertMessage(
			{ key: { remoteJid: author, id: 'fictional-new', fromMe: false }, messageTimestamp: 1700000000, message },
			'notify'
		)
		f.ev.flush()
		expect(f.raw.flat().map(update => (update as { unreadCount?: number }).unreadCount)).toEqual(
			unreadCount ? [unreadCount] : []
		)
	} finally {
		f.close()
	}
})

it('retains the outer message secret when decoding a linked-device message', async () => {
	const repository = { lidMapping: { getLIDForPN: async () => null } } as unknown as SignalRepositoryWithLIDStore
	const decoded = decryptMessageNode(
		{
			tag: 'message',
			attrs: { id: 'fictional-linked', from: '12025550199@s.whatsapp.net', recipient: author, t: '1700000000' },
			content: [
				{
					tag: 'plaintext',
					attrs: {},
					content: proto.Message.encode({
						messageContextInfo: { messageSecret },
						deviceSentMessage: {
							destinationJid: author,
							message: {
								conversation: 'Fictional phone message',
								messageContextInfo: { deviceListMetadataVersion: 2 }
							}
						}
					}).finish()
				}
			]
		},
		'12025550199@s.whatsapp.net',
		'123450002@lid',
		repository,
		pino({ level: 'silent' })
	)
	await decoded.decrypt()
	expect(decoded.fullMessage.message?.conversation).toBe('Fictional phone message')
	expect(Buffer.from(decoded.fullMessage.message?.messageContextInfo?.messageSecret!)).toEqual(messageSecret)
	expect(decoded.fullMessage.message?.messageContextInfo?.deviceListMetadataVersion).toBe(2)
})
