import type { Frame, Locator, Page } from 'patchright'
import { browserTimeout } from '../../../browser/BrowserTiming'
import { BrowserTaskPage } from '../../../browser/BrowserTaskPage'
import { ghostClick } from '../../../browser/GhostClick'
import { URLs } from '../../../constants/urls'
import type { BotContext } from '../../../core/BotContext'
import { activityFailure, activityResult, type ActivityResult } from '../../shared/ActivityResult'
import { BaseActivity } from '../../shared/activities/BaseActivity'
import { pointDelta } from '../../shared/PointAccounting'
import type { RewardsState } from '../../types/RewardsState'

const LOG_TAG = 'OUTLOOK-REWARDS'
const OUTLOOK_MAIL_URL = 'https://outlook.live.com/mail/0/'
const OUTLOOK_HOST_PATTERN = /(?:^|\.)outlook\.(?:live\.com|office\.com|cloud\.microsoft)$/i
const OUTLOOK_LOGIN_HOST_PATTERN =
    /(?:^|\.)(?:login\.live\.com|login\.microsoftonline\.com|login\.microsoft\.com|account\.microsoft\.com)$/i
const OUTLOOK_REWARDS_ROUTES = ['https://outlook.live.com/rewards', 'https://outlook.live.com/mail/0/rewards']
const OUTLOOK_FLYOUT_URL = `${URLs.bing.origin}/rewards/panelflyout?channel=outlook&partnerId=BingRewards&isDarkMode=0&ru=${encodeURIComponent(OUTLOOK_MAIL_URL)}`
const MAX_CARDS_PER_RUN = 25
const PANEL_POLL_INTERVAL_MS = 500
const LOGIN_STALL_MS = 10000
const CARD_KEY_ATTRIBUTE = 'data-outlook-rewards-card'
const ENTRY_KEY_ATTRIBUTE = 'data-outlook-rewards-entry'

type PanelSource = 'outlook-entry' | 'outlook-route' | 'bing-flyout' | 'rewards-earn'

interface PanelLocation {
    page: Page
    source: PanelSource
}

interface ExtractedCard {
    token: string
    title: string
    destination: string
    points: number
    complete: boolean
    disabled: boolean
}

interface OutlookRewardCard extends ExtractedCard {
    key: string
    frame: Frame
    control: Locator
}

interface MailboxOpenResult {
    ok: boolean
    reason: string
    url: string
}

export class OutlookRewards extends BaseActivity {
    constructor(bot: BotContext) {
        super(bot)
    }

    async run(data: RewardsState): Promise<ActivityResult> {
        if (this.bot.isMobile) {
            this.bot.logger.debug(
                this.bot.isMobile,
                LOG_TAG,
                'Skipping on mobile - Outlook mailbox task only runs on the desktop session'
            )
            return activityResult('skipped', 'mobile-not-applicable')
        }
        const source = this.bot.activePage
        if (!source || source.isClosed()) {
            this.bot.logger.warn(this.bot.isMobile, LOG_TAG, 'Skipping: desktop browser page is unavailable')
            return activityResult('unconfirmed', 'browser-page-unavailable')
        }

        const initialPoints = data.dashboard.userStatus.availablePoints
        let task: BrowserTaskPage | undefined
        let initialPages: Set<Page> = new Set()
        try {
            const context = source.context()
            initialPages = new Set(context.pages())
            task = await BrowserTaskPage.create(source)
            const mailboxPage = task.page

            this.bot.logger.info(
                this.bot.isMobile,
                LOG_TAG,
                `Starting Outlook mailbox Rewards task | entry=${OUTLOOK_MAIL_URL}`
            )
            const mailbox = await this.openMailbox(mailboxPage)
            if (!mailbox.ok) {
                this.bot.logger.warn(
                    this.bot.isMobile,
                    LOG_TAG,
                    `Outlook mailbox unavailable | reason=${mailbox.reason} | url=${mailbox.url}`
                )
                return activityResult('unconfirmed', mailbox.reason)
            }

            let panel = await this.openPanel(mailboxPage)
            if (!panel) {
                this.bot.logger.warn(
                    this.bot.isMobile,
                    LOG_TAG,
                    `Outlook Rewards panel was not found | url=${mailboxPage.url()}`
                )
                return activityResult('unconfirmed', 'outlook-rewards-panel-not-found')
            }

            const initialCards = await this.readCards(panel.page)
            const attempted = new Set<string>()
            let cards = initialCards
            let processed = 0

            this.bot.logger.info(
                this.bot.isMobile,
                LOG_TAG,
                `Outlook Rewards panel ready | source=${panel.source} | cards=${cards.length}` +
                    ` | pending=${cards.filter(card => this.isActionable(card)).length}`
            )

            for (let round = 0; round < MAX_CARDS_PER_RUN; round++) {
                this.bot.signal.throwIfAborted()
                const card = cards.find(item => this.isActionable(item) && !attempted.has(item.key))
                if (!card) break
                attempted.add(card.key)
                processed++
                this.bot.logger.debug(
                    this.bot.isMobile,
                    LOG_TAG,
                    `Clicking Outlook reward card | index=${processed} | title=${JSON.stringify(card.title)}` +
                        ` | points=${card.points} | destination=${card.destination || 'none'}`
                )
                await this.visitCard(panel, card)

                const restored = await this.ensurePanelReady(panel, mailboxPage)
                if (!restored) {
                    this.bot.logger.warn(this.bot.isMobile, LOG_TAG, 'Outlook Rewards panel could not be reopened')
                    break
                }
                panel = restored
                cards = await this.readCards(panel.page)
            }

            const remaining = cards.filter(card => this.isActionable(card)).length
            const finalPoints = await this.readBalance(initialPoints)
            const gained = pointDelta(initialPoints, finalPoints)
            const allComplete = cards.length > 0 && cards.every(card => card.complete)
            const summary =
                `Outlook Rewards finished | source=${panel.source} | processed=${processed}` +
                ` | cards=${cards.length} | remaining=${remaining} | allComplete=${allComplete}` +
                ` | pointsGained=${gained ?? 'unknown'} | currentBalance=${finalPoints ?? 'unknown'}`

            if (processed === 0) {
                this.bot.logger.info(this.bot.isMobile, LOG_TAG, summary)
                if (initialCards.length === 0) return activityResult('skipped', 'offer-not-present')
                if (allComplete || cards.every(card => card.complete))
                    return activityResult('skipped', 'already-complete')
                return activityResult('skipped', 'offer-locked')
            }

            if ((gained !== null && gained > 0) || allComplete || (remaining === 0 && cards.length > 0)) {
                this.bot.logger.success(this.bot.isMobile, LOG_TAG, summary)
                return activityResult('confirmed', 'outlook-rewards-complete', undefined, gained)
            }

            this.bot.logger.warn(this.bot.isMobile, LOG_TAG, summary)
            return activityResult('unconfirmed', 'outlook-rewards-incomplete', undefined, gained)
        } catch (error) {
            this.bot.signal.throwIfAborted()
            this.bot.logger.error(
                this.bot.isMobile,
                LOG_TAG,
                `Outlook Rewards task failed | ${this.errorMessage(error)}`
            )
            return activityFailure(error)
        } finally {
            try {
                await task?.close()
            } catch {
                // Ignore cleanup failures
            }
            try {
                for (const page of source.context().pages()) {
                    if (initialPages.has(page) || page.isClosed()) continue
                    await page.close().catch(() => undefined)
                }
            } catch {
                // Ignore cleanup failures
            }
        }
    }

    private isActionable(card: OutlookRewardCard): boolean {
        return !card.complete && !card.disabled
    }

    private async readBalance(initialPoints: number): Promise<number | null> {
        let balance: number | null = null
        for (let attempt = 0; attempt < 3; attempt++) {
            if (attempt) await this.bot.utils.wait(2000)
            try {
                const latest = await this.bot.rewards.getDashboardData()
                const current = latest.dashboard.userStatus.availablePoints
                balance = balance === null ? current : Math.max(balance, current)
                if (balance > initialPoints) break
            } catch (error) {
                this.bot.logger.debug(
                    this.bot.isMobile,
                    LOG_TAG,
                    `Balance refresh unavailable | attempt=${attempt + 1}/3 | ${this.errorMessage(error)}`
                )
            }
        }
        return balance
    }

    private async openMailbox(page: Page): Promise<MailboxOpenResult> {
        const navigation = browserTimeout(this.bot, 'navigation')
        try {
            const response = await page.goto(OUTLOOK_MAIL_URL, { waitUntil: 'domcontentloaded', timeout: navigation })
            this.bot.logger.debug(
                this.bot.isMobile,
                LOG_TAG,
                `Outlook mailbox navigation | status=${response?.status() ?? 'none'} | url=${page.url()}`
            )
        } catch (error) {
            this.bot.signal.throwIfAborted()
            this.bot.logger.debug(
                this.bot.isMobile,
                LOG_TAG,
                `Outlook mailbox navigation failed | ${this.errorMessage(error)}`
            )
        }

        const deadline = Date.now() + navigation
        let loginSince: number | null = null
        while (Date.now() < deadline) {
            this.bot.signal.throwIfAborted()
            const current = this.parseUrl(page.url())
            if (current && OUTLOOK_HOST_PATTERN.test(current.hostname) && /\/mail/i.test(current.pathname)) {
                await page
                    .waitForLoadState('domcontentloaded', { timeout: browserTimeout(this.bot, 'optional') })
                    .catch(() => undefined)
                await this.bot.browser.utils.dismissMessages(page).catch(() => undefined)
                await this.waitForMailShell(page)
                this.bot.logger.info(this.bot.isMobile, LOG_TAG, `Outlook mailbox loaded | url=${page.url()}`)
                return { ok: true, reason: 'outlook-mailbox-ready', url: page.url() }
            }
            if (current && OUTLOOK_LOGIN_HOST_PATTERN.test(current.hostname)) {
                loginSince ??= Date.now()
                await this.bot.browser.utils.dismissMessages(page).catch(() => undefined)
                if (Date.now() - loginSince > LOGIN_STALL_MS) {
                    const stalled = await page
                        .locator('input[type="password"]:visible, #passwordEntry:visible, input[name="passwd"]:visible')
                        .first()
                        .isVisible()
                        .catch(() => false)
                    if (stalled) {
                        return { ok: false, reason: 'outlook-login-required', url: page.url() }
                    }
                }
            } else {
                loginSince = null
            }
            await this.bot.utils.wait(PANEL_POLL_INTERVAL_MS)
        }

        const current = this.parseUrl(page.url())
        if (current && OUTLOOK_LOGIN_HOST_PATTERN.test(current.hostname)) {
            return { ok: false, reason: 'outlook-login-required', url: page.url() }
        }
        return { ok: false, reason: 'outlook-mailbox-unavailable', url: page.url() }
    }

    private async waitForMailShell(page: Page): Promise<void> {
        await page
            .locator('[role="main"], #app, [data-automationid="MailRoot"], [class*="mailList" i], [data-app-section]')
            .first()
            .waitFor({ state: 'attached', timeout: browserTimeout(this.bot, 'optional') })
            .catch(() => undefined)
        await this.bot.utils.wait(1500)
    }

    private async openPanel(mailboxPage: Page): Promise<PanelLocation | null> {
        if (!this.isOutlookMailUrl(mailboxPage.url())) {
            const mailbox = await this.openMailbox(mailboxPage)
            if (!mailbox.ok) {
                this.bot.logger.debug(
                    this.bot.isMobile,
                    LOG_TAG,
                    `Outlook mailbox not ready before opening the Rewards panel | reason=${mailbox.reason} | url=${mailbox.url}`
                )
            }
        }

        const entry = await this.findRewardsEntry(mailboxPage).catch(() => null)
        if (entry) {
            const beforePages = new Set(mailboxPage.context().pages())
            try {
                await ghostClick(mailboxPage, entry, browserTimeout(this.bot), this.bot.signal, { scroll: 'direct' })
                this.bot.logger.debug(this.bot.isMobile, LOG_TAG, 'Clicked the Outlook Rewards entry')
            } catch (error) {
                this.bot.signal.throwIfAborted()
                this.bot.logger.debug(
                    this.bot.isMobile,
                    LOG_TAG,
                    `Outlook Rewards entry click failed | ${this.errorMessage(error)}`
                )
            }
            const opened = await this.waitForPanelAfterEntry(mailboxPage, beforePages)
            if (opened) return opened
        } else {
            this.bot.logger.debug(this.bot.isMobile, LOG_TAG, 'Outlook Rewards entry was not found in the mailbox UI')
        }

        const routes: Array<{ url: string; source: PanelSource }> = [
            ...OUTLOOK_REWARDS_ROUTES.map(url => ({ url, source: 'outlook-route' as const })),
            { url: OUTLOOK_FLYOUT_URL, source: 'bing-flyout' },
            { url: URLs.rewards.earn, source: 'rewards-earn' }
        ]
        for (const route of routes) {
            const panel = await this.tryDirectPanel(mailboxPage, route.url, route.source)
            if (panel) return panel
        }
        return null
    }

    private async tryDirectPanel(page: Page, url: string, source: PanelSource): Promise<PanelLocation | null> {
        try {
            const response = await page.goto(url, {
                waitUntil: 'domcontentloaded',
                timeout: browserTimeout(this.bot, 'navigation')
            })
            this.bot.logger.debug(
                this.bot.isMobile,
                LOG_TAG,
                `Opened Rewards panel URL | source=${source} | status=${response?.status() ?? 'none'} | url=${page.url()}`
            )
        } catch (error) {
            this.bot.signal.throwIfAborted()
            this.bot.logger.debug(
                this.bot.isMobile,
                LOG_TAG,
                `Rewards panel URL failed | source=${source} | url=${url} | ${this.errorMessage(error)}`
            )
            return null
        }
        const deadline = Date.now() + Math.min(browserTimeout(this.bot), 15000)
        while (Date.now() < deadline) {
            this.bot.signal.throwIfAborted()
            if (await this.hasPanelContent(page)) return { page, source }
            await this.bot.utils.wait(PANEL_POLL_INTERVAL_MS)
        }
        return null
    }

    private async waitForPanelAfterEntry(mailboxPage: Page, beforePages: Set<Page>): Promise<PanelLocation | null> {
        const deadline = Date.now() + Math.min(browserTimeout(this.bot), 25000)
        while (Date.now() < deadline) {
            this.bot.signal.throwIfAborted()
            const opened = mailboxPage
                .context()
                .pages()
                .filter(page => !beforePages.has(page) && !page.isClosed())
            for (const page of opened) {
                await page
                    .waitForLoadState('domcontentloaded', { timeout: browserTimeout(this.bot, 'optional') })
                    .catch(() => undefined)
                await this.bot.browser.utils.dismissMessages(page).catch(() => undefined)
                if (await this.hasPanelContent(page)) {
                    this.bot.logger.debug(
                        this.bot.isMobile,
                        LOG_TAG,
                        `Outlook Rewards panel opened in a new page | url=${page.url()}`
                    )
                    return { page, source: 'outlook-entry' }
                }
            }
            if (await this.hasPanelContent(mailboxPage)) {
                this.bot.logger.debug(
                    this.bot.isMobile,
                    LOG_TAG,
                    `Outlook Rewards panel opened in the mailbox page | url=${mailboxPage.url()}`
                )
                return { page: mailboxPage, source: 'outlook-entry' }
            }
            await this.bot.utils.wait(PANEL_POLL_INTERVAL_MS)
        }
        const opened = mailboxPage
            .context()
            .pages()
            .filter(page => !beforePages.has(page) && !page.isClosed())
        const page = opened[0]
        if (page) {
            this.bot.logger.debug(
                this.bot.isMobile,
                LOG_TAG,
                `Outlook Rewards entry opened a page without confirmed rewards content | url=${page.url()}`
            )
            return { page, source: 'outlook-entry' }
        }
        return null
    }

    private async ensurePanelReady(state: PanelLocation, mailboxPage: Page): Promise<PanelLocation | null> {
        if (!state.page.isClosed() && (await this.hasPanelContent(state.page))) return state
        if (!state.page.isClosed() && state.page !== mailboxPage) {
            await state.page
                .goBack({ waitUntil: 'domcontentloaded', timeout: browserTimeout(this.bot, 'navigation') })
                .catch(() => undefined)
            await this.bot.utils.wait(1000)
            if (await this.hasPanelContent(state.page)) return state
            await state.page.close().catch(() => undefined)
        }
        const reopened = await this.openPanel(mailboxPage)
        if (reopened) {
            this.bot.logger.debug(
                this.bot.isMobile,
                LOG_TAG,
                `Outlook Rewards panel reopened | source=${reopened.source} | url=${reopened.page.url()}`
            )
        }
        return reopened
    }

    private async visitCard(state: PanelLocation, card: OutlookRewardCard): Promise<void> {
        const panelPage = state.page
        const context = panelPage.context()
        const beforePages = new Set(context.pages())
        const beforeUrl = panelPage.url()
        await ghostClick(panelPage, card.control, browserTimeout(this.bot), this.bot.signal, { scroll: 'direct' })

        const deadline = Date.now() + Math.min(browserTimeout(this.bot, 'optional'), 8000)
        let destinationPage: Page | null = null
        while (Date.now() < deadline) {
            this.bot.signal.throwIfAborted()
            const fresh = context.pages().filter(page => !beforePages.has(page) && !page.isClosed())
            const popup = fresh[0]
            if (popup) {
                destinationPage = popup
                break
            }
            if (panelPage.url() !== beforeUrl) {
                destinationPage = panelPage
                break
            }
            await this.bot.utils.wait(250)
        }

        const visit = this.bot.config.searchSettings.searchResultVisitTime
        const dwell = this.bot.utils.randomDelay(visit, visit)
        try {
            if (destinationPage) {
                await destinationPage
                    .waitForLoadState('domcontentloaded', { timeout: browserTimeout(this.bot, 'navigation') })
                    .catch(() => undefined)
                await this.bot.browser.utils.dismissMessages(destinationPage).catch(() => undefined)
                this.bot.logger.debug(
                    this.bot.isMobile,
                    LOG_TAG,
                    `Outlook reward destination opened | url=${destinationPage.url()} | dwellMs=${dwell}`
                )
            } else {
                this.bot.logger.debug(
                    this.bot.isMobile,
                    LOG_TAG,
                    `Outlook reward card click did not open a destination | dwellMs=${dwell}`
                )
            }
            await this.bot.utils.wait(dwell)
        } finally {
            for (const page of context.pages()) {
                if (beforePages.has(page) || page.isClosed()) continue
                await page.close().catch(() => undefined)
            }
        }
    }

    private async readCards(page: Page): Promise<OutlookRewardCard[]> {
        const cards: OutlookRewardCard[] = []
        const seen = new Set<string>()
        for (const frame of page.frames()) {
            const extracted = await this.extractFrameCards(frame).catch(error => {
                this.bot.signal.throwIfAborted()
                this.bot.logger.debug(
                    this.bot.isMobile,
                    LOG_TAG,
                    `Frame card extraction failed | url=${frame.url()} | ${this.errorMessage(error)}`
                )
                return [] as ExtractedCard[]
            })
            for (const item of extracted) {
                const key = `${item.title}|${item.destination}|${item.points}`
                if (seen.has(key)) continue
                seen.add(key)
                cards.push({
                    ...item,
                    key,
                    frame,
                    control: frame.locator(`[${CARD_KEY_ATTRIBUTE}="${item.token}"]`).first()
                })
            }
        }
        return cards
    }

    private extractFrameCards(frame: Frame): Promise<ExtractedCard[]> {
        return frame.evaluate(
            ({ cardAttribute, entryAttribute }: { cardAttribute: string; entryAttribute: string }) => {
                const clean = (value: string | null | undefined): string =>
                    (value ?? '')
                        .replace(/[\u200b-\u200d\ufeff]/g, '')
                        .replace(/\s+/g, ' ')
                        .trim()
                const visible = (element: Element): boolean => {
                    const style = getComputedStyle(element)
                    if (style.visibility === 'hidden' || style.display === 'none') return false
                    const rect = element.getBoundingClientRect()
                    return rect.width > 1 && rect.height > 1
                }
                for (const marked of document.querySelectorAll(`[${cardAttribute}]`)) {
                    marked.removeAttribute(cardAttribute)
                }

                let container: ParentNode = document
                const flyout = document.querySelector('#bingRewards')
                if (flyout) {
                    container = flyout
                } else {
                    const link = [...document.querySelectorAll('a[href]')].find(anchor =>
                        /rewards\.bing\.com|bing\.com\/rewards|\/earn\/quest\//i.test(anchor.getAttribute('href') ?? '')
                    )
                    if (link) {
                        let chosen: Element | null = null
                        for (
                            let node: Element | null = link;
                            node && node !== document.documentElement;
                            node = node.parentElement
                        ) {
                            const role = node.getAttribute('role') ?? ''
                            const className = typeof node.className === 'string' ? node.className : ''
                            if (
                                role === 'dialog' ||
                                node.getAttribute('aria-modal') === 'true' ||
                                getComputedStyle(node).position === 'fixed' ||
                                /flyout|panel|drawer|popup|popover/i.test(className)
                            ) {
                                chosen = node
                            }
                        }
                        container = chosen ?? document.body ?? document
                    }
                }

                const results: Array<{
                    token: string
                    title: string
                    destination: string
                    points: number
                    complete: boolean
                    disabled: boolean
                }> = []
                const seen = new Set<string>()
                const controls = container.querySelectorAll(
                    'a[href], button, [role="button"], [role="link"], [role="menuitem"]'
                )
                controls.forEach(element => {
                    if (!(element instanceof HTMLElement)) return
                    if (element.closest(`[${entryAttribute}]`)) return
                    if (!visible(element)) return
                    const card =
                        element.closest('.promo_cont, [data-offertype], li, article, [role="listitem"]') ?? element
                    const text = clean(element.textContent)
                    const body = clean(card.textContent)
                    const aria = clean(element.getAttribute('aria-label'))
                    const heading = card.querySelector(
                        '.promo-title, .text-globalBody2Strong, .c-heading-3, h2, h3, h4'
                    )
                    const badge = card.querySelector('.rounded-cornerCircular p.text-metadata, .point_cont .point')
                    let points = Number(clean(badge?.textContent).replace(/[^0-9]/g, '')) || 0
                    if (!points) {
                        const match =
                            text.match(/(\d[\d,\s]*)\s*(?:points?\b|pts?\b|积分|分)/i) ??
                            body.match(/(\d[\d,\s]*)\s*(?:points?\b|pts?\b|积分|分)/i)
                        const digits = match?.[1]?.replace(/[^0-9]/g, '') ?? ''
                        if (digits) points = Number(digits) || 0
                    }
                    const hrefElement = element.closest('a[href]') ?? element.querySelector('a[href]')
                    const destination = clean(element.getAttribute('href') ?? hrefElement?.getAttribute('href') ?? '')
                    const rewardLink = /rewards\.bing\.com|bing\.com\/rewards|\/earn\/quest\//i.test(destination)
                    if (!points && !rewardLink) return
                    const complete =
                        Boolean(card.querySelector('.bg-statusSuccessRewardsBg, [class*="statusSuccess" i]')) ||
                        /(?:\bcompleted\b|\balready earned\b|已领取|已完成|已获得)/i.test(
                            `${aria} ${body}`.slice(0, 400)
                        )
                    const disabled = Boolean(
                        element.matches(':disabled') ||
                        element.closest('[aria-disabled="true"], [inert], [data-disabled]') ||
                        card.querySelector('.locked_point, .locked_level_required_text, #locked_level_required_text')
                    )
                    const title = clean(heading?.textContent) || aria || text.slice(0, 120)
                    if (!title) return
                    const key = `${title}|${destination}|${points}`
                    if (seen.has(key)) return
                    seen.add(key)
                    element.setAttribute(cardAttribute, String(results.length))
                    results.push({
                        token: String(results.length),
                        title,
                        destination,
                        points,
                        complete,
                        disabled
                    })
                })
                return results
            },
            { cardAttribute: CARD_KEY_ATTRIBUTE, entryAttribute: ENTRY_KEY_ATTRIBUTE }
        )
    }

    private async findRewardsEntry(page: Page): Promise<Locator | null> {
        const found = await page.evaluate((entryAttribute: string) => {
            const clean = (value: string | null | undefined): string =>
                (value ?? '')
                    .replace(/[\u200b-\u200d\ufeff]/g, '')
                    .replace(/\s+/g, ' ')
                    .trim()
            const visible = (element: Element): boolean => {
                const style = getComputedStyle(element)
                if (style.visibility === 'hidden' || style.display === 'none') return false
                const rect = element.getBoundingClientRect()
                return rect.width > 1 && rect.height > 1
            }
            for (const marked of document.querySelectorAll(`[${entryAttribute}]`)) {
                marked.removeAttribute(entryAttribute)
            }
            const candidates = new Set<Element>()
            const labelSelectors = [
                '[aria-label*="rewards" i]',
                '[title*="rewards" i]',
                '[data-automationid*="reward" i]',
                '[id*="reward" i]',
                '[class*="reward" i]',
                'a[href*="reward" i]',
                '[aria-label*="奖励"]',
                '[title*="奖励"]'
            ]
            for (const selector of labelSelectors) {
                for (const element of document.querySelectorAll(selector)) {
                    if (visible(element)) candidates.add(element)
                }
            }
            for (const element of document.querySelectorAll(
                'button, a, [role="button"], [role="link"], [role="menuitem"], span, div'
            )) {
                const text = clean(element.textContent)
                if (
                    text.length > 0 &&
                    text.length <= 24 &&
                    /^(?:microsoft\s+)?rewards$|^奖励$|^微软奖励$/i.test(text) &&
                    visible(element)
                ) {
                    candidates.add(element)
                }
            }
            let best: Element | null = null
            let bestScore = 0
            for (const element of candidates) {
                const aria = clean(element.getAttribute('aria-label'))
                const title = clean(element.getAttribute('title'))
                const text = clean(element.textContent)
                const tag = element.tagName.toLowerCase()
                const role = (element.getAttribute('role') ?? '').toLowerCase()
                let score = 2
                if (
                    /^(?:microsoft\s+)?rewards$|^奖励$|^微软奖励$/i.test(text) ||
                    /^(?:microsoft\s+)?rewards$/i.test(aria)
                ) {
                    score += 3
                }
                if (tag === 'button' || tag === 'a' || role === 'button' || role === 'link' || role === 'menuitem') {
                    score += 2
                }
                if (element.closest('header, [role="banner"], [role="navigation"], nav')) score += 2
                if (/rewards/i.test(element.getAttribute('href') ?? '')) score += 2
                if (/reward/i.test(`${element.id ?? ''} ${element.getAttribute('data-automationid') ?? ''}`)) score += 1
                if (/rewards|奖励/i.test(`${aria} ${title} ${text}`.slice(0, 60))) score += 1
                if (score > bestScore) {
                    best = element
                    bestScore = score
                }
            }
            if (!best) return { found: false, score: 0, label: '', tag: '' }
            best.setAttribute(entryAttribute, 'best')
            return {
                found: true,
                score: bestScore,
                label: clean(best.getAttribute('aria-label') || best.getAttribute('title') || best.textContent).slice(
                    0,
                    120
                ),
                tag: best.tagName.toLowerCase()
            }
        }, ENTRY_KEY_ATTRIBUTE)

        if (!found.found) return null
        this.bot.logger.debug(
            this.bot.isMobile,
            LOG_TAG,
            `Outlook Rewards entry found | score=${found.score} | tag=${found.tag} | label=${JSON.stringify(found.label)}`
        )
        return page.locator(`[${ENTRY_KEY_ATTRIBUTE}="best"]`).first()
    }

    private async hasPanelContent(page: Page): Promise<boolean> {
        for (const frame of page.frames()) {
            if (await this.frameHasPanelContent(frame)) return true
        }
        return false
    }

    private async frameHasPanelContent(frame: Frame): Promise<boolean> {
        try {
            return await frame.evaluate(() => {
                if (document.querySelector('#bingRewards a[href]')) return true
                for (const anchor of document.querySelectorAll('a[href]')) {
                    if (
                        /rewards\.bing\.com|bing\.com\/rewards|\/earn\/quest\//i.test(anchor.getAttribute('href') ?? '')
                    ) {
                        return true
                    }
                }
                for (const iframe of document.querySelectorAll('iframe[src]')) {
                    if (/rewards/i.test(iframe.getAttribute('src') ?? '')) return true
                }
                for (const panel of document.querySelectorAll(
                    '[role="dialog"], [aria-modal="true"], [class*="flyout" i], [class*="panel" i]'
                )) {
                    const text = panel instanceof HTMLElement ? (panel.innerText ?? '') : ''
                    if (
                        /(?:daily\s*set|more\s*activities|每日任务|更多活动)/i.test(text) &&
                        /(?:points?|积分)/i.test(text)
                    ) {
                        return true
                    }
                }
                return false
            })
        } catch {
            return false
        }
    }

    private isOutlookMailUrl(raw: string): boolean {
        const url = this.parseUrl(raw)
        return Boolean(url && OUTLOOK_HOST_PATTERN.test(url.hostname) && /\/mail/i.test(url.pathname))
    }

    private parseUrl(raw: string): URL | null {
        try {
            return new URL(raw)
        } catch {
            return null
        }
    }

    private errorMessage(error: unknown): string {
        return error instanceof Error ? error.message : String(error)
    }
}
