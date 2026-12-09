import { applyAppStatePage } from '../../Utils/app-state'
import { chatModificationToAppPatch, decodePatches, newLTHashState } from '../../Utils/chat-utils'
import { toNumber } from '../../Utils/generics'
import { encodedAction, JID, KEY_DATA, KEY_ID, modification, silentLogger } from '../Socket/app-state-fixtures'

const rangeOf = (kind: 'read' | 'archive', action: ReturnType<typeof chatModificationToAppPatch>['syncAction']) =>
	kind === 'read' ? action.markChatAsReadAction?.messageRange : action.archiveChatAction?.messageRange

describe('lastMessages timestamps survive app-state protobuf serialization', () => {
	it.each(['read', 'archive'] as const)('%s sends only the key and timestamp of each last message', kind => {
		const range = rangeOf(kind, chatModificationToAppPatch(modification(kind, true), JID).syncAction)
		expect(range?.lastMessageTimestamp).toBe(1700000000)
		expect(range?.messages).toEqual([
			{ key: { remoteJid: JID, id: 'fictional-last', fromMe: false }, timestamp: 1700000000 }
		])
	})

	it.each(['read', 'archive'] as const)(
		'%s maps the messageTimestamp input to the SyncActionMessage timestamp field (legacy decoder)',
		async kind => {
			const { patch } = await encodedAction(modification(kind, true))
			const decoded = await decodePatches(
				'regular_low',
				[patch],
				newLTHashState(),
				async () => ({ keyData: KEY_DATA }),
				{},
				undefined,
				silentLogger
			)
			const action = Object.values(decoded.mutationMap)[0]?.syncAction.value
			const range =
				kind === 'read' ? action?.markChatAsReadAction?.messageRange : action?.archiveChatAction?.messageRange
			expect(range?.messages?.[0]?.key?.id).toBe('fictional-last')
			expect(toNumber(range?.messages?.[0]?.timestamp)).toBe(1700000000)
		}
	)

	it.each(['read', 'archive'] as const)('%s keeps the timestamp through the baileys-core decoder', async kind => {
		const { patch } = await encodedAction(modification(kind, true))
		const { mutations } = await applyAppStatePage(
			'regular_low',
			{ patches: [patch] },
			newLTHashState(),
			async () => ({ [KEY_ID]: { keyData: KEY_DATA } }),
			{},
			undefined,
			{ patch: true, snapshot: true }
		)
		const action = Object.values(mutations)[0]?.syncAction.value
		const range = kind === 'read' ? action?.markChatAsReadAction?.messageRange : action?.archiveChatAction?.messageRange
		expect(range?.messages?.[0]?.key?.id).toBe('fictional-last')
		expect(toNumber(range?.messages?.[0]?.timestamp)).toBe(1700000000)
	})
})
