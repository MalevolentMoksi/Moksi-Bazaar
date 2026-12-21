// tests/tweetMirror.test.js
//
// This is the only part of the bot that spends money per request rather than
// per conversation, and it runs unattended on a timer. That inverts what the
// tests are for: the interesting failures here are not "it did not post", they
// are "it posted twice" and "it quietly cost twenty dollars".
//
// So the things pinned below are the ones that cost something when they break:
// the query's parentheses, the spend cap, the claim that survives a deploy
// overlap, and the lookback clamp that stops an outage becoming a flood.

const mockStore = new Map();
const mockClaimed = new Set();

jest.mock('../src/utils/db', () => ({
    getSpeakConfigValue: jest.fn(async (key, fallback = null) => (mockStore.has(key) ? mockStore.get(key) : fallback)),
    setSpeakConfigValue: jest.fn(async (key, value) => { mockStore.set(key, value); }),
    // The real one is an INSERT ... ON CONFLICT DO NOTHING RETURNING, which is
    // exactly a set insert: true the first time, false forever after.
    claimTweet: jest.fn(async id => (mockClaimed.has(id) ? false : (mockClaimed.add(id), true))),
    recordMirrorMessage: jest.fn(async () => {}),
    releaseTweet: jest.fn(async id => { mockClaimed.delete(id); }),
    pruneMirroredTweets: jest.fn(async () => 0),
}));
jest.mock('../src/utils/logger', () => ({
    info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn(),
}));

const mirror = require('../src/utils/tweetMirror');
const {
    buildQuery, normalizeTweet, renderEmbed, runOnce, pollIfDue, readSpend, recordSpend, monthKey, postCapFor,
    CHANNEL_KEY, ENABLED_KEY, ACCOUNTS_KEY, SINCE_KEY, SPEND_KEY, BUDGET_KEY, STYLE_KEY, INTERVAL_KEY, LAST_POLL_KEY,
    MAX_LOOKBACK_MS, COST_PER_CALL_USD, SEARCH_PAGE_SIZE, DEFAULT_INTERVAL_MIN, KEY_ENV,
} = mirror;

let sent;
let client;

beforeEach(() => {
    jest.clearAllMocks();
    mockStore.clear();
    mockClaimed.clear();
    sent = [];
    process.env.TWITTERAPIS_KEY = 'test-key';
    mockStore.set(CHANNEL_KEY, 'chan-1');
    client = {
        channels: {
            fetch: jest.fn(async () => ({
                isTextBased: () => true,
                // Returns a message the way Discord does, since the mirror
                // records its id and may later edit it.
                send: jest.fn(async payload => {
                    sent.push(payload);
                    return { id: `msg-${sent.length}`, edit: jest.fn(async () => {}) };
                }),
                messages: { fetch: jest.fn(async () => ({ embeds: [{}] })) },
            })),
        },
    };
    global.fetch = jest.fn();
});

afterEach(() => {
    delete process.env.TWITTERAPIS_KEY;
    delete process.env.TWITTERAPI_KEY;
    delete global.fetch;
});

/** One tweet in the shape TwitterAPIs documents: snake_case throughout. */
function apiTweet(id, { at = '2026-08-07T12:00:00.000Z', handle = 'HYPEX', text = 'leak', media = null } = {}) {
    return {
        id: String(id),
        text,
        created_at: at,
        author: { id: '1', username: handle, name: handle, profile_image_url: 'https://x/a.jpg' },
        favorite_count: 5,
        retweet_count: 2,
        ...(media ? { extended_entities: { media } } : {}),
    };
}

/** `cursor` is what next_cursor carries; null is "no more pages". */
function respond({ tweets = [], cursor = null, status = 200, body = null } = {}) {
    global.fetch.mockResolvedValueOnce({
        ok: status >= 200 && status < 300,
        status,
        // As a real fetch answers a header that is not there: null, not
        // undefined. Without this the mock hid a retry bug for a release.
        headers: { get: () => null },
        text: async () => body ?? JSON.stringify({ query: 'q', product: 'Latest', tweets, next_cursor: cursor }),
    });
}

const lastQuery = () => decodeURIComponent(new URL(global.fetch.mock.calls[0][0]).searchParams.get('query'));
/** A full page, oldest first by minute, with ids that do not collide across pages. */
const fullPage = (prefix, n = SEARCH_PAGE_SIZE) => Array.from({ length: n }, (_, i) =>
    apiTweet(`${prefix}${i}`, { at: new Date(Date.UTC(2026, 7, 7, 10, i)).toISOString() }));

// ── The query ───────────────────────────────────────────────────────────────

describe('the search query', () => {
    test('groups the accounts so since_time applies to all of them', () => {
        const q = buildQuery(['HYPEX', 'ShiinaBR', 'FNFestival'], 1000);
        // Without the parentheses X reads this as "a OR b OR (c AND since)",
        // so two of the three accounts would ignore the time filter and return
        // their whole recent history on every poll. Every tweet is billed, so
        // that mistake is charged to us every ten minutes, forever.
        expect(q).toContain('(from:HYPEX OR from:ShiinaBR OR from:FNFestival)');
        expect(q.indexOf(')')).toBeLessThan(q.indexOf('since_time:'));
    });

    test('strips a leading @ and excludes replies', () => {
        const q = buildQuery(['@HYPEX'], 5);
        expect(q).toContain('from:HYPEX');
        expect(q).not.toContain('@HYPEX');
        expect(q).toContain('-filter:replies');
    });

    test('since_time is whole seconds, never a float', () => {
        expect(buildQuery(['a'], 1754000000.789)).toContain('since_time:1754000000');
    });
});

// ── Parsing what comes back ─────────────────────────────────────────────────

describe('reading a tweet off a scraped API', () => {
    test('builds the fxtwitter link from the handle and id', () => {
        const t = normalizeTweet(apiTweet('123', { handle: 'ShiinaBR' }));
        expect(t.url).toBe('https://fxtwitter.com/ShiinaBR/status/123');
    });

    test("accepts Twitter's own date format, not just ISO", () => {
        const t = normalizeTweet(apiTweet('1', { at: 'Tue Dec 10 07:00:30 +0000 2024' }));
        expect(new Date(t.atMs).getUTCFullYear()).toBe(2024);
        expect(new Date(t.atMs).getUTCMonth()).toBe(11);
    });

    test('an unreadable date does not lose the post', () => {
        const t = normalizeTweet(apiTweet('1', { at: 'not a date' }));
        expect(t).not.toBeNull();
        expect(Number.isFinite(t.atMs)).toBe(true);
    });

    test('tolerates the legacy and camelCase shapes as well as the documented one', () => {
        // Vendors here die; the next one will not use this one's field names.
        const legacy = normalizeTweet({
            id_str: '9', text: 'x', created_at: '2026-01-01T00:00:00Z',
            user: { screen_name: 'HYPEX' },
        });
        expect(legacy.id).toBe('9');
        expect(legacy.handle).toBe('HYPEX');

        const camel = normalizeTweet({
            id: '8', text: 'x', createdAt: '2026-01-01T00:00:00Z',
            author: { userName: 'ShiinaBR', profilePicture: 'https://x/p.jpg' },
            likeCount: 3, extendedEntities: { media: [{ type: 'photo', media_url_https: 'https://x/c.jpg' }] },
        });
        expect(camel.handle).toBe('ShiinaBR');
        expect(camel.avatar).toBe('https://x/p.jpg');
        expect(camel.likes).toBe(3);
        expect(camel.photo).toBe('https://x/c.jpg');
    });

    test('reads the documented fields: username, profile_image_url, favorite_count', () => {
        const t = normalizeTweet(apiTweet('5', { handle: 'FNFestival' }));
        expect(t.handle).toBe('FNFestival');
        expect(t.avatar).toBe('https://x/a.jpg');
        expect(t.likes).toBe(5);
        expect(t.retweets).toBe(2);
    });

    test('finds media under the top-level media alias too', () => {
        const t = normalizeTweet({ ...apiTweet('6'), media: [{ type: 'photo', media_url_https: 'https://x/m.jpg' }] });
        expect(t.photo).toBe('https://x/m.jpg');
    });

    test('drops anything with no id or no author, rather than posting a broken link', () => {
        expect(normalizeTweet({ text: 'no id', author: { userName: 'a' } })).toBeNull();
        expect(normalizeTweet({ id: '1', text: 'no author' })).toBeNull();
        expect(normalizeTweet(null)).toBeNull();
        expect(normalizeTweet('nonsense')).toBeNull();
    });

    test('finds a photo, and notices a video it cannot show', () => {
        const withPhoto = normalizeTweet(apiTweet('1', {
            media: [{ type: 'photo', media_url_https: 'https://x/p.jpg' }],
        }));
        expect(withPhoto.photo).toBe('https://x/p.jpg');
        expect(withPhoto.hasVideo).toBe(false);

        const withVideo = normalizeTweet(apiTweet('2', { media: [{ type: 'video' }] }));
        expect(withVideo.hasVideo).toBe(true);
        expect(withVideo.photo).toBeNull();
    });

    test('the built-in embed stays inside Discord field limits', () => {
        const t = normalizeTweet(apiTweet('1', { text: 'x'.repeat(9000), handle: 'H'.repeat(40) }));
        const json = renderEmbed(t).toJSON();
        expect(json.description.length).toBeLessThanOrEqual(4096);
        expect(json.author.name.length).toBeLessThanOrEqual(256);
    });
});

// ── Spending ────────────────────────────────────────────────────────────────

describe('spend accounting', () => {
    test('an empty response bills a whole call, because every call is billed', async () => {
        const spend = await recordSpend(0);
        expect(spend.usd).toBeCloseTo(COST_PER_CALL_USD, 8);
        expect(spend.calls).toBe(1);
    });

    test('tweets are counted and never priced: twenty cost what none do', async () => {
        const spend = await recordSpend(20);
        expect(spend.usd).toBeCloseTo(COST_PER_CALL_USD, 8);
        expect(spend.tweets).toBe(20);
    });

    test('a two-page poll books two calls', async () => {
        const spend = await recordSpend(25, { calls: 2 });
        expect(spend.usd).toBeCloseTo(2 * COST_PER_CALL_USD, 8);
        expect(spend.calls).toBe(2);
    });

    test('a new month starts from zero without anyone resetting it', async () => {
        mockStore.set(SPEND_KEY, { month: '2001-01', usd: 19.99, calls: 500, tweets: 40 });
        const spend = await readSpend();
        expect(spend.usd).toBe(0);
        expect(spend.month).toBe(monthKey());
    });

    test('the cap stops the request being made at all', async () => {
        mockStore.set(BUDGET_KEY, 1.0);
        mockStore.set(SPEND_KEY, { month: monthKey(), usd: 1.0, calls: 9999, tweets: 0 });

        const result = await runOnce(client);

        expect(result.skipped).toBe('budget reached');
        // The point of a cap is that it costs nothing to enforce.
        expect(global.fetch).not.toHaveBeenCalled();
    });

    test('spend is recorded even when nothing gets posted', async () => {
        respond({ tweets: [] });
        await runOnce(client);
        expect((await readSpend()).calls).toBe(1);
    });

    // The vendor's usage page is sampled and says so; its balance is exact.
    // The only way to know this panel's arithmetic still matches that balance
    // a year from now is to keep a counter that outlives the month.
    describe('the meter that outlives the month', () => {
        test('dollars accumulate one call at a time', async () => {
            await recordSpend(0);
            await recordSpend(4);
            const spend = await readSpend();
            expect(spend.lifetime.usd).toBeCloseTo(2 * COST_PER_CALL_USD, 8);
        });

        test('a new month zeroes the month and not the meter', async () => {
            mockStore.set(SPEND_KEY, {
                month: '2001-01', usd: 19.99, calls: 500, tweets: 40,
                lifetime: { usd: 1.2345, sinceMs: 1 },
            });
            const spend = await readSpend();
            expect(spend.usd).toBe(0);
            expect(spend.lifetime.usd).toBe(1.2345);
        });

        test("the dead vendor's credit meter is never read as dollars", async () => {
            // 278,445 twitterapi.io credits is $2.78. Read as dollars it would
            // put this panel $278,445 ahead of the new vendor's ledger.
            mockStore.set(SPEND_KEY, {
                month: monthKey(), usd: 0.5395, calls: 2566, tweets: 2640, posted: 1064,
                lifetime: { credits: 278_445, sinceMs: 1 },
            });
            const spend = await readSpend();
            expect(spend.lifetime.usd).toBe(0);
            // This month's spend is real money and still counts against the cap.
            expect(spend.usd).toBe(0.5395);
        });

        test('what was paid for and what was used are counted separately', async () => {
            respond({ tweets: [apiTweet('1'), apiTweet('2')] });
            await runOnce(client);
            const spend = await readSpend();
            expect(spend.tweets).toBe(2);
            expect(spend.posted).toBe(2);
        });
    });
});

describe('reconciling against the vendor ledger', () => {
    /** GET /account/me: dollars, despite the field names. */
    const account = (remaining, used) => global.fetch.mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({
            email: 'someone@example.com', name: 'Someone',
            credits_remaining: remaining,
            ...(used === undefined ? {} : { credits_used: used }),
            total_requests: 1, created_at: '2026-12-19T00:00:00Z',
        }),
    });

    test('asks with a bearer key, and keeps none of the personal fields', async () => {
        account(10.8, 0);
        const out = await mirror.accountBalance('k', { now: 1000 });
        expect(global.fetch.mock.calls[0][0]).toBe('https://api.twitterapis.com/account/me');
        expect(global.fetch.mock.calls[0][1].headers).toEqual({ Authorization: 'Bearer k' });
        expect(JSON.stringify(out)).not.toMatch(/someone|example\.com/);
        expect(JSON.stringify(mockStore.get(mirror.BALANCE_KEY))).not.toMatch(/someone|example\.com/);
    });

    test('the first read only sets the reference point', async () => {
        account(10.8, 0);
        const out = await mirror.accountBalance('k', { now: 1000 });
        expect(out.usd).toBe(10.8);
        expect(out.billed).toBe(0);
        expect(out.counted).toBe(0);
    });

    test('afterwards it compares what they billed with what was counted', async () => {
        account(10.8, 0);
        await mirror.accountBalance('k', { now: 1000 });
        await recordSpend(0);
        await recordSpend(3);
        account(10.7984, 0.0016);
        const out = await mirror.accountBalance('k', { now: 10 * 60_000, force: true });

        expect(out.billed).toBeCloseTo(0.0016, 8);
        expect(out.counted).toBeCloseTo(0.0016, 8);
    });

    test('a top-up changes the balance but not the audit', async () => {
        // credits_used only rises, so money going IN cannot read as a refund.
        account(0.5, 0);
        await mirror.accountBalance('k', { now: 1000 });
        await recordSpend(0);
        account(10.4992, 0.0008);
        const out = await mirror.accountBalance('k', { now: 2000, force: true });

        expect(out.usd).toBe(10.4992);
        expect(out.billed).toBeCloseTo(0.0008, 8);
        expect(out.counted).toBeCloseTo(0.0008, 8);
    });

    test('without credits_used it falls back to the balance, and a top-up moves the reference', async () => {
        account(0.5);
        await mirror.accountBalance('k', { now: 1000 });
        await recordSpend(0);
        account(10.4992);
        const out = await mirror.accountBalance('k', { now: 2000, force: true });

        expect(out.billed).toBe(0);
        expect(out.counted).toBe(0);
    });

    test('a balance it cannot read is no balance, not a zero', async () => {
        global.fetch.mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ something: 'else' }) });
        expect(await mirror.accountBalance('k', { now: 1000 })).toBeNull();
    });

    test('an unreachable vendor keeps the last known number, not a blank', async () => {
        account(5, 1);
        await mirror.accountBalance('k', { now: 1000 });
        global.fetch.mockRejectedValueOnce(new Error('down'));
        const out = await mirror.accountBalance('k', { now: 60 * 60_000, force: true });
        expect(out.usd).toBe(5);
    });

    test('no key means no request', async () => {
        expect(await mirror.accountBalance(null)).toBeNull();
        expect(global.fetch).not.toHaveBeenCalled();
    });

    test('a cached reading costs nothing', async () => {
        account(1, 0);
        await mirror.accountBalance('k', { now: 1000 });
        await mirror.accountBalance('k', { now: 2000 });
        expect(global.fetch).toHaveBeenCalledTimes(1);
    });
});

// ── Not spending ────────────────────────────────────────────────────────────

describe('conditions that must never fire a request', () => {
    test.each([
        ['no API key', () => { delete process.env.TWITTERAPIS_KEY; }, 'no TWITTERAPIS_KEY set'],
        // The dead vendor's key is not a key for this one. Sent here it would
        // earn a 401, and a 401 switches the mirror off.
        ['only the old vendor key', () => {
            delete process.env.TWITTERAPIS_KEY;
            process.env.TWITTERAPI_KEY = 'dead';
        }, 'no TWITTERAPIS_KEY set'],
        ['no channel', () => mockStore.delete(CHANNEL_KEY), 'no channel set'],
        ['switched off', () => mockStore.set(ENABLED_KEY, false), 'disabled'],
        ['no accounts', () => mockStore.set(ACCOUNTS_KEY, []), 'no accounts set'],
    ])('%s', async (_label, setup, reason) => {
        setup();
        const result = await runOnce(client);
        expect(result.skipped).toBe(reason);
        expect(global.fetch).not.toHaveBeenCalled();
    });
});

// ── Posting ─────────────────────────────────────────────────────────────────

describe('what reaches the channel', () => {
    test('finds the tweets whether or not they arrive wrapped in an envelope', async () => {
        // Documented at the root. The last vendor wrapped some endpoints in
        // {status, data, msg}, so that shape is read too.
        respond({ body: JSON.stringify({ tweets: [apiTweet('root')], next_cursor: null }) });
        await runOnce(client);
        expect(sent.map(s => s.content)).toEqual(['https://fxtwitter.com/HYPEX/status/root']);

        sent = [];
        respond({ body: JSON.stringify({ status: 'success', data: { tweets: [apiTweet('wrapped')] }, msg: 'success' }) });
        await runOnce(client);
        expect(sent.map(s => s.content)).toEqual(['https://fxtwitter.com/HYPEX/status/wrapped']);
    });

    test('asks the documented way: bearer key, product=Latest, one combined query', async () => {
        respond({ tweets: [] });
        await runOnce(client);

        const [url, init] = global.fetch.mock.calls[0];
        const parsed = new URL(url);
        expect(parsed.origin + parsed.pathname).toBe('https://api.twitterapis.com/twitter/tweet/advanced_search');
        expect(parsed.searchParams.get('product')).toBe('Latest');
        expect(parsed.searchParams.has('cursor')).toBe(false);
        expect(init.headers).toEqual({ Authorization: 'Bearer test-key' });
    });

    test('posts the fxtwitter link by default, so video plays', async () => {
        respond({ tweets: [apiTweet('1', { handle: 'HYPEX' })] });
        const result = await runOnce(client);

        expect(result.posted).toBe(1);
        expect(sent).toEqual([{ content: 'https://fxtwitter.com/HYPEX/status/1' }]);
    });

    test('builds its own embed when asked to', async () => {
        mockStore.set(STYLE_KEY, 'embed');
        respond({ tweets: [apiTweet('1')] });
        await runOnce(client);

        expect(sent[0].embeds).toHaveLength(1);
        expect(sent[0].content).toBeUndefined();
    });

    test('delivers oldest first, so the channel reads in order', async () => {
        respond({
            tweets: [
                apiTweet('new', { at: '2026-08-07T12:00:00Z' }),
                apiTweet('old', { at: '2026-08-07T10:00:00Z' }),
                apiTweet('mid', { at: '2026-08-07T11:00:00Z' }),
            ],
        });
        await runOnce(client);
        expect(sent.map(s => s.content)).toEqual([
            'https://fxtwitter.com/HYPEX/status/old',
            'https://fxtwitter.com/HYPEX/status/mid',
            'https://fxtwitter.com/HYPEX/status/new',
        ]);
    });

    test('a burst is capped, and what was dropped is reported rather than swallowed', async () => {
        const cap = postCapFor(DEFAULT_INTERVAL_MIN);
        respond({ tweets: fullPage('t', cap + 5) });

        const result = await runOnce(client);

        expect(result.posted).toBe(cap);
        expect(result.dropped).toBe(5);
        // The newest survive the cull, and the oldest five are the ones lost.
        expect(sent[0].content).toContain('/t5');
        expect(sent[sent.length - 1].content).toContain(`/t${cap + 4}`);
        expect(require('../src/utils/logger').warn).toHaveBeenCalled();
    });

    test('the cap grows with the interval, so rarer checks do not lose more', () => {
        // Ten per ten minutes was the old ceiling; it holds per minute now.
        expect(postCapFor(20)).toBe(20);
        expect(postCapFor(30)).toBe(30);
        expect(postCapFor(60)).toBe(60);
        expect(postCapFor(undefined)).toBe(DEFAULT_INTERVAL_MIN);
    });
});

// ── Telling "nothing was missed" from "something was" ───────────────────────
//
// A cursor alone means nothing: the last vendor flagged "more" on nearly every
// response, including ones carrying a single tweet, and believing it produced
// a warning on the first real leak the mirror ever mirrored. A warning that
// fires when nothing is wrong is worse than no warning, because it trains you
// to scroll past the one that matters. Here a cursor also costs money, since
// following one is another billed call.

describe('paging, and what it costs', () => {
    const warn = () => require('../src/utils/logger').warn.mock.calls
        .filter(c => /will not be delivered/.test(c[0]));

    test('a short page with a cursor is the end: one call, no warning', async () => {
        respond({ tweets: [apiTweet('only')], cursor: 'next' });

        const result = await runOnce(client);

        expect(result.posted).toBe(1);
        expect(global.fetch).toHaveBeenCalledTimes(1);
        expect((await readSpend()).calls).toBe(1);
        expect(warn()).toHaveLength(0);
    });

    test('a full page with a cursor is followed, and both calls are booked', async () => {
        respond({ tweets: fullPage('a'), cursor: 'page-2' });
        respond({ tweets: [apiTweet('b0', { at: '2026-08-07T09:00:00Z' })], cursor: null });

        const result = await runOnce(client);

        expect(global.fetch).toHaveBeenCalledTimes(2);
        expect(new URL(global.fetch.mock.calls[1][0]).searchParams.get('cursor')).toBe('page-2');
        expect(result.found).toBe(SEARCH_PAGE_SIZE + 1);
        const spend = await readSpend();
        expect(spend.calls).toBe(2);
        expect(spend.usd).toBeCloseTo(2 * COST_PER_CALL_USD, 8);
        expect(warn()).toHaveLength(0);
    });

    test('pages that overlap at the seam are not posted twice', async () => {
        const page = fullPage('s');
        respond({ tweets: page, cursor: 'page-2' });
        respond({ tweets: [page[0]], cursor: null });

        const result = await runOnce(client);

        expect(result.found).toBe(SEARCH_PAGE_SIZE);
    });

    test('at the shortest interval it reads one page and says so when there was more', async () => {
        // Twenty minutes caps posts at twenty: one page is all it may buy.
        mockStore.set(INTERVAL_KEY, 20);
        respond({ tweets: fullPage('t'), cursor: 'page-2' });

        await runOnce(client);

        expect(global.fetch).toHaveBeenCalledTimes(1);
        expect(warn()).toHaveLength(1);
        expect(warn()[0][1]).toMatchObject({ morePages: true, returned: SEARCH_PAGE_SIZE });
    });

    test('the cap on money stops the second page, not just the first', async () => {
        mockStore.set(BUDGET_KEY, 1.0);
        mockStore.set(SPEND_KEY, { month: monthKey(), usd: 1.0 - COST_PER_CALL_USD * 1.5, calls: 1, tweets: 0 });
        respond({ tweets: fullPage('t'), cursor: 'page-2' });

        await runOnce(client);

        expect(global.fetch).toHaveBeenCalledTimes(1);
    });

    test('a failed second page keeps what the first one paid for', async () => {
        respond({ tweets: fullPage('a'), cursor: 'page-2' });
        // A 429 is retried once and never billed; both tries fail here.
        respond({ status: 429, body: '{"error":"rate_limited","message":"slow down"}' });
        respond({ status: 429, body: '{"error":"rate_limited","message":"slow down"}' });

        const result = await runOnce(client, { sleep: noWait });

        expect(result.posted).toBe(SEARCH_PAGE_SIZE);
        expect((await readSpend()).calls).toBe(1);
    });

    test('a failed second page holds the cursor, so its older posts come next poll', async () => {
        const now = Date.UTC(2026, 7, 7, 11, 0);
        const since = Date.UTC(2026, 7, 7, 9, 30);
        mockStore.set(SINCE_KEY, since);
        respond({ tweets: fullPage('a'), cursor: 'page-2' });
        respond({ status: 503, body: '{"error":"no_capacity","message":"busy"}' });
        respond({ status: 503, body: '{"error":"no_capacity","message":"busy"}' });

        const result = await runOnce(client, { now, sleep: noWait });

        expect(result.posted).toBe(SEARCH_PAGE_SIZE);
        // Not the newest post on page one: that would skip page two for good.
        expect(mockStore.get(SINCE_KEY)).toBe(since);
        const warned = require('../src/utils/logger').warn.mock.calls.map(c => c[0]);
        expect(warned.some(msg => msg.includes('holding the cursor'))).toBe(true);
        // And not the "will not be delivered" line: they will be, next poll.
        expect(warn()).toHaveLength(0);
    });

    test('once the API recovers, the two posts behind the failed page arrive', async () => {
        const now = Date.UTC(2026, 7, 7, 11, 0);
        mockStore.set(SINCE_KEY, Date.UTC(2026, 7, 7, 9, 30));
        // Two older posts sit behind a full page of newer ones.
        const older = [0, 1].map(i => apiTweet(`old${i}`, { at: new Date(Date.UTC(2026, 7, 7, 9, 40 + i)).toISOString() }));
        respond({ tweets: fullPage('a'), cursor: 'page-2' });
        respond({ status: 503, body: '{"error":"no_capacity","message":"busy"}' });
        respond({ status: 503, body: '{"error":"no_capacity","message":"busy"}' });
        const first = await runOnce(client, { now, sleep: noWait });
        expect(first.posted).toBe(SEARCH_PAGE_SIZE);

        // Recovered: the same newest page again, then the page that failed.
        respond({ tweets: fullPage('a'), cursor: 'page-2' });
        respond({ tweets: older, cursor: null });
        const second = await runOnce(client, { now: now + 30 * 60 * 1000, sleep: noWait });

        // The mock answers whatever is asked, so check what was asked: the
        // real API filters by since_time, and a window that starts after the
        // older posts would never return them.
        const recoveryQuery = decodeURIComponent(new URL(global.fetch.mock.calls[3][0]).searchParams.get('query'));
        const sinceSec = Number(recoveryQuery.match(/since_time:(\d+)/)[1]);
        expect(sinceSec * 1000).toBeLessThanOrEqual(Date.UTC(2026, 7, 7, 9, 40));

        // Only the two that were owed; page one's posts are not repeated.
        expect(second.posted).toBe(2);
        expect(mockStore.get(SINCE_KEY)).toBe(Date.UTC(2026, 7, 7, 10, SEARCH_PAGE_SIZE - 1));
    });

    test('speaks up when posts were dropped, page size regardless', async () => {
        const cap = postCapFor(DEFAULT_INTERVAL_MIN);
        respond({ tweets: fullPage('t', cap + 2), cursor: null });

        await runOnce(client);

        expect(warn()).toHaveLength(1);
        expect(warn()[0][1]).toMatchObject({ dropped: 2, morePages: false });
    });

    test('the test panel stops putting a "+" on every check it runs', async () => {
        // The same lie in the place the owner actually reads: "found 7+" when
        // seven was the whole truth.
        respond({ tweets: Array.from({ length: 7 }, (_, i) => apiTweet(`t${i}`)), cursor: 'next' });
        expect((await mirror.testFetch()).more).toBe(false);

        respond({ tweets: fullPage('f'), cursor: 'next' });
        expect((await mirror.testFetch()).more).toBe(true);
        // And it never follows the cursor: a test is one page.
        expect(global.fetch).toHaveBeenCalledTimes(2);
    });
});

// ── The schedule ────────────────────────────────────────────────────────────

describe('when a poll is due', () => {
    test('not before the chosen interval has passed', async () => {
        const now = Date.UTC(2026, 11, 19, 12, 0);
        mockStore.set(LAST_POLL_KEY, now - 10 * 60_000);

        const r = await pollIfDue(client, { now });

        expect(r.skipped).toBe('not due');
        expect(global.fetch).not.toHaveBeenCalled();
    });

    test('once it has, and the poll stamps the time it ran', async () => {
        const now = Date.UTC(2026, 11, 19, 12, 0);
        mockStore.set(LAST_POLL_KEY, now - DEFAULT_INTERVAL_MIN * 60_000);
        respond({ tweets: [] });

        await pollIfDue(client, { now });

        expect(global.fetch).toHaveBeenCalledTimes(1);
        expect(mockStore.get(LAST_POLL_KEY)).toBe(now);
    });

    test('a minute-boundary tick a few seconds early still counts', async () => {
        // Without slack, a 30-minute interval drifts to 31 one tick at a time.
        const now = Date.UTC(2026, 11, 19, 12, 0);
        mockStore.set(LAST_POLL_KEY, now - DEFAULT_INTERVAL_MIN * 60_000 + 5_000);
        respond({ tweets: [] });

        await pollIfDue(client, { now });

        expect(global.fetch).toHaveBeenCalledTimes(1);
    });

    test('a changed interval applies without a restart', async () => {
        const now = Date.UTC(2026, 11, 19, 12, 0);
        mockStore.set(LAST_POLL_KEY, now - 25 * 60_000);
        mockStore.set(INTERVAL_KEY, 20);
        respond({ tweets: [] });

        await pollIfDue(client, { now });

        expect(global.fetch).toHaveBeenCalledTimes(1);
    });

    test('an interval nobody offered falls back to the default', async () => {
        // A hand-edited row of 1 would be a check a minute: $34 a month.
        const now = Date.UTC(2026, 11, 19, 12, 0);
        mockStore.set(LAST_POLL_KEY, now - 5 * 60_000);
        mockStore.set(INTERVAL_KEY, 1);

        const r = await pollIfDue(client, { now });

        expect(r.skipped).toBe('not due');
    });

    test('a fresh boot with no record polls at the first tick', async () => {
        respond({ tweets: [] });
        await pollIfDue(client, { now: Date.now() });
        expect(global.fetch).toHaveBeenCalledTimes(1);
    });
});

// ── The thing that breaks on every deploy ───────────────────────────────────

describe('two containers running at once', () => {
    test('the second one to reach a tweet does not post it', async () => {
        respond({ tweets: [apiTweet('1'), apiTweet('2')] });
        await runOnce(client);
        expect(sent).toHaveLength(2);

        // Same window, same tweets, a different process: Railway keeps the old
        // container alive while the new one boots, and both hold this cursor.
        sent = [];
        mockStore.delete(SINCE_KEY);
        respond({ tweets: [apiTweet('1'), apiTweet('2')] });
        const second = await runOnce(client);

        expect(second.posted).toBe(0);
        expect(sent).toHaveLength(0);
    });

    test('a tweet is mockClaimed before it is sent, never after', async () => {
        const order = [];
        const db = require('../src/utils/db');
        db.claimTweet.mockImplementationOnce(async id => { order.push(`claim:${id}`); return true; });
        client.channels.fetch = jest.fn(async () => ({
            isTextBased: () => true,
            send: jest.fn(async () => { order.push('send'); }),
        }));

        respond({ tweets: [apiTweet('1')] });
        await runOnce(client);

        expect(order).toEqual(['claim:1', 'send']);
    });

    test('a failed send is retried, and the retry cannot run forever', async () => {
        // This asserted the opposite until the audit: that a failed send kept
        // its claim, reasoning that retrying is how a channel gets spammed.
        // Wrong in the case that actually happens. The realistic failure is a
        // missing Send Messages permission, which fails every post equally,
        // and keeping the claim meant silently discarding all of them while
        // the panel went on reporting a healthy, spending mirror.
        //
        // Retrying is safe because the lookback clamp bounds it: once a
        // failure is older than the clamp, the window outruns it unaided, so
        // a permanently unpostable tweet cannot wedge the mirror.
        client.channels.fetch = jest.fn(async () => ({
            isTextBased: () => true,
            send: jest.fn(async () => { throw new Error('Missing Permissions'); }),
            messages: { fetch: jest.fn(async () => ({ embeds: [{}] })) },
        }));
        const at = Date.now() - 30 * 60 * 1000;
        respond({ tweets: [apiTweet('1', { at: new Date(at).toISOString() })] });

        const result = await runOnce(client, { sleep: noWait });

        expect(result.posted).toBe(0);
        expect(mockClaimed.has('1')).toBe(false);
        expect(mockStore.get(SINCE_KEY)).toBe(at - 1);

        // Hours later it is the clamp, not the held cursor, deciding the window.
        const muchLater = Date.now() + 5 * 60 * 60 * 1000;
        global.fetch.mockClear();
        respond({ tweets: [] });
        await runOnce(client, { now: muchLater, sleep: noWait });

        const since = Number(lastQuery().match(/since_time:(\d+)/)[1]) * 1000;
        expect(since).toBeGreaterThanOrEqual(muchLater - MAX_LOOKBACK_MS - 1000);
    });
});

// ── The cursor ──────────────────────────────────────────────────────────────

describe('the cursor', () => {
    test('never reaches back further than the lookback clamp', async () => {
        // A bot that was down for two days must not return with two days of
        // leaks, nor pay per tweet for them.
        const now = Date.now();
        mockStore.set(SINCE_KEY, now - 3 * 24 * 60 * 60 * 1000);
        respond({ tweets: [] });

        await runOnce(client, { now });

        const since = Number(lastQuery().match(/since_time:(\d+)/)[1]) * 1000;
        expect(since).toBeGreaterThanOrEqual(now - MAX_LOOKBACK_MS - 1000);
    });

    test('the first ever poll looks back minutes, not forever', async () => {
        const now = Date.now();
        respond({ tweets: [] });
        await runOnce(client, { now });

        const since = Number(lastQuery().match(/since_time:(\d+)/)[1]) * 1000;
        expect(now - since).toBeLessThanOrEqual(MAX_LOOKBACK_MS);
        expect(now - since).toBeGreaterThan(0);
    });

    test('advances to the newest tweet seen, including ones it chose not to post', async () => {
        const newest = '2026-08-07T18:00:00.000Z';
        respond({ tweets: [apiTweet('1', { at: '2026-08-07T17:00:00Z' }), apiTweet('2', { at: newest })] });

        await runOnce(client);

        expect(mockStore.get(SINCE_KEY)).toBe(Date.parse(newest));
    });
});

// ── Failure ─────────────────────────────────────────────────────────────────

describe('when the API says no', () => {
    test('a rejected key switches the mirror off instead of retrying every half hour', async () => {
        respond({ status: 401, body: '{"error":"unauthorized","message":"API key missing, malformed, or revoked"}' });

        const result = await runOnce(client);

        expect(result.skipped).toBe('api key rejected');
        expect(mockStore.get(ENABLED_KEY)).toBe(false);
    });

    test('out of credit pauses quietly and resumes by itself after a top-up', async () => {
        // Unlike a bad key, nothing here needs a person to flip it back on.
        respond({ status: 402, body: '{"error":"insufficient_credits","message":"Balance exhausted","top_up_url":"https://x"}' });

        const result = await runOnce(client);

        expect(result.skipped).toBe('out of prepaid credit');
        expect(result.error).toBe('Balance exhausted');
        expect(mockStore.get(ENABLED_KEY)).toBeUndefined();
        expect((await readSpend()).calls).toBe(0);

        respond({ tweets: [apiTweet('1')] });
        expect((await runOnce(client)).posted).toBe(1);
    });

    test('shows the readable half of their error, not the JSON around it', async () => {
        respond({ status: 400, body: '{"error":"bad_request","message":"query_too_long","reason":"query_too_long"}' });
        const result = await runOnce(client);
        expect(result.error).toBe('query_too_long');
    });

    test('a rate limit is treated as weather: no disable, no post, try again later', async () => {
        respond({ status: 429, body: 'slow down' });
        respond({ status: 429, body: 'slow down' });

        const result = await runOnce(client, { sleep: noWait });

        expect(result.skipped).toBe('request failed');
        expect(mockStore.get(ENABLED_KEY)).toBeUndefined();
    });

    test('a network failure does not throw out of the tick', async () => {
        global.fetch.mockRejectedValueOnce(new Error('ECONNRESET'));
        await expect(runOnce(client)).resolves.toMatchObject({ skipped: 'request failed' });
    });

    test('HTML where JSON was promised is a failure, not a crash', async () => {
        respond({ body: '<!DOCTYPE html><html>nope</html>' });
        const result = await runOnce(client);
        expect(result.skipped).toBe('request failed');
    });

    test('a broken channel is reported once, and again only after it recovers', async () => {
        // Something that runs every ten minutes forever cannot log a problem
        // per poll: that is 4,000 identical lines a month, which is the same
        // as having no log at all.
        const logger = require('../src/utils/logger');
        const complaints = () => logger.error.mock.calls.filter(c => /Channel missing/.test(c[0])).length;
        const broken = jest.fn(async () => null);
        const working = jest.fn(async () => ({ isTextBased: () => true, send: jest.fn() }));
        mockStore.set(CHANNEL_KEY, 'chan-flaky');

        client.channels.fetch = broken;
        respond({ tweets: [apiTweet('1')] }); await runOnce(client);
        respond({ tweets: [apiTweet('2')] }); await runOnce(client);
        expect(complaints()).toBe(1);

        client.channels.fetch = working;
        respond({ tweets: [apiTweet('3')] }); await runOnce(client);

        client.channels.fetch = broken;
        respond({ tweets: [apiTweet('4')] }); await runOnce(client);
        expect(complaints()).toBe(2);
    });

    test('a 200 carrying an error body is a failure, not an empty result', async () => {
        // The worst available failure: it would read as "nothing new", so the
        // mirror looks healthy, posts nothing forever, and still pays per poll.
        // Not documented for this vendor; it happened with the last one.
        respond({ body: JSON.stringify({ status: 'error', msg: 'insufficient credits' }) });
        const result = await runOnce(client);
        expect(result.skipped).toBe('request failed');
        expect(result.error).toContain('insufficient credits');

        respond({ body: JSON.stringify({ error: 'server_error', message: 'upstream said no' }) });
        const second = await runOnce(client);
        expect(second.skipped).toBe('request failed');
        expect(second.error).toContain('upstream said no');
    });

    test('a deleted channel is reported without losing the cursor', async () => {
        client.channels.fetch = jest.fn(async () => null);
        respond({ tweets: [apiTweet('1')] });

        const result = await runOnce(client);

        expect(result.skipped).toBe('channel unreachable');
        // Nothing was mockClaimed, so a fixed channel replays the window.
        expect(mockClaimed.size).toBe(0);
    });
});

// ── The panel ───────────────────────────────────────────────────────────────
//
// /tweets_settings is the only settings panel in the bot whose controls cost
// money, so what it must never do is misreport the spend or offer a button
// that quietly charges you when it cannot possibly work.

const panel = require('../src/commands/tools/tweets_settings');

/** The shape mirrorStatus() hands the renderer. */
function panelState(over = {}) {
    return {
        hasKey: true,
        channelId: 'chan-1',
        enabled: true,
        accounts: ['FNFestival', 'HYPEX', 'ShiinaBR'],
        lastPollMs: Date.now() - 60_000,
        budgetUsd: 2,
        style: 'link',
        spend: { month: '2026-12', usd: 0.12, calls: 150, tweets: 40 },
        running: true,
        intervalMin: 30,
        intervalMs: 30 * 60 * 1000,
        floorUsdPerMonth: 1.15,
        ...over,
    };
}

const buttons = rendered => rendered.rows
    .flatMap(r => r.toJSON().components)
    .filter(c => c.custom_id?.startsWith('tw_'));
const button = (rendered, id) => buttons(rendered).find(c => c.custom_id === id);

describe('reading handles out of the modal', () => {
    test('strips @, splits on commas or spaces, and drops duplicates', () => {
        expect(panel.parseAccounts('@HYPEX, ShiinaBR  FNFestival, @hypex, HYPEX'))
            .toEqual(['HYPEX', 'ShiinaBR', 'FNFestival', 'hypex']);
    });

    test('rejects anything X could not be a handle', () => {
        // Over 15 characters, or containing punctuation, is not a handle. A
        // bad one would silently return nothing forever rather than erroring.
        expect(panel.parseAccounts('way_too_long_to_be_a_handle, bad-dash, ok_1'))
            .toEqual(['ok_1']);
        expect(panel.parseAccounts('   ,,,  ')).toEqual([]);
    });

    test('caps the list, because every handle widens the query', () => {
        const many = Array.from({ length: 30 }, (_, i) => `user${i}`).join(',');
        expect(panel.parseAccounts(many)).toHaveLength(10);
    });
});

describe('projecting the month', () => {
    test('says nothing on the first day, when the sample proves nothing', () => {
        expect(panel.projectMonth(0.01, new Date('2026-08-01T02:00:00Z'))).toBeNull();
        expect(panel.projectMonth(0, new Date('2026-08-20T00:00:00Z'))).toBeNull();
    });

    test('extrapolates the rest of the month from what has been spent', () => {
        // Half a month gone, $0.50 spent, so about $1 by the end of August.
        const projected = panel.projectMonth(0.5, new Date('2026-08-16T00:00:00Z'));
        expect(projected).toBeGreaterThan(0.9);
        expect(projected).toBeLessThan(1.1);
    });

    // The live panel on 2026-08-11: $0.0996 over 570 checks, a mirror switched
    // on partway through the month. Dividing by days-since-the-1st reported
    // $0.28, which is not just wrong, it is BELOW the $0.66 floor the same
    // panel prints for a month of checks that find nothing. The poll count is
    // the honest clock: 570 checks at ten minutes is four days, not eleven.
    test('a mirror switched on mid-month is not credited with the whole month', () => {
        const spend = { month: '2026-08', usd: 0.0996, calls: 570, tweets: 388 };
        // The interval it was really running at then.
        const projected = panel.projectMonth(spend, new Date('2026-08-11T21:20:00Z'), 10 * 60 * 1000);

        expect(projected).toBeGreaterThan(0.7);
        expect(projected).toBeLessThan(0.85);
        // The floor of a month of empty ten-minute checks. A projection under
        // it is arithmetically impossible for a mirror that keeps running.
        expect(projected).toBeGreaterThan(4464 * 0.00015);
    });

    test('the clock never runs faster than the calendar', () => {
        // A "check now" spree cannot invent time the month has not had yet.
        const spend = { month: '2026-08', usd: 0.05, calls: 99_999, tweets: 0 };
        const projected = panel.projectMonth(spend, new Date('2026-08-16T00:00:00Z'));
        expect(projected).toBeGreaterThan(0.09);
        expect(projected).toBeLessThan(0.11);
    });

    test('the projection is per call now: a month of 30-minute checks is about $1.15', () => {
        // Ten days of checks every half hour, nothing else.
        const calls = 10 * 48;
        const spend = { month: '2027-01', usd: calls * COST_PER_CALL_USD, calls, tweets: 0 };
        const projected = panel.projectMonth(spend, new Date('2027-01-11T00:00:00Z'), 30 * 60 * 1000);
        expect(projected).toBeGreaterThan(1.15);
        expect(projected).toBeLessThan(1.25);
    });

    test('the runway is the number a yearly top-up is judged in', () => {
        // $10.80 at $1.15 a month is about nine months.
        expect(panel.runwayMonths(10.8, 1.15)).toBeGreaterThan(9);
        expect(panel.runwayMonths(10.8, 1.15)).toBeLessThan(10);
        expect(panel.runwayMonths(0, 1.15)).toBeNull();
        expect(panel.runwayMonths(10.8, 0)).toBeNull();
    });

    test('each interval on offer is priced the way the vendor bills it', () => {
        expect(mirror.monthlyUsdAt(20)).toBe(1.73);
        expect(mirror.monthlyUsdAt(30)).toBe(1.15);
        expect(mirror.monthlyUsdAt(40)).toBe(0.86);
        expect(mirror.monthlyUsdAt(60)).toBe(0.58);
    });
});

describe('what the panel shows', () => {
    test('leads with the missing key, since nothing works without it', () => {
        const { embed } = panel.render(panelState({ hasKey: false }));
        expect(embed.toJSON().description).toContain(KEY_ENV);
    });

    test('says how often it checks, from the setting rather than a constant', () => {
        const { embed } = panel.render(panelState({ intervalMin: 40, intervalMs: 40 * 60_000 }));
        expect(embed.toJSON().description).toMatch(/every 40 minutes/);
    });

    test('offers the intervals with their monthly price, the current one selected', () => {
        const menu = panel.render(panelState({ intervalMin: 40, intervalMs: 40 * 60_000 })).rows
            .flatMap(r => r.toJSON().components)
            .find(c => c.custom_id === 'tw_interval');
        expect(menu.options.map(o => o.value)).toEqual(['20', '30', '40', '60']);
        expect(menu.options.find(o => o.default).value).toBe('40');
        expect(menu.options.find(o => o.value === '30').description).toContain('$1.15');
    });

    test('last checked is when it last asked, not when the newest tweet was posted', () => {
        const at = Date.UTC(2026, 11, 19, 21, 0);
        const { embed } = panel.render(panelState({ lastPollMs: at }));
        const field = embed.toJSON().fields.find(f => f.name === 'Last checked');
        expect(field.value).toBe(`<t:${Math.floor(at / 1000)}:R>`);
    });

    test('prices a check honestly: found or not', () => {
        const { embed } = panel.render(panelState());
        expect(embed.toJSON().fields.find(f => f.name === 'Per check').value).toBe('$0.0008, found or not');
    });

    test('will not offer "check now" when it would fail or cost for nothing', () => {
        expect(button(panel.render(panelState({ hasKey: false })), 'tw_check').disabled).toBe(true);
        expect(button(panel.render(panelState({ channelId: null })), 'tw_check').disabled).toBe(true);
        expect(button(panel.render(panelState()), 'tw_check').disabled).toBe(false);
    });

    test('cannot be switched on before a channel exists to switch it on for', () => {
        expect(button(panel.render(panelState({ channelId: null })), 'tw_toggle').disabled).toBe(true);
    });

    test('shows spend against the cap, in dollars, which is all this vendor uses', () => {
        const { embed } = panel.render(panelState({ spend: { month: '2026-12', usd: 0.123, calls: 1820, tweets: 41 } }));
        const field = embed.toJSON().fields.find(f => /Spent this month/.test(f.name));
        expect(field.value).toContain('$0.1230');
        expect(field.value).toContain('of $2.00');
        expect(field.value).toContain('1,820 checks');
        expect(field.value).not.toMatch(/credits/);
    });

    // A prepaid balance changes the question from "how much this month" to
    // "does this last until next year", which is a different number entirely.
    test('the prepaid balance carries its own runway', () => {
        const { embed } = panel.render(panelState({
            spend: { month: '2026-12', usd: 0.0384, calls: 48, tweets: 40, posted: 12 },
            balance: { usd: 10.8, meter: 0.0384, atMs: Date.now(), billed: 0.0384, counted: 0.0384 },
        }));
        const field = embed.toJSON().fields.find(f => f.name === 'Prepaid balance');
        expect(field.value).toContain('**$10.80** left');
        expect(field.value).toMatch(/about \*\*\d+ months\*\*/);
        expect(field.value).toContain('the meter is calibrated');
    });

    test('before there is a projection, the runway uses the interval price', () => {
        const { embed } = panel.render(panelState({
            spend: { month: '2026-12', usd: 0, calls: 0, tweets: 0 },
            balance: { usd: 10.8, meter: 0, atMs: Date.now(), billed: 0, counted: 0 },
        }));
        const field = embed.toJSON().fields.find(f => f.name === 'Prepaid balance');
        // $10.80 at $1.15 a month.
        expect(field.value).toContain('about **9 months**');
    });

    test('a meter that has drifted says by how much, in dollars', () => {
        const { embed } = panel.render(panelState({
            balance: { usd: 9, meter: 0.05, atMs: Date.now(), billed: 0.1, counted: 0.05 },
        }));
        const field = embed.toJSON().fields.find(f => f.name === 'Prepaid balance');
        expect(field.value).toContain('they are ahead by $0.0500');
    });

    test('one call of difference is timing, not drift', () => {
        // A check can land between their reading and ours.
        const { embed } = panel.render(panelState({
            balance: { usd: 9, meter: 0.0016, atMs: Date.now(), billed: 0.0024, counted: 0.0016 },
        }));
        const field = embed.toJSON().fields.find(f => f.name === 'Prepaid balance');
        expect(field.value).toContain('the meter is calibrated');
    });

    test('no balance yet means no block, rather than a block full of nothing', () => {
        const { embed } = panel.render(panelState({ balance: null }));
        expect(embed.toJSON().fields.some(f => f.name === 'Prepaid balance')).toBe(false);
    });

    test('the floor rides beside the projection, since one contradicting the other is the bug', () => {
        const { embed } = panel.render(panelState({
            spend: { month: '2026-12', usd: 0.0384, calls: 48, tweets: 388, posted: 41 },
        }));
        const field = embed.toJSON().fields.find(f => /Spent this month/.test(f.name));
        expect(field.value).toContain('floor is $1.15');
        expect(field.value).toContain('every 30 minutes');
        expect(field.value).toContain('388 fetched · 41 posted');
    });

    test('says plainly when the cap has stopped it', () => {
        const { embed } = panel.render(panelState({ spend: { month: '2026-08', usd: 2, calls: 1, tweets: 0 } }));
        expect(embed.toJSON().description).toMatch(/cap reached/i);
        expect(embed.toJSON().color).toBe(require('../src/utils/constants').EMBED_COLORS.ERROR);
    });

    test('the style button offers the other style, not the current one', () => {
        expect(button(panel.render(panelState({ style: 'link' })), 'tw_style').label).toMatch(/embed/i);
        expect(button(panel.render(panelState({ style: 'embed' })), 'tw_style').label).toMatch(/fxtwitter/i);
    });

    test('stays within Discord\u2019s five rows', () => {
        expect(panel.render(panelState()).rows.length).toBeLessThanOrEqual(5);
    });
});

// ── When the embed service lets us down ─────────────────────────────────────
//
// The one part of this that depends on somebody else's uptime is the link
// unfurl. What matters is that a failure is noticed at all: a bare URL sitting
// in a feed channel with no preview is the visible symptom, and nothing in the
// bot would otherwise ever know.

const { repairEmbed, embedLanded, linkFor, LINK_HOSTS } = mirror;

/** Verification waits several seconds; tests are not going to. */
const noWait = async () => {};

function fakeChannel(embedCountsInOrder) {
    const counts = [...embedCountsInOrder];
    const edits = [];
    return {
        edits,
        messages: {
            fetch: jest.fn(async () => ({ embeds: new Array(counts.shift() ?? 0).fill({}) })),
        },
        message: {
            id: 'msg-1',
            edit: jest.fn(async payload => { edits.push(payload); }),
        },
    };
}

describe('the fallback ladder', () => {
    test('the first fallback is a different project, not another door to the same one', () => {
        // fxtwitter, girlcockx, fixupx and twittpr are all FixTweet: one
        // backend, four domains, verified by identical OG output. Falling from
        // one to another survives a DNS problem and nothing else. vxtwitter is
        // a separate project, so it is the hop that survives an outage.
        expect(LINK_HOSTS[0]).toBe('fxtwitter.com');
        expect(LINK_HOSTS[1]).toBe('vxtwitter.com');
        expect(LINK_HOSTS).toContain('girlcockx.com');
    });

    test('builds the same path against any host', () => {
        expect(linkFor('HYPEX', '9', 'vxtwitter.com')).toBe('https://vxtwitter.com/HYPEX/status/9');
    });

    test('leaves the message alone when the first link renders', async () => {
        const ch = fakeChannel([1]);
        const via = await repairEmbed(ch, normalizeTweet(apiTweet('1')), ch.message, { sleep: noWait });

        expect(via).toBe('fxtwitter.com');
        expect(ch.message.edit).not.toHaveBeenCalled();
    });

    test('rewrites to the next service when nothing rendered', async () => {
        const ch = fakeChannel([0, 1]);   // fxtwitter blank, vxtwitter fine
        const via = await repairEmbed(ch, normalizeTweet(apiTweet('1', { handle: 'HYPEX' })), ch.message, { sleep: noWait });

        expect(via).toBe('vxtwitter.com');
        expect(ch.edits).toEqual([{ content: 'https://vxtwitter.com/HYPEX/status/1' }]);
    });

    test('ends at an embed built here, which needs nobody else to render it', async () => {
        const ch = fakeChannel([0, 0, 0]);
        const via = await repairEmbed(ch, normalizeTweet(apiTweet('1')), ch.message, { sleep: noWait });

        expect(via).toBe('built-in');
        // Content cleared so the dead URL does not sit above the embed.
        const last = ch.edits[ch.edits.length - 1];
        expect(last.content).toBe('');
        expect(last.embeds).toHaveLength(1);
    });

    test('a message it cannot re-read is not treated as a failure', async () => {
        // Churning the link because one fetch failed would rewrite messages
        // that were rendering perfectly well.
        const channel = { messages: { fetch: jest.fn(async () => null) } };
        expect(await embedLanded(channel, 'm', { sleep: noWait })).toBe(true);
    });

    test('forces past the cache, which still holds the pre-unfurl copy', async () => {
        const channel = { messages: { fetch: jest.fn(async () => ({ embeds: [{}] })) } };
        await embedLanded(channel, 'm-7', { sleep: noWait });
        expect(channel.messages.fetch).toHaveBeenCalledWith({ message: 'm-7', force: true });
    });
});

describe('remembering what it posted', () => {
    test('records the message id so a reply to it does not wake the bot', async () => {
        const db = require('../src/utils/db');
        respond({ tweets: [apiTweet('42')] });

        const result = await runOnce(client, { sleep: noWait });
        await result.verification;

        expect(db.recordMirrorMessage).toHaveBeenCalledWith('42', expect.any(String));
    });

    test('posting is not held up by the embed check', async () => {
        // The check waits seconds per message. Doing it inline would stall the
        // next post behind it and put the cursor write on the far side.
        respond({ tweets: [apiTweet('1'), apiTweet('2')] });
        const result = await runOnce(client, { sleep: noWait });

        expect(result.posted).toBe(2);
        expect(result.verification).toBeInstanceOf(Promise);
        await result.verification;
    });
});

// ── Proving it works ────────────────────────────────────────────────────────
//
// "0 posts fetched" is what a healthy mirror looks like on a quiet half hour
// and what a broken one looks like forever. The last vendor's call log did not
// separate them either: it showed no calls at all for a request that had
// demonstrably been billed. So the bot has to answer the question itself, with
// a window wide enough that silence means something.

describe('the test fetch', () => {
    test('reaches back hours, not minutes, so silence is a real signal', async () => {
        const now = Date.now();
        respond({ tweets: [] });
        await mirror.testFetch({ hoursBack: 6 });

        const since = Number(lastQuery().match(/since_time:(\d+)/)[1]) * 1000;
        expect(now - since).toBeGreaterThan(5.5 * 3600 * 1000);
    });

    test('leaves the cursor exactly where it was', async () => {
        // It must never eat a post the real poller would have delivered.
        mockStore.set(SINCE_KEY, 12345);
        respond({ tweets: [apiTweet('1')] });

        await mirror.testFetch();

        expect(mockStore.get(SINCE_KEY)).toBe(12345);
    });

    test('posts nothing and claims nothing', async () => {
        respond({ tweets: [apiTweet('1'), apiTweet('2')] });
        await mirror.testFetch();

        expect(sent).toHaveLength(0);
        expect(mockClaimed.size).toBe(0);
    });

    test('still pays for itself, because the request is just as real', async () => {
        respond({ tweets: [apiTweet('1'), apiTweet('2'), apiTweet('3')] });
        const r = await mirror.testFetch();

        expect(r.spend.usd).toBeCloseTo(COST_PER_CALL_USD, 8);
    });

    test('names a rejected key and an empty balance in words', async () => {
        respond({ status: 401, body: '{"error":"unauthorized","message":"bad key"}' });
        expect((await mirror.testFetch()).reason).toMatch(/key was rejected/);

        respond({ status: 402, body: '{"error":"insufficient_credits","message":"empty"}' });
        expect((await mirror.testFetch()).reason).toMatch(/out of prepaid credit/);
        // Neither one switches the mirror off: a test is not a poll.
        expect(mockStore.get(ENABLED_KEY)).toBeUndefined();
    });

    test('breaks the count down per handle, so one dead account is visible', async () => {
        // Three accounts and twelve results could still be one working handle
        // and two silently misspelled ones.
        respond({
            tweets: [
                apiTweet('1', { handle: 'HYPEX' }),
                apiTweet('2', { handle: 'HYPEX' }),
                apiTweet('3', { handle: 'ShiinaBR' }),
            ],
        });
        const r = await mirror.testFetch();

        expect(r.perAccount).toEqual({ HYPEX: 2, ShiinaBR: 1 });
        expect(r.found).toBe(3);
    });

    test('refuses to run without a key rather than reporting a false negative', async () => {
        delete process.env.TWITTERAPIS_KEY;
        const r = await mirror.testFetch();

        expect(r.ok).toBe(false);
        expect(r.reason).toBe('no TWITTERAPIS_KEY set');
        expect(global.fetch).not.toHaveBeenCalled();
    });
});

describe('reading the test out loud', () => {
    const { testReport } = require('../src/commands/tools/tweets_settings');

    test('calls six hours of silence suspicious, and shows the query', () => {
        const text = testReport({
            ok: true, hoursBack: 6, found: 0, perAccount: {}, newest: null,
            query: '(from:HYPEX) -filter:replies since_time:1', silent: ['HYPEX'], callUsd: 0.0008, budgetUsd: 2, spend: { usd: 0.0016 },
        });
        expect(text).toMatch(/Found nothing/);
        expect(text).toMatch(/wrong handle|rejected query/);
        expect(text).toContain('from:HYPEX');
    });

    test('says plainly that a successful test changed nothing', () => {
        const text = testReport({
            ok: true, hoursBack: 6, found: 4,
            perAccount: { HYPEX: 3, ShiinaBR: 1 },
            newest: { atMs: 1754000000000, text: 'a leak https://t.co/abc123', url: 'https://fxtwitter.com/HYPEX/status/1' },
            silent: ['FNFestival'],
            query: 'q', callUsd: 0.0008, budgetUsd: 2, spend: { usd: 0.0016 },
        });
        expect(text).toMatch(/Found 4 posts/);
        expect(text).toContain('@HYPEX 3');
        expect(text).toMatch(/cursor did not move/);
    });

    test('turns a missing key into the instruction that fixes it', () => {
        expect(testReport({ ok: false, reason: `no ${KEY_ENV} set` })).toMatch(/Railway/);
    });
});

describe('the money line in the test report', () => {
    const { testReport } = require('../src/commands/tools/tweets_settings');

    const report = over => testReport({
        ok: true, hoursBack: 6, found: 7,
        perAccount: { HYPEX: 3, ShiinaBR: 4 }, silent: [],
        newest: { atMs: 1754000000000, text: 'x', url: 'https://fxtwitter.com/HYPEX/status/1' },
        query: 'q', callUsd: 0.0008, budgetUsd: 2, spend: { usd: 0.0024 },
        ...over,
    });

    test('separates what this check cost from the running total', () => {
        // These were one number labelled "that check cost", which showed the
        // cumulative figure. On the only feature in the bot that spends real
        // money, that is the wrong number under the wrong name.
        const text = report();
        expect(text).toContain('This check: $0.0008');
        expect(text).toContain('Month so far: $0.0024');
    });

    test('quotes the real cap rather than assuming it is still two dollars', () => {
        expect(report({ budgetUsd: 5 })).toContain('of $5.00');
    });

    test('strips the t.co link X appends, which Discord would unfurl as a second embed', () => {
        const text = report({
            newest: { atMs: 1754000000000, text: 'REGULAR SHOW RETURNS https://t.co/Ig1YIfMGuG', url: 'https://fxtwitter.com/HYPEX/status/1' },
        });
        expect(text).not.toContain('t.co');
        expect(text).toContain('REGULAR SHOW RETURNS');
    });

    test('names the accounts that returned nothing, since a typo looks like a quiet day', () => {
        expect(report({ silent: ['FNFestival'] })).toContain('@FNFestival');
    });
});

describe('spotting a handle that never answers', () => {
    test('reports which watched accounts returned nothing', async () => {
        mockStore.set(ACCOUNTS_KEY, ['FNFestival', 'HYPEX', 'ShiinaBR']);
        respond({ tweets: [apiTweet('1', { handle: 'HYPEX' })] });

        const r = await mirror.testFetch();

        expect(r.perAccount).toEqual({ HYPEX: 1 });
        expect(r.silent.sort()).toEqual(['FNFestival', 'ShiinaBR']);
    });

    test('nothing is silent when everyone answered', async () => {
        mockStore.set(ACCOUNTS_KEY, ['HYPEX']);
        respond({ tweets: [apiTweet('1', { handle: 'HYPEX' })] });

        expect((await mirror.testFetch()).silent).toEqual([]);
    });

    test('the per-check cost is the billed one, not the running total', async () => {
        respond({ tweets: [apiTweet('1'), apiTweet('2'), apiTweet('3')] });
        const r = await mirror.testFetch();

        expect(r.callUsd).toBeCloseTo(COST_PER_CALL_USD, 8);
        expect(r.spend.usd).toBeCloseTo(COST_PER_CALL_USD, 8);

        // Second call: the running total moves, the per-call figure does not.
        respond({ tweets: [apiTweet('4')] });
        const r2 = await mirror.testFetch();

        expect(r2.callUsd).toBeCloseTo(COST_PER_CALL_USD, 8);
        expect(r2.spend.usd).toBeCloseTo(2 * COST_PER_CALL_USD, 8);
    });
});

// ── The audit round ─────────────────────────────────────────────────────────
//
// Everything below came out of reading the finished feature back rather than
// from building it. These are the failures that survive a green test suite:
// silent losses, misreported state, and inputs nobody types on purpose.

describe('a send that fails must not lose the post', () => {
    /** A channel whose sends always fail, as one without Send Messages does. */
    function brokenChannel() {
        return {
            isTextBased: () => true,
            send: jest.fn(async () => { throw new Error('Missing Permissions'); }),
            messages: { fetch: jest.fn(async () => ({ embeds: [{}] })) },
        };
    }

    test('hands the claim back so the next poll can try again', async () => {
        client.channels.fetch = jest.fn(async () => brokenChannel());
        respond({ tweets: [apiTweet('1')] });

        await runOnce(client, { sleep: noWait });

        // Claimed then released. Left claimed, the retry below would be
        // skipped and the post would be gone for good.
        expect(mockClaimed.has('1')).toBe(false);
    });

    test('holds the cursor short of the failure instead of walking past it', async () => {
        client.channels.fetch = jest.fn(async () => brokenChannel());
        const at = '2026-08-07T12:00:00.000Z';
        respond({ tweets: [apiTweet('1', { at })] });

        await runOnce(client, { sleep: noWait });

        expect(mockStore.get(SINCE_KEY)).toBe(Date.parse(at) - 1);
    });

    test('so fixing the permission actually delivers the held post', async () => {
        client.channels.fetch = jest.fn(async () => brokenChannel());
        respond({ tweets: [apiTweet('1')] });
        await runOnce(client, { sleep: noWait });
        expect(sent).toHaveLength(0);

        // Permission restored; same window, because the cursor never moved.
        client.channels.fetch = jest.fn(async () => ({
            isTextBased: () => true,
            send: jest.fn(async p => { sent.push(p); return { id: 'm1', edit: jest.fn() }; }),
            messages: { fetch: jest.fn(async () => ({ embeds: [{}] })) },
        }));
        respond({ tweets: [apiTweet('1')] });
        const second = await runOnce(client, { sleep: noWait });

        expect(second.posted).toBe(1);
    });

    test('a partial failure still advances past what did post', async () => {
        let calls = 0;
        client.channels.fetch = jest.fn(async () => ({
            isTextBased: () => true,
            send: jest.fn(async p => {
                calls += 1;
                if (calls === 2) throw new Error('nope');
                sent.push(p);
                return { id: `m${calls}`, edit: jest.fn() };
            }),
            messages: { fetch: jest.fn(async () => ({ embeds: [{}] })) },
        }));
        respond({
            tweets: [
                apiTweet('old', { at: '2026-08-07T10:00:00Z' }),
                apiTweet('bad', { at: '2026-08-07T11:00:00Z' }),
                apiTweet('new', { at: '2026-08-07T12:00:00Z' }),
            ],
        });

        const r = await runOnce(client, { sleep: noWait });

        expect(r.posted).toBe(2);
        // Rewound to just before the one that failed, not to the newest.
        expect(mockStore.get(SINCE_KEY)).toBe(Date.parse('2026-08-07T11:00:00Z') - 1);
    });
});

describe('handles that are not handles', () => {
    test('a handle with a bracket cannot reshape the query', () => {
        // A stored value is not a validated value. An unescaped bracket would
        // silently change what was asked for, and be billed as though it had
        // not.
        expect(buildQuery(['HYPEX', 'evil) OR from:everyone'], 1)).toBe(
            '(from:HYPEX) -filter:replies since_time:1'
        );
    });

    test('nothing usable yields no query at all rather than a broken one', () => {
        expect(buildQuery(['', '   ', '@@@'], 1)).toBeNull();
        expect(buildQuery([], 1)).toBeNull();
    });

    test('the poller refuses to spend on a query it could not build', async () => {
        mockStore.set(ACCOUNTS_KEY, ['not a handle!']);
        const r = await runOnce(client);

        expect(r.skipped).toBe('no valid handles');
        expect(global.fetch).not.toHaveBeenCalled();
    });
});

describe('the silent-account check', () => {
    test('is case-insensitive, since X handles are', async () => {
        // Watching "shiinabr" while the API answers "ShiinaBR" would otherwise
        // report a perfectly healthy account as silent on every single test.
        mockStore.set(ACCOUNTS_KEY, ['shiinabr', 'HyPeX']);
        respond({
            tweets: [apiTweet('1', { handle: 'ShiinaBR' }), apiTweet('2', { handle: 'HYPEX' })],
        });

        expect((await mirror.testFetch()).silent).toEqual([]);
    });
});

describe('the fallback embed is not a dead end', () => {
    test('carries a link through to the post it is standing in for', () => {
        // It only ever renders because no link service did, so if it does not
        // link anywhere, there is no way left to reach the tweet.
        const t = normalizeTweet(apiTweet('123', { handle: 'HYPEX' }));
        expect(renderEmbed(t).toJSON().description).toContain('https://fxtwitter.com/HYPEX/status/123');
    });

    test('and still fits when the text is at maximum length', () => {
        const t = normalizeTweet(apiTweet('1', { text: 'x'.repeat(9000) }));
        expect(renderEmbed(t).toJSON().description.length).toBeLessThanOrEqual(4096);
    });
});

describe('complaints clear when the condition does', () => {
    test('a key rejected, fixed, then rejected again is reported both times', async () => {
        const logger = require('../src/utils/logger');
        const rejections = () => logger.error.mock.calls.filter(c => /key rejected/.test(c[0])).length;

        respond({ status: 401, body: 'no' });
        await runOnce(client);
        expect(rejections()).toBe(1);

        // Fixed: a good poll clears the condition.
        mockStore.set(ENABLED_KEY, true);
        respond({ tweets: [] });
        await runOnce(client);

        mockStore.set(ENABLED_KEY, true);
        respond({ status: 401, body: 'no' });
        await runOnce(client);
        expect(rejections()).toBe(2);
    });
});

describe('searchTweets retry', () => {
    it('retries once on a 503 and returns the second answer', async () => {
        respond({ status: 503, body: 'try again' });
        respond({ tweets: [] });
        const r = await mirror.searchTweets({ apiKey: 'k', query: 'q' }, { delayMs: 0 });
        expect(r.ok).toBe(true);
        expect(global.fetch).toHaveBeenCalledTimes(2);
    });

    it('gives up after one retry', async () => {
        respond({ status: 503, body: 'a' });
        respond({ status: 503, body: 'b' });
        const r = await mirror.searchTweets({ apiKey: 'k', query: 'q' }, { delayMs: 0 });
        expect(r).toMatchObject({ ok: false, status: 503 });
        expect(global.fetch).toHaveBeenCalledTimes(2);
    });

    // The first live test, 2026-12-19: "Search capacity is shared fairly while
    // it is busy, and this key is over its share right now. Retry after the
    // given delay; this response is not billed."
    const busy = (seconds, { header = false } = {}) => global.fetch.mockResolvedValueOnce({
        ok: false,
        status: 429,
        headers: { get: name => (header && name.toLowerCase() === 'retry-after' ? String(seconds) : null) },
        text: async () => JSON.stringify({
            error: 'rate_limited',
            message: 'Search capacity is shared fairly while it is busy.',
            ...(header ? {} : { retry_after_seconds: seconds }),
        }),
    });

    it('waits out a short 429 for the delay it names, then retries once', async () => {
        const waits = [];
        busy(3);
        respond({ tweets: [apiTweet('1')] });

        const r = await mirror.searchTweets({ apiKey: 'k', query: 'q' }, { sleep: async ms => { waits.push(ms); } });

        expect(r.ok).toBe(true);
        expect(global.fetch).toHaveBeenCalledTimes(2);
        expect(waits).toHaveLength(1);
        expect(waits[0]).toBeGreaterThanOrEqual(3000);
        expect(waits[0]).toBeLessThan(4000);
    });

    it('reads the delay from the Retry-After header when the body has none', async () => {
        const waits = [];
        busy(2, { header: true });
        respond({ tweets: [] });

        await mirror.searchTweets({ apiKey: 'k', query: 'q' }, { sleep: async ms => { waits.push(ms); } });

        expect(waits[0]).toBeGreaterThanOrEqual(2000);
        expect(waits[0]).toBeLessThan(3000);
    });

    it('does not sit out a long 429: the next poll is the retry', async () => {
        const waits = [];
        busy(60);

        const r = await mirror.searchTweets({ apiKey: 'k', query: 'q' }, { sleep: async ms => { waits.push(ms); } });

        expect(r).toMatchObject({ ok: false, status: 429 });
        expect(global.fetch).toHaveBeenCalledTimes(1);
        expect(waits).toHaveLength(0);
    });

    // The second live test, same evening: "Read capacity is temporarily
    // unavailable. Retry after the given delay." A fixed 4s retry had already
    // failed against it.
    it('a 503 that names a delay is retried after that delay, not a fixed one', async () => {
        const waits = [];
        global.fetch.mockResolvedValueOnce({
            ok: false,
            status: 503,
            headers: { get: () => null },
            text: async () => JSON.stringify({
                error: 'no_capacity', message: 'Read capacity is temporarily unavailable.', retry_after_seconds: 12,
            }),
        });
        respond({ tweets: [] });

        const r = await mirror.searchTweets({ apiKey: 'k', query: 'q' }, { sleep: async ms => { waits.push(ms); } });

        expect(r.ok).toBe(true);
        expect(waits[0]).toBeGreaterThanOrEqual(12_000);
    });

    it('says how long they asked for, so a failed test is not a bare no', async () => {
        busy(45);
        const r = await mirror.searchTweets({ apiKey: 'k', query: 'q' }, { sleep: async () => {} });
        expect(r.error).toContain('they asked for 45s');
    });

    it('a null delay in the body does not hide a good Retry-After header', async () => {
        const waits = [];
        global.fetch.mockResolvedValueOnce({
            ok: false,
            status: 503,
            headers: { get: name => (name.toLowerCase() === 'retry-after' ? '5' : null) },
            text: async () => JSON.stringify({ error: 'no_capacity', message: 'busy', retry_after_seconds: null }),
        });
        respond({ tweets: [] });

        await mirror.searchTweets({ apiKey: 'k', query: 'q' }, { sleep: async ms => { waits.push(ms); } });

        expect(waits[0]).toBeGreaterThanOrEqual(5000);
        expect(waits[0]).toBeLessThan(6000);
    });

    it('a 503 with no delay anywhere waits the usual few seconds, not a quarter of one', async () => {
        const waits = [];
        respond({ status: 503, body: '{"error":"no_capacity","message":"busy"}' });
        respond({ tweets: [] });

        await mirror.searchTweets({ apiKey: 'k', query: 'q' }, { delayMs: 4000, sleep: async ms => { waits.push(ms); } });

        expect(waits[0]).toBeGreaterThanOrEqual(4000);
    });

    it('a 429 that names no delay waits the usual few seconds', async () => {
        const waits = [];
        respond({ status: 429, body: 'slow down' });
        respond({ tweets: [] });

        const r = await mirror.searchTweets({ apiKey: 'k', query: 'q' }, { delayMs: 4000, sleep: async ms => { waits.push(ms); } });

        expect(r.ok).toBe(true);
        expect(waits[0]).toBeGreaterThanOrEqual(4000);
    });

    it('does not retry a rejected key or a timeout', async () => {
        respond({ status: 401, body: 'no' });
        await mirror.searchTweets({ apiKey: 'k', query: 'q' }, { delayMs: 0 });
        expect(global.fetch).toHaveBeenCalledTimes(1);

        global.fetch.mockClear();
        const abort = Object.assign(new Error('aborted'), { name: 'AbortError' });
        global.fetch.mockRejectedValueOnce(abort);
        const r = await mirror.searchTweets({ apiKey: 'k', query: 'q' }, { delayMs: 0 });
        expect(r.status).toBe(0);
        expect(global.fetch).toHaveBeenCalledTimes(1);
    });
});
