import type { WebhookPushPlusConfig } from '../config/Config'
import type { AccountStats } from '../core/RunTypes'
import type { HttpRequestConfig } from '../network/HttpClient'
import type { LogLevel } from './Logger'
import { createNotificationQueue, enqueueNotification, flushQueue } from './Queue'

const pushPlusQueue = createNotificationQueue()

interface PushPlusLogEntry {
    level: LogLevel
    content: string
}

const pushPlusLogBuffer: PushPlusLogEntry[] = []
const MAX_BUFFER_SIZE = 500
const MAX_DETAIL_ITEMS = 5
const MAX_LINE_LENGTH = 120

export function pushPlusEnabled(config: WebhookPushPlusConfig | undefined): boolean {
    return Boolean(config?.enabled && config.token)
}

export function pushPlusDailySummary(config: WebhookPushPlusConfig | undefined): boolean {
    return pushPlusEnabled(config) && (config?.dailySummary ?? true)
}

export function collectPushPlusLog(level: LogLevel, content: string): void {
    if (pushPlusLogBuffer.length >= MAX_BUFFER_SIZE) {
        pushPlusLogBuffer.shift()
    }
    pushPlusLogBuffer.push({ level, content })
}

export function clearPushPlusBuffer(): void {
    pushPlusLogBuffer.length = 0
}

function stripTimestampPrefix(content: string): string {
    // 日志格式: [时间] [账号] [级别] 平台 [标题] 内容 —— 剥离时间戳前缀使推送更紧凑
    return content.replace(/^\[[^\]]*\]\s*/, '')
}

function condenseEntries(entries: PushPlusLogEntry[]): { total: number; samples: string[] } {
    const seen = new Set<string>()
    const samples: string[] = []
    for (const entry of entries) {
        let text = stripTimestampPrefix(entry.content)
        if (seen.has(text)) continue
        seen.add(text)
        if (text.length > MAX_LINE_LENGTH) text = `${text.slice(0, MAX_LINE_LENGTH)}...`
        samples.push(text)
    }
    return { total: entries.length, samples }
}

function buildSummary(entries: PushPlusLogEntry[], stats?: AccountStats[]): string {
    const now = new Date().toLocaleString()
    const lines: string[] = []

    lines.push('======== 微软奖励 运行简报 ========')
    lines.push(`时间: ${now}`)

    // ── 运行总览：优先使用账号统计（准确），缺失时退回日志计数 ──
    if (stats && stats.length > 0) {
        const success = stats.filter(s => s.success).length
        const failed = stats.length - success
        const pointsKnown = stats.every(s => s.pointsKnown !== false)
        const collected = stats.reduce((sum, s) => sum + s.collectedPoints, 0)
        const balance = stats.reduce((sum, s) => sum + s.finalPoints, 0)
        const totalMinutes = (stats.reduce((sum, s) => sum + s.duration, 0) / 60).toFixed(1)

        lines.push(`账号: ${stats.length} 个 | 成功 ${success} | 失败 ${failed}`)
        lines.push(pointsKnown ? `积分: +${collected} | 当前余额 ${balance}` : '积分: 未知（部分账号未读取到余额）')
        lines.push(`耗时: ${totalMinutes} 分钟`)

        lines.push('')
        lines.push('── 账号明细 ──')
        for (const s of stats) {
            const gained = s.pointsKnown === false ? '+?' : `+${s.collectedPoints}`
            const errorText = s.error ? ` | ${s.error.slice(0, MAX_LINE_LENGTH)}` : ''
            lines.push(`[${s.success ? '成功' : '失败'}] ${s.email} | ${gained}分${errorText}`)
        }
    } else if (entries.length > 0) {
        const errors = entries.filter(e => e.level === 'error').length
        const warns = entries.filter(e => e.level === 'warn').length
        lines.push(`日志: ${entries.length} 条 | 错误 ${errors} | 警告 ${warns}`)
    } else {
        lines.push('日志: 0 条（未收集到任何运行数据）')
    }

    // ── 异常摘要：错误/警告去重、截断，各最多 5 条，不罗列 info 日志 ──
    const errors = condenseEntries(entries.filter(e => e.level === 'error'))
    const warns = condenseEntries(entries.filter(e => e.level === 'warn'))

    if (errors.samples.length > 0 || warns.samples.length > 0) {
        lines.push('')
        lines.push('── 异常摘要 ──')
        for (const text of errors.samples.slice(0, MAX_DETAIL_ITEMS)) {
            lines.push(`[错误] ${text}`)
        }
        if (errors.samples.length > MAX_DETAIL_ITEMS) {
            lines.push(`... 其余错误 ${errors.samples.length - MAX_DETAIL_ITEMS} 条已省略`)
        }
        for (const text of warns.samples.slice(0, MAX_DETAIL_ITEMS)) {
            lines.push(`[警告] ${text}`)
        }
        if (warns.samples.length > MAX_DETAIL_ITEMS) {
            lines.push(`... 其余警告 ${warns.samples.length - MAX_DETAIL_ITEMS} 条已省略`)
        }
    }

    lines.push('================================')
    return lines.join('\n')
}

/**
 * 在运行结束时发送一条汇总推送，并清空本轮日志缓冲。
 * 仅在 PushPlus 启用且 dailySummary 模式开启时生效。
 */
export async function sendPushPlusSummary(
    config: WebhookPushPlusConfig | undefined,
    stats?: AccountStats[]
): Promise<void> {
    if (!pushPlusDailySummary(config) || !config) return

    const summary = buildSummary(pushPlusLogBuffer, stats)
    pushPlusLogBuffer.length = 0

    await sendPushPlus(config, summary, 'info')
}

export async function sendPushPlus(config: WebhookPushPlusConfig, content: string, level: LogLevel): Promise<void> {
    if (!config?.token) return

    const data: Record<string, unknown> = {
        token: config.token,
        title: `${config.title || 'Microsoft-Bing-Rewards'} [${level.toUpperCase()}]`,
        content,
        template: config.template || 'txt'
    }
    if (config.channel) data['channel'] = config.channel
    if (config.webhook) data['webhook'] = config.webhook

    const request: HttpRequestConfig = {
        method: 'POST',
        url: 'https://www.pushplus.plus/send',
        headers: { 'Content-Type': 'application/json' },
        data,
        timeout: 10000
    }

    await enqueueNotification(pushPlusQueue, 'PushPlus', content, level, request)
}

export function flushPushPlusQueue(timeoutMs = 5000): Promise<void> {
    return flushQueue(pushPlusQueue, timeoutMs)
}
