import { jest } from '@jest/globals'
import { EventEmitter } from 'node:events'
import P from 'pino'
import type { AnyMessageContent, MiscMessageGenerationOptions } from '../../Types'
import { type BinaryNode, getBinaryNodeChild, getBinaryNodeChildren } from '../../WABinary'

// Owned patch: sendMessage forwards options.additionalAttributes to the <message> stanza.
// If an upstream upgrade drops the forwarding or renames the option, these tests fail.

const me = '11111:1@s.whatsapp.net'
const peer = '22222:0@s.whatsapp.net'
const sendNode = jest.fn<(node: BinaryNode) => Promise<void>>()
const registerConnectionEndHandler = jest.fn<(handler: () => void) => void>()
const registerSocketEndHandler = jest.fn<(handler: () => void) => void>()

jest.unstable_mockModule('../../Socket/newsletter', () => ({
	makeNewsletterSocket: () => ({
		authState: {
			creds: { me: { id: me } },
			keys: {
				get: async (type: string, ids: string[]) =>
					type === 'tctoken'
						? Object.fromEntries(ids.map(id => [id, { senderTimestamp: Math.floor(Date.now() / 1000) }]))
						: {},
				set: async () => {}
			}
		},
		groupMetadata: async () => ({ addressingMode: 'pn', participants: [] }),
		signalRepository: {
			lidMapping: { getLIDForPN: async () => null },
			validateSession: async () => ({ exists: true }),
			encryptMessage: async ({ data }: { data: Uint8Array }) => ({ type: 'msg', ciphertext: data }),
			encryptGroupMessage: async ({ data }: { data: Uint8Array }) => ({ ciphertext: data })
		},
		serverProps: {},
		ev: new EventEmitter(),
		ws: new EventEmitter(),
		refreshMediaConn: async () => ({ auth: 'a', ttl: 60, hosts: [], fetchDate: new Date() }),
		registerSocketEndHandler,
		registerConnectionEndHandler,
		sendNode,
		messageSecretStore: { remember: jest.fn(), get: async () => undefined }
	})
}))

const { DEFAULT_CONNECTION_CONFIG } = await import('../../Defaults')
const { makeMessagesRecvSocket } = await import('../../Socket/messages-recv')

describe('sendMessage additionalAttributes', () => {
	let sock: ReturnType<typeof makeMessagesRecvSocket>

	beforeEach(async () => {
		sendNode.mockResolvedValue(undefined)
		sock = makeMessagesRecvSocket({
			...DEFAULT_CONNECTION_CONFIG,
			emitOwnEvents: false,
			logger: P({ level: 'silent' })
		})
		await sock.userDevicesCache.set('11111', [])
	})

	afterEach(() => {
		for (const [cleanup] of registerSocketEndHandler.mock.calls) cleanup()
		jest.resetAllMocks()
	})

	const send = async (content: AnyMessageContent, options?: MiscMessageGenerationOptions) => {
		const sending = sock.sendMessage(peer, content, options)
		// sendMessage waits for the server ack of each stanza
		await new Promise(resolve => setImmediate(resolve))
		const node = sendNode.mock.calls.at(-1)?.[0]
		if (node) {
			sock.ws.emit('CB:ack,class:message', { tag: 'ack', attrs: { from: peer, id: node.attrs.id!, class: 'message' } })
		}

		const sent = await sending
		return { node: node!, sent: sent! }
	}

	it('puts the given attributes on the message stanza, beside the encrypted participants', async () => {
		const { node, sent } = await send(
			{ text: 'hello' },
			{ messageId: 'FICTIONAL-ID', additionalAttributes: { peer_recipient_pn: '33333@s.whatsapp.net' } }
		)

		expect(node.tag).toBe('message')
		expect(node.attrs).toMatchObject({
			id: 'FICTIONAL-ID',
			to: peer,
			type: 'text',
			peer_recipient_pn: '33333@s.whatsapp.net'
		})
		const participants = getBinaryNodeChild(node, 'participants')
		expect(getBinaryNodeChildren(participants, 'to').length).toBeGreaterThan(0)
		expect(sent.key.id).toBe('FICTIONAL-ID')
	})

	it('adds nothing when the option is absent', async () => {
		const { node } = await send({ text: 'hello' })

		expect(Object.keys(node.attrs).sort()).toEqual(['id', 'to', 'type'])
	})

	it('keeps the attributes the SDK sets itself', async () => {
		const { node } = await send(
			{ edit: { remoteJid: peer, fromMe: true, id: 'FICTIONAL-ORIGINAL' }, text: 'edited' },
			{ additionalAttributes: { edit: '9', peer_recipient_pn: '33333@s.whatsapp.net' } }
		)

		expect(node.attrs.edit).toBe('1')
		expect(node.attrs.peer_recipient_pn).toBe('33333@s.whatsapp.net')
	})
})
