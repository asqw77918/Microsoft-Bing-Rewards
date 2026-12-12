import type { ConfigWebhook } from '../config/Config'
import type { LogLevel } from './Logger'
import { sendDiscord, flushDiscordQueue } from './Discord'
import { sendNtfy, flushNtfyQueue } from './Ntfy'
import { sendTelegram, flushTelegramQueue } from './Telegram'
import { flushPushPlusQueue, pushPlusDailySummary, pushPlusEnabled, sendPushPlus } from './PushPlus'
import { logSystemMessage } from './LogEvent'
import type { LogColor } from './LogStyle'

export async function sendNotifications(
    config: ConfigWebhook,
    content: string,
    level: LogLevel,
    color?: LogColor
): Promise<void> {
    const requests: Promise<void>[] = []
    if (config.discord?.enabled && config.discord.url)
        requests.push(sendDiscord(config.discord.url, content, level, color))
    if (config.ntfy?.enabled && config.ntfy.url) requests.push(sendNtfy(config.ntfy, content, level))
    if (config.telegram?.enabled && config.telegram.botToken && config.telegram.chatId)
        requests.push(sendTelegram(config.telegram, content, level))
    // PushPlus 运行简报模式只发送汇总，不逐条推送
    if (pushPlusEnabled(config.pushplus) && !pushPlusDailySummary(config.pushplus))
        requests.push(sendPushPlus(config.pushplus!, content, level))
    for (const result of await Promise.allSettled(requests))
        if (result.status === 'rejected') logSystemMessage('warn', 'NOTIFICATIONS', 'Could not queue notification.')
}

export async function flushNotifications(timeoutMs: number): Promise<void> {
    await Promise.allSettled([
        flushDiscordQueue(timeoutMs),
        flushNtfyQueue(timeoutMs),
        flushTelegramQueue(timeoutMs),
        flushPushPlusQueue(timeoutMs)
    ])
}
