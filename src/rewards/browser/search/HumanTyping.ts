import { ghostClick } from '../../../browser/GhostClick'
import type { Locator, Page } from 'patchright'
import { URLs } from '../../../constants/urls'

const KEY_DELAY_MS = 70
const PRE_FOCUS_PAUSE_MS = 600

export function bingSearchBox(page: Page): Locator {
    return page.locator('#sb_form_q:visible:not([disabled]):not([readonly])').first()
}

export async function humanType(page: Page, query: string, timeout = 30000, signal?: AbortSignal): Promise<Locator> {
    await page.bringToFront()
    const searchBox = bingSearchBox(page)
    await searchBox.waitFor({ state: 'visible', timeout })
    await ghostClick(page, searchBox, timeout, signal)
    await searchBox.fill('', { timeout })
    await searchBox.pressSequentially(query, { delay: KEY_DELAY_MS, timeout })
    return searchBox
}

export class BingSearchBlockedError extends Error {}

export function bingSearchBlockReason(rawUrl: string): string | undefined {
    const url = new URL(rawUrl)
    if ([URLs.auth.loginLive, URLs.auth.oauthToken].some(value => new URL(value).origin === url.origin))
        return 'Bing redirected to sign-in'
    if (url.origin === URLs.bing.origin && /^\/(?:captcha|challenge|turing)(?:\/|$)/i.test(url.pathname))
        return 'Bing requires an interactive verification'
    return undefined
}

function readSearchState(expected: { origin: string; query: string }) {
    const normalize = (value: string) => value.trim().replace(/\s+/g, ' ').toLowerCase()
    const url = new URL(location.href)
    const results = document.querySelector('#b_results')
    const input = document.querySelector<HTMLInputElement>('#sb_form_q')
    const box = results?.getBoundingClientRect()
    return {
        timeOrigin: performance.timeOrigin,
        signature: results?.textContent ?? '',
        resultsVisible: Boolean(box?.width && box.height && getComputedStyle(results!).visibility === 'visible'),
        queryMatches:
            url.origin === expected.origin &&
            url.pathname === '/search' &&
            normalize(url.searchParams.get('q') ?? '') === expected.query,
        inputMatches: input !== null && normalize(input.value) === expected.query
    }
}

export async function submitSearch(
    page: Page,
    query: string,
    searchBox: Locator,
    timeout = 20000,
    signal?: AbortSignal
): Promise<void> {
    const deadline = Date.now() + timeout
    const remaining = (): number => {
        signal?.throwIfAborted()
        return Math.max(1, deadline - Date.now())
    }
    const expected = { origin: URLs.bing.origin, query: query.trim().replace(/\s+/g, ' ').toLowerCase() }
    const before = await page.evaluate(readSearchState, expected)
    let latest = before
    let blockedStatus: number | undefined
    const onResponse = (response: import('patchright').Response): void => {
        if (![401, 403, 429].includes(response.status())) return
        const request = response.request()
        const url = new URL(response.url())
        if (request.isNavigationRequest() && url.origin === expected.origin && url.pathname === '/search')
            blockedStatus = response.status()
    }
    page.on('response', onResponse)
    try {
        await searchBox.press('Escape', { timeout: remaining() })
        if ((await searchBox.inputValue({ timeout: remaining() })) !== query) {
            await searchBox.fill(query, { timeout: remaining() })
        }
        await searchBox.press('Enter', { timeout: remaining() })
        while (Date.now() < deadline) {
            signal?.throwIfAborted()
            const block = bingSearchBlockReason(page.url())
            if (block || blockedStatus)
                throw new BingSearchBlockedError(block ?? `Bing search returned HTTP ${blockedStatus}`)
            latest = await page.evaluate(readSearchState, expected).catch(() => latest)
            if (
                latest.resultsVisible &&
                latest.queryMatches &&
                (latest.timeOrigin !== before.timeOrigin || latest.signature !== before.signature)
            )
                return
            await new Promise(resolve => setTimeout(resolve, Math.min(200, remaining())))
        }
        throw new Error('Bing search results for the submitted query were not confirmed')
    } catch (error) {
        signal?.throwIfAborted()
        const block = bingSearchBlockReason(page.url())
        if (block || blockedStatus)
            throw new BingSearchBlockedError(block ?? `Bing search returned HTTP ${blockedStatus}`)
        const url = new URL(page.url())
        const surface =
            url.origin === expected.origin && ['/', '/search'].includes(url.pathname) ? url.pathname : 'other'
        const message = error instanceof Error ? error.message.split(/\r?\n/, 1)[0] : 'Search submit failed'
        throw new Error(
            `${message} | surface=${surface} | inputMatches=${latest.inputMatches}` +
                ` | urlQueryMatches=${latest.queryMatches} | resultsVisible=${latest.resultsVisible}` +
                ` | documentChanged=${latest.timeOrigin !== before.timeOrigin}`,
            { cause: error }
        )
    } finally {
        page.off('response', onResponse)
    }
}

export function humanPreFocusPauseMs(): number {
    return PRE_FOCUS_PAUSE_MS
}
