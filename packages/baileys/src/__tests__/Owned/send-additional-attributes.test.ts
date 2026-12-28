import { jest } from '@jest/globals'
import type { AnyMessageContent, MiscMessageGenerationOptions } from '../../Types'
import { initAuthCreds } from '../../Utils/auth-utils'
import { Curve, generateSignalPubKey } from '../../Utils/crypto'
import { type BinaryNode, getBinaryNodeChild, getBinaryNodeChildren } from '../../WABinary'
import { fixture, JID } from './fixtures'

// Seam: sendMessage in Socket/messages-send.ts forwards options.additionalAttributes to the <message> stanza.
// If an upgrade drops the forwarding or renames the option, these tests fail.

const deviceList: BinaryNode = {
	tag: 'iq',
	attrs: { type: 'result' },
	content: [
		{
			tag: 'usync',
			attrs: {},
			content: [
				{
					tag: 'list',
					attrs: {},
					content: [
						{
							tag: 'user',
							attrs: { jid: JID },
							content: [
								{
									tag: 'devices',
									attrs: {},
									content: [{ tag: 'device-list', attrs: {}, content: [{ tag: 'device', attrs: { id: '0' } }] }]
								}
							]
						}
					]
				}
			]
		}
	]
}

beforeEach(() => {
	// The send waits on short SDK timers, so the fake clock runs with the real one; leftovers are dropped after.
	jest.useFakeTimers({ advanceTimers: true })
})
afterEach(() => {
	jest.clearAllTimers()
	jest.useRealTimers()
})

/** Sends to a fictional contact with one phone, over an open Signal session, and returns the stanza. */
async function send(content: AnyMessageContent, options?: MiscMessageGenerationOptions) {
	const f = fixture({ emitOwnEvents: false, deviceList })
	try {
		const { registrationId, signedIdentityKey, signedPreKey } = initAuthCreds()
		await f.sock.signalRepository.injectE2ESession({
			jid: JID,
			session: {
				registrationId,
				identityKey: generateSignalPubKey(signedIdentityKey.public),
				signedPreKey: {
					keyId: signedPreKey.keyId,
					publicKey: generateSignalPubKey(signedPreKey.keyPair.public),
					signature: signedPreKey.signature
				},
				preKey: { keyId: 1, publicKey: generateSignalPubKey(Curve.generateKeyPair().public) }
			}
		})
		const sent = await f.sock.sendMessage(JID, content, options)
		return { node: f.sent.find(({ tag }) => tag === 'message')!, sent }
	} finally {
		f.close()
	}
}

it('puts the given attributes on the message stanza, beside the encrypted participants', async () => {
	const { node, sent } = await send(
		{ text: 'hello' },
		{ messageId: 'FICTIONAL-ID', additionalAttributes: { peer_recipient_pn: '33333@s.whatsapp.net' } }
	)
	expect(node.attrs).toMatchObject({
		id: 'FICTIONAL-ID',
		to: JID,
		type: 'text',
		peer_recipient_pn: '33333@s.whatsapp.net'
	})
	expect(getBinaryNodeChildren(getBinaryNodeChild(node, 'participants'), 'to')).toHaveLength(1)
	expect(sent?.key.id).toBe('FICTIONAL-ID')
})

it('adds nothing when the option is absent', async () => {
	const { node } = await send({ text: 'hello' })
	expect(node.attrs).not.toHaveProperty('peer_recipient_pn')
})

it('keeps the attributes the SDK sets itself', async () => {
	const { node } = await send(
		{ edit: { remoteJid: JID, fromMe: true, id: 'FICTIONAL-ORIGINAL' }, text: 'edited' },
		{ additionalAttributes: { edit: '9', peer_recipient_pn: '33333@s.whatsapp.net' } }
	)
	expect(node.attrs.edit).toBe('1')
	expect(node.attrs.peer_recipient_pn).toBe('33333@s.whatsapp.net')
})
