import { randomBytes } from 'crypto'
import { proto } from '../../WAProto/index.js'
import type { SignalKeyStore } from '../Types'
import { jidNormalizedUser } from '../WABinary'
import { aesEncryptGCM, hkdf } from './crypto'
import { setBotMessageSecret } from './decode-wa-message'

/**
 * WASA (WhatsApp AI) root secrets.
 *
 * Muse (1807055946647697@bot) does not accept plain bot invokes: the prompt
 * must be wrapped in a SecretEncryptedMessage encrypted with a key derived
 * from the chat's WASA root secret (see whatsmeow encryptWASAMessage).
 * Without the wrap the bot reads the message (blue tick) but never replies.
 *
 * The root secret is provisioned by the primary device and delivered to
 * linked devices through app-state sync (index ["wasa_root_secret", botJid],
 * WASARootSecretAction). processSyncAction feeds those entries in here.
 */

export interface WasaRootSecret {
	id: string
	secret: Buffer
}

const activeRootSecrets = new Map<string, WasaRootSecret>()
let mutationsSeen = 0
export const getWasaMutationsSeen = (): number => mutationsSeen
let snapshotAttempts = 0
export const nextWasaSnapshotAttempt = (): number => ++snapshotAttempts

// Forced snapshot resync is heavy (resets app-state versions, re-downloads
// every collection) and repeated resets break the normal patch flow and can
// wedge the session. Allow it at most once per process: the first caller
// claims it, everyone else fails fast and relies on live patch delivery /
// the persisted root secret. A fresh process (restart) may claim it again.
let snapshotClaimed = false
export const claimWasaSnapshotResync = (): boolean => {
	if (snapshotClaimed) {
		return false
	}

	snapshotClaimed = true
	return true
}

// Bound any await in the WASA send path so a hung resync/key-store read
// cannot freeze sendMetaAI (and with it the bot) indefinitely.
export const withWasaTimeout = async <T>(promise: Promise<T>, ms: number, label: string): Promise<T> => {
	let timer: ReturnType<typeof setTimeout> | undefined
	try {
		return await Promise.race([
			promise,
			new Promise<T>((_, reject) => {
				timer = setTimeout(() => reject(new Error(`WASA ${label} timed out after ${ms}ms`)), ms)
			})
		])
	} finally {
		clearTimeout(timer)
	}
}

// app-state only delivers the root secret once, so persist it in the auth
// key store to survive restarts
let keyStore: SignalKeyStore | undefined
export const initWasaKeyStore = (keys: SignalKeyStore): void => {
	keyStore = keys
}

const toBuffer = (value: Uint8Array | Buffer): Buffer =>
	Buffer.isBuffer(value) ? value : Buffer.from(value.buffer, value.byteOffset, value.byteLength)

export const setWasaRootSecrets = (
	botJid: string,
	entries: proto.SyncActionValue.WASARootSecretAction.IRootSecretEntry[]
): void => {
	botJid = jidNormalizedUser(botJid)
	mutationsSeen++
	let active: { id: string; secret: Buffer; epoch: number } | undefined
	for (const entry of entries || []) {
		if (!entry?.id || !entry.rootSecret) {
			continue
		}

		const secret = toBuffer(entry.rootSecret as Uint8Array)
		// register for msmsg reply decryption (keyed by root secret id)
		setBotMessageSecret(entry.id, secret, botJid)
		const epoch = Number(entry.epoch || 0)
		const isActive = entry.status === proto.SyncActionValue.WASARootSecretAction.RootSecretEntry.Status.ACTIVE
		if (isActive && (!active || epoch > active.epoch)) {
			active = { id: entry.id, secret, epoch }
		}
	}

	if (active) {
		activeRootSecrets.set(botJid, { id: active.id, secret: active.secret })
		void Promise.resolve(
			keyStore?.set({
				'wasa-root-secret': {
					[botJid]: { id: active.id, secret: active.secret.toString('base64') }
				}
			})
		).catch(() => undefined)
	}
}

export const getWasaRootSecret = (botJid: string): WasaRootSecret | undefined =>
	activeRootSecrets.get(jidNormalizedUser(botJid))

export const loadWasaRootSecret = async (botJid: string): Promise<WasaRootSecret | undefined> => {
	botJid = jidNormalizedUser(botJid)
	const cached = activeRootSecrets.get(botJid)
	if (cached) {
		return cached
	}

	const stored = await withWasaTimeout(
		Promise.resolve(keyStore?.get('wasa-root-secret', [botJid])),
		5_000,
		'root secret load'
	).catch(() => undefined)
	const entry = stored?.[botJid]
	if (entry?.id && entry.secret) {
		const root = { id: entry.id, secret: Buffer.from(entry.secret, 'base64') }
		activeRootSecrets.set(botJid, root)
		setBotMessageSecret(root.id, root.secret, botJid)
		return root
	}

	return undefined
}

export const encryptWasaMessage = async ({
	botJid,
	msgId,
	ownLid,
	root,
	innerMessage
}: {
	botJid: string
	msgId: string
	ownLid: string
	root: WasaRootSecret
	innerMessage: proto.IMessage
}): Promise<proto.IMessage> => {
	// no random padding here — whatsmeow marshals the inner proto as-is
	const plaintext = proto.Message.encode(innerMessage).finish()
	const baseSecret = await hkdf(root.secret, 32, { info: 'Bot Message' })
	const key = await hkdf(baseSecret, 32, { info: Buffer.from(`${msgId}${ownLid}${botJid}`) })
	const iv = randomBytes(12)
	const additionalData = Buffer.concat([Buffer.from(msgId), Buffer.from([0]), Buffer.from(ownLid)])
	const encPayload = aesEncryptGCM(plaintext, key, iv, additionalData)
	return {
		secretEncryptedMessage: {
			targetMessageKey: {
				remoteJid: botJid,
				fromMe: true,
				id: root.id
			},
			encPayload,
			encIv: iv
		}
	}
}
