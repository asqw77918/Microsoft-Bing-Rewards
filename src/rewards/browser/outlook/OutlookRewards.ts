import type { Frame, Locator, Page } from 'patchright'
import { BrowserTaskPage } from '../../../browser/BrowserTaskPage'
import { browserTimeout } from '../../../browser/BrowserTiming'
import { activityResult, type ActivityResult } from '../../shared/ActivityResult'
import { BaseActivity } from '../../shared/activities/BaseActivity'

const MAIL = 'https://outlook.live.com/mail/0/'
const ENTRY = 'button#owaRewardsBtn_container, button[aria-label="积分商城"], button[aria-label="Microsoft Rewards"]'
const TAG = 'OUTLOOK-REWARDS'
const MAX_CARDS = 3
const MAX_ATTEMPTS_PER_CARD = 3
const POPUP_SETTLE_MS = 800
const POST_CLICK_WAIT_MS = 2500
const CLICK_HIT_TEST_TIMEOUT_MS = 5000
const CLICK_HIT_TEST_INTERVAL_MS = 250
const CLICK_ACTION_TIMEOUT_MS = 5000
const CARD = 'div.rounded-cornerCardDefault:has(.text-globalBody2Strong):has(.rounded-cornerCircular p.text-metadata)'
const CONTROL = 'a[href], button, [role="button"], [role="link"]'
const DISABLED = '[aria-disabled="true"], [inert], [disabled], [data-disabled], [download]'

interface ExploreGroup {
    panel: Locator
    progress: number | null
    page: Page
    frame: Frame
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
                await this.dismissSettingsPanel(page)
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
                    const hitTarget = await this.waitForCardHitTarget(next.control, current.frame)
                    if (!hitTarget.ready) {
                        this.bot.logger.warn(
                            false,
                            TAG,
                            `任务卡点击点持续被覆盖，跳过本次尝试 | title=${JSON.stringify(next.key)} | blocker=${JSON.stringify(hitTarget.blocker)}`
                        )
                    } else {
                        try {
                            await next.control.click({
                                timeout: Math.min(browserTimeout(this.bot, 'optional'), CLICK_ACTION_TIMEOUT_MS)
                            })
                            await this.bot.utils.wait(POPUP_SETTLE_MS)
                        } catch (error) {
                            this.bot.logger.warn(
                                false,
                                TAG,
                                `Outlook 任务卡点击失败，将按卡片重试上限处理 | title=${JSON.stringify(next.key)} | ${error instanceof Error ? error.message : String(error)}`
                            )
                        }
                    }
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
                const latest = await this.findGroup(current.page, true)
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
            const finalGroup = await this.findGroup(current.page, true)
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
        const context = page.context()
        const entry = page.locator(ENTRY).first()
        const navigation = browserTimeout(this.bot, 'navigation')
        const entryVisible = await entry.waitFor({ state: 'visible', timeout: navigation }).then(
            () => true,
            () => false
        )
        if (!entryVisible) {
            this.bot.logger.warn(false, TAG, `Outlook 积分商城入口未出现 | timeoutMs=${navigation} | url=${page.url()}`)
            return null
        }
        const beforePages = new Set(context.pages())
        const readExpanded = async (): Promise<boolean> =>
            (await entry.getAttribute('aria-expanded', { timeout: 5000 }).catch(() => null)) === 'true'
        let expanded = await readExpanded()
        let clicks = 0
        let lastClick = 0
        const clickEntry = async (): Promise<void> => {
            clicks += 1
            lastClick = Date.now()
            await entry.click({ timeout: navigation }).catch(error => {
                this.bot.logger.debug(
                    false,
                    TAG,
                    `点击 Outlook 积分商城入口失败 | ${error instanceof Error ? error.message : String(error)}`
                )
            })
        }
        if (!expanded) await clickEntry()
        const deadline = Date.now() + Math.max(navigation, 30000)
        while (Date.now() < deadline) {
            this.bot.signal.throwIfAborted()
            const pages = [
                page,
                ...context.pages().filter(candidate => !beforePages.has(candidate) && !candidate.isClosed())
            ]
            for (const candidate of pages) {
                const group = await this.findGroup(candidate, true)
                if (group) return group
            }
            if (!expanded) {
                expanded = await readExpanded()
                if (!expanded && clicks < 3 && Date.now() - lastClick > 5000) await clickEntry()
            }
            await this.bot.utils.wait(250)
        }
        const frames = [
            page,
            ...context.pages().filter(candidate => !beforePages.has(candidate) && !candidate.isClosed())
        ].flatMap(candidate => candidate.frames().map(frame => frame.url()))
        this.bot.logger.warn(
            false,
            TAG,
            `Outlook Rewards 面板未出现 | expanded=${expanded} | clicks=${clicks} | url=${page.url()}` +
                ` | frames=${JSON.stringify(frames.slice(0, 12))}`
        )
        return null
    }

    private async findGroup(page: Page, expand = false): Promise<ExploreGroup | null> {
        for (const frame of page.frames()) {
            const group = await this.findGroupInFrame(frame, expand)
            if (group) return group
        }
        return null
    }

    private async findGroupInFrame(frame: Frame, expand: boolean): Promise<ExploreGroup | null> {
        let candidates: Array<{ id: string; expanded: boolean; percent: number | null }>
        try {
            candidates = await frame.evaluate(() => {
                const visible = (element: Element): boolean => {
                    const style = getComputedStyle(element)
                    if (style.visibility === 'hidden' || style.display === 'none') return false
                    const rect = element.getBoundingClientRect()
                    return rect.width > 1 && rect.height > 1
                }
                const clean = (value: string | null | undefined): string =>
                    (value ?? '')
                        .replace(/[\u200b-\u200d\ufeff]/g, '')
                        .replace(/\s+/g, ' ')
                        .trim()
                const found: Array<{ id: string; expanded: boolean; percent: number | null }> = []
                const toggles = [
                    ...document.querySelectorAll(
                        'button[aria-controls][aria-expanded], button[slot="trigger"][aria-controls]'
                    )
                ].filter(visible)
                for (const toggle of toggles) {
                    const id = toggle.getAttribute('aria-controls') ?? ''
                    if (!/^[\w:-]+$/.test(id)) continue
                    if (!document.getElementById(id)) continue
                    const label = clean(toggle.getAttribute('aria-label') || toggle.textContent)
                    let heading = ''
                    let scope: Element | null = toggle.parentElement
                    for (let depth = 0; scope && depth < 6; depth++, scope = scope.parentElement) {
                        const headingElement = [...scope.querySelectorAll('h1,h2,h3,h4')].find(element =>
                            visible(element)
                        )
                        if (headingElement) {
                            heading = clean(headingElement.textContent)
                            break
                        }
                    }
                    if (!/outlook/i.test(label) && !/outlook/i.test(heading)) continue
                    let percent: number | null = null
                    let row: Element | null = toggle.parentElement
                    for (let depth = 0; row && depth < 6; depth++, row = row.parentElement) {
                        const progress = row.querySelector('[role="progressbar"]')
                        if (progress) {
                            const now = Number(progress.getAttribute('aria-valuenow'))
                            const maximum = Number(progress.getAttribute('aria-valuemax'))
                            if (Number.isFinite(now) && maximum === 100) percent = now
                            break
                        }
                    }
                    found.push({ id, expanded: toggle.getAttribute('aria-expanded') === 'true', percent })
                }
                return found
            })
        } catch {
            return null
        }
        const info = candidates.find(candidate => candidate.percent !== null) ?? candidates[0]
        if (!info) return null
        const panel = frame.locator(`[id=${JSON.stringify(info.id)}]`)
        const toggle = frame.locator(`button[aria-controls=${JSON.stringify(info.id)}]`).first()
        if (!info.expanded && expand) {
            await toggle.click({ timeout: browserTimeout(this.bot, 'optional') }).catch(() => undefined)
            await this.bot.utils.wait(500)
        }
        if (info.percent !== 100) {
            const visible = await panel.isVisible().catch(() => false)
            if (!visible) return null
        }
        return { panel, progress: info.percent, page: frame.page(), frame }
    }

    private async dismissSettingsPanel(page: Page): Promise<void> {
        for (const frame of page.frames()) {
            const settingsOpen = await frame
                .evaluate(() => {
                    const visible = (element: Element): boolean => {
                        const style = getComputedStyle(element)
                        const rect = element.getBoundingClientRect()
                        return (
                            style.display !== 'none' &&
                            style.visibility !== 'hidden' &&
                            rect.width > 1 &&
                            rect.height > 1
                        )
                    }
                    const heading = [...document.querySelectorAll('h1,h2,h3,[role="heading"]')].some(
                        element => visible(element) && /^(?:settings|设置)$/i.test((element.textContent ?? '').trim())
                    )
                    const activeOverlay = [...document.querySelectorAll('#fluent-default-layer-host .ms-Overlay')].some(
                        element => {
                            const style = getComputedStyle(element)
                            return visible(element) && style.pointerEvents !== 'none'
                        }
                    )
                    return heading && activeOverlay
                })
                .catch(() => false)
            if (!settingsOpen) continue

            this.bot.logger.info(false, TAG, '检测到 Outlook 设置任务窗口，按 Escape 返回 Rewards 面板')
            await frame
                .page()
                .keyboard.press('Escape')
                .catch(() => undefined)
            await this.bot.utils.wait(POPUP_SETTLE_MS)
            return
        }
    }

    private async waitForCardHitTarget(control: Locator, frame: Frame): Promise<{ ready: boolean; blocker: string }> {
        const deadline = Date.now() + CLICK_HIT_TEST_TIMEOUT_MS
        let blocker = 'unknown'
        await control.scrollIntoViewIfNeeded({ timeout: browserTimeout(this.bot, 'optional') }).catch(() => undefined)
        while (Date.now() < deadline) {
            this.bot.signal.throwIfAborted()
            const local = await control
                .evaluate(element => {
                    const rect = element.getBoundingClientRect()
                    if (rect.width <= 0 || rect.height <= 0)
                        return { ready: false, blocker: 'target-not-rendered', x: 0, y: 0 }
                    const x = rect.left + rect.width / 2
                    const y = rect.top + rect.height / 2
                    const hit = element.ownerDocument.elementFromPoint(x, y)
                    if (hit === element || (hit !== null && element.contains(hit)))
                        return { ready: true, blocker: 'none', x, y }
                    const identity = (node: Element | null): string => {
                        if (!node) return 'no-hit-target'
                        const classes =
                            typeof node.className === 'string' ? node.className.trim().split(/\s+/).slice(0, 4) : []
                        return [
                            node.tagName.toLowerCase(),
                            node.id ? `#${node.id}` : '',
                            ...classes.map(name => `.${name}`)
                        ]
                            .filter(Boolean)
                            .join('')
                    }
                    return { ready: false, blocker: identity(hit), x, y }
                })
                .catch(() => ({ ready: false, blocker: 'target-detached', x: 0, y: 0 }))
            if (!local.ready) {
                blocker = local.blocker
                await this.bot.utils.wait(CLICK_HIT_TEST_INTERVAL_MS)
                continue
            }

            let point = { x: local.x, y: local.y }
            let child = frame
            let parentBlocked = false
            while (child.parentFrame()) {
                const parent = child.parentFrame()!
                const owner = await child.frameElement().catch(() => null)
                if (!owner) {
                    blocker = 'frame-owner-unavailable'
                    parentBlocked = true
                    break
                }
                const hit = await owner
                    .evaluate((element, childPoint) => {
                        if (!(element instanceof HTMLIFrameElement) || !element.ownerDocument)
                            return { ready: false, blocker: 'frame-owner-not-iframe', x: 0, y: 0 }
                        const rect = element.getBoundingClientRect()
                        const scaleX = rect.width / Math.max(element.offsetWidth, 1)
                        const scaleY = rect.height / Math.max(element.offsetHeight, 1)
                        const x = rect.left + (element.clientLeft + childPoint.x) * scaleX
                        const y = rect.top + (element.clientTop + childPoint.y) * scaleY
                        const node = element.ownerDocument.elementFromPoint(x, y)
                        const ready = node === element
                        const classes =
                            node && typeof node.className === 'string'
                                ? node.className.trim().split(/\s+/).slice(0, 4)
                                : []
                        const blocker = node
                            ? [
                                  node.tagName.toLowerCase(),
                                  node.id ? `#${node.id}` : '',
                                  ...classes.map(name => `.${name}`)
                              ]
                                  .filter(Boolean)
                                  .join('')
                            : 'no-hit-target'
                        return { ready, blocker: ready ? 'none' : blocker, x, y }
                    }, point)
                    .catch(() => ({ ready: false, blocker: 'parent-frame-hit-test-failed', x: 0, y: 0 }))
                if (!hit.ready) {
                    blocker = `${parent === frame.page().mainFrame() ? 'top-frame' : 'parent-frame'}:${hit.blocker}`
                    parentBlocked = true
                    break
                }
                point = { x: hit.x, y: hit.y }
                child = parent
            }
            if (!parentBlocked) return { ready: true, blocker: 'none' }
            await this.bot.utils.wait(CLICK_HIT_TEST_INTERVAL_MS)
        }
        return { ready: false, blocker }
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
