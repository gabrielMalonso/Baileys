// The patch `appPatches` builds, read by the core's own two decoders with every MAC validation on.
import { proto } from 'protococktail'
import { encodeAppPatches } from '../../Owned/app-patches'
import type { ChatModification, LTHashState, WAPatchCreate, WAPatchName } from '../../Types'
import { applyAppStatePage } from '../../Utils/app-state'
import {
	chatModificationToAppPatch,
	decodePatches,
	encodeSyncdPatch,
	makeLtHashGenerator,
	newLTHashState
} from '../../Utils/chat-utils'
import { JID, KEY_DATA, KEY_ID, LAST_MESSAGES, modification, silentLogger } from './fixtures'

const { SET, REMOVE } = proto.SyncdMutation.SyncdOperation
const getKey = async (id: string) => (id === KEY_ID ? { keyData: KEY_DATA } : undefined)
const change = (mod: ChatModification, jid = JID) => chatModificationToAppPatch(mod, jid)
const removal = (create: WAPatchCreate): WAPatchCreate => ({ ...create, operation: REMOVE })
const chat = (number: number) => `1202555${String(number).padStart(4, '0')}@s.whatsapp.net`

/** What travels, with the version the server adds. */
const overTheWire = (patch: proto.ISyncdPatch, version: number) =>
	proto.SyncdPatch.decode(proto.SyncdPatch.encode({ ...patch, version: { version } }).finish())

const page = (name: WAPatchName, from: LTHashState, patches: proto.ISyncdPatch[], snapshot?: proto.ISyncdSnapshot) =>
	applyAppStatePage(
		name,
		{ patches, snapshot },
		from,
		async ids => (ids.includes(KEY_ID) ? { [KEY_ID]: { keyData: KEY_DATA } } : {}),
		{},
		undefined,
		{ patch: true, snapshot: true }
	)

const macs = ({ version, hash, indexValueMap }: LTHashState) => ({
	version,
	hash: Buffer.from(hash).toString('hex'),
	records: Object.fromEntries(
		Object.entries(indexValueMap)
			.map(([index, { valueMac }]) => [index, Buffer.from(valueMac).toString('hex')] as const)
			.sort(([a], [b]) => (a < b ? -1 : 1))
	)
})

/** Another device receives the patch: both decoders must accept it and end in the sender's state. */
async function receive(from: LTHashState, patch: proto.ISyncdPatch, state: LTHashState, name: WAPatchName) {
	const read = await page(name, from, [overTheWire(patch, state.version)])
	const old = await decodePatches(
		name,
		[overTheWire(patch, state.version)],
		from,
		getKey,
		{},
		undefined,
		silentLogger,
		true
	)
	expect(macs(read.state)).toEqual(macs(state))
	expect(macs(old.state)).toEqual(macs(state))
	const actions = Object.values(read.mutations)
	expect(Object.values(old.mutationMap).map(({ index }) => index)).toEqual(actions.map(({ index }) => index))
	return actions
}

/** The hash of a collection made from nothing but the records it holds. */
const hashOf = (records: LTHashState['indexValueMap']) => {
	const generator = makeLtHashGenerator(newLTHashState())
	for (const [index, { valueMac }] of Object.entries(records))
		generator.mix({ indexMac: Buffer.from(index, 'base64'), valueMac, operation: SET })
	return generator.finish().hash
}

const send = async (patches: WAPatchCreate[], from: LTHashState) => {
	const before = macs(from)
	const { patch, state } = await encodeAppPatches(patches, KEY_ID, from, getKey)
	expect(macs(from)).toEqual(before)
	expect(state.version).toBe(from.version + 1)
	expect(patch.mutations).toHaveLength(patches.length)
	const actions = await receive(from, patch, state, patches[0]!.type)
	expect(actions.map(({ index, operation }) => [index, operation])).toEqual(
		patches.map(({ index, operation }) => [index, operation])
	)
	return { patch, state, actions }
}

it('sends an archive with its unpin and a read, over records that exist, then removes one', async () => {
	const first = await send(
		[change({ pin: true }), change(modification('archive', false)), change(modification('read', false))],
		newLTHashState()
	)
	const second = await send([change(modification('archive', true)), change({ pin: false })], first.state)
	expect(second.actions.map(({ syncAction }) => syncAction.value)).toEqual([
		expect.objectContaining({ archiveChatAction: expect.objectContaining({ archived: true }) }),
		expect.objectContaining({ pinAction: expect.objectContaining({ pinned: false }) })
	])
	expect(Object.keys(second.state.indexValueMap)).toHaveLength(3)
	const third = await send([removal(change({ pin: false })), change(modification('read', true))], second.state)
	expect(Object.keys(third.state.indexValueMap)).toHaveLength(2)
	expect(third.state.hash).toEqual(hashOf(third.state.indexValueMap))
	// Removing what is not there leaves the hash alone, as in the core.
	await send([removal(change({ pin: false })), change({ pin: true }, chat(1))], third.state)
})

it('is the same as the core for one change, and leaves the same records and actions for several', async () => {
	const patches = [change({ pin: true }), change(modification('archive', true)), change(modification('read', true))]
	const together = await send(patches, newLTHashState())
	let state = newLTHashState()
	const singles: proto.ISyncdPatch[] = []
	for (const create of patches) {
		const single = await encodeSyncdPatch(create, KEY_ID, state, getKey)
		const own = await send([create], state)
		// Only the random IV differs, and with it the value and the MACs over it.
		const shape = (patch: proto.ISyncdPatch) =>
			JSON.stringify(proto.SyncdPatch.toObject(overTheWire(patch, 1), { bytes: String }), (name, value) =>
				name === 'blob' && String(value).length > 44 ? 'value' : name.endsWith('Mac') ? String(value).length : value
			)
		expect(shape(own.patch)).toBe(shape(single.patch))
		singles.push(overTheWire(single.patch, single.state.version))
		state = single.state
	}

	const separate = await page('regular_low', newLTHashState(), singles)
	expect(Object.values(separate.mutations)).toEqual(together.actions)
	expect(Object.keys(together.state.indexValueMap).sort()).toEqual(Object.keys(state.indexValueMap).sort())
})

it('is rejected by the decoder when a mutation, its order, the hash or the version is not the signed one', async () => {
	const { patch, state } = await send([change({ pin: true }), change(modification('archive', true))], newLTHashState())
	const flip = (bytes: Uint8Array) => Buffer.from(bytes).map((byte, i) => (i ? byte : byte ^ 1))
	const { mutations, snapshotMac, patchMac } = patch
	for (const wrong of [
		{ ...patch, mutations: mutations!.slice(1) },
		{ ...patch, mutations: [...mutations!].reverse() },
		{ ...patch, snapshotMac: flip(snapshotMac!) },
		{ ...patch, patchMac: flip(patchMac!) }
	])
		await expect(page('regular_low', newLTHashState(), [overTheWire(wrong, state.version)])).rejects.toThrow()
	await expect(page('regular_low', newLTHashState(), [overTheWire(patch, state.version + 1)])).rejects.toThrow()
	await expect(page('regular_high', newLTHashState(), [overTheWire(patch, state.version)])).rejects.toThrow()
})

it('refuses to encode without the key', async () => {
	await expect(encodeAppPatches([change({ pin: true })], 'b3RoZXI=', newLTHashState(), getKey)).rejects.toMatchObject({
		data: { isMissingKey: true }
	})
})

/** mulberry32: the same lists in every run, and a failure names its seed. */
const random = (seed: number) => () => {
	seed = (seed + 0x6d2b79f5) | 0
	let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
	t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
	return ((t ^ (t >>> 14)) >>> 0) / 4294967296
}

it.each([1, 2, 3, 4, 5, 6, 7, 8])('random lists one after the other, seed %i', async seed => {
	const next = random(seed)
	const below = (limit: number) => Math.floor(next() * limit)
	const live = new Map<string, WAPatchCreate>()
	const records = new Map<string, proto.ISyncdMutation>()
	const all: proto.ISyncdPatch[] = []
	let state = newLTHashState()
	for (let round = 0; round < 12; round++) {
		const list = new Map<string, WAPatchCreate>()
		for (let i = 1 + below(12); i > 0; i--) {
			const value = next() < 0.5
			const mod = [
				{ archive: value, lastMessages: LAST_MESSAGES },
				{ markRead: value, lastMessages: LAST_MESSAGES },
				{ pin: value }
			][below(3)] as ChatModification
			const create = change(mod, chat(below(10)))
			list.set(JSON.stringify(create.index), next() < 0.3 ? removal(create) : create)
		}

		// One list in three is sent by the core, one change at a time, as another device would.
		const sets = round % 3 === 2 ? [...list.values()].map(create => [create]) : [[...list.values()]]
		for (const patches of sets) {
			const sent =
				round % 3 === 2 ? await encodeSyncdPatch(patches[0]!, KEY_ID, state, getKey) : await send(patches, state)
			await receive(state, sent.patch, sent.state, 'regular_low')
			all.push(overTheWire(sent.patch, sent.state.version))
			for (const [position, create] of patches.entries()) {
				const index = JSON.stringify(create.index)
				if (create.operation === REMOVE) {
					live.delete(index)
					records.delete(index)
				} else {
					live.set(index, create)
					records.set(index, sent.patch.mutations![position]!)
				}
			}

			state = sent.state
		}
	}

	expect(Object.keys(state.indexValueMap)).toHaveLength(live.size)
	expect(state.hash).toEqual(hashOf(state.indexValueMap))
	// A device that was away reads every patch at once.
	expect(macs((await page('regular_low', newLTHashState(), all)).state)).toEqual(macs(state))
	// A new device reads a snapshot of the live records, under the MAC of our last patch.
	const { snapshotMac, keyId } = all.at(-1)!
	const snapshot = await page('regular_low', newLTHashState(), [], {
		version: { version: state.version },
		records: [...records.values()].map(({ record }) => record!),
		mac: snapshotMac,
		keyId
	})
	expect(macs(snapshot.state)).toEqual(macs(state))
	expect(new Set(Object.keys(snapshot.mutations))).toEqual(new Set(live.keys()))
})
