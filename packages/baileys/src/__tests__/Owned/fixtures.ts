import { EventEmitter } from 'node:events'
import { proto } from 'protococktail'
import makeWASocket from '../..'
import type {
	BaileysEventMap,
	ChatModification,
	LTHashState,
	SignalDataTypeMap,
	SignalKeyStore,
	SocketConfig
} from '../../Types'
import { initAuthCreds } from '../../Utils/auth-utils'
import { chatModificationToAppPatch, encodeSyncdPatch, newLTHashState } from '../../Utils/chat-utils'
import logger from '../../Utils/logger'
import { type BinaryNode, decodeBinaryNode, getBinaryNodeChild } from '../../WABinary'

/*
 * A real `makeWASocket`, offline: only the WebSocket under it is fake. The test plays the server, answering
 * each stanza the socket sends. Every identity, key and message is fictional.
 */

type Notice = Parameters<NonNullable<SocketConfig['onAppState']>>[0]

export const JID = '12025550101@s.whatsapp.net'
export const ME = { id: '12025550199@s.whatsapp.net', name: 'Fictional owner' }
export const GROUP = '120363000000000001@g.us'
export const LAST_MESSAGES = {
	lastMessageTimestamp: 1700000000,
	messages: [{ key: { remoteJid: JID, id: 'fictional-last', fromMe: false }, timestamp: 1700000000 }]
}
export const KEY_ID = Buffer.from('fictional-key-id').toString('base64')
export const KEY_DATA = Buffer.alloc(32, 7)
const KEY = { keyData: KEY_DATA }
export const silentLogger = logger.child({ class: 'offline-app-state' })
silentLogger.level = 'silent'

export function modification(kind: 'read' | 'archive', value: boolean) {
	return kind === 'read'
		? ({ markRead: value, lastMessages: LAST_MESSAGES } satisfies ChatModification)
		: ({ archive: value, lastMessages: LAST_MESSAGES } satisfies ChatModification)
}

export async function encodedAction(mod: ChatModification, initial = newLTHashState()) {
	const create = chatModificationToAppPatch(mod, JID)
	const result = await encodeSyncdPatch(create, KEY_ID, initial, async () => KEY)
	result.patch.version = { version: result.state.version }
	return result
}

export function syncResponse(patches: proto.ISyncdPatch[] = [], attrs: Record<string, string> = {}): BinaryNode {
	return {
		tag: 'iq',
		attrs: { type: 'result' },
		content: [
			{
				tag: 'sync',
				attrs: {},
				content: [
					{
						tag: 'collection',
						attrs: { name: 'regular_low', version: '0', has_more_patches: 'false', ...attrs },
						content: patches.map(patch => ({
							tag: 'patch',
							attrs: {},
							content: proto.SyncdPatch.encode(patch).finish()
						}))
					}
				]
			}
		]
	}
}

// Shape reported in the official issue #1406, comment 3904719766. Synthetic bytes only.
export function conflictResponse(): BinaryNode {
	const result = syncResponse([], { type: 'error' })
	getBinaryNodeChild(getBinaryNodeChild(result, 'sync'), 'collection')!.content = [
		{ tag: 'error', attrs: { code: '409', text: 'conflict' } }
	]
	return result
}

/** A node is the server's answer as it is. */
type PatchReply = 'accepted' | 'conflict' | 'missing' | 'transport-error' | BinaryNode

/** Splits the socket's bytes into frames and decodes each stanza (before the handshake they are not encrypted). */
async function decodeFrames(bytes: Uint8Array): Promise<BinaryNode[]> {
	let data = Buffer.from(bytes)
	// The first frame of a connection carries the WA intro header.
	if (data.subarray(0, 2).toString() === 'WA') data = data.subarray(4)
	const nodes: BinaryNode[] = []
	while (data.length >= 3) {
		const length = data.readUIntBE(0, 3)
		nodes.push(await decodeBinaryNode(data.subarray(3, 3 + length)))
		data = data.subarray(3 + length)
	}

	return nodes
}

export function fixture(
	options: {
		emitOwnEvents?: boolean
		patchReply?: PatchReply
		privacy?: 'all' | 'none'
		patchGate?: Promise<void>
		failCommit?: boolean
		verifyMacs?: boolean
		onAppState?: SocketConfig['onAppState']
		/** The usync reply that names a recipient's devices; needed only to send. */
		deviceList?: BinaryNode
	} = {}
) {
	const storage = new Map<string, unknown>([['app-state-sync-key:' + KEY_ID, KEY]])
	/** What happened, in order: IQs, saved versions, notices, chat events before and after buffering. */
	const sequence: string[] = []
	const raw: unknown[] = []
	const batches: Partial<BaileysEventMap>[] = []
	const notices: Notice[] = []
	const sent: BinaryNode[] = []
	const syncReplies: BinaryNode[] = []
	let submitted: proto.ISyncdPatch | undefined
	const keys: SignalKeyStore = {
		async get(type, ids) {
			const result: Record<string, SignalDataTypeMap[typeof type]> = {}
			for (const id of ids) {
				const value = storage.get(`${type}:${id}`)
				if (value !== undefined && value !== null) result[id] = value as SignalDataTypeMap[typeof type]
			}

			return result
		},
		async set(data) {
			if (options.failCommit && data['app-state-sync-version']) throw new Error('Fictional commit failure')
			for (const [type, entries] of Object.entries(data)) {
				for (const [id, value] of Object.entries(entries ?? {})) {
					storage.set(`${type}:${id}`, value)
					if (type === 'app-state-sync-version' && value) sequence.push(`persist:v${(value as LTHashState).version}`)
				}
			}
		}
	}
	const sock = makeWASocket({
		auth: { creds: { ...initAuthCreds(), me: ME, myAppStateKeyId: KEY_ID, accountSyncCounter: 1 }, keys },
		logger: silentLogger,
		autoConnect: false,
		emitOwnEvents: options.emitOwnEvents ?? true,
		fireInitQueries: false,
		markOnlineOnConnect: false,
		enableRecentMessageCache: false,
		shouldSyncHistoryMessage: () => false,
		appStateMacVerification: { patch: options.verifyMacs ?? true, snapshot: options.verifyMacs ?? true },
		onAppState(notice) {
			sequence.push(`notice:${notice.kind}:v${notice.version}`)
			notices.push(notice)
			return options.onAppState?.(notice)
		}
	})
	const { ev } = sock
	const ws = sock.ws as unknown as EventEmitter
	const answer = async (node: BinaryNode): Promise<BinaryNode | undefined> => {
		if (node.tag !== 'iq') {
			sent.push(node)
			sequence.push(`send:${node.tag}`)
			if (node.tag === 'message') {
				const ack = { tag: 'ack', attrs: { from: node.attrs.to!, id: node.attrs.id!, class: 'message' } }
				ws.emit('CB:ack,class:message', ack)
			}

			return
		}

		if (node.attrs.xmlns === 'privacy') {
			sequence.push('iq:privacy')
			return {
				tag: 'iq',
				attrs: { type: 'result' },
				content: [
					{
						tag: 'privacy',
						attrs: {},
						content: [{ tag: 'category', attrs: { name: 'readreceipts', value: options.privacy ?? 'all' } }]
					}
				]
			}
		}

		// The server's empty success for the lookups around a send.
		if (options.deviceList && node.attrs.xmlns !== 'w:sync:app:state')
			return node.attrs.xmlns === 'usync' ? options.deviceList : { tag: 'iq', attrs: { type: 'result' } }

		if (node.attrs.xmlns !== 'w:sync:app:state') throw new Error(`Unexpected offline query: ${node.attrs.xmlns}`)
		const collection = getBinaryNodeChild(getBinaryNodeChild(node, 'sync'), 'collection')!
		const patch = getBinaryNodeChild(collection, 'patch')
		if (!patch) {
			sequence.push(`iq:sync:v${collection.attrs.version}`)
			return syncReplies.shift() ?? syncResponse()
		}

		sequence.push('iq:patch')
		submitted = proto.SyncdPatch.decode(patch.content as Uint8Array)
		if (options.patchGate) await options.patchGate
		if (options.patchReply === 'missing') return
		if (typeof options.patchReply === 'object') return options.patchReply
		return options.patchReply === 'conflict'
			? conflictResponse()
			: syncResponse([], { version: String(Number(collection.attrs.version) + 1) })
	}

	const transport = Object.assign(new EventEmitter(), {
		readyState: 1,
		send(bytes: Uint8Array, done: (error?: Error) => void) {
			void decodeFrames(bytes).then(async nodes => {
				for (const node of nodes) {
					if (options.patchReply === 'transport-error' && isPatch(node)) {
						done(new Error('Fictional transport failure'))
						return
					}

					done()
					const reply = await answer(node)
					if (reply) ws.emit(`TAG:${node.attrs.id}`, reply)
				}
			})
		},
		close() {
			transport.readyState = 3
			transport.emit('close')
		}
	})
	;(sock.ws as unknown as { socket: unknown }).socket = transport
	// The socket buffers from its creation until a connection opens.
	ev.flush()

	const emit = ev.emit.bind(ev)
	ev.emit = (event, value) => {
		if (event === 'chats.update') {
			sequence.push('emit:chats.update')
			// Serialize only the synthetic projection; omit the conditional function.
			raw.push(JSON.parse(JSON.stringify(value)))
		}

		return emit(event, value)
	}

	ev.process(events => {
		batches.push(events)
		for (const event of Object.keys(events)) sequence.push(`callback:${event}`)
	})
	return {
		sock,
		ev,
		sequence,
		raw,
		batches,
		notices,
		sent,
		syncReplies,
		async state() {
			return (await keys.get('app-state-sync-version', ['regular_low'])).regular_low ?? newLTHashState()
		},
		async version() {
			return (await keys.get('app-state-sync-version', ['regular_low'])).regular_low?.version ?? 0
		},
		submitted() {
			if (!submitted) throw new Error('No submitted patch')
			return proto.SyncdPatch.decode(proto.SyncdPatch.encode(submitted).finish())
		},
		async receive(event: 'receipt' | 'notification', node: BinaryNode) {
			for (const handler of ws.listeners(`CB:${event}`)) await handler(node)
		},
		close() {
			void sock.end(undefined)
		}
	}
}

const isPatch = (node: BinaryNode) =>
	!!getBinaryNodeChild(getBinaryNodeChild(getBinaryNodeChild(node, 'sync'), 'collection'), 'patch')
