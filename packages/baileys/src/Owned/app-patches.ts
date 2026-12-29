import { Boom } from '@hapi/boom'
import { expandAppStateKeys, generatePatchMac, generateSnapshotMac } from 'baileys-core'
import { proto } from 'protococktail'
import type { AuthenticationState, ChatMutation, LTHashState, SocketConfig, WAPatchCreate, WAPatchName } from '../Types'
import { DisconnectReason } from '../Types'
import { encodeSyncdPatch, makeLtHashGenerator, newLTHashState } from '../Utils/chat-utils'
import type { makeEventBuffer } from '../Utils/event-buffer'
import { decodeSyncActionData, encodeSyncActionData } from '../Utils/group-history-toggle'
import type { KeyedMutex } from '../Utils/make-mutex'
import type { MessageSecretStore } from '../Utils/message-secret-store'
import { type BinaryNode, getBinaryNodeChild, getBinaryNodeChildren } from '../WABinary'
import { observePatch, syncedPages } from './app-state'

/** WhatsApp Web's own limits for a patch sent inline. Above them it uploads the mutations, which we do not. */
export const MAX_MUTATIONS = 100
export const MAX_PATCH_BYTES = 10_000

/** `error.data` of the refusals a caller of `appPatches` acts on. In both, nothing of the list was applied. */
export type AppPatchesRefusal =
	/**
	 * The collection had changes this device did not know. `synced` says whether they were fetched and announced;
	 * if so, check the changes again and call again. If not, the collection cannot be synced now.
	 */
	| { appPatches: 'conflict'; synced: boolean }
	/** The list does not fit in one patch: send it in smaller ones. */
	| { appPatches: 'too-large' }

const refusal = (message: string, statusCode: number, data: AppPatchesRefusal) =>
	new Boom(message, { statusCode, data })

const conflict = (synced: boolean) =>
	refusal('app-state collection changed before the patch', 409, { appPatches: 'conflict', synced })

const tooLarge = () => refusal('Too many app-state changes for one patch', 413, { appPatches: 'too-large' })

/** One patch with a mutation for each change, whose indexes must be distinct. `initial` is left as it is. */
export const encodeAppPatches = async (
	patches: WAPatchCreate[],
	keyId: string,
	initial: LTHashState,
	getKey: Parameters<typeof encodeSyncdPatch>[3]
) => {
	const { type } = patches[0]!
	// Read once, so that a key replaced meanwhile cannot mix two keys in one patch.
	const key = await getKey(keyId)
	const mutations: proto.ISyncdMutation[] = []
	const valueMacs: Uint8Array[] = []
	const ltHash = makeLtHashGenerator(initial)
	for (const create of patches) {
		// The core encrypts each mutation; the hash and MACs it makes for that one alone are not used.
		const { patch } = await encodeSyncdPatch(create, keyId, newLTHashState(), async () => key)
		const mutation = patch.mutations![0]!
		const valueMac = mutation.record!.value!.blob!.subarray(-32)
		ltHash.mix({ indexMac: mutation.record!.index!.blob!, valueMac, operation: create.operation })
		mutations.push(mutation)
		valueMacs.push(valueMac)
	}

	const state: LTHashState = { ...initial, ...ltHash.finish(), version: initial.version + 1 }
	const version = BigInt(state.version)
	const keys = expandAppStateKeys(key!.keyData!)
	try {
		const snapshotMac = generateSnapshotMac(state.hash, version, type, keys.snapshotMacKey)
		const patchMac = generatePatchMac(snapshotMac, valueMacs, version, type, keys.patchMacKey)
		const patch: proto.ISyncdPatch = { patchMac, snapshotMac, keyId: { id: Buffer.from(keyId, 'base64') }, mutations }
		return { patch, state }
	} finally {
		keys.free()
	}
}

/** Refuses what is not supported, and keeps the last change of each index, as WhatsApp Web does. */
const compact = (patches: WAPatchCreate[]) => {
	const latest = new Map<string, WAPatchCreate>()
	for (const patch of patches) {
		if (patch.type !== patches[0]!.type) {
			throw new Boom('appPatches takes changes of one app-state collection', { statusCode: 400 })
		}

		if (patch.index[0] === 'agentChatAssignment' || patch.index[0] === 'deviceAgent') {
			throw new Boom('appPatches does not take business chat assignments', { statusCode: 400 })
		}

		const index = JSON.stringify(patch.index)
		latest.delete(index)
		latest.set(index, patch)
	}

	if (latest.size > MAX_MUTATIONS) throw tooLarge()
	return [...latest.values()]
}

/** The mutation as another device reads it, like the core's `appPatch`. */
const ownMutation = ({ index, operation, syncAction, apiVersion }: WAPatchCreate): ChatMutation => ({
	index,
	operation,
	syncAction: decodeSyncActionData(
		encodeSyncActionData({ index: Buffer.from(JSON.stringify(index)), value: syncAction, version: apiVersion })
	)
})

type Socket = {
	config: Pick<SocketConfig, 'logger' | 'onAppState' | 'emitOwnEvents'>
	ev: Pick<ReturnType<typeof makeEventBuffer>, 'createBufferedFunction'>
	authState: AuthenticationState
	messageSecretStore: Pick<MessageSecretStore, 'applySyncAction'>
	appStatePatchMutex: KeyedMutex
	blockedCollections: ReadonlySet<WAPatchName>
}

type Core = {
	readAppState: (name: WAPatchName) => Promise<LTHashState>
	saveAppState: (name: WAPatchName, state: LTHashState) => Promise<void>
	syncAppStateCollection: (
		name: WAPatchName,
		isInitialSync: boolean,
		connection: number
	) => Promise<LTHashState | undefined>
	appStateQuery: (collection: BinaryNode) => Promise<BinaryNode>
	newAppStateChunkHandler: (isInitialSync: boolean) => { onMutation: (mutation: ChatMutation) => void }
}

type Connection = { current: () => number; isActive: (connection: number) => boolean }

/** Seam: `sock.appPatches`, which sends several changes of one collection in one request. See OWNED_SDK.md */
export const makeAppPatches = (
	{ config, ev, authState, messageSecretStore, appStatePatchMutex, blockedCollections }: Socket,
	{ readAppState, saveAppState, syncAppStateCollection, appStateQuery, newAppStateChunkHandler }: Core,
	{ current, isActive }: Connection
) => {
	const getKey = async (id: string) => (await authState.keys.get('app-state-sync-key', [id]))[id]

	return ev.createBufferedFunction(async (patches: WAPatchCreate[]): Promise<void> => {
		if (!patches.length) return
		const asked = [...patches]
		const sent = compact(asked)
		const name = asked[0]!.type
		const keyId = authState.creds.myAppStateKeyId
		if (!keyId) throw new Boom('App state key not present!', { statusCode: 400 })

		const seen = syncedPages(config, name)
		const connection = current()
		const assertConnection = () => {
			if (!isActive(connection)) {
				throw new Boom('Connection Closed', { statusCode: DisconnectReason.connectionClosed })
			}
		}

		await appStatePatchMutex.mutex(name, async () => {
			assertConnection()
			let initial = await readAppState(name)
			if (!initial.version || blockedCollections.has(name)) {
				const synced = await syncAppStateCollection(name, false, connection)
				assertConnection()
				if (!synced) throw new Boom('app-state collection is not synchronized', { statusCode: 409 })
				initial = synced
			}

			// The caller decided without what a sync brought since the call: this one, or one it waited for in line.
			if (syncedPages(config, name) !== seen) throw conflict(true)

			const { patch, state } = await encodeAppPatches(sent, keyId, initial, getKey)
			const content = proto.SyncdPatch.encode(patch).finish()
			// A single change is as large as the core's `appPatch` would send it.
			if (sent.length > 1 && content.length > MAX_PATCH_BYTES) throw tooLarge()
			assertConnection()

			// The reply is announced for each change asked for, before the version is saved.
			const send = asked.reduce((next, create) => observePatch(next, config, create, state.version), appStateQuery)
			let reply: BinaryNode
			try {
				reply = await send({
					tag: 'collection',
					attrs: { name, version: String(initial.version), return_snapshot: 'false' },
					content: [{ tag: 'patch', attrs: {}, content }]
				})
			} catch (error) {
				// Only the server's own error code is a bare number there.
				if (!(error instanceof Boom) || error.data !== 409) throw error
				throw conflict(!!(await syncAppStateCollection(name, false, connection)))
			}

			assertConnection()
			// No sync comes before the next patch to repair a version the server does not have, so save only a
			// proven one. Otherwise the saved state stays, and the next call finds out through a conflict.
			const answered = getBinaryNodeChildren(getBinaryNodeChild(reply, 'sync'), 'collection').find(
				({ attrs }) => attrs.name === name
			)
			if (answered?.attrs.version !== String(state.version)) {
				throw new Boom('app-state patch reply does not confirm its version', { statusCode: 502 })
			}

			await saveAppState(name, state)
			const { onMutation } = newAppStateChunkHandler(false)
			for (const mutation of sent.map(ownMutation)) {
				if (config.emitOwnEvents) onMutation(mutation)
				else void messageSecretStore.applySyncAction(mutation)
			}
		})
	})
}
