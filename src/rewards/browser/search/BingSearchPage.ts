import type { Page } from 'patchright'
import { browserTimeout } from '../../../browser/BrowserTiming'
import { isBrowserPageCrashed, isBrowserPageCrashError } from '../../../browser/BrowserPageHealth'
import { URLs } from '../../../constants/urls'
import { BaseActivity } from '../../shared/activities/BaseActivity'
import {
    BingSearchBlockedError,
    bingSearchBlockReason,
    bingSearchBox,
    humanPreFocusPauseMs,
    humanType,
    submitSearch
} from './HumanTyping'

const MAX_QUERY_ATTEMPTS = 5
const SEARCH_SUBMIT_TIMEOUT_MS = 20000

function assertSearchNotBlocked(page: Page, status?: number): void {
    const reason = bingSearchBlockReason(page.url())
    if (reason) throw new BingSearchBlockedError(reason)
    if (status !== undefined && [401, 403, 429].includes(status))
        throw new BingSearchBlockedError(`Bing search returned HTTP ${status}`)
}

export class BingSearchPage extends BaseActivity {
    async submit(
        page: Page,
        query: string,
        context = 'SEARCH-BING',
        isMobile = this.bot.isMobile,
        maxAttempts = MAX_QUERY_ATTEMPTS,
        replaceCrashedPage?: () => Promise<Page>
    ): Promise<Page> {
        for (let attempt = 1; attempt <= maxAttempts; attempt++) {
            this.bot.signal.throwIfAborted()
            try {
                if (isBrowserPageCrashed(page)) {
                    if (!replaceCrashedPage) throw new Error('Bing search page crashed')
                    page = await replaceCrashedPage()
                }
                await this.prepare(page)
                await this.bot.utils.wait(humanPreFocusPauseMs())
                const searchBox = await humanType(page, query, browserTimeout(this.bot), this.bot.signal)
                await submitSearch(
                    page,
                    query,
                    searchBox,
                    Math.min(browserTimeout(this.bot), SEARCH_SUBMIT_TIMEOUT_MS),
                    this.bot.signal
                )
                return page
            } catch (error) {
                this.bot.signal.throwIfAborted()
                if (error instanceof BingSearchBlockedError) throw error
                const crashed = isBrowserPageCrashed(page) || isBrowserPageCrashError(error)
                if (!crashed && !page.isClosed()) assertSearchNotBlocked(page)
                const retry = attempt < maxAttempts && !page.isClosed() && (!crashed || Boolean(replaceCrashedPage))
                const message = (error instanceof Error ? error.message : String(error)).split(/\r?\n/)[0]
                const recovery = crashed ? 'replacing crashed Bing tab' : 'reloading Bing'
                this.bot.logger.warn(
                    isMobile,
                    context,
                    `搜索尝试 ${attempt}/${maxAttempts} 失败${retry ? `; ${recovery} before retry` : ''}` +
                        ` | query=${JSON.stringify(query)} | ${message}`
                )
                this.bot.logger.debug(isMobile, 'SEARCH-DETAIL', error instanceof Error ? error : String(error))
                if (!retry) {
                    const failure = new Error(
                        `Bing search failed after ${attempt} attempt(s) | query=${JSON.stringify(query)} | ${message}`,
                        { cause: error }
                    )
                    if (error instanceof Error) failure.name = error.name
                    throw failure
                }

                if (crashed && replaceCrashedPage) page = await replaceCrashedPage()
                else
                    await this.recover(page).catch(recoveryError => {
                        this.bot.signal.throwIfAborted()
                        if (page.isClosed() || recoveryError instanceof BingSearchBlockedError) throw recoveryError
                        this.bot.logger.debug(
                            isMobile,
                            'SEARCH-DETAIL',
                            recoveryError instanceof Error ? recoveryError : String(recoveryError)
                        )
                    })
                await this.bot.utils.wait(2000)
            }
        }
        throw new Error('No Bing search attempt was available')
    }

    private async prepare(page: Page): Promise<void> {
        await page.bringToFront()
        assertSearchNotBlocked(page)
        const current = new URL(page.url())
        if (current.origin !== URLs.bing.origin || !['/', '/search'].includes(current.pathname)) {
            await this.open(page)
        }
        assertSearchNotBlocked(page)
        await this.bot.browser.utils.dismissMessages(page)
        assertSearchNotBlocked(page)
        await bingSearchBox(page).waitFor({ state: 'visible', timeout: browserTimeout(this.bot) })
    }

    private async recover(page: Page): Promise<void> {
        this.bot.signal.throwIfAborted()
        if (new URL(page.url()).origin !== URLs.bing.origin) {
            await this.open(page)
            return
        }
        try {
            const response = await page.reload({
                waitUntil: 'domcontentloaded',
                timeout: Math.min(browserTimeout(this.bot, 'navigation'), SEARCH_SUBMIT_TIMEOUT_MS)
            })
            assertSearchNotBlocked(page, response?.status())
        } catch (error) {
            this.bot.signal.throwIfAborted()
            if (page.isClosed() || error instanceof BingSearchBlockedError) throw error
            this.bot.logger.debug(this.bot.isMobile, 'SEARCH-DETAIL', `Bing reload 失败 | ${String(error)}`)
            await this.open(page)
        }
    }

    async open(page: Page): Promise<void> {
        const response = await page.goto(URLs.bing.origin, {
            waitUntil: 'domcontentloaded',
            timeout: Math.min(browserTimeout(this.bot, 'navigation'), SEARCH_SUBMIT_TIMEOUT_MS)
        })
        assertSearchNotBlocked(page, response?.status())
    }
}
