import { Boom } from '@hapi/boom'
import { createHash, randomBytes } from 'crypto'
import { zip } from 'fflate'
import { promises as fs } from 'fs'
import { type Transform } from 'stream'
import { gunzipSync, gzipSync } from 'zlib'
import { proto } from '../../WAProto/index.js'
import {
	CALL_AUDIO_PREFIX,
	CALL_VIDEO_PREFIX,
	MEDIA_KEYS,
	type MediaType,
	URL_REGEX,
	WA_DEFAULT_EPHEMERAL
} from '../Defaults'
import type {
	AnyMediaMessageContent,
	AnyMessageContent,
	ChatThemeMessage,
	DownloadableMessage,
	MessageContentGenerationOptions,
	MessageGenerationOptions,
	MessageGenerationOptionsFromContent,
	MessageUserReceipt,
	MessageWithContextInfo,
	StickerPack,
	WAMediaUpload,
	WAMessage,
	WAMessageContent,
	WAMessageKey,
	WATextMessage
} from '../Types'
import { WAMessageStatus, WAProto } from '../Types'
import { isJidGroup, isJidNewsletter, isJidStatusBroadcast, jidNormalizedUser } from '../WABinary'
import { sha256 } from './crypto'
import { generateMessageIDV2, getKeyAuthor, unixTimestampSeconds } from './generics'
import type { ILogger } from './logger'
import {
	downloadContentFromMessage,
	encryptedStream,
	generateThumbnail,
	getAudioDuration,
	getAudioWaveform,
	getImageProcessingLibrary,
	getRawMediaUploadData,
	getStream,
	type MediaDownloadOptions,
	toBuffer
} from './messages-media'

type MediaUploadData = {
	media: WAMediaUpload
	caption?: string
	ptt?: boolean
	ptv?: boolean
	seconds?: number
	gifPlayback?: boolean
	fileName?: string
	jpegThumbnail?: string
	mimetype?: string
	width?: number
	height?: number
	waveform?: Uint8Array
	backgroundArgb?: number
	/** dual-upload request, handled in sendMessage — never sent in the proto */
	hd?: boolean | 'original'
}

const MIMETYPE_MAP: { [T in MediaType]?: string } = {
	image: 'image/jpeg',
	video: 'video/mp4',
	document: 'application/pdf',
	audio: 'audio/ogg; codecs=opus',
	sticker: 'image/webp',
	'product-catalog-image': 'image/jpeg'
}

const MessageTypeProto = {
	image: WAProto.Message.ImageMessage,
	video: WAProto.Message.VideoMessage,
	audio: WAProto.Message.AudioMessage,
	sticker: WAProto.Message.StickerMessage,
	document: WAProto.Message.DocumentMessage
} as const

/**
 * Uses a regex to test whether the string contains a URL, and returns the URL if it does.
 * @param text eg. hello https://google.com
 * @returns the URL, eg. https://google.com
 */
export const extractUrlFromText = (text: string) => text.match(URL_REGEX)?.[0]

export const generateLinkPreviewIfRequired = async (
	text: string,
	getUrlInfo: MessageGenerationOptions['getUrlInfo'],
	logger: MessageGenerationOptions['logger']
) => {
	const url = extractUrlFromText(text)
	if (!!getUrlInfo && url) {
		try {
			const urlInfo = await getUrlInfo(url)
			return urlInfo
		} catch (error: any) {
			// ignore if fails
			logger?.warn({ trace: error.stack }, 'url generation failed')
		}
	}
}

const assertColor = async (color: any) => {
	let assertedColor
	if (typeof color === 'number') {
		assertedColor = color > 0 ? color : 0xffffffff + Number(color) + 1
	} else {
		let hex = color.trim().replace('#', '')
		if (hex.length <= 6) {
			hex = 'FF' + hex.padStart(6, '0')
		}

		assertedColor = parseInt(hex, 16)
		return assertedColor
	}
}

// WA Web 2.3000.1049983640 replaced colorLight/colorDark (hex strings) with
// backgroundLightArgb/backgroundDarkArgb (fixed32 ARGB); accepts hex ("#RRGGBB"/"#AARRGGBB") and raw ARGB numbers
const hexToArgb = (hex: unknown, fallbackArgb = 0): number => {
	if (typeof hex === 'number') {
		return hex >>> 0
	}

	if (typeof hex !== 'string') {
		return fallbackArgb
	}

	const h = hex.replace('#', '')
	if (h.length !== 6 && h.length !== 8) {
		return fallbackArgb
	}

	const parsed = parseInt(h, 16)
	if (Number.isNaN(parsed)) {
		return fallbackArgb
	}

	return (h.length === 6 ? 0xff000000 | parsed : parsed) >>> 0
}

const asBytes = (value?: string | Uint8Array) => (typeof value === 'string' ? Buffer.from(value, 'base64') : value)

export const getPollOptionHash = (optionName: string, fileSha256?: string | Buffer | Uint8Array) => {
	const nameHash = createHash('sha256').update(String(optionName), 'utf-8').digest('hex')
	const fileHash = fileSha256 ? Buffer.from(fileSha256).toString('base64') : ''
	return createHash('sha256')
		.update(nameHash + fileHash, 'utf-8')
		.digest('hex')
}

export const prepareWAMessageMedia = async (
	message: AnyMediaMessageContent,
	options: MessageContentGenerationOptions
) => {
	const logger = options.logger

	let mediaType: (typeof MEDIA_KEYS)[number] | undefined
	for (const key of MEDIA_KEYS) {
		// `ptt`/`ptv` are boolean flags on the parent media, never the upload payload itself
		if (key in message && typeof (message as any)[key] !== 'boolean') {
			mediaType = key
		}
	}

	if (!mediaType) {
		throw new Boom('Invalid media type', { statusCode: 400 })
	}

	const uploadData: MediaUploadData = {
		...message,
		media: (message as any)[mediaType]
	}
	delete (uploadData as any)[mediaType]
	// `hd` is a send-time dual-upload request, not a proto field
	delete (uploadData as any).hd
	// check if cacheable + generate cache key
	const cacheableKey =
		typeof uploadData.media === 'object' &&
		'url' in uploadData.media &&
		!!uploadData.media.url &&
		!!options.mediaCache &&
		mediaType + ':' + uploadData.media.url.toString()

	if (mediaType === 'document' && !uploadData.fileName) {
		uploadData.fileName = 'file'
	}

	if (!uploadData.mimetype) {
		uploadData.mimetype = MIMETYPE_MAP[options.mediaTypeOverride || mediaType]
	}

	if (cacheableKey) {
		const mediaBuff = await options.mediaCache!.get<Buffer>(cacheableKey)
		if (mediaBuff) {
			logger?.debug({ cacheableKey }, 'got media cache hit')

			const obj = proto.Message.decode(mediaBuff)
			const key = `${mediaType}Message`

			Object.assign(obj[key as keyof proto.Message]!, { ...uploadData, media: undefined })

			return obj
		}
	}

	const isNewsletter = !!options.jid && isJidNewsletter(options.jid)
	if (isNewsletter) {
		logger?.info({ key: cacheableKey }, 'Preparing raw media for newsletter')
		const { filePath, fileSha256, fileLength } = await getRawMediaUploadData(
			uploadData.media,
			options.mediaTypeOverride || mediaType,
			logger
		)

		const fileSha256B64 = fileSha256.toString('base64')
		const { mediaUrl, directPath } = await options.upload(filePath, {
			fileEncSha256B64: fileSha256B64,
			mediaType: mediaType,
			timeoutMs: options.mediaUploadTimeoutMs,
			newsletter: isNewsletter
		})

		await fs.unlink(filePath)

		const obj = WAProto.Message.fromObject({
			// todo: add more support here
			[`${mediaType}Message`]: (MessageTypeProto as any)[mediaType].fromObject({
				url: mediaUrl,
				directPath,
				fileSha256,
				fileLength,
				...uploadData,
				media: undefined
			})
		})

		if (uploadData.ptv) {
			obj.ptvMessage = obj.videoMessage
			delete obj.videoMessage
		}

		if (obj.stickerMessage) {
			obj.stickerMessage.stickerSentTs = Date.now()
		}

		if (cacheableKey) {
			logger?.debug({ cacheableKey }, 'set cache')
			await options.mediaCache!.set(cacheableKey, WAProto.Message.encode(obj).finish())
		}

		return obj
	}

	const requiresDurationComputation = mediaType === 'audio' && typeof uploadData.seconds === 'undefined'
	const requiresThumbnailComputation =
		(mediaType === 'image' || mediaType === 'video') && typeof uploadData['jpegThumbnail'] === 'undefined'
	const requiresWaveformProcessing = mediaType === 'audio' && uploadData.ptt === true
	const requiresAudioBackground = options.backgroundColor && mediaType === 'audio' && uploadData.ptt === true
	const requiresOriginalForSomeProcessing = requiresDurationComputation || requiresThumbnailComputation
	const { mediaKey, encFilePath, originalFilePath, fileEncSha256, fileSha256, fileLength } = await encryptedStream(
		uploadData.media,
		options.mediaTypeOverride || mediaType,
		{
			logger,
			saveOriginalFileIfRequired: requiresOriginalForSomeProcessing,
			opts: options.options
		}
	)

	const fileEncSha256B64 = fileEncSha256.toString('base64')
	const [{ mediaUrl, directPath }] = await Promise.all([
		(async () => {
			const result = await options.upload(encFilePath, {
				fileEncSha256B64,
				mediaType,
				timeoutMs: options.mediaUploadTimeoutMs
			})
			logger?.debug({ mediaType, cacheableKey }, 'uploaded media')
			return result
		})(),
		(async () => {
			try {
				if (requiresThumbnailComputation) {
					const { thumbnail, originalImageDimensions } = await generateThumbnail(
						originalFilePath!,
						mediaType as 'image' | 'video',
						options
					)
					uploadData.jpegThumbnail = thumbnail
					if (!uploadData.width && originalImageDimensions) {
						uploadData.width = originalImageDimensions.width
						uploadData.height = originalImageDimensions.height
						logger?.debug('set dimensions')
					}

					logger?.debug('generated thumbnail')
				}

				if (requiresDurationComputation) {
					uploadData.seconds = await getAudioDuration(originalFilePath!)
					logger?.debug('computed audio duration')
				}

				if (requiresWaveformProcessing) {
					uploadData.waveform = await getAudioWaveform(originalFilePath!, logger)
					logger?.debug('processed waveform')
				}

				if (requiresAudioBackground) {
					uploadData.backgroundArgb = await assertColor(options.backgroundColor)
					logger?.debug('computed backgroundColor audio status')
				}
			} catch (error) {
				logger?.warn({ trace: (error as any).stack }, 'failed to obtain extra info')
			}
		})()
	]).finally(async () => {
		try {
			await fs.unlink(encFilePath)
			if (originalFilePath) {
				await fs.unlink(originalFilePath)
			}

			logger?.debug('removed tmp files')
		} catch (error) {
			logger?.warn('failed to remove tmp file')
		}
	})

	const obj = WAProto.Message.fromObject({
		[`${mediaType}Message`]: MessageTypeProto[mediaType as keyof typeof MessageTypeProto].fromObject({
			url: mediaUrl,
			directPath,
			mediaKey,
			fileEncSha256,
			fileSha256,
			fileLength,
			mediaKeyTimestamp: unixTimestampSeconds(),
			...uploadData,
			media: undefined
		} as any)
	})

	if (uploadData.ptv) {
		obj.ptvMessage = obj.videoMessage
		delete obj.videoMessage
	}

	if (cacheableKey) {
		logger?.debug({ cacheableKey }, 'set cache')
		await options.mediaCache!.set(cacheableKey, WAProto.Message.encode(obj).finish())
	}

	return obj
}

export const preparePollOptionImages = async (
	jid: string,
	content: AnyMessageContent,
	options: MessageContentGenerationOptions
) => {
	const pollOptionImages: Array<{
		content: Awaited<ReturnType<typeof prepareWAMessageMedia>>
	}> = []
	if (!('poll' in content) || !content.poll) {
		return {
			content,
			pollOptionImages,
			isPhotoPollMsg: false
		}
	}
	const isPhotoPollMsg =
		Array.isArray(content.poll.values) && content.poll.values.some(value => typeof value === 'object' && !!value?.image)
	if (!isPhotoPollMsg) {
		return {
			content,
			pollOptionImages,
			isPhotoPollMsg: false
		}
	}
	const preparedValues = []
	for (const value of content.poll.values) {
		if (typeof value === 'string' || !value?.image) {
			preparedValues.push(value)
			continue
		}
		const prepared = await prepareWAMessageMedia(
			{ image: value.image },
			{
				...options,
				jid
			}
		)
		preparedValues.push({
			name: value.name,
			optionHash: getPollOptionHash(value.name, prepared.imageMessage?.fileSha256 ?? undefined)
		})
		pollOptionImages.push({
			content: prepared
		})
	}
	return {
		content: {
			...content,
			poll: {
				...content.poll,
				values: preparedValues
			}
		} as AnyMessageContent,
		pollOptionImages,
		isPhotoPollMsg: true
	}
}

export const prepareDisappearingMessageSettingContent = (ephemeralExpiration?: number) => {
	ephemeralExpiration = ephemeralExpiration || 0
	const content: WAMessageContent = {
		ephemeralMessage: {
			message: {
				protocolMessage: {
					type: WAProto.Message.ProtocolMessage.Type.EPHEMERAL_SETTING,
					ephemeralExpiration
				}
			}
		}
	}
	return WAProto.Message.fromObject(content)
}

/**
 * Generate forwarded message content like WA does
 * @param message the message to forward
 * @param options.forceForward will show the message as forwarded even if it is from you
 */
export const generateForwardMessageContent = (message: WAMessage, forceForward?: boolean) => {
	let content = message.message
	if (!content) {
		throw new Boom('no content in message', { statusCode: 400 })
	}

	// hacky copy
	content = normalizeMessageContent(content)
	content = proto.Message.decode(proto.Message.encode(content!).finish())

	let key = Object.keys(content)[0] as keyof proto.IMessage

	let score = (content?.[key] as { contextInfo: proto.IContextInfo })?.contextInfo?.forwardingScore || 0
	score += message.key.fromMe && !forceForward ? 0 : 1
	if (key === 'conversation') {
		content.extendedTextMessage = { text: content[key] }
		delete content.conversation

		key = 'extendedTextMessage'
	}

	const key_ = content?.[key] as { contextInfo: proto.IContextInfo }
	if (score > 0) {
		key_.contextInfo = { forwardingScore: score, isForwarded: true }
	} else {
		key_.contextInfo = {}
	}

	return content
}

export const generateWAMessageContent = async (
	message: AnyMessageContent,
	options: MessageContentGenerationOptions
) => {
	let m: WAMessageContent = {}
	if ('text' in message) {
		const extContent = { text: message.text } as WATextMessage

		let urlInfo = message.linkPreview
		if (typeof urlInfo === 'undefined') {
			urlInfo = await generateLinkPreviewIfRequired(message.text, options.getUrlInfo, options.logger)
		}

		if (urlInfo) {
			extContent.matchedText = urlInfo['matched-text']
			extContent.jpegThumbnail = urlInfo.jpegThumbnail
			extContent.description = urlInfo.description
			extContent.title = urlInfo.title
			extContent.previewType = 0

			const img = urlInfo.highQualityThumbnail
			if (img) {
				extContent.thumbnailDirectPath = img.directPath
				extContent.mediaKey = img.mediaKey
				extContent.mediaKeyTimestamp = img.mediaKeyTimestamp
				extContent.thumbnailWidth = img.width
				extContent.thumbnailHeight = img.height
				extContent.thumbnailSha256 = img.fileSha256
				extContent.thumbnailEncSha256 = img.fileEncSha256
			}
		}

		if (options.backgroundColor) {
			extContent.backgroundArgb = await assertColor(options.backgroundColor)
		}

		if (options.font) {
			extContent.font = options.font
		}

		if ('viewOnce' in message && !!message.viewOnce) {
			extContent.viewOnce = Boolean(message.viewOnce)
		}

		m.extendedTextMessage = extContent
	} else if ('contacts' in message) {
		const contactLen = message.contacts.contacts.length
		if (!contactLen) {
			throw new Boom('require atleast 1 contact', { statusCode: 400 })
		}

		if (contactLen === 1) {
			m.contactMessage = WAProto.Message.ContactMessage.create(message.contacts.contacts[0])
		} else {
			m.contactsArrayMessage = WAProto.Message.ContactsArrayMessage.create(message.contacts)
		}
	} else if ('location' in message) {
		m.locationMessage = WAProto.Message.LocationMessage.create(message.location)
	} else if ('react' in message) {
		if (!message.react.senderTimestampMs) {
			message.react.senderTimestampMs = Date.now()
		}

		m.reactionMessage = WAProto.Message.ReactionMessage.create(message.react)
	} else if ('delete' in message) {
		m.protocolMessage = {
			key: message.delete,
			type: WAProto.Message.ProtocolMessage.Type.REVOKE
		}
	} else if ('forward' in message) {
		m = generateForwardMessageContent(message.forward, message.force)
	} else if ('disappearingMessagesInChat' in message) {
		const exp =
			typeof message.disappearingMessagesInChat === 'boolean'
				? message.disappearingMessagesInChat
					? WA_DEFAULT_EPHEMERAL
					: 0
				: message.disappearingMessagesInChat
		m = prepareDisappearingMessageSettingContent(exp)
	} else if ('groupInvite' in message) {
		m.groupInviteMessage = {}
		m.groupInviteMessage.inviteCode = message.groupInvite.inviteCode
		m.groupInviteMessage.inviteExpiration = message.groupInvite.inviteExpiration
		m.groupInviteMessage.caption = message.groupInvite.text

		m.groupInviteMessage.groupJid = message.groupInvite.jid
		m.groupInviteMessage.groupName = message.groupInvite.subject
		//TODO: use built-in interface and get disappearing mode info etc.
		//TODO: cache / use store!?
		if (options.getProfilePicUrl) {
			const pfpUrl = await options.getProfilePicUrl(message.groupInvite.jid, 'preview')
			if (pfpUrl) {
				const resp = await fetch(pfpUrl, { method: 'GET', dispatcher: options?.options?.dispatcher })
				if (resp.ok) {
					const buf = Buffer.from(await resp.arrayBuffer())
					m.groupInviteMessage.jpegThumbnail = buf
				}
			}
		}
	} else if ('stickerPack' in message) {
		m = await prepareStickerPackMessage(message.stickerPack, options)
	} else if ('stickerPackV2' in message) {
		m = await prepareStickerPackMessageV2(message.stickerPackV2, options)
	} else if ('pin' in message) {
		m.pinInChatMessage = {}
		m.messageContextInfo = {}

		m.pinInChatMessage.key = message.pin
		m.pinInChatMessage.type = message.type
		m.pinInChatMessage.senderTimestampMs = Date.now()

		m.messageContextInfo.messageAddOnDurationInSecs = message.type === 1 ? message.time || 86400 : 0
	} else if ('buttonReply' in message) {
		switch (message.type) {
			case 'template':
				m.templateButtonReplyMessage = {
					selectedDisplayText: message.buttonReply.displayText,
					selectedId: message.buttonReply.id,
					selectedIndex: message.buttonReply.index
				}
				break
			case 'plain':
				m.buttonsResponseMessage = {
					selectedButtonId: message.buttonReply.id,
					selectedDisplayText: message.buttonReply.displayText,
					type: proto.Message.ButtonsResponseMessage.Type.DISPLAY_TEXT
				}
				break
		}
	} else if ('ptv' in message && message.ptv) {
		const { videoMessage } = await prepareWAMessageMedia({ video: message.video }, options)
		m.ptvMessage = videoMessage
	} else if ('product' in message) {
		const { imageMessage } = await prepareWAMessageMedia({ image: message.product.productImage }, options)
		m.productMessage = WAProto.Message.ProductMessage.create({
			...message,
			product: {
				...message.product,
				productImage: imageMessage
			}
		})
	} else if ('listReply' in message) {
		m.listResponseMessage = { ...message.listReply }
	} else if ('event' in message) {
		m.eventMessage = {}
		const startTime = Math.floor(message.event.startDate.getTime() / 1000)
		if (message.event.call && options.getCallLink) {
			const token = await options.getCallLink(message.event.call, { startTime })
			m.eventMessage.joinLink = (message.event.call === 'audio' ? CALL_AUDIO_PREFIX : CALL_VIDEO_PREFIX) + token
		}
		m.messageContextInfo = {
			messageSecret: message.event.messageSecret || randomBytes(32)
		}
		m.eventMessage.name = message.event.name
		m.eventMessage.description = message.event.description
		m.eventMessage.startTime = startTime
		m.eventMessage.endTime = message.event.endDate ? message.event.endDate.getTime() / 1000 : undefined
		m.eventMessage.isCanceled = message.event.isCancelled ?? false
		m.eventMessage.extraGuestsAllowed = message.event.extraGuestsAllowed
		m.eventMessage.isScheduleCall = message.event.isScheduleCall ?? false
		m.eventMessage.location = message.event.location
	} else if ('poll' in message) {
		if (!Array.isArray(message.poll.values) || message.poll.values.length === 0) {
			throw new Boom('Invalid poll values', {
				statusCode: 400
			})
		}
		if (message.poll.selectableCount !== undefined) {
			if (
				typeof message.poll.selectableCount !== 'number' ||
				!Number.isInteger(message.poll.selectableCount) ||
				message.poll.selectableCount < 1 ||
				message.poll.selectableCount > message.poll.values.length
			) {
				throw new Boom(`poll.selectableCount should be >= 1 and <= ${message.poll.values.length}`, {
					statusCode: 400
				})
			}
		}

		/*
		 * forceVersion allow:
		 *
		 * 1 = Poll normal V1
		 * 2 = Announcement V2
		 * 3 = Poll V3
		 * 5 = Quiz V5
		 * 6 = Advanced Poll V6
		 */
		if (message.poll.forceVersion !== undefined && ![1, 2, 3, 5, 6].includes(message.poll.forceVersion)) {
			throw new Boom('Invalid poll.forceVersion. Use 1, 2, 3, 5, or 6', {
				statusCode: 400
			})
		}

		let hasPollOptionImage = false
		const pollOptions: proto.Message.PollCreationMessage.IOption[] = []
		for (const value of message.poll.values) {
			if (typeof value === 'string') {
				if (!value.trim()) {
					throw new Boom('Poll option cannot be empty', {
						statusCode: 400
					})
				}
				pollOptions.push({
					optionName: value
				})
				continue
			}
			if (!value || typeof value !== 'object' || !value.name) {
				throw new Boom('Each poll option needs a name', {
					statusCode: 400
				})
			}
			if (value.optionHash) {
				hasPollOptionImage = true
				pollOptions.push({
					optionName: value.name,
					optionHash: value.optionHash
				})
				continue
			}
			if (!value.image) {
				pollOptions.push({
					optionName: value.name
				})
				continue
			}

			const prepared = await prepareWAMessageMedia(
				{
					image: value.image
				},
				options
			)
			const fileSha256 = prepared.imageMessage?.fileSha256
			if (!fileSha256) {
				throw new Boom(`Failed to prepare image for poll option "${value.name}"`, {
					statusCode: 400
				})
			}
			hasPollOptionImage = true
			pollOptions.push({
				optionName: value.name,
				optionHash: getPollOptionHash(value.name, fileSha256)
			})
		}

		const pollCreationMessage: any = {
			name: message.poll.name,
			options: pollOptions
		}

		if (message.poll.selectableCount !== undefined) {
			pollCreationMessage.selectableOptionsCount = message.poll.selectableCount
		}
		if (message.poll.endDate !== undefined) {
			const endDate = message.poll.endDate instanceof Date ? message.poll.endDate : new Date(message.poll.endDate)
			if (Number.isNaN(endDate.getTime())) {
				throw new Boom('Invalid poll.endDate', {
					statusCode: 400
				})
			}
			pollCreationMessage.endTime = endDate.getTime()
		}
		if (message.poll.hideVoter !== undefined) {
			pollCreationMessage.hideParticipantName = Boolean(message.poll.hideVoter)
		}
		if (message.poll.canAddOption !== undefined) {
			pollCreationMessage.allowAddOption = Boolean(message.poll.canAddOption)
		}
		if (message.poll.correctAnswer !== undefined) {
			pollCreationMessage.correctAnswer = {
				optionName: message.poll.correctAnswer.toString()
			}
		}
		if (hasPollOptionImage) {
			pollCreationMessage.pollContentType = proto.Message.PollContentType.IMAGE
		}

		if (message.poll.forceVersion !== undefined) {
			switch (message.poll.forceVersion) {
				case 1: {
					m.pollCreationMessage = pollCreationMessage
					break
				}
				case 2: {
					m.pollCreationMessageV2 = pollCreationMessage
					break
				}
				case 3: {
					m.pollCreationMessageV3 = pollCreationMessage
					break
				}
				case 5: {
					if (
						message.poll.correctAnswer === undefined ||
						message.poll.correctAnswer === null ||
						message.poll.correctAnswer === ''
					) {
						throw new Boom('No "correctAnswer" provided for quiz', {
							statusCode: 400
						})
					}
					m.pollCreationMessageV5 = {
						...pollCreationMessage,
						pollType: 1,
						selectableOptionsCount: 1
					}
					break
				}
				case 6: {
					m.pollCreationMessageV6 = pollCreationMessage
					break
				}
			}
		} else if (message.poll.toAnnouncementGroup === true) {
			m.pollCreationMessageV2 = pollCreationMessage
		} else if (message.poll.pollType === 1) {
			if (
				message.poll.correctAnswer === undefined ||
				message.poll.correctAnswer === null ||
				message.poll.correctAnswer === ''
			) {
				throw new Boom('No "correctAnswer" provided for quiz', {
					statusCode: 400
				})
			}
			m.pollCreationMessageV5 = {
				...pollCreationMessage,
				pollType: 1,
				selectableOptionsCount: 1
			}
		} else if (message.poll.canAddOption !== undefined || message.poll.hideVoter !== undefined) {
			m.pollCreationMessageV6 = pollCreationMessage
		} else if (message.poll.selectableCount !== undefined) {
			m.pollCreationMessageV3 = pollCreationMessage
		} else {
			m.pollCreationMessage = pollCreationMessage
		}

		m.messageContextInfo = {
			messageSecret: message.poll.messageSecret || randomBytes(32)
		}
	} else if ('sharePhoneNumber' in message) {
		m.protocolMessage = {
			type: proto.Message.ProtocolMessage.Type.SHARE_PHONE_NUMBER
		}
	} else if ('requestPhoneNumber' in message) {
		m.requestPhoneNumberMessage = {}
	} else if ('limitSharing' in message) {
		m.protocolMessage = {
			type: proto.Message.ProtocolMessage.Type.LIMIT_SHARING,
			limitSharing: {
				sharingLimited: message.limitSharing === true,
				trigger: 1,
				limitSharingSettingTimestamp: Date.now(),
				initiatedByMe: true
			}
		}
	} else if ('chatTheme' in message || 'chatThemeMessage' in message) {
		const ct: ChatThemeMessage =
			('chatTheme' in message ? message.chatTheme : undefined) ||
			('chatThemeMessage' in message ? message.chatThemeMessage : undefined) ||
			{}
		const themeSetting: proto.Message.IChatThemeSetting = {
			settingTimestampMs: Date.now(),
			clearTheme: ct.clear ?? false,
			colorSchemeId: ct.colorSchemeId
		}
		if (ct.solidColor) {
			const sc = ct.solidColor
			themeSetting.solidColor = {
				backgroundLightArgb: hexToArgb(sc.colorLight || sc.color, 0xffffffff),
				backgroundDarkArgb: hexToArgb(sc.colorDark || sc.color, 0xff000000),
				isDoodleEnabled: sc.isDoodleEnabled ?? false,
				...(sc.doodleColorLight != null ? { doodleLightArgb: hexToArgb(sc.doodleColorLight) } : {}),
				...(sc.doodleColorDark != null ? { doodleDarkArgb: hexToArgb(sc.doodleColorDark) } : {})
			}
		} else if (ct.stockImage) {
			const si: { id?: string; stockImageId?: string; dimLevel?: number; opacity?: number } =
				typeof ct.stockImage === 'object' ? ct.stockImage : {}
			themeSetting.stockImage = {
				stockImageId: si.id || si.stockImageId || String(ct.stockImage),
				dimLevel: si.dimLevel ?? (si.opacity != null ? si.opacity / 100 : 1)
			}
		} else if (ct.defaultWallpaper) {
			const dw = typeof ct.defaultWallpaper === 'object' ? ct.defaultWallpaper : { isDoodleEnabled: true }
			themeSetting.defaultWallpaper = {
				isDoodleEnabled: dw.isDoodleEnabled ?? false
			}
		} else if (ct.customImage) {
			const ci = ct.customImage
			if (ci.directPath && ci.mediaKey) {
				themeSetting.customImage = {
					dimLevel: ci.dimLevel ?? 0,
					directPath: ci.directPath,
					mediaKey: asBytes(ci.mediaKey),
					fileSha256: asBytes(ci.fileSha256),
					fileEncSha256: asBytes(ci.fileEncSha256)
				}
			} else if (ci.image) {
				const { mediaKey, encFilePath, fileEncSha256, fileSha256 } = await encryptedStream(
					ci.image,
					'chat-wallpaper-image',
					{ logger: options.logger, opts: options.options }
				)
				try {
					const { directPath, mediaUrl } = await options.upload(encFilePath, {
						fileEncSha256B64: fileEncSha256.toString('base64'),
						mediaType: 'chat-wallpaper-image',
						timeoutMs: options.mediaUploadTimeoutMs
					})
					themeSetting.customImage = {
						dimLevel: ci.dimLevel ?? 0,
						directPath: directPath || (mediaUrl ? new URL(mediaUrl).pathname : null),
						mediaKey,
						fileSha256,
						fileEncSha256
					}
				} finally {
					try {
						await fs.unlink(encFilePath)
					} catch (error) {
						options.logger?.warn({ trace: (error as any).stack }, 'failed to remove tmp file')
					}
				}
			} else {
				throw new Boom('chatTheme.customImage requires "image" or directPath + mediaKey', {
					statusCode: 400
				})
			}
		} else if (ct.animatedWallpaper) {
			const aw: { id?: string; animatedWallpaperId?: string; dimLevel?: number; opacity?: number } =
				typeof ct.animatedWallpaper === 'object' ? ct.animatedWallpaper : {}
			themeSetting.animatedWallpaper = {
				animatedWallpaperId: aw.id || aw.animatedWallpaperId || String(ct.animatedWallpaper),
				dimLevel: aw.dimLevel ?? (aw.opacity != null ? aw.opacity / 100 : 0)
			}
		}

		m.protocolMessage = {
			type: WAProto.Message.ProtocolMessage.Type.CHAT_THEME_SETTING,
			chatThemeSetting: themeSetting
		}
	} else {
		m = await prepareWAMessageMedia(message, options)
	}

	if ('viewOnce' in message && !!message.viewOnce) {
		m = { viewOnceMessage: { message: m } }
	}

	if ('mentions' in message && message.mentions?.length) {
		const messageType = Object.keys(m)[0]! as Extract<keyof proto.IMessage, MessageWithContextInfo>
		const key = m[messageType]
		if ('contextInfo' in key! && !!key.contextInfo) {
			key.contextInfo.mentionedJid = message.mentions
		} else if (key!) {
			key.contextInfo = {
				mentionedJid: message.mentions
			}
		}
	}

	if ('edit' in message) {
		m = {
			protocolMessage: {
				key: message.edit,
				editedMessage: m,
				timestampMs: Date.now(),
				type: WAProto.Message.ProtocolMessage.Type.MESSAGE_EDIT
			}
		}
	}

	if ('contextInfo' in message && !!message.contextInfo) {
		const messageType = Object.keys(m)[0]! as Extract<keyof proto.IMessage, MessageWithContextInfo>
		const key = m[messageType]
		if ('contextInfo' in key! && !!key.contextInfo) {
			key.contextInfo = { ...key.contextInfo, ...message.contextInfo }
		} else if (key!) {
			key.contextInfo = message.contextInfo
		}
	}

	//--
	if ('spoiler' in message && !!message.spoiler) {
		const messageType = Object.keys(m)[0]! as Extract<keyof proto.IMessage, MessageWithContextInfo>
		const key = m[messageType]
		if ('contextInfo' in key! && !!key.contextInfo) {
			key.contextInfo.isSpoiler = !!message.spoiler
		} else if (key) {
			key.contextInfo = {
				...key.contextInfo,
				isSpoiler: !!message.spoiler
			}
		}
		m = { spoilerMessage: { message: m } }
		delete message.spoiler
	}

	return WAProto.Message.create(m)
}

export const generateWAMessageFromContent = (
	jid: string,
	message: WAMessageContent,
	options: MessageGenerationOptionsFromContent
) => {
	// set timestamp to now
	// if not specified
	if (!options.timestamp) {
		options.timestamp = new Date()
	}

	const innerMessage = normalizeMessageContent(message)!
	const key = getContentType(innerMessage)! as Exclude<keyof proto.IMessage, 'conversation'>
	const timestamp = unixTimestampSeconds(options.timestamp)
	const { quoted, userJid } = options

	if (quoted && !isJidNewsletter(jid)) {
		const participant = quoted.key.fromMe
			? userJid // TODO: Add support for LIDs
			: quoted.participant || quoted.key.participant || quoted.key.remoteJid

		let quotedMsg = normalizeMessageContent(quoted.message)!
		const msgType = getContentType(quotedMsg)!
		// strip any redundant properties
		quotedMsg = proto.Message.create({ [msgType]: quotedMsg[msgType] })

		const quotedContent = quotedMsg[msgType]
		if (typeof quotedContent === 'object' && quotedContent && 'contextInfo' in quotedContent) {
			delete quotedContent.contextInfo
		}

		const contextInfo: proto.IContextInfo =
			('contextInfo' in innerMessage[key]! && innerMessage[key]?.contextInfo) || {}
		contextInfo.participant = jidNormalizedUser(participant!)
		contextInfo.stanzaId = quoted.key.id
		contextInfo.quotedMessage = quotedMsg

		// if a participant is quoted, then it must be a group
		// hence, remoteJid of group must also be entered
		if (jid !== quoted.key.remoteJid) {
			contextInfo.remoteJid = quoted.key.remoteJid
		}

		if (contextInfo && innerMessage[key]) {
			/* @ts-ignore */
			innerMessage[key].contextInfo = contextInfo
		}
	}

	if (
		// if we want to send a disappearing message
		!!options?.ephemeralExpiration &&
		// and it's not a protocol message -- delete, toggle disappear message
		key !== 'protocolMessage' &&
		// already not converted to disappearing message
		key !== 'ephemeralMessage' &&
		// newsletters don't support ephemeral messages
		!isJidNewsletter(jid)
	) {
		/* @ts-ignore */
		innerMessage[key].contextInfo = {
			...((innerMessage[key] as any).contextInfo || {}),
			expiration: options.ephemeralExpiration || WA_DEFAULT_EPHEMERAL
			//ephemeralSettingTimestamp: options.ephemeralOptions.eph_setting_ts?.toString()
		}
	}

	message = WAProto.Message.create(message)

	const messageJSON = {
		key: {
			remoteJid: jid,
			fromMe: true,
			id: options?.messageId || generateMessageIDV2()
		},
		message: message,
		messageTimestamp: timestamp,
		messageStubParameters: [],
		participant: isJidGroup(jid) || isJidStatusBroadcast(jid) ? userJid : undefined, // TODO: Add support for LIDs
		status: WAMessageStatus.PENDING
	}
	return WAProto.WebMessageInfo.fromObject(messageJSON) as WAMessage
}

export const generateWAMessage = async (jid: string, content: AnyMessageContent, options: MessageGenerationOptions) => {
	// ensure msg ID is with every log
	options.logger = options?.logger?.child({ msgId: options.messageId })
	// Pass jid in the options to generateWAMessageContent
	return generateWAMessageFromContent(jid, await generateWAMessageContent(content, { ...options, jid }), options)
}

/** Get the key to access the true type of content */
export const getContentType = (content: proto.IMessage | undefined) => {
	if (content) {
		const keys = Object.keys(content)
		const key = keys.find(k => (k === 'conversation' || k.includes('Message')) && k !== 'senderKeyDistributionMessage')
		return key as keyof typeof content
	}
}

/**
 * Normalizes ephemeral, view once messages to regular message content
 * Eg. image messages in ephemeral messages, in view once messages etc.
 * @param content
 * @returns
 */
export const normalizeMessageContent = (content: WAMessageContent | null | undefined): WAMessageContent | undefined => {
	if (!content) {
		return undefined
	}

	// set max iterations to prevent an infinite loop
	for (let i = 0; i < 5; i++) {
		const inner = getFutureProofMessage(content)
		if (!inner) {
			break
		}

		content = inner.message
	}

	return content!

	function getFutureProofMessage(message: typeof content) {
		return (
			message?.associatedChildMessage ||
			message?.botForwardedMessage ||
			message?.botInvokeMessage ||
			message?.botTaskMessage ||
			message?.documentWithCaptionMessage ||
			message?.editedMessage ||
			message?.ephemeralMessage ||
			message?.eventCoverImage ||
			message?.groupMentionedMessage ||
			message?.groupStatusMentionMessage ||
			message?.groupStatusMessage ||
			message?.groupStatusMessageV2 ||
			message?.limitSharingMessage ||
			message?.lottieStickerMessage ||
			message?.newsletterAdminProfileMessage ||
			message?.newsletterAdminProfileStatusMessage ||
			message?.pollCreationMessageV4 ||
			message?.pollCreationOptionImageMessage ||
			message?.questionMessage ||
			message?.questionReplyMessage ||
			message?.spoilerMessage ||
			message?.statusAddYours ||
			message?.statusMentionMessage ||
			message?.viewOnceMessage ||
			message?.viewOnceMessageV2 ||
			message?.viewOnceMessageV2Extension
		)
	}
}

/**
 * Extract the true message content from a message
 * Eg. extracts the inner message from a disappearing message/view once message
 */
export const extractMessageContent = (content: WAMessageContent | undefined | null): WAMessageContent | undefined => {
	const extractFromTemplateMessage = (
		msg: proto.Message.TemplateMessage.IHydratedFourRowTemplate | proto.Message.IButtonsMessage
	) => {
		if (msg.imageMessage) {
			return { imageMessage: msg.imageMessage }
		} else if (msg.documentMessage) {
			return { documentMessage: msg.documentMessage }
		} else if (msg.videoMessage) {
			return { videoMessage: msg.videoMessage }
		} else if (msg.locationMessage) {
			return { locationMessage: msg.locationMessage }
		} else {
			return {
				conversation:
					'contentText' in msg ? msg.contentText : 'hydratedContentText' in msg ? msg.hydratedContentText : ''
			}
		}
	}

	content = normalizeMessageContent(content)

	if (content?.buttonsMessage) {
		return extractFromTemplateMessage(content.buttonsMessage)
	}

	if (content?.templateMessage?.hydratedFourRowTemplate) {
		return extractFromTemplateMessage(content?.templateMessage?.hydratedFourRowTemplate)
	}

	if (content?.templateMessage?.hydratedTemplate) {
		return extractFromTemplateMessage(content?.templateMessage?.hydratedTemplate)
	}

	if (content?.templateMessage?.fourRowTemplate) {
		return extractFromTemplateMessage(content?.templateMessage?.fourRowTemplate)
	}

	return content
}

/**
 * Returns the device predicted by message ID
 */
export const getDevice = (id: string) =>
	/^(3A|2A).{18}$/.test(id)
		? 'ios'
		: /^3E.{20}$/.test(id)
			? 'web'
			: /^(.{21}|.{32})$/.test(id)
				? 'android'
				: /^(3F|.{18}$)/.test(id)
					? 'desktop'
					: 'unknown'

/** Upserts a receipt in the message */
export const updateMessageWithReceipt = (msg: Pick<WAMessage, 'userReceipt'>, receipt: MessageUserReceipt) => {
	msg.userReceipt = msg.userReceipt || []
	const recp = msg.userReceipt.find(m => m.userJid === receipt.userJid)
	if (recp) {
		Object.assign(recp, receipt)
	} else {
		msg.userReceipt.push(receipt)
	}
}

/** Update the message with a new reaction */
export const updateMessageWithReaction = (msg: Pick<WAMessage, 'reactions'>, reaction: proto.IReaction) => {
	const authorID = getKeyAuthor(reaction.key)

	const reactions = (msg.reactions || []).filter(r => getKeyAuthor(r.key) !== authorID)
	reaction.text = reaction.text || ''
	reactions.push(reaction)
	msg.reactions = reactions
}

/** Update the message with a new poll update */
export const updateMessageWithPollUpdate = (msg: Pick<WAMessage, 'pollUpdates'>, update: proto.IPollUpdate) => {
	const authorID = getKeyAuthor(update.pollUpdateMessageKey)

	const reactions = (msg.pollUpdates || []).filter(r => getKeyAuthor(r.pollUpdateMessageKey) !== authorID)
	if (update.vote?.selectedOptions?.length) {
		reactions.push(update)
	}

	msg.pollUpdates = reactions
}

/** Update the message with a new event response */
export const updateMessageWithEventResponse = (
	msg: Pick<WAMessage, 'eventResponses'>,
	update: proto.IEventResponse
) => {
	const authorID = getKeyAuthor(update.eventResponseMessageKey)

	const responses = (msg.eventResponses || []).filter(r => getKeyAuthor(r.eventResponseMessageKey) !== authorID)
	responses.push(update)

	msg.eventResponses = responses
}

type VoteAggregation = {
	name: string
	voters: string[]
}

/**
 * Aggregates all poll updates in a poll.
 * @param msg the poll creation message
 * @param meId your jid
 * @returns A list of options & their voters
 */
export function getAggregateVotesInPollMessage(
	{ message, pollUpdates }: Pick<WAMessage, 'pollUpdates' | 'message'>,
	meId?: string
) {
	const opts =
		message?.pollCreationMessage?.options ||
		message?.pollCreationMessageV2?.options ||
		message?.pollCreationMessageV3?.options ||
		[]
	const voteHashMap = opts.reduce(
		(acc, opt) => {
			const hash = sha256(Buffer.from(opt.optionName || '')).toString()
			acc[hash] = {
				name: opt.optionName || '',
				voters: []
			}
			return acc
		},
		{} as { [_: string]: VoteAggregation }
	)

	for (const update of pollUpdates || []) {
		const { vote } = update
		if (!vote) {
			continue
		}

		for (const option of vote.selectedOptions || []) {
			const hash = option.toString()
			let data = voteHashMap[hash]
			if (!data) {
				voteHashMap[hash] = {
					name: 'Unknown',
					voters: []
				}
				data = voteHashMap[hash]
			}

			voteHashMap[hash]!.voters.push(getKeyAuthor(update.pollUpdateMessageKey, meId))
		}
	}

	return Object.values(voteHashMap)
}

type ResponseAggregation = {
	response: string
	responders: string[]
}

/**
 * Aggregates all event responses in an event message.
 * @param msg the event creation message
 * @param meId your jid
 * @returns A list of response types & their responders
 */
export function getAggregateResponsesInEventMessage(
	{ eventResponses }: Pick<WAMessage, 'eventResponses'>,
	meId?: string
) {
	const responseTypes = ['GOING', 'NOT_GOING', 'MAYBE']
	const responseMap: { [_: string]: ResponseAggregation } = {}

	for (const type of responseTypes) {
		responseMap[type] = {
			response: type,
			responders: []
		}
	}

	for (const update of eventResponses || []) {
		const responseType = (update as any).eventResponse || 'UNKNOWN'
		if (responseType !== 'UNKNOWN' && responseMap[responseType]) {
			responseMap[responseType].responders.push(getKeyAuthor(update.eventResponseMessageKey, meId))
		}
	}

	return Object.values(responseMap)
}

/** Given a list of message keys, aggregates them by chat & sender. Useful for sending read receipts in bulk */
export const aggregateMessageKeysNotFromMe = (keys: WAMessageKey[]) => {
	const keyMap: { [id: string]: { jid: string; participant: string | undefined; messageIds: string[] } } = {}
	for (const { remoteJid, id, participant, fromMe } of keys) {
		if (!fromMe) {
			const uqKey = `${remoteJid}:${participant || ''}`
			if (!keyMap[uqKey]) {
				keyMap[uqKey] = {
					jid: remoteJid!,
					participant: participant!,
					messageIds: []
				}
			}

			keyMap[uqKey].messageIds.push(id!)
		}
	}

	return Object.values(keyMap)
}

type DownloadMediaMessageContext = {
	reuploadRequest: (msg: WAMessage) => Promise<WAMessage>
	logger: ILogger
}

const REUPLOAD_REQUIRED_STATUS = [410, 404]

/**
 * Downloads the given message. Throws an error if it's not a media message
 */
export const downloadMediaMessage = async <Type extends 'buffer' | 'stream'>(
	message: WAMessage,
	type: Type,
	options: MediaDownloadOptions,
	ctx?: DownloadMediaMessageContext
) => {
	const result = await downloadMsg().catch(async error => {
		if (
			ctx &&
			typeof error?.status === 'number' && // treat errors with status as HTTP failures requiring reupload
			REUPLOAD_REQUIRED_STATUS.includes(error.status as number)
		) {
			ctx.logger.info({ key: message.key }, 'sending reupload media request...')
			// request reupload
			message = await ctx.reuploadRequest(message)
			const result = await downloadMsg()
			return result
		}

		throw error
	})

	return result as Type extends 'buffer' ? Buffer : Transform

	async function downloadMsg() {
		const mContent = extractMessageContent(message.message)
		if (!mContent) {
			throw new Boom('No message present', { statusCode: 400, data: message })
		}

		const contentType = getContentType(mContent)
		let mediaType = contentType?.replace('Message', '') as MediaType
		const media = mContent[contentType!]

		if (!media || typeof media !== 'object' || (!('url' in media) && !('thumbnailDirectPath' in media))) {
			throw new Boom(`"${contentType}" message is not a media message`)
		}

		let download: DownloadableMessage
		if ('thumbnailDirectPath' in media && !('url' in media)) {
			download = {
				directPath: media.thumbnailDirectPath,
				mediaKey: media.mediaKey
			}
			mediaType = 'thumbnail-link'
		} else {
			download = media
		}

		//Fix Download Media Update e2EeMediaKey By FgsiDev
		const hasContextKey = 'contextInfo' in media && media.contextInfo?.mediaDomainInfo?.e2EeMediaKey
		if (hasContextKey) {
			const origKey = 'mediaKey' in media ? media.mediaKey : undefined
			const isEmpty = !origKey || (origKey instanceof Uint8Array && origKey.every((b: number) => b === 0))

			if (isEmpty) {
				download = {
					...media,
					mediaKey: media.contextInfo!.mediaDomainInfo!.e2EeMediaKey
				}
			}
		}

		const stream = await downloadContentFromMessage(download, mediaType, options)
		if (type === 'buffer') {
			const bufferArray: Buffer[] = []
			for await (const chunk of stream) {
				bufferArray.push(chunk)
			}

			return Buffer.concat(bufferArray)
		}

		return stream
	}
}

/** Checks whether the given message is a media message; if it is returns the inner content */
export const assertMediaContent = (content: proto.IMessage | null | undefined) => {
	content = extractMessageContent(content)
	const mediaContent =
		content?.documentMessage ||
		content?.imageMessage ||
		content?.videoMessage ||
		content?.audioMessage ||
		content?.stickerMessage
	if (!mediaContent) {
		throw new Boom('given message is not a media message', { statusCode: 400, data: content })
	}

	return mediaContent
}

/**
 * Checks if a WebP buffer is animated by looking for VP8X chunk with animation flag
 * or ANIM/ANMF chunks
 */
function isAnimatedWebP(buffer: Buffer): boolean {
	// WebP must start with RIFF....WEBP
	if (
		buffer.length < 12 ||
		buffer[0] !== 0x52 ||
		buffer[1] !== 0x49 ||
		buffer[2] !== 0x46 ||
		buffer[3] !== 0x46 ||
		buffer[8] !== 0x57 ||
		buffer[9] !== 0x45 ||
		buffer[10] !== 0x42 ||
		buffer[11] !== 0x50
	) {
		return false
	}

	// Parse chunks starting after RIFF header (12 bytes)
	let offset = 12
	while (offset < buffer.length - 8) {
		const chunkFourCC = buffer.toString('ascii', offset, offset + 4)
		const chunkSize = buffer.readUInt32LE(offset + 4)

		if (chunkFourCC === 'VP8X') {
			// VP8X extended header, check animation flag (bit 1 at offset+8)
			const flagsOffset = offset + 8
			if (flagsOffset < buffer.length) {
				const flags = buffer[flagsOffset]!
				if (flags & 0x02) {
					return true
				}
			}
		} else if (chunkFourCC === 'ANIM' || chunkFourCC === 'ANMF') {
			// ANIM or ANMF chunks indicate animation
			return true
		}

		// Move to next chunk (chunk size + 8 bytes header, padded to even)
		offset += 8 + chunkSize + (chunkSize % 2)
	}

	return false
}

/**
 * Checks if a buffer is a WebP file
 */
function isWebPBuffer(buffer: Buffer): boolean {
	return (
		buffer.length >= 12 &&
		buffer[0] === 0x52 &&
		buffer[1] === 0x49 &&
		buffer[2] === 0x46 &&
		buffer[3] === 0x46 &&
		buffer[8] === 0x57 &&
		buffer[9] === 0x45 &&
		buffer[10] === 0x42 &&
		buffer[11] === 0x50
	)
}

/** Max stickers converted in parallel while building the sticker pack ZIP */
const CONCURRENCY_LIMIT = 4
/** Stickers are enforced to a 512x512 canvas by the official client */
const STICKER_DIMENSION = 512
/** The tray icon (cover entry inside the sticker pack ZIP) is a 96x96 PNG */
const TRAY_ICON_DIMENSION = 96
const MAX_STICKER_SIZE = 1024 * 1024
const TRANSPARENT_BACKGROUND = { r: 0, g: 0, b: 0, alpha: 0 }
/** Cap for decompressed .was payloads, so a gzip bomb can't exhaust memory */
const MAX_LOTTIE_DECOMPRESSED_SIZE = 8 * 1024 * 1024

/**
 * Checks if a buffer is gzip-compressed - the container used by WAS (.was) Lottie stickers
 */
function isGzipBuffer(buffer: Buffer): boolean {
	return buffer.length >= 2 && buffer[0] === 0x1f && buffer[1] === 0x8b
}

/**
 * Validates a Lottie animation by its root structure
 */
function isLottieJsonBuffer(buffer: Buffer): boolean {
	try {
		const parsed = JSON.parse(buffer.toString('utf8'))
		return (
			!!parsed && typeof parsed === 'object' && 'v' in parsed && 'layers' in parsed && 'ip' in parsed && 'op' in parsed
		)
	} catch {
		return false
	}
}

/**
 * Detects Lottie sticker data: a gzipped .was payload or raw Lottie JSON
 */
export function isLottieBuffer(buffer: Buffer): boolean {
	if (isGzipBuffer(buffer)) {
		try {
			return isLottieJsonBuffer(gunzipSync(buffer, { maxOutputLength: MAX_LOTTIE_DECOMPRESSED_SIZE }))
		} catch {
			// decompression failed or hit the size cap - not a usable Lottie payload
			return false
		}
	}

	return buffer.length > 0 && buffer[0] === 0x7b ? isLottieJsonBuffer(buffer) : false
}

/**
 * Enforces the official client's sticker constraints: a 512x512 canvas and the 1MB
 * size limit (checked after resizing). Lottie data is vector-only, so it is never
 * resized - only size-checked. When the resized sticker still exceeds 1MB, it is
 * recompressed at a lower quality (70, then 50) before failing
 */
async function fitStickerToLimits(
	buffer: Buffer,
	{
		index,
		isLottie,
		lib
	}: {
		index: number
		isLottie: boolean
		lib: Awaited<ReturnType<typeof getImageProcessingLibrary>>
	}
): Promise<Buffer> {
	let output = buffer

	if (!isLottie && 'sharp' in lib && lib.sharp) {
		const meta = await lib.sharp.default(output, { animated: true }).metadata()
		if (meta.width !== STICKER_DIMENSION || meta.height !== STICKER_DIMENSION) {
			output = await lib.sharp
				.default(output, { animated: true })
				.resize(STICKER_DIMENSION, STICKER_DIMENSION, {
					fit: 'contain',
					background: TRANSPARENT_BACKGROUND
				})
				.webp()
				.toBuffer()
		}

		if (output.length > MAX_STICKER_SIZE) {
			for (const quality of [70, 50]) {
				output = await lib.sharp.default(output, { animated: true }).webp({ quality }).toBuffer()
				if (output.length <= MAX_STICKER_SIZE) {
					break
				}
			}
		}
	}

	if (output.length > MAX_STICKER_SIZE) {
		throw new Boom(`Sticker at index ${index} exceeds the 1MB size limit`, { statusCode: 400 })
	}

	return output
}

async function prepareStickerPackMessage(
	stickerPack: StickerPack,
	options: MessageContentGenerationOptions
): Promise<proto.IMessage> {
	const { cover, stickers = [], name = '📦 Sticker Pack', publisher = '', description = '' } = stickerPack

	if (stickers.length > 60) {
		throw new Boom('Sticker pack exceeds the maximum limit of 60 stickers', { statusCode: 400 })
	}

	if (stickers.length === 0) {
		throw new Boom('Sticker pack must contain at least one sticker', { statusCode: 400 })
	}

	if (!cover) {
		throw new Boom('Sticker pack must contain a cover', { statusCode: 400 })
	}

	const logger = options.logger

	// Cache the built sticker pack, keyed by the sticker media URLs
	let cacheableKey: string | undefined
	if (stickers.length && options.mediaCache) {
		const urls: string[] = []
		for (const sticker of stickers) {
			const data = sticker.data
			if (typeof data === 'object' && 'url' in data && data.url) {
				urls.push(data.url.toString())
			}
		}

		if (urls.length > 0) {
			cacheableKey = 'sticker:' + urls.join('@')
		}
	}

	if (cacheableKey) {
		const mediaBuff = await options.mediaCache!.get<Buffer>(cacheableKey)
		if (mediaBuff) {
			logger?.debug({ cacheableKey }, 'got media cache hit')
			return { stickerPackMessage: proto.Message.StickerPackMessage.decode(mediaBuff) }
		}
	}

	const lib = await getImageProcessingLibrary()
	const hasSharp = 'sharp' in lib && !!lib.sharp?.default
	const hasImage = 'image' in lib && !!lib.image?.Transformer
	const hasJimp = 'jimp' in lib && !!lib.jimp?.Jimp

	if (!hasSharp && !hasImage) {
		throw new Boom('No image processing library (sharp or @napi-rs/image) available for converting sticker to WebP.')
	}

	const stickerPackIdValue = generateMessageIDV2()
	const stickerData: Record<string, [Uint8Array, { level: 0 }]> = {}
	const stickerMetadata: proto.Message.StickerPackMessage.ISticker[] = new Array(stickers.length)

	for (let i = 0; i < stickers.length; i += CONCURRENCY_LIMIT) {
		const chunkEnd = Math.min(i + CONCURRENCY_LIMIT, stickers.length)
		const promises: Promise<void>[] = []
		for (let j = i; j < chunkEnd; j++) {
			promises.push(
				(async (index: number) => {
					const sticker = stickers[index]!
					const { stream } = await getStream(sticker.data)
					const buffer = await toBuffer(stream)

					let webpBuffer: Buffer
					let isAnimated = false

					if (isWebPBuffer(buffer)) {
						webpBuffer = buffer
						isAnimated = isAnimatedWebP(buffer)
					} else if (hasSharp) {
						webpBuffer = await lib.sharp
							.default(buffer)
							.resize(STICKER_DIMENSION, STICKER_DIMENSION, { fit: 'inside' })
							.webp({ quality: 80 })
							.toBuffer()
					} else if (hasImage) {
						webpBuffer = await new lib.image.Transformer(buffer).resize(STICKER_DIMENSION, STICKER_DIMENSION).webp(80)
					} else {
						throw new Boom(
							'No image processing library (sharp or @napi-rs/image) available for converting sticker to WebP.'
						)
					}

					if (webpBuffer.length > MAX_STICKER_SIZE) {
						throw new Boom(`Sticker at index ${index} exceeds the 1MB size limit`, { statusCode: 400 })
					}

					const hash = sha256(webpBuffer).toString('base64').replace(/\//g, '-')
					const fileName = `${hash}.webp`
					stickerData[fileName] = [new Uint8Array(webpBuffer), { level: 0 }]
					stickerMetadata[index] = {
						fileName,
						mimetype: 'image/webp',
						isAnimated,
						emojis: sticker.emojis || ['✨'],
						accessibilityLabel: sticker.accessibilityLabel || '‎'
					}
				})(j)
			)
		}

		await Promise.all(promises)
	}

	const trayIconFileName = `${stickerPackIdValue}.webp`
	const { stream: coverStream } = await getStream(cover)
	const coverBuffer = await toBuffer(coverStream)

	let coverWebpBuffer: Buffer
	if (isWebPBuffer(coverBuffer)) {
		coverWebpBuffer = coverBuffer
	} else if (hasSharp) {
		coverWebpBuffer = await lib.sharp
			.default(coverBuffer)
			.resize(STICKER_DIMENSION, STICKER_DIMENSION, { fit: 'inside' })
			.webp({ quality: 80 })
			.toBuffer()
	} else if (hasImage) {
		coverWebpBuffer = await new lib.image.Transformer(coverBuffer).resize(STICKER_DIMENSION, STICKER_DIMENSION).webp(80)
	} else {
		throw new Boom('No image processing library (sharp or @napi-rs/image) available for converting cover to WebP.')
	}

	stickerData[trayIconFileName] = [new Uint8Array(coverWebpBuffer), { level: 0 }]

	const zipBuffer = await new Promise<Buffer>((resolve, reject) => {
		zip(stickerData, (error, data) => (error ? reject(error) : resolve(Buffer.from(data))))
	})

	const stickerPackUpload = await encryptedStream(zipBuffer, 'sticker-pack', {
		logger,
		opts: options.options
	})

	let stickerPackUploadResult: Awaited<ReturnType<MessageContentGenerationOptions['upload']>>
	try {
		stickerPackUploadResult = await options.upload(stickerPackUpload.encFilePath, {
			fileEncSha256B64: stickerPackUpload.fileEncSha256.toString('base64'),
			mediaType: 'sticker-pack',
			timeoutMs: options.mediaUploadTimeoutMs
		})
	} finally {
		fs.unlink(stickerPackUpload.encFilePath).catch(() => logger?.warn('failed to remove tmp file'))
	}

	const obj: proto.Message.IStickerPackMessage = {
		name,
		publisher,
		stickerPackId: stickerPackIdValue,
		packDescription: description,
		stickerPackOrigin: proto.Message.StickerPackMessage.StickerPackOrigin.USER_CREATED,
		stickerPackSize: zipBuffer.length,
		stickers: stickerMetadata,

		fileSha256: stickerPackUpload.fileSha256,
		fileEncSha256: stickerPackUpload.fileEncSha256,
		mediaKey: stickerPackUpload.mediaKey,
		directPath: stickerPackUploadResult.directPath,
		fileLength: stickerPackUpload.fileLength,
		mediaKeyTimestamp: unixTimestampSeconds(),

		trayIconFileName
	}

	try {
		let thumbnailBuffer: Buffer
		if (hasSharp) {
			thumbnailBuffer = await lib.sharp.default(coverBuffer).resize(252, 252).jpeg().toBuffer()
		} else if (hasImage) {
			thumbnailBuffer = await new lib.image.Transformer(coverBuffer).resize(252, 252).jpeg()
		} else if (hasJimp) {
			const jimpImage = await lib.jimp.Jimp.read(coverBuffer)
			thumbnailBuffer = await jimpImage.resize({ w: 252, h: 252 }).getBuffer('image/jpeg')
		} else {
			throw new Error('No image processing library available for thumbnail generation')
		}

		if (!thumbnailBuffer || thumbnailBuffer.length === 0) {
			throw new Error('Failed to generate thumbnail buffer')
		}

		const thumbUpload = await encryptedStream(thumbnailBuffer, 'thumbnail-sticker-pack', {
			logger,
			opts: options.options,
			mediaKey: stickerPackUpload.mediaKey // Use same mediaKey as the sticker pack ZIP
		})

		let thumbUploadResult: Awaited<ReturnType<MessageContentGenerationOptions['upload']>>
		try {
			thumbUploadResult = await options.upload(thumbUpload.encFilePath, {
				fileEncSha256B64: thumbUpload.fileEncSha256.toString('base64'),
				mediaType: 'thumbnail-sticker-pack',
				timeoutMs: options.mediaUploadTimeoutMs
			})
		} finally {
			fs.unlink(thumbUpload.encFilePath).catch(() => logger?.warn('failed to remove tmp file'))
		}

		Object.assign(obj, {
			thumbnailDirectPath: thumbUploadResult.directPath,
			thumbnailSha256: thumbUpload.fileSha256,
			thumbnailEncSha256: thumbUpload.fileEncSha256,
			thumbnailHeight: 252,
			thumbnailWidth: 252,
			imageDataHash: sha256(thumbnailBuffer).toString('base64')
		})
	} catch (error) {
		logger?.warn(`Thumbnail generation failed: ${error}`)
	}

	if (cacheableKey) {
		logger?.debug({ cacheableKey }, 'set cache (background)')
		Promise.resolve(options.mediaCache!.set(cacheableKey, proto.Message.StickerPackMessage.encode(obj).finish())).catch(
			(error: any) => logger?.warn({ trace: error?.stack, cacheableKey }, 'failed to set sticker pack cache')
		)
	}

	return { stickerPackMessage: WAProto.Message.StickerPackMessage.fromObject(obj) }
}

async function prepareStickerPackMessageV2(
	stickerPack: StickerPack,
	options: MessageContentGenerationOptions
): Promise<proto.IMessage> {
	const { stickers, name, publisher, packId, description, isWebpThumb } = stickerPack

	if (stickers.length > 60) {
		throw new Boom('Sticker pack exceeds the maximum limit of 60 stickers', { statusCode: 400 })
	}

	if (stickers.length === 0) {
		throw new Boom('Sticker pack must contain at least one sticker', { statusCode: 400 })
	}

	const stickerPackIdValue = packId || generateMessageIDV2()

	const lib = await getImageProcessingLibrary()
	const stickerData: Record<string, [Uint8Array, { level: 0 }]> = {}
	const stickerPromises = stickers.map(async (s, i) => {
		const { stream } = await getStream(s.data)
		const buffer = await toBuffer(stream)

		// Lottie stickers ship as .was (gzip-compressed Lottie JSON); sniff when not explicitly set
		const isLottie = typeof s.isLottie === 'boolean' ? s.isLottie : isLottieBuffer(buffer)

		let stickerBuffer: Buffer
		let isAnimated = false

		if (isLottie) {
			// The .was extension implies gzip: raw Lottie JSON must be compressed before zipping
			stickerBuffer = isGzipBuffer(buffer) ? buffer : gzipSync(buffer)
		} else if (isWebPBuffer(buffer)) {
			// Already WebP - preserve original to keep exif metadata and animation
			stickerBuffer = buffer
			isAnimated = isAnimatedWebP(buffer)
		} else if ('sharp' in lib && lib.sharp) {
			// Convert to WebP first; 512x512 enforcement happens in fitStickerToLimits
			stickerBuffer = await lib.sharp.default(buffer).webp().toBuffer()
		} else {
			throw new Boom(
				'No image processing library (sharp) available for converting sticker to WebP. Either install sharp or provide stickers in WebP format.'
			)
		}

		stickerBuffer = await fitStickerToLimits(stickerBuffer, { index: i, isLottie, lib })

		const hash = sha256(stickerBuffer).toString('base64').replace(/\//g, '-')
		const fileName = s.fileName || `${hash}${isLottie ? '.was' : '.webp'}`
		stickerData[fileName] = [new Uint8Array(stickerBuffer), { level: 0 as 0 }]
		return {
			fileName,
			mimetype: isLottie ? 'application/was' : 'image/webp',
			isAnimated: s.isAnimated || isAnimated,
			emojis: s.emojis || [],
			accessibilityLabel: s.accessibilityLabel || '',
			isLottie
		}
	})

	const stickerMetadata = await Promise.all(stickerPromises)

	// Process and add cover/tray icon to the ZIP - the official client stores it as a 96x96 PNG
	const trayIconFileName = isWebpThumb ? `${stickerPackIdValue}.webp` : `${stickerPackIdValue}.png`
	const { stream: coverStream } = await getStream(stickerPack.cover)
	const coverBuffer = await toBuffer(coverStream)

	let trayIconBuffer: Buffer

	if (isWebpThumb) {
		// Explicitly requested WebP tray icon - keep the original bytes
		trayIconBuffer = coverBuffer
	} else if ('sharp' in lib && lib.sharp) {
		trayIconBuffer = await lib.sharp
			.default(coverBuffer)
			.resize(TRAY_ICON_DIMENSION, TRAY_ICON_DIMENSION, {
				fit: 'contain',
				background: TRANSPARENT_BACKGROUND
			})
			.png()
			.toBuffer()
	} else if ('jimp' in lib && lib.jimp) {
		const jimpImage = await lib.jimp.Jimp.read(coverBuffer)
		trayIconBuffer = await jimpImage.contain({ w: TRAY_ICON_DIMENSION, h: TRAY_ICON_DIMENSION }).getBuffer('image/png')
	} else {
		throw new Boom('No image processing library available for converting cover to PNG', { statusCode: 400 })
	}

	// Add cover to ZIP data
	stickerData[trayIconFileName] = [new Uint8Array(trayIconBuffer), { level: 0 as 0 }]

	const zipBuffer = await new Promise<Buffer>((resolve, reject) => {
		zip(stickerData, (err, data) => {
			if (err) {
				reject(err)
			} else {
				resolve(Buffer.from(data))
			}
		})
	})

	const stickerPackSize = zipBuffer.length

	const stickerPackUpload = await encryptedStream(zipBuffer, 'sticker-pack', {
		logger: options.logger,
		opts: options.options
	})

	const stickerPackUploadResult = await options.upload(stickerPackUpload.encFilePath, {
		fileEncSha256B64: stickerPackUpload.fileEncSha256.toString('base64'),
		mediaType: 'sticker-pack',
		timeoutMs: options.mediaUploadTimeoutMs
	})

	await fs.unlink(stickerPackUpload.encFilePath)

	const stickerPackMessage: proto.Message.IStickerPackMessage = {
		name: name,
		publisher: publisher,
		stickerPackId: stickerPackIdValue,
		packDescription: description,
		stickerPackOrigin: WAProto.Message.StickerPackMessage.StickerPackOrigin.USER_CREATED,
		stickerPackSize: stickerPackSize,
		stickers: stickerMetadata,

		fileSha256: stickerPackUpload.fileSha256,
		fileEncSha256: stickerPackUpload.fileEncSha256,
		mediaKey: stickerPackUpload.mediaKey,
		directPath: stickerPackUploadResult.directPath,
		fileLength: stickerPackUpload.fileLength,
		mediaKeyTimestamp: unixTimestampSeconds(),

		trayIconFileName: trayIconFileName
	}

	try {
		// The 252x252 JPEG thumbnail is uploaded separately from the tray icon, from the original cover
		let thumbnailBuffer: Buffer

		if ('sharp' in lib && lib.sharp) {
			thumbnailBuffer = await lib.sharp.default(coverBuffer).resize(252, 252).jpeg().toBuffer()
		} else if ('jimp' in lib && lib.jimp) {
			const jimpImage = await lib.jimp.Jimp.read(coverBuffer)
			thumbnailBuffer = await jimpImage.resize({ w: 252, h: 252 }).getBuffer('image/jpeg')
		} else {
			throw new Error('No image processing library available for thumbnail generation')
		}

		if (!thumbnailBuffer || thumbnailBuffer.length === 0) {
			throw new Error('Failed to generate thumbnail buffer')
		}

		const thumbUpload = await encryptedStream(thumbnailBuffer, 'thumbnail-sticker-pack', {
			logger: options.logger,
			opts: options.options,
			mediaKey: stickerPackUpload.mediaKey // Use same mediaKey as the sticker pack ZIP
		})

		const thumbUploadResult = await options.upload(thumbUpload.encFilePath, {
			fileEncSha256B64: thumbUpload.fileEncSha256.toString('base64'),
			mediaType: 'thumbnail-sticker-pack',
			timeoutMs: options.mediaUploadTimeoutMs
		})

		await fs.unlink(thumbUpload.encFilePath)

		Object.assign(stickerPackMessage, {
			thumbnailDirectPath: thumbUploadResult.directPath,
			thumbnailSha256: thumbUpload.fileSha256,
			thumbnailEncSha256: thumbUpload.fileEncSha256,
			thumbnailHeight: 252,
			thumbnailWidth: 252,
			imageDataHash: sha256(thumbnailBuffer).toString('base64')
		})
	} catch (e) {
		options.logger?.warn?.(`Thumbnail generation failed: ${e}`)
	}

	return { stickerPackMessage }
}
