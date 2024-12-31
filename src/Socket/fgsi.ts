import { randomBytes } from 'crypto'
import { proto } from '../../WAProto/index.js'
import type { MiscMessageGenerationOptions, SocketConfig } from '../Types'
import { encryptedStream, generateMessageIDV2, unixTimestampSeconds } from '../Utils'
import { setBotMessageSecret } from '../Utils/decode-wa-message'
import {
	encodeGroupHistoryBundle,
	GROUP_HISTORY_BUNDLE_MIMETYPE,
	oldestTimestampSeconds,
	type WaGroupHistoryAudience,
	type WaShareGroupHistoryInput,
	type WaShareGroupHistoryResult
} from '../Utils/group-history'
import { isJidGroup, isLidUser, isPnUser, jidNormalizedUser, type BinaryNode } from '../WABinary'
import {
	encryptWasaMessage,
	getWasaMutationsSeen,
	getWasaRootSecret,
	initWasaKeyStore,
	loadWasaRootSecret,
	nextWasaSnapshotAttempt
} from '../Utils/wasa'
import { newLTHashState } from '../Utils/chat-utils'
import { ALL_WA_PATCH_NAMES } from '../Types'
import { makeCommunitiesSocket } from './communities'
import { QueryIds, XWAPaths, type AccountReachoutTimelock, type NewChatMessageCapInfo } from '../Types/Newsletter'

export const makeFgsiSocket = (config: SocketConfig) => {
	const sock = makeCommunitiesSocket(config)
	const { logger } = config
	const { authState, groupMetadata, relayMessage, signalRepository, waUploadToServer } = sock
	initWasaKeyStore(authState.keys)

	const resolveGroupHistoryAudience = async (
		groupJid: string,
		requestedJids: string[]
	): Promise<WaGroupHistoryAudience> => {
		const groupData = await groupMetadata(groupJid)
		const addressingMode: 'pn' | 'lid' =
			groupData?.addressingMode ||
			((groupData?.participants || []).some(participant => !!participant.id && isLidUser(participant.id))
				? 'lid'
				: 'pn')
		const meId = authState.creds.me!.id
		const meLid = authState.creds.me?.lid
		const meUserJid = jidNormalizedUser(addressingMode === 'lid' && meLid ? meLid : meId)

		type ParticipantRefs = {
			/** jid in the group's addressing mode — what gets sent on the wire */
			target: string
			lidUserJid?: string
			pnUserJid?: string
		}

		const toUserJid = (jid?: string | null) => (jid ? jidNormalizedUser(jid) : '')

		const participants: ParticipantRefs[] = []
		for (const participant of groupData?.participants || []) {
			const idJid = toUserJid(participant.id)
			const lidUserJid = toUserJid(participant.lid) || (idJid && isLidUser(idJid) ? idJid : undefined)
			const pnUserJid = toUserJid(participant.phoneNumber) || (idJid && isPnUser(idJid) ? idJid : undefined)
			const target = addressingMode === 'lid' ? lidUserJid || pnUserJid : pnUserJid || lidUserJid
			if (!target) {
				continue
			}

			participants.push({ target, lidUserJid, pnUserJid })
		}

		const byLid = new Map<string, ParticipantRefs>()
		const byPn = new Map<string, ParticipantRefs>()
		for (const participant of participants) {
			if (participant.lidUserJid && !byLid.has(participant.lidUserJid)) {
				byLid.set(participant.lidUserJid, participant)
			}

			if (participant.pnUserJid && !byPn.has(participant.pnUserJid)) {
				byPn.set(participant.pnUserJid, participant)
			}
		}

		const meJids = new Set<string>()
		for (const jid of [meUserJid, meId, meLid]) {
			const normalized = toUserJid(jid)
			if (normalized) {
				meJids.add(normalized)
			}
		}

		const isSelfJid = (jid: string) => meJids.has(jid)
		const isSelfParticipant = (participant: ParticipantRefs) =>
			isSelfJid(participant.target) ||
			(!!participant.lidUserJid && isSelfJid(participant.lidUserJid)) ||
			(!!participant.pnUserJid && isSelfJid(participant.pnUserJid))

		// toJids may arrive as either `...@lid` or `...@s.whatsapp.net`; both forms
		// are resolved against the member list and mapped to the group's addressing mode.
		const requested = [...new Set(requestedJids.map(toUserJid).filter((jid): jid is string => !!jid))]

		const matchedTargets = new Set<string>()
		const unknownJids: string[] = []
		let requestedSelf = false
		for (const jid of requested) {
			if (isSelfJid(jid)) {
				requestedSelf = true
				continue
			}

			let participant = isLidUser(jid) ? byLid.get(jid) : undefined
			if (!participant && isPnUser(jid)) {
				participant = byPn.get(jid)
			}

			if (!participant) {
				// member metadata does not always carry both sides of the pair, so fall
				// back to the stored LID mapping before declaring the jid unknown
				try {
					const mapped = isPnUser(jid)
						? await signalRepository.lidMapping.getLIDForPN(jid)
						: await signalRepository.lidMapping.getPNForLID(jid)
					const mappedJid = toUserJid(mapped)
					if (mappedJid) {
						participant = byLid.get(mappedJid) || byPn.get(mappedJid)
					}
				} catch (error) {
					logger.debug({ error, jid }, 'group history audience: lid mapping lookup failed')
				}
			}

			if (!participant) {
				unknownJids.push(jid)
				continue
			}

			if (isSelfParticipant(participant)) {
				requestedSelf = true
				continue
			}

			matchedTargets.add(participant.target)
		}

		const historyReceivers: string[] = []
		const nonHistoryReceivers: string[] = []
		const seenTargets = new Set<string>()
		for (const participant of participants) {
			if (isSelfParticipant(participant) || seenTargets.has(participant.target)) {
				continue
			}

			seenTargets.add(participant.target)
			if (matchedTargets.has(participant.target)) {
				historyReceivers.push(participant.target)
			} else {
				nonHistoryReceivers.push(participant.target)
			}
		}

		return {
			historyReceivers,
			nonHistoryReceivers,
			unknownJids,
			requestedSelf,
			addressingMode,
			meUserJid
		}
	}

	return {
		...sock,
		sendMetaAI: async (
			text: string,
			opts: {
				jid?: string
				invokerJid?: string
				botFbid?: string
				mention?: boolean
				sessionId?: string
				capabilities?: number[]
				messageSecret?: Buffer
				quoted?: any
				links?: any
				personaType?: string
				agentEngagementType?: string
				modeSelected?: string
				personaId?: string
				wasaRootSecret?: Buffer
				wasaRootId?: string
			} = {}
		) => {
			const META_AI_BOT_JID = '867051314767696@bot'
			const META_AI_FBID = '867051314767696'
			const MUSE_BOT_JID = '1807055946647697@bot'
			const jid = opts.jid || META_AI_BOT_JID
			const isGroup = isJidGroup(jid)
			const invokerJid = opts.invokerJid || authState.creds.me?.id
			// personaId is "<botFbid>$<personaId>", NOT the bot JID — with a JID
			// here the bot reads the prompt (blue tick) but never replies.
			// Known personas (per whatsmeow): Meta AI and Muse.
			const botFbid = opts.botFbid || jid.split('@')[0]
			const personaId =
				opts.personaId ||
				(botFbid === META_AI_FBID
					? '867051314767696$760019659443059'
					: botFbid === '1807055946647697'
						? '1807055946647697$1'
						: `${botFbid}$1`)
			// Direct bot chat metadata is minimal (per whatsmeow send.go, whose bot
			// sending works): personaId only. Extra fields with guessed values
			// (invokerJid with device suffix, random session, all capabilities,
			// metrics) make the bot read the prompt but never reply, so they are
			// only included when explicitly passed via opts.
			const botMetadata = isGroup
				? {
						botGroupMetadata: { participantsMetadata: [{ botFbid: opts.botFbid || META_AI_FBID }] },
						botRenderingConfigMetadata: {
							bloksVersioningId: 'd7c89519fd412464e4a4ddd60b2e5fa57c5000766a697d60835246ef0952daba',
							pixelDensity: 2.625
						}
					}
				: {
						personaId,
						...(opts.invokerJid ? { invokerJid: opts.invokerJid } : {}),
						...(opts.sessionId
							? { sessionMetadata: { sessionId: opts.sessionId, sessionSource: 3 } }
							: {}),
						...(opts.capabilities
							? { capabilityMetadata: { capabilities: opts.capabilities } }
							: {})
					}
			let content: proto.IMessage
			if (isGroup) {
				if (opts.mention) {
					const fbid = opts.botFbid || META_AI_FBID
					content = {
						extendedTextMessage: proto.Message.ExtendedTextMessage.fromObject({
							text: `@${fbid} ${text}`,
							contextInfo: proto.ContextInfo.fromObject({
								mentionedJid: [META_AI_BOT_JID],
								botMessageSharingInfo: {
									botEntryPointOrigin: 'GROUP_MEMBER',
									forwardScore: 0
								}
							})
						})
					}
				} else {
					content = { conversation: text }
				}
			} else {
				content = { extendedTextMessage: { text } }
			}
			const messageSecret = opts.messageSecret || randomBytes(32)
			let message: proto.IMessage = {
				...content,
				messageContextInfo: proto.MessageContextInfo.fromObject({
					// Direct bot mode carries only messageSecret (whatsmeow);
					// botMessageSecret is for inline invokes and holds the
					// HKDF-derived value, not the raw secret.
					messageSecret,
					botMetadata
				})
			}
			const msgId = generateMessageIDV2(invokerJid)
			let deviceSentMessage: proto.IMessage | undefined
			if (!isGroup && jid === MUSE_BOT_JID) {
				// Muse requires WASA: the prompt must be wrapped in a
				// SecretEncryptedMessage keyed by the chat's root secret,
				// otherwise it reads (blue tick) but never replies.
				let root =
					opts.wasaRootSecret && opts.wasaRootId
						? { id: opts.wasaRootId, secret: opts.wasaRootSecret }
						: getWasaRootSecret(jid) || (await loadWasaRootSecret(jid))
				if (!root) {
					// app-state may have delivered the root secret in a previous
					// session before it was stored; a normal resync only fetches
					// newer patches, so force a snapshot by resetting versions.
					// One collection at a time: all-at-once snapshot resync can
					// fail the whole transaction (rate-overlimit) before any
					// mutation is processed. Snapshot blob download needs HTTPS
					// fetch to WhatsApp media hosts; if that keeps failing on
					// this host, stop resetting versions (it breaks the normal
					// patch flow) and rely on live patch delivery instead.
					const attempt = nextWasaSnapshotAttempt()
					for (const name of ALL_WA_PATCH_NAMES) {
						if (attempt <= 2) {
							await Promise.resolve(
								authState.keys.set({ 'app-state-sync-version': { [name]: newLTHashState() } })
							).catch(() => undefined)
						}

						await sock.resyncAppState([name], attempt <= 2).catch((error: Error & { cause?: Error }) =>
							logger.warn(
								{
									collection: name,
									err: error?.stack || String(error),
									cause: error?.cause?.message || String(error?.cause || '')
								},
								'WASA root secret app-state resync failed'
							)
						)
						root = getWasaRootSecret(jid) || (await loadWasaRootSecret(jid))
						if (root) {
							break
						}
					}
				}

				if (!root) {
					throw new Error(
						`no active WASA root secret for Muse (wasa mutations seen: ${getWasaMutationsSeen()}) — open the Muse chat on the primary phone first so the root secret syncs via app state, or pass opts.wasaRootSecret + opts.wasaRootId`
					)
				}

				const ownLid = authState.creds.me?.lid ? jidNormalizedUser(authState.creds.me.lid) : ''
				if (!ownLid) {
					throw new Error('own LID not available for WASA message')
				}

				const innerMessage: proto.IMessage = {
					...message,
					messageContextInfo: proto.MessageContextInfo.fromObject({
						messageSecret,
						botMetadata: { ...botMetadata, capabilityMetadata: {} }
					})
				}
				message = await encryptWasaMessage({ botJid: jid, msgId, ownLid, root, innerMessage })
				// own devices get a plain copy, not the WASA wrap or the bot
				// metadata (otherwise the phone renders it as unsupported)
				deviceSentMessage = { conversation: text }
			}
			const messageOptions = {
				messageId: msgId,
				quoted: opts.quoted,
				links: opts.links,
				deviceSentMessage,
				// No <bot> stanza node for direct chat (whatsmeow sends none;
				// the botMetadata inside the encrypted proto is the invoke).
				additionalNodes: isGroup
					? [
							{
								tag: 'bot',
								attrs: {
									persona_type: opts.personaType || 'default',
									agent_engagement_type: opts.agentEngagementType || 'invoked',
									mode_selected: opts.modeSelected || '0'
								}
							} as BinaryNode
						]
					: undefined
			}
			await relayMessage(jid, message, messageOptions)
			setBotMessageSecret(msgId, messageSecret, jid)
			return msgId
		},
		sendBotWelcomeRequest: async (jid: string) => {
			// Bootstrap a bot chat (e.g. Muse): the welcome request is the one
			// bot message sent without WASA wrapping.
			const msgId = generateMessageIDV2(authState.creds.me?.id)
			await relayMessage(
				jid,
				{
					protocolMessage: {
						type: proto.Message.ProtocolMessage.Type.REQUEST_WELCOME_MESSAGE
					}
				},
				{ messageId: msgId }
			)
			return msgId
		},
		shareGroupHistory: async (
			groupJid: string,
			input: WaShareGroupHistoryInput,
			options: MiscMessageGenerationOptions = {}
		): Promise<WaShareGroupHistoryResult> => {
			if (!isJidGroup(groupJid)) {
				throw new Error(`shareGroupHistory requires a group jid: ${groupJid}`)
			}
			const requestedJids = input.toJids ?? []
			if (!input.forceSkip && !requestedJids.length) {
				throw new Error('shareGroupHistory requires at least one recipient')
			}
			if (!input.messages?.length) {
				throw new Error('shareGroupHistory requires `messages` to share')
			}

			const audience = await resolveGroupHistoryAudience(groupJid, requestedJids)
			if (input.forceSkip) {
				audience.unknownJids = []
				audience.requestedSelf = false
				if (!audience.historyReceivers.length) {
					audience.historyReceivers.push(...audience.nonHistoryReceivers)
					audience.nonHistoryReceivers = []
				}
			} else {
				if (audience.requestedSelf) {
					throw new Error('shareGroupHistory cannot share history with this account itself')
				}
				if (audience.unknownJids.length) {
					throw new Error(
						`shareGroupHistory recipients are not members of the group (addressing mode: ${audience.addressingMode}): ${audience.unknownJids.join(', ')}`
					)
				}
			}
			if (!audience.historyReceivers.length) {
				throw new Error('shareGroupHistory resolved no recipients')
			}

			const { compressed } = await encodeGroupHistoryBundle(input.messages, input.outOfWindowPinnedMessages)
			const mediaType = 'group-history' as const
			const { mediaKey, encFilePath, fileEncSha256, fileSha256 } = await encryptedStream(compressed, mediaType, {
				logger
			})
			const upload = await waUploadToServer(encFilePath, {
				mediaType,
				fileEncSha256B64: fileEncSha256.toString('base64'),
				contentType: GROUP_HISTORY_BUNDLE_MIMETYPE
			})

			const oldestInWindow = oldestTimestampSeconds(input.messages)
			const oldestPin = oldestTimestampSeconds(input.outOfWindowPinnedMessages)
			const oldestInBundle =
				oldestPin === undefined
					? oldestInWindow
					: oldestInWindow === undefined
						? oldestPin
						: Math.min(oldestInWindow, oldestPin)
			const oldestInWindowOrNow = oldestInWindow ?? unixTimestampSeconds()
			const metadataProto: proto.Message.IMessageHistoryMetadata = {
				historyReceivers: audience.historyReceivers,
				nonHistoryReceivers: audience.nonHistoryReceivers,
				messageCount: input.messages.length,
				oldestMessageTimestampInWindow: oldestInWindowOrNow,
				oldestMessageTimestampInBundle: oldestInBundle ?? oldestInWindowOrNow,
				includesChatTheme: input?.includesChatTheme || false
			}

			const bundleMsgId = await relayMessage(
				groupJid,
				{
					messageHistoryBundle: {
						mimetype: GROUP_HISTORY_BUNDLE_MIMETYPE,
						fileSha256,
						fileEncSha256,
						mediaKey,
						directPath: upload.directPath,
						mediaKeyTimestamp: unixTimestampSeconds(),
						messageHistoryMetadata: metadataProto
					}
				},
				{
					...options,
					restrictedGroupTargets: audience.historyReceivers
				}
			)

			let noticeMessageId: string | undefined
			if (input.sendNotice !== false) {
				try {
					noticeMessageId = await relayMessage(
						groupJid,
						{
							messageHistoryNotice: { messageHistoryMetadata: metadataProto }
						},
						{
							additionalNodes: [
								{
									tag: 'meta',
									attrs: { appdata: 'group_history' }
								} as BinaryNode
							]
						}
					)
				} catch (error: any) {
					logger.warn({ error, groupJid }, 'group history notice failed after bundle delivered')
				}
			}

			logger.debug(
				{
					groupJid,
					id: bundleMsgId,
					messagesCount: input.messages.length,
					receiverCount: audience.historyReceivers.length
				},
				'shared group history'
			)

			return {
				bundleMessageId: bundleMsgId,
				noticeMessageId,
				messagesCount: input.messages.length,
				historyReceivers: audience.historyReceivers,
				nonHistoryReceivers: audience.nonHistoryReceivers
			}
		},

		fetchAccountReachoutTimelock: async (): Promise<AccountReachoutTimelock> => {
			return sock.executeWMexQuery<AccountReachoutTimelock>(
				{},
				QueryIds.REACHOUT_TIMELOCK,
				XWAPaths.xwa2_fetch_account_reachout_timelock
			)
		},

		fetchNewChatMessageCap: async (): Promise<NewChatMessageCapInfo> => {
			return sock.executeWMexQuery<NewChatMessageCapInfo>(
				{ input: { type: 'INDIVIDUAL_NEW_CHAT_MSG' } },
				QueryIds.MESSAGE_CAPPING_INFO,
				XWAPaths.xwa2_message_capping_info
			)
		}
	}
}
