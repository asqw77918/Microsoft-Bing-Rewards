import type { Locator, Page } from 'patchright'
import { BrowserTaskPage } from '../../../browser/BrowserTaskPage'
import { browserTimeout } from '../../../browser/BrowserTiming'
import { activityResult, type ActivityResult } from '../../shared/ActivityResult'
import { BaseActivity } from '../../shared/activities/BaseActivity'

const MAIL = 'https://outlook.live.com/mail/0/'
const ENTRY = 'button#owaRewardsBtn_container'
const GROUP = '在 Outlook 中探索'
const PROGRESS = `${GROUP} 的进度`
const TAG = 'OUTLOOK-REWARDS'
const MAX_CARDS = 3
const MAX_ATTEMPTS_PER_CARD = 3
const POPUP_SETTLE_MS = 800
const POST_CLICK_WAIT_MS = 2500
const CARD = 'div.rounded-cornerCardDefault:has(.text-globalBody2Strong):has(.rounded-cornerCircular p.text-metadata)'
const CONTROL = 'a[href], button, [role="button"], [role="link"]'
const DISABLED = '[aria-disabled="true"], [inert], [disabled], [data-disabled], [download]'
const PANEL_ORIGINS = new Set(['https://outlook.live.com', 'https://www.bing.com', 'https://rewards.bing.com'])

interface ExploreGroup {
    panel: Locator
    progress: number | null
}

interface Card {
    key: string
    control: Locator
    destination: string | null
    complete: boolean
}

function isMail(raw: string): boolean {
    const url = new URL(raw)
    return url.origin === new URL(MAIL).origin && /^\/mail(?:\/|$)/.test(url.pathname)
}

function isAllowedLink(value: string): boolean {
    try {
        const url = new URL(value)
        return url.protocol === 'https:' && !url.username && !url.password && !url.port
    } catch {
        return false
    }
}

export class OutlookRewards extends BaseActivity {
    async run(): Promise<ActivityResult> {
        if (this.bot.isMobile) return activityResult('skipped', 'mobile-not-applicable')
        const source = this.bot.activePage
        if (!source || source.isClosed()) return activityResult('unconfirmed', 'browser-page-unavailable')
        const signal = this.bot.signal
        signal.throwIfAborted()
        const task = await BrowserTaskPage.create(source)
        const { page } = task
        const abort = () => void task.close().catch(() => undefined)
        signal.addEventListener('abort', abort, { once: true })
        try {
            const response = await page.goto(MAIL, { waitUntil: 'domcontentloaded', timeout: browserTimeout(this.bot) })
            if (/^https:\/\/login\.(?:live\.com|microsoftonline\.com)\//.test(page.url()))
                return activityResult('unconfirmed', 'outlook-login-required')
            if (!response?.ok() || !isMail(page.url()))
                return activityResult('unconfirmed', 'outlook-mailbox-unavailable')

            const group = await this.openGroup(page)
            if (!group) return activityResult('unconfirmed', 'outlook-rewards-panel-not-found')
            const attempts = new Map<string, number>()
            let processedCards = 0
            let current = group
            this.bot.logger.info(false, TAG, `Outlook 原生任务组已打开 | progress=${current.progress ?? 'unknown'}%`)
            while (processedCards < MAX_CARDS) {
                signal.throwIfAborted()
                const cards = await this.readCards(current.panel)
                const next = cards.find(card => !card.complete && (attempts.get(card.key) ?? 0) < MAX_ATTEMPTS_PER_CARD)
                if (!next) break
                const attempt = (attempts.get(next.key) ?? 0) + 1
                attempts.set(next.key, attempt)
                const mailUrl = page.url()
                const popups = new Set<Page>()
                const onPopup = (popup: Page) => popups.add(popup)
                page.on('popup', onPopup)
                this.bot.logger.info(
                    false,
                    TAG,
                    `点击 Outlook 任务卡 | title=${JSON.stringify(next.key)} | attempt=${attempt}/${MAX_ATTEMPTS_PER_CARD}`
                )
                try {
                    if (!(await this.canClick(next))) {
                        this.bot.logger.warn(false, TAG, `任务卡没有可点击控件 | title=${JSON.stringify(next.key)}`)
                        processedCards++
                        continue
                    }
                    await next.control.click({ timeout: browserTimeout(this.bot, 'optional') })
                    await this.bot.utils.wait(POPUP_SETTLE_MS)
                } finally {
                    page.off('popup', onPopup)
                    await Promise.allSettled([...popups].map(popup => popup.close()))
                }
                if (page.url() !== mailUrl) {
                    await page
                        .goBack({ waitUntil: 'domcontentloaded', timeout: browserTimeout(this.bot, 'optional') })
                        .catch(() => undefined)
                    const restored = isMail(page.url()) ? await this.openGroup(page) : null
                    if (!restored) {
                        processedCards++
                        this.bot.logger.warn(false, TAG, `无法回到 Outlook 任务组 | title=${JSON.stringify(next.key)}`)
                        continue
                    }
                    current = restored
                }
                await this.bot.utils.wait(POST_CLICK_WAIT_MS)
                const latest = await this.findGroup(page, true)
                const completed = latest ? await this.cardCompleted(latest.panel, next.key) : false
                if (completed) {
                    processedCards++
                    current = latest!
                    this.bot.logger.info(
                        false,
                        TAG,
                        `Outlook 任务卡已完成 | title=${JSON.stringify(next.key)} | attempt=${attempt}`
                    )
                } else if (attempt >= MAX_ATTEMPTS_PER_CARD) {
                    processedCards++
                    current = latest ?? current
                    this.bot.logger.warn(
                        false,
                        TAG,
                        `Outlook 任务卡三次尝试后仍未确认，跳过 | title=${JSON.stringify(next.key)}`
                    )
                } else {
                    current = latest ?? current
                    this.bot.logger.warn(
                        false,
                        TAG,
                        `Outlook 任务卡未完成，准备重试 | title=${JSON.stringify(next.key)} | nextAttempt=${attempt + 1}`
                    )
                }
            }
            const finalGroup = await this.findGroup(page, true)
            if (finalGroup?.progress === 100) return activityResult('confirmed', 'outlook-rewards-complete')
            const attemptedCards = [...attempts.keys()]
            const allAttemptedComplete =
                attemptedCards.length > 0 &&
                finalGroup !== null &&
                (await Promise.all(attemptedCards.map(title => this.cardCompleted(finalGroup.panel, title)))).every(
                    Boolean
                )
            if (allAttemptedComplete) return activityResult('confirmed', 'outlook-rewards-complete')
            return activityResult(
                'unconfirmed',
                processedCards ? 'outlook-rewards-incomplete' : 'rendered-control-not-found'
            )
        } finally {
            signal.removeEventListener('abort', abort)
            await task.close().catch(() => undefined)
        }
    }

    private async openGroup(page: Page): Promise<ExploreGroup | null> {
        const entry = page.locator(ENTRY)
        const timeout = browserTimeout(this.bot, 'optional')
        if (
            !(await entry.waitFor({ state: 'visible', timeout }).then(
                () => true,
                () => false
            ))
        )
            return null
        if ((await entry.getAttribute('aria-expanded', { timeout })) !== 'true') await entry.click({ timeout })
        const stopAt = Date.now() + timeout
        while (Date.now() < stopAt) {
            this.bot.signal.throwIfAborted()
            const group = await this.findGroup(page, true)
            if (group) return group
            await this.bot.utils.wait(250)
        }
        return null
    }

    private async findGroup(page: Page, expand = false): Promise<ExploreGroup | null> {
        if (!isMail(page.url())) return null
        const timeout = browserTimeout(this.bot, 'optional')
        const groups: ExploreGroup[] = []
        for (const frame of page.frames()) {
            const url = new URL(frame.url())
            if (!PANEL_ORIGINS.has(url.origin)) continue
            const heading = frame.getByRole('heading', { name: GROUP, level: 2, exact: true })
            const toggle = frame
                .getByRole('button', { name: GROUP, exact: true })
                .and(frame.locator('[slot="trigger"][aria-controls]'))
            const progress = frame.getByRole('progressbar', { name: PROGRESS, exact: true })
            if ((await heading.count()) !== 1 || (await toggle.count()) !== 1 || (await progress.count()) !== 1)
                continue
            if (!(await heading.isVisible()) || !(await toggle.isVisible()) || !(await progress.isVisible())) continue
            const id = await toggle.getAttribute('aria-controls', { timeout })
            if (!id || !/^[\w:-]+$/.test(id)) continue
            const value = await progress.getAttribute('aria-valuenow', { timeout })
            const maximum = await progress.getAttribute('aria-valuemax', { timeout })
            const percent = value !== null && /^\d+(?:\.\d+)?$/.test(value) && maximum === '100' ? Number(value) : null
            const panel = frame.locator(`[id="${id}"]`)
            if (percent !== 100 && (await toggle.getAttribute('aria-expanded', { timeout })) === 'false' && expand) {
                await toggle.click({ timeout })
            }
            if (percent === 100 || ((await panel.count()) === 1 && (await panel.isVisible())))
                groups.push({ panel, progress: percent })
        }
        return groups.length === 1 ? groups[0]! : null
    }

    private cardByTitle(panel: Locator, title: string): Locator {
        const heading = panel.getByText(title, { exact: true }).and(panel.locator('.text-globalBody2Strong'))
        return heading
            .locator(
                `xpath=ancestor::div[contains(concat(' ', normalize-space(@class), ' '), ' rounded-cornerCardDefault ')][1]`
            )
            .and(panel.locator(CARD))
    }

    private async readCards(panel: Locator): Promise<Card[]> {
        const titles = await panel.locator(`${CARD}:visible .text-globalBody2Strong`).allTextContents()
        const cards: Card[] = []
        for (const title of new Set(titles.map(text => text.trim()).filter(Boolean))) {
            const card = this.cardByTitle(panel, title)
            if ((await card.count()) !== 1 || !(await card.isVisible())) continue
            const badge = card.locator('.rounded-cornerCircular p.text-metadata')
            const badgeText = (await badge.first().textContent())?.trim() ?? ''
            const badgeValid = (await badge.count()) === 1 && /^\+?[1-9]\d*$/.test(badgeText)
            const complete = await this.cardCompleted(panel, title)
            if (!complete && !badgeValid) continue

            // The styled div is the card body, not necessarily the actionable element.
            const control = card
                .locator(
                    'xpath=ancestor-or-self::*[self::a[@href] or self::button or @role="button" or @role="link"][1]'
                )
                .and(panel.locator(CONTROL))
            if ((await control.count()) !== 1) continue
            if ((await control.locator(CARD).count()) > 1) continue
            const target = await control.evaluate(
                (element, disabled) => ({
                    disabled: Boolean(element.closest(disabled)),
                    href: element instanceof HTMLAnchorElement ? element.href : null
                }),
                DISABLED
            )
            if (target.disabled || (target.href !== null && !isAllowedLink(target.href))) continue
            cards.push({
                key: title,
                control,
                destination: target.href,
                complete
            })
        }
        return cards
    }

    private async canClick({ control, destination }: Card): Promise<boolean> {
        if ((await control.count()) !== 1) return false
        return control.evaluate(
            (element, { destination, disabled }) => {
                if (element.closest(disabled)) return false
                if (element instanceof HTMLAnchorElement) return element.href === destination
                return destination === null
            },
            { destination, disabled: DISABLED }
        )
    }

    private async cardCompleted(panel: Locator, key: string): Promise<boolean> {
        const card = this.cardByTitle(panel, key)
        if ((await card.count()) !== 1 || !(await card.isVisible())) return false
        return (
            (await card.locator('.rounded-cornerCircular.bg-statusSuccessRewardsBg:visible').count()) > 0 ||
            (await card.getByText(/^(?:已完成|Completed)$/i, { exact: true }).count()) > 0
        )
    }
}
