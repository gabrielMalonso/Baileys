import { proto } from 'protococktail'
import type { ChatMutation, LTHashState, SocketConfig, WAPatchCreate, WAPatchName } from '../Types'
import type { ChatMutationMap } from '../Utils/chat-utils'
import type { BinaryNode } from '../WABinary'

/**
 * What the core tells `config.onAppState`. It is raw SDK data (keys, contacts, message ranges), handed over
 * by reference: read it, never change it, and never log it.
 */
export type AppStateNotice =
	/** One committed page: its last action per index, and the collection version the page ended at. */
	| { kind: 'sync'; collection: WAPatchName; version: number; initialSync: boolean; mutations: ChatMutation[] }
	/** The server's answer to a patch of our own `appPatch` or `appPatches`; `version` is the one the patch asked for. */
	| { kind: 'patch-response'; patch: WAPatchCreate; version: number; reply: BinaryNode }

type Config = Pick<SocketConfig, 'logger' | 'onAppState'>

/** A failing consumer, sync or async, must never change what the core does. */
const notify = ({ logger, onAppState }: Config, notice: AppStateNotice) => {
	// The thrown value can hold private consumer state, so it is left out.
	const failed = () => logger.warn({ kind: notice.kind }, 'onAppState failed')
	try {
		void Promise.resolve(onAppState?.(notice)).catch(failed)
	} catch {
		failed()
	}
}

/** Seam: a page was applied and saved, and none of its actions has reached the chat events yet. */
export const notifySync = (
	config: Config,
	collection: WAPatchName,
	initialSync: boolean,
	page: { state: LTHashState; mutations: ChatMutationMap }
) => {
	// A REMOVE carries the old action of the record it retires, never a new one.
	const mutations = Object.values(page.mutations).filter(
		({ operation }) => operation !== proto.SyncdMutation.SyncdOperation.REMOVE
	)
	if (mutations.length)
		notify(config, { kind: 'sync', collection, version: page.state.version, initialSync, mutations })
}

/**
 * Seam: wraps the query that sends our own patch, so the reply is announced before the core saves the new
 * version. The reply and any error pass through untouched.
 */
export const observePatch =
	(send: (node: BinaryNode) => Promise<BinaryNode>, config: Config, patch: WAPatchCreate, version: number) =>
	async (node: BinaryNode) => {
		const reply = await send(node)
		notify(config, { kind: 'patch-response', patch, version, reply })
		return reply
	}
