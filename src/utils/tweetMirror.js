// src/utils/tweetMirror.js
/**
 * Mirrors new posts from a handful of X accounts into a Discord channel.
 *
 * There is no free way to do this any more, and that is a finding rather than
 * an assumption: Nitter was tested across five instances (all dead, walled or
 * demanding a manually whitelisted reader), RSSHub's route is gone, the
 * syndication endpoint behind embedded timelines returns an empty body, and
 * fxtwitter has no timeline route at all. fxtwitter renders a post you already
 * have the id of; it cannot tell you that one exists. Both leakers do hold
 * real Bluesky handles, and both stopped posting to them in late 2024.
 *
 * So this pays a third-party search API, and the entire design is about paying
 * as little as possible.
 *
 * The vendor is TwitterAPIs (api.twitterapis.com). The first one,
 * twitterapi.io, shut down for good on 2026-12-19, which is the risk every
 * vendor here carries: they all read X without X's blessing. That is why the
 * vendor sits behind searchOnce() and fetchBalance() and nothing else.
 *
 * TwitterAPIs bills a flat $0.0008 per search call, whatever it returns, so
 * ONE query covering every account at once is still the lever: five accounts
 * cost the same as one. Because empty calls are billed too, the interval is
 * now the whole price dial, and it is a setting rather than a constant.
 *
 * The spend cap is enforced, not advisory. It is read before every request and
 * the poller goes quiet for the rest of the month once it is hit.
 */

const { EmbedBuilder } = require('discord.js');
const {
    getSpeakConfigValue,
    setSpeakConfigValue,
    claimTweet,
    releaseTweet,
    recordMirrorMessage,
    pruneMirroredTweets,
} = require('./db');
const logger = require('./logger');
const health = require('./health');

/**
 * A new name rather than the old TWITTERAPI_KEY. The old key belongs to a dead
 * vendor, and sent here it would earn a 401, which switches the mirror off.
 */
const KEY_ENV = 'TWITTERAPIS_KEY';
const apiKey = () => process.env[KEY_ENV] || null;

const API_ROOT = 'https://api.twitterapis.com';
const API_URL = `${API_ROOT}/twitter/tweet/advanced_search`;
const API_TIMEOUT_MS = 20_000;
/**
 * Their docs say 502, 503 and 504 mean "nothing was served or charged", so
 * the one retry is free.
 */
const RETRY_DELAY_MS = 4_000;
const RETRYABLE_STATUS = new Set([502, 503, 504]);
/**
 * A 429 is retried too, and both it and a 5xx wait for the delay they name,
 * because their capacity is shared and a busy moment says "retry after the
 * given delay; this response is not billed". Both seen on the first live day.
 * A delay longer than this is not waited out: the next scheduled poll is the
 * retry.
 */
const MAX_RATE_LIMIT_WAIT_MS = 20_000;

/**
 * What one search call costs, found or not. Their FAQ: "Empty calls are
 * billed too." Rate limits (429) and 5xx are not billed, and this only counts
 * calls that came back 2xx, so the meter matches the invoice.
 */
const COST_PER_CALL_USD = 0.0008;

/**
 * The vendor's own ledger, which is the only exact number in this system.
 * Free to call, and both figures are in dollars despite being named
 * credits_remaining and credits_used. The same response carries the account's
 * email and name; neither is read, kept or logged.
 */
const ACCOUNT_URL = `${API_ROOT}/account/me`;
const BALANCE_TTL_MS = 5 * 60 * 1000;

/**
 * How often a poll happens, in minutes, chosen in the panel.
 *
 * Every call is billed, so this IS the price: a month of 30-minute checks is
 * 1,440 calls, about $1.15. Ten-minute checks would be $3.46, over the $2 the
 * mirror is meant to cost. The choices stop at 20 because nothing faster fits.
 */
const INTERVAL_CHOICES_MIN = [20, 30, 40, 60];
const DEFAULT_INTERVAL_MIN = 30;
/**
 * How often the scheduler asks "is a poll due". A DB read (cached for 30s)
 * rather than an API call, so asking every minute costs nothing, and it is
 * what lets a new interval take effect without a restart.
 */
const SCHEDULER_TICK_MS = 60 * 1000;
/** Ticks land on minute boundaries; this stops a poll slipping a whole tick late. */
const DUE_SLACK_MS = 30 * 1000;

/**
 * How far back a poll will ever look. Without this, a bot that was down for
 * two days comes back and floods the channel with two days of leaks, and pays
 * per tweet to do it.
 */
const MAX_LOOKBACK_MS = 2 * 60 * 60 * 1000;
/** On the very first poll, with no stored cursor, reach back only this far. */
const FIRST_RUN_LOOKBACK_MS = 15 * 60 * 1000;
/**
 * Ceiling on messages per poll, so a burst cannot turn into a wall of posts.
 *
 * One per minute of interval, which keeps the hourly ceiling where it was
 * when this polled every ten minutes with a cap of ten. A flat cap would have
 * quietly tripled the losses on an update day just because checks got rarer.
 */
const postCapFor = intervalMin => Math.max(10, Math.round(Number(intervalMin) || DEFAULT_INTERVAL_MIN));

/**
 * How many results one search page holds. Their docs: the page is "fixed at
 * about 20", and `count` is "accepted but not honoured".
 *
 * A page this full probably has more behind it, so the poll asks for the next
 * one. A shorter page exhausted the window. "About" is why the bar is a little
 * under 20: a page trimmed to 19 is still a full page. The bar matters because
 * every page is another billed call, and asking for a second page whenever a
 * cursor exists would roughly double the bill on any poll that found anything.
 */
const SEARCH_PAGE_SIZE = 20;
const FULL_PAGE_MIN = 18;
/**
 * Pages per poll at most. Three pages is about 60 posts, the cap at a 60-minute
 * interval, so a burst that big is read whole; anything bigger is logged.
 */
const MAX_PAGES = 3;

const CHANNEL_KEY = 'tweet_mirror_channel_id';
const ENABLED_KEY = 'tweet_mirror_enabled';
const ACCOUNTS_KEY = 'tweet_mirror_accounts';
const SINCE_KEY = 'tweet_mirror_since_ms';
const SPEND_KEY = 'tweet_mirror_spend';
/**
 * A new key because the old one holds twitterapi.io credits (100,000 to the
 * dollar). Read against a balance in dollars it would report $720,000 billed.
 */
const BALANCE_KEY = 'tweet_mirror_balance_usd';
const BUDGET_KEY = 'tweet_mirror_budget_usd';
const STYLE_KEY = 'tweet_mirror_style';
const INTERVAL_KEY = 'tweet_mirror_interval_min';
/** When a search was last sent. The cursor is not this: it is the newest tweet seen. */
const LAST_POLL_KEY = 'tweet_mirror_last_poll_ms';

const DEFAULT_ACCOUNTS = ['FNFestival', 'HYPEX', 'ShiinaBR'];
const DEFAULT_BUDGET_USD = 2.0;
/** 'link' lets FixTweet render it (video plays); 'embed' builds our own. */
const DEFAULT_STYLE = 'link';

const X_BLUE = 0x1D9BF0;

/**
 * Where a link goes when Discord refuses to unfurl the one before it.
 *
 * The order is deliberate and the reason is not obvious. fxtwitter.com,
 * girlcockx.com, fixupx.com and twittpr.com are all FixTweet: same backend,
 * four doorways, verified by them returning byte-identical OG tags. Falling
 * from one to another only survives a DNS or per-domain problem, not the
 * service being down, which is the failure people actually notice.
 *
 * vxtwitter.com is a different project with different infrastructure, so it
 * is the first hop worth making. The second FixTweet domain sits after it as
 * cheap insurance against the per-domain case.
 *
 * Whatever survives all of them falls through to an embed built from data we
 * already hold, which cannot fail because nothing external renders it.
 */
const LINK_HOSTS = ['fxtwitter.com', 'vxtwitter.com', 'girlcockx.com'];

/**
 * How long Discord gets to attach an embed before it is called a failure.
 * Unfurling is usually well under a second; this is slack, not an estimate,
 * and it is spent after the message is already visible.
 */
const EMBED_GRACE_MS = 5_000;

let timer = null;
/**
 * Conditions already reported. A poller that runs every half hour forever
 * will say the same thing 1,400 times a month otherwise, and a log nobody can
 * skim is a log nobody reads. Each condition is announced once and stays quiet
 * until it actually clears.
 */
const complained = new Set();

// ── Query ───────────────────────────────────────────────────────────────────

/**
 * Builds the search query covering every account in one request.
 *
 * The parentheses are load-bearing. X's search grammar binds AND tighter than
 * OR, so `from:a OR from:b OR from:c since_time:N` parses as
 * "a, or b, or (c since N)": the time filter would attach to the last account
 * only, and the other two would return their entire recent history on every
 * single poll. That is both wrong and the expensive kind of wrong, since every
 * tweet returned is billed.
 *
 * @param {string[]} accounts bare handles, no leading @
 * @param {number} sinceSeconds unix seconds
 */
function buildQuery(accounts, sinceSeconds) {
    // Sanitised here rather than trusted from storage. The panel validates
    // what it writes, but this reads a config row, and a handle carrying a
    // space or a bracket would not fail loudly: it would quietly reshape the
    // query, and a reshaped query is billed exactly like a correct one.
    const clean = accounts
        .map(a => String(a).trim().replace(/^@/, ''))
        .filter(a => /^[A-Za-z0-9_]{1,15}$/.test(a));
    if (clean.length === 0) return null;

    const who = clean.map(a => `from:${a}`).join(' OR ');
    return `(${who}) -filter:replies since_time:${Math.floor(sinceSeconds)}`;
}

// ── Response handling ───────────────────────────────────────────────────────

/**
 * Pulls the few fields worth having out of a tweet, tolerating the shape
 * drifting underneath us. This is a scraped API standing in front of someone
 * else's private one, so field names are not a contract; anything missing
 * degrades the post rather than throwing.
 *
 * @returns {object|null} null when there is not enough to post
 */
function normalizeTweet(raw) {
    if (!raw || typeof raw !== 'object') return null;

    const id = raw.id ?? raw.id_str ?? raw.tweet_id;
    if (!id) return null;

    const author = raw.author ?? raw.user ?? {};
    const handle = author.userName ?? author.screen_name ?? author.username ?? null;
    if (!handle) return null;

    // Twitter's own format ("Tue Dec 10 07:00:30 +0000 2024") and ISO both
    // parse; anything else is treated as "just now" rather than dropped, since
    // an unparseable date is not a reason to lose the post.
    const parsed = Date.parse(raw.createdAt ?? raw.created_at ?? '');
    const atMs = Number.isFinite(parsed) ? parsed : Date.now();

    // TwitterAPIs documents snake_case extended_entities.media plus a `media`
    // alias at the top level; the camelCase one is the old vendor's shape.
    const media = raw.extended_entities?.media ?? raw.extendedEntities?.media
        ?? (Array.isArray(raw.media) ? raw.media : null) ?? raw.entities?.media ?? [];
    const photo = Array.isArray(media)
        ? media.find(m => (m?.type ?? 'photo') === 'photo')?.media_url_https ?? null
        : null;
    const hasVideo = Array.isArray(media) && media.some(m => m?.type === 'video' || m?.type === 'animated_gif');

    return {
        id: String(id),
        handle: String(handle),
        name: author.name ?? String(handle),
        avatar: author.profile_image_url ?? author.profilePicture ?? author.profile_image_url_https ?? null,
        text: typeof raw.text === 'string' ? raw.text : '',
        atMs,
        photo,
        hasVideo,
        likes: Number(raw.likeCount ?? raw.favorite_count ?? 0) || 0,
        retweets: Number(raw.retweetCount ?? raw.retweet_count ?? 0) || 0,
        // The link that embeds properly. Kept as the default host; linkFor()
        // produces the same URL against any of the fallbacks.
        url: linkFor(handle, id, LINK_HOSTS[0]),
    };
}

/** The same post, addressed to whichever embed service is being tried. */
function linkFor(handle, id, host) {
    return `https://${host}/${handle}/status/${id}`;
}

/**
 * Our own embed, for when FixTweet is not doing the rendering.
 * Kept deliberately close to what the link unfurl produces.
 */
function renderEmbed(tweet) {
    const embed = new EmbedBuilder()
        .setColor(X_BLUE)
        .setAuthor({
            name: `${tweet.name} (@${tweet.handle})`.slice(0, 256),
            url: `https://fxtwitter.com/${tweet.handle}`,
            ...(tweet.avatar ? { iconURL: tweet.avatar } : {}),
        })
        // The link matters more here than anywhere else: this embed exists
        // because no link service rendered one, so without it the message is
        // a dead end with no way through to the actual post.
        .setDescription(`${(tweet.text || '[no text]').slice(0, 3900)}\n\n[Open on X](${tweet.url})`)
        .setTimestamp(new Date(tweet.atMs));

    if (tweet.photo) embed.setImage(tweet.photo);

    const stats = [];
    // Locale pinned so the footer reads the same wherever the bot happens
    // to be running; bare toLocaleString() follows the host's locale.
    if (tweet.likes) stats.push(`${tweet.likes.toLocaleString('en-US')} likes`);
    if (tweet.retweets) stats.push(`${tweet.retweets.toLocaleString('en-US')} reposts`);
    if (tweet.hasVideo) stats.push('has video');
    embed.setFooter({ text: stats.length ? `X • ${stats.join(' • ')}` : 'X' });

    return embed;
}

// ── Getting one post onto the screen ────────────────────────────────────────

/**
 * Did Discord attach an embed to this message?
 *
 * Discord unfurls a link server-side after the message is already delivered,
 * so the object returned by send() never has the embed yet. The only way to
 * know is to wait and look again, forcing past the cache, because the cached
 * copy is the one from before the unfurl.
 */
async function embedLanded(channel, messageId, { waitMs = EMBED_GRACE_MS, sleep } = {}) {
    // unref'd: shutdown has an eight second budget and must not spend it
    // waiting to re-check a link that is almost certainly fine.
    const wait = sleep ?? (ms => new Promise(r => { const t = setTimeout(r, ms); t.unref?.(); }));
    await wait(waitMs);
    const fresh = await channel.messages.fetch({ message: messageId, force: true }).catch(() => null);
    // A message we cannot re-read is not evidence of a failed embed, and
    // replacing a link on that basis would be churn for nothing.
    if (!fresh) return true;
    return (fresh.embeds?.length ?? 0) > 0;
}

/**
 * Checks that a posted link actually rendered, and rewrites it until one does.
 *
 * A bare link is the best possible result: FixTweet shows the author, the
 * text, the images, and a video that plays inline. It is also the only part
 * of this that depends on somebody else's uptime, so when it produces nothing
 * the message is edited to the next service, and finally to an embed built
 * here from data already in hand.
 *
 * Runs after the message is on screen, never before, so a slow check delays
 * nothing. In the good case it is one background fetch and no edit at all.
 *
 * @returns {Promise<string>} what ended up rendering it
 */
async function repairEmbed(channel, tweet, message, { hosts = LINK_HOSTS, sleep } = {}) {
    for (let i = 0; i < hosts.length; i += 1) {
        if (await embedLanded(channel, message.id, { sleep })) {
            if (i > 0) {
                logger.info('[TWEETS] Fell back to another embed service', { host: hosts[i], tweetId: tweet.id });
            }
            return hosts[i];
        }
        const next = hosts[i + 1];
        if (!next) break;
        await message.edit({ content: linkFor(tweet.handle, tweet.id, next) }).catch(() => {});
    }

    // Every link service declined. Our own embed needs nobody else to render
    // it, so this is a floor rather than one more thing that can fail.
    logger.warn('[TWEETS] No link service produced an embed, using the built-in one', {
        tweetId: tweet.id, tried: hosts,
    });
    await message.edit({ content: '', embeds: [renderEmbed(tweet)] }).catch(() => {});
    return 'built-in';
}

// ── Spend ───────────────────────────────────────────────────────────────────

function monthKey(at = new Date()) {
    return at.toISOString().slice(0, 7);
}

/**
 * Current month's spend, resetting itself when the month turns over.
 *
 * Two containers overlapping during a deploy can each read-modify-write this
 * and lose a fraction of a cent of accounting. That is tolerable: this is a
 * brake, not a ledger, and the real invoice lives with the vendor.
 *
 * `lifetime` is the exception and does NOT reset with the month. It is the
 * only thing the vendor's ledger can be reconciled against, and a counter
 * that restarts every month can only be compared for four weeks at a time.
 * It is in dollars; the old vendor's `lifetime.credits` is left where it lies
 * and never read, so the two meters cannot mix.
 */
async function readSpend() {
    const stored = await getSpeakConfigValue(SPEND_KEY, null);
    const month = monthKey();
    const lifetime = {
        usd: Number(stored?.lifetime?.usd) || 0,
        sinceMs: Number(stored?.lifetime?.sinceMs) || 0,
    };
    if (!stored || stored.month !== month) {
        return { month, usd: 0, calls: 0, tweets: 0, posted: 0, lifetime };
    }
    return {
        month,
        usd: Number(stored.usd) || 0,
        calls: Number(stored.calls) || 0,
        tweets: Number(stored.tweets) || 0,
        posted: Number(stored.posted) || 0,
        lifetime,
    };
}

/**
 * Books what a poll cost. Flat per call: a call that returns nothing costs
 * exactly what a call that returns twenty does, so tweets are counted for the
 * panel and never priced.
 */
async function recordSpend(tweetsReturned, { calls = 1, now = Date.now() } = {}) {
    const spend = await readSpend();
    const n = Math.max(0, Math.floor(Number(calls) || 0));
    const cost = n * COST_PER_CALL_USD;
    const next = {
        month: spend.month,
        usd: Number((spend.usd + cost).toFixed(6)),
        calls: spend.calls + n,
        tweets: spend.tweets + Math.max(0, tweetsReturned),
        posted: spend.posted,
        lifetime: {
            usd: Number((spend.lifetime.usd + cost).toFixed(6)),
            sinceMs: spend.lifetime.sinceMs || now,
        },
    };
    await setSpeakConfigValue(SPEND_KEY, next);
    return next;
}

/**
 * How many of the tweets paid for actually reached the channel.
 *
 * Billing is per tweet returned, and the query returns things that get
 * dropped: a burst over the per-tick ceiling, a duplicate another container
 * already claimed. Without this the panel could say what was bought and never
 * what was used, which is the half that tells you a filter is wrong.
 */
async function recordPosted(count) {
    if (!(count > 0)) return null;
    const spend = await readSpend();
    const next = { ...spend, posted: (spend.posted || 0) + count };
    await setSpeakConfigValue(SPEND_KEY, next);
    return next;
}

/**
 * The vendor's ledger, in dollars, or null if unreachable.
 *
 * `usd` is what is left. `usedUsd` is everything ever spent on the account,
 * which only goes up, so it is the better thing to audit against: a top-up
 * changes the balance but leaves it alone. Only these two numbers are taken
 * from the response; the email and name beside them are dropped here.
 */
async function fetchBalance(key) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), API_TIMEOUT_MS);
    try {
        const res = await fetch(ACCOUNT_URL, {
            headers: { Authorization: `Bearer ${key}` },
            signal: controller.signal,
        });
        if (!res.ok) return null;
        const data = await res.json().catch(() => null);
        // Documented flat; the {data: ...} read is insurance against the
        // envelope other endpoints on other hosts have used.
        const body = data?.data && typeof data.data === 'object' ? data.data : data;
        const usd = Number(body?.credits_remaining);
        if (!Number.isFinite(usd)) return null;
        const used = Number(body?.credits_used);
        return { usd, usedUsd: Number.isFinite(used) ? used : null };
    } catch {
        return null;
    } finally {
        clearTimeout(timeout);
    }
}

/**
 * The balance, plus whether this bot's own meter agrees with the vendor's.
 *
 * Audited against a number that only ever rises: their `credits_used` when
 * they send it, otherwise the balance turned upside down (which rises as money
 * is spent and drops at a top-up, so a drop moves the reference instead of
 * reading as a refund). From the reference point both meters only climb, so
 * "they billed X, we counted Y" is a real audit rather than a snapshot.
 */
async function accountBalance(key, { now = Date.now(), force = false } = {}) {
    if (!key) return null;
    const stored = await getSpeakConfigValue(BALANCE_KEY, null);
    if (!force && stored && now - Number(stored.atMs || 0) < BALANCE_TTL_MS) return stored;

    const fresh = await fetchBalance(key);
    // Keep the last known reading rather than blanking the panel over a blip.
    if (!fresh) return stored;

    const spend = await readSpend();
    const meter = spend.lifetime.usd;
    const ledger = fresh.usedUsd ?? -fresh.usd;
    const kind = fresh.usedUsd === null ? 'balance' : 'used';
    const reset = !stored?.ref
        || stored.ref.kind !== kind
        || ledger < Number(stored.ref.ledger);
    const ref = reset ? { ledger, kind, meter, atMs: now } : stored.ref;

    const next = {
        usd: fresh.usd,
        meter,
        atMs: now,
        ref,
        billed: Number(Math.max(0, ledger - ref.ledger).toFixed(6)),
        counted: Number(Math.max(0, meter - ref.meter).toFixed(6)),
    };
    await setSpeakConfigValue(BALANCE_KEY, next);
    return next;
}

// ── The call ────────────────────────────────────────────────────────────────

/**
 * Their errors arrive as {error, message}. The message is the readable half,
 * and it is what the panel shows; raw text is the fallback for anything else.
 */
function errorText(body) {
    try {
        const data = JSON.parse(body);
        const text = data?.message ?? data?.msg ?? data?.error;
        if (text) return String(text).slice(0, 300);
    } catch { /* not JSON: fall through to the raw body */ }
    return String(body).slice(0, 300);
}

/**
 * How long a 429 asks to be left alone, from the body's retry_after_seconds
 * or the Retry-After header, whichever is there. Null when neither is.
 */
function retryAfterMs(res, body) {
    let fromBody;
    try { fromBody = JSON.parse(body)?.retry_after_seconds; } catch { /* not JSON */ }
    const seconds = delaySeconds(fromBody) ?? delaySeconds(res.headers?.get?.('retry-after'));
    return seconds === null ? null : seconds * 1000;
}

/**
 * A delay only when one was actually given. Plain Number() is the trap here:
 * a real fetch answers a missing header with null, and Number(null) is 0, so
 * "no delay named" used to read as "retry right now". A null in the body is
 * the same trap, and it also hid a good Retry-After header behind it.
 */
function delaySeconds(value) {
    if (typeof value === 'number') return Number.isFinite(value) && value >= 0 ? value : null;
    if (typeof value === 'string' && /^\s*\d+(\.\d+)?\s*$/.test(value)) return Number(value);
    return null;
}

async function searchOnce({ apiKey, query, cursor = null }) {
    const params = new URLSearchParams({ query, product: 'Latest' });
    if (cursor) params.set('cursor', cursor);
    const url = `${API_URL}?${params}`;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), API_TIMEOUT_MS);

    try {
        const res = await fetch(url, {
            headers: { Authorization: `Bearer ${apiKey}` },
            signal: controller.signal,
        });
        const body = await res.text();

        if (!res.ok) {
            // Both their "busy" (429) and their "no capacity" (503) name a
            // delay. Shown in the error too, so a failed test says how long
            // they asked for rather than just that they said no.
            const after = res.status === 429 || res.status >= 500 ? retryAfterMs(res, body) : null;
            return {
                ok: false,
                status: res.status,
                error: errorText(body) + (after !== null ? ` (they asked for ${Math.ceil(after / 1000)}s)` : ''),
                retryAfterMs: after,
            };
        }

        let data;
        try {
            data = JSON.parse(body);
        } catch {
            return { ok: false, status: res.status, error: 'response was not JSON' };
        }

        // A 200 carrying an error body. Left unhandled this is the worst
        // failure available: it reads as "nothing new", so the mirror looks
        // healthy, posts nothing forever, and still pays for every poll.
        if (data?.status === 'error' || data?.error) {
            return {
                ok: false,
                status: res.status,
                error: String(data.msg ?? data.message ?? data.error ?? 'API reported an error').slice(0, 300),
            };
        }

        // Documented with `tweets` at the root. A {data: {tweets}} envelope is
        // read as well, because the last vendor used both shapes on one host
        // and reading both costs a line.
        const payload = Array.isArray(data?.tweets) ? data
            : Array.isArray(data?.data?.tweets) ? data.data
                : data;

        return {
            ok: true,
            status: res.status,
            tweets: Array.isArray(payload?.tweets) ? payload.tweets : [],
            // No has_next_page here: "stop when next_cursor is null or empty".
            nextCursor: typeof payload?.next_cursor === 'string' && payload.next_cursor
                ? payload.next_cursor
                : null,
        };
    } catch (error) {
        const reason = error.name === 'AbortError' ? `timed out after ${API_TIMEOUT_MS}ms` : error.message;
        return { ok: false, status: 0, error: reason };
    } finally {
        clearTimeout(timeout);
    }
}

/**
 * One retry, only for the vendor's own "try again shortly" answers: a 5xx
 * after a few seconds, or a 429 after the delay it names (when that delay is
 * short). Neither is billed, so the retry is free. A timeout is not retried:
 * it already spent 20s, and the next poll is coming anyway.
 */
async function searchTweets(args, { delayMs = RETRY_DELAY_MS, sleep } = {}) {
    const wait = sleep ?? (ms => new Promise(resolve => setTimeout(resolve, ms)));
    const first = await searchOnce(args);
    if (first.ok) return first;

    if (RETRYABLE_STATUS.has(first.status) || first.status === 429) {
        // The named delay, or the usual few seconds when none is named. A
        // fixed 4s was not enough for their 503 on the first live day, which
        // named a delay of its own.
        const named = first.retryAfterMs ?? delayMs;
        if (named > MAX_RATE_LIMIT_WAIT_MS) return first;
        // A beat past what was asked, so the retry does not land on the edge.
        await wait(named + 250);
        return searchOnce(args);
    }
    return first;
}

/** One line per distinct problem, rather than one per poll. */
function complainOnce(key, level, message, meta) {
    // The same two calls are the mirror's health signal, because they already
    // are its record of what is wrong. Reported on every poll rather than only
    // on the first, so the "since" clock keeps running: a key rejected forty
    // minutes ago should say so, not read as if it just happened.
    //
    // Never 'down', however bad it is. A mirror that has stopped is a feature
    // the server is missing, not a bot that cannot work, and if everything can
    // turn the dot red then red stops meaning anything.
    health.report('tweets', 'degraded', message.replace(/^\[TWEETS\]\s*/, ''));

    if (complained.has(key)) return;
    complained.add(key);
    logger[level](message, meta);
}

/**
 * Marks a class of problem as over, so that if it ever comes back it is
 * announced again. Scoped by prefix because the key carries the detail (which
 * status code, which channel) and any of them clearing means the same thing.
 */
function resolved(prefix) {
    for (const key of complained) {
        if (key.startsWith(prefix)) complained.delete(key);
    }
    // Only when the last complaint is gone: one fixed problem out of two is
    // not a working mirror.
    if (complained.size === 0) health.report('tweets', 'ok');
}

// ── The tick ────────────────────────────────────────────────────────────────

/**
 * One poll: read the cursor, ask for anything newer, post what nobody else
 * has posted, move the cursor.
 *
 * Never throws. Returns a summary so the command and the tests can see what
 * happened without reading the log.
 */
/** The interval the panel chose, held to the offered choices. */
async function readIntervalMin() {
    const stored = Number(await getSpeakConfigValue(INTERVAL_KEY, DEFAULT_INTERVAL_MIN));
    return INTERVAL_CHOICES_MIN.includes(stored) ? stored : DEFAULT_INTERVAL_MIN;
}

/**
 * Asks for pages until the window is exhausted, the page cap is reached, or
 * the cap on money would be crossed. Every page is a billed call, so a second
 * one is only requested behind a page that came back full.
 *
 * @returns {{ok: boolean, tweets?: object[], calls: number, more?: boolean,
 *   status?: number, error?: string}} `calls` counts only billed (2xx) calls
 */
async function searchAll({ apiKey: key, query, maxPages = MAX_PAGES, budgetLeftUsd = Infinity, sleep }) {
    const seen = new Map();
    let cursor = null;
    let calls = 0;
    for (let page = 0; page < maxPages; page += 1) {
        // The first page was already cleared by the caller's cap check.
        if (page > 0 && (calls + 1) * COST_PER_CALL_USD > budgetLeftUsd) {
            return { ok: true, tweets: [...seen.values()], calls, more: true };
        }
        const result = await searchTweets({ apiKey: key, query, cursor }, { sleep });
        if (!result.ok) {
            // A failure after page one keeps what page one found: it was paid
            // for. `partial` tells the caller the older pages are still owed,
            // so it must not move the cursor past them.
            if (page === 0) return { ...result, calls: 0 };
            return { ok: true, tweets: [...seen.values()], calls, more: false, partial: true };
        }
        calls += 1;
        // Pages can overlap at the seam; the id is the identity.
        for (const t of result.tweets) {
            const id = t?.id ?? t?.id_str;
            seen.set(id === undefined ? Symbol('no-id') : String(id), t);
        }
        if (!result.nextCursor || result.tweets.length < FULL_PAGE_MIN) {
            return { ok: true, tweets: [...seen.values()], calls, more: false };
        }
        cursor = result.nextCursor;
    }
    return { ok: true, tweets: [...seen.values()], calls, more: true };
}

async function runOnce(client, { now = Date.now(), sleep } = {}) {
    const key = apiKey();
    if (!key) return { skipped: `no ${KEY_ENV} set` };

    const channelId = await getSpeakConfigValue(CHANNEL_KEY, null);
    if (!channelId) return { skipped: 'no channel set' };
    if ((await getSpeakConfigValue(ENABLED_KEY, true)) === false) return { skipped: 'disabled' };

    const accounts = await getSpeakConfigValue(ACCOUNTS_KEY, DEFAULT_ACCOUNTS);
    if (!Array.isArray(accounts) || accounts.length === 0) return { skipped: 'no accounts set' };

    const budget = Number(await getSpeakConfigValue(BUDGET_KEY, DEFAULT_BUDGET_USD)) || DEFAULT_BUDGET_USD;
    const spend = await readSpend();
    if (spend.usd >= budget) {
        complainOnce(`budget:${spend.month}`, 'warn', '[TWEETS] Monthly budget reached, polling paused', {
            month: spend.month, spentUsd: spend.usd, budgetUsd: budget,
        });
        return { skipped: 'budget reached', spend, budget };
    }
    resolved('budget:');

    // The cursor, clamped so a long outage cannot turn into a flood or a bill.
    const stored = Number(await getSpeakConfigValue(SINCE_KEY, 0)) || 0;
    const sinceMs = Math.max(stored || (now - FIRST_RUN_LOOKBACK_MS), now - MAX_LOOKBACK_MS);

    const query = buildQuery(accounts, sinceMs / 1000);
    if (!query) {
        complainOnce('handles', 'error', '[TWEETS] No usable handles configured', { accounts });
        return { skipped: 'no valid handles' };
    }
    resolved('handles');

    // Stamped before the request, so the scheduler's "is one due" clock
    // counts this poll whether it succeeds, fails or throws.
    await setSpeakConfigValue(LAST_POLL_KEY, now);

    const intervalMin = await readIntervalMin();
    const postCap = postCapFor(intervalMin);
    const result = await searchAll({
        apiKey: key,
        query,
        // Enough pages to fill this poll's post cap, and never more.
        maxPages: Math.min(MAX_PAGES, Math.ceil(postCap / SEARCH_PAGE_SIZE)),
        budgetLeftUsd: budget - spend.usd,
        sleep,
    });

    if (!result.ok) {
        // A rejected key is the one failure that never fixes itself, so it
        // stops the poller instead of burning a request every half hour.
        if (result.status === 401 || result.status === 403) {
            await setSpeakConfigValue(ENABLED_KEY, false);
            complainOnce('auth', 'error', '[TWEETS] API key rejected, mirror disabled', {
                status: result.status, error: result.error,
            });
            return { skipped: 'api key rejected', status: result.status };
        }
        // Out of prepaid credit. Not switched off, unlike a bad key: a top-up
        // fixes it, and the next poll after one should just work.
        if (result.status === 402) {
            complainOnce('credit', 'error', '[TWEETS] Out of prepaid credit; top up and it resumes by itself', {
                error: result.error,
            });
            return { skipped: 'out of prepaid credit', status: 402, error: result.error };
        }
        // Everything else is weather: rate limits, blips, timeouts.
        complainOnce(`http:${result.status}`, 'warn', '[TWEETS] Poll failed', {
            status: result.status, error: result.error,
        });
        return { skipped: 'request failed', status: result.status, error: result.error };
    }

    // 'auth' too: a key that was rejected, fixed, and then rejected again
    // would otherwise stay silent the second time, which is exactly when
    // being told matters.
    resolved('http:');
    resolved('auth');
    resolved('credit');
    const newSpend = await recordSpend(result.tweets.length, { calls: result.calls, now });

    const found = result.tweets
        .map(normalizeTweet)
        .filter(Boolean)
        .sort((a, b) => a.atMs - b.atMs);

    if (found.length === 0) {
        await setSpeakConfigValue(SINCE_KEY, now);
        return { posted: 0, found: 0, spend: newSpend };
    }

    // Keep the newest when a burst overflows, but deliver oldest first so the
    // channel reads in the order things happened.
    const selected = found.slice(-postCap);
    const dropped = found.length - selected.length;

    // Only true when the last page read was still full: see FULL_PAGE_MIN. A
    // cursor alone means nothing, and warning on one taught the last version
    // of this to cry wolf on every poll that found a single post.
    const trulyMorePages = result.more;

    if (dropped > 0 || trulyMorePages) {
        logger.warn('[TWEETS] Some posts in this window will not be delivered', {
            found: found.length, posting: selected.length, dropped,
            returned: result.tweets.length, morePages: trulyMorePages,
        });
    }

    const channel = await client.channels.fetch(channelId).catch(() => null);
    if (!channel?.isTextBased?.()) {
        complainOnce(`channel:${channelId}`, 'error', '[TWEETS] Channel missing or not a text channel', { channelId });
        return { skipped: 'channel unreachable', channelId, spend: newSpend };
    }
    resolved('channel:');

    const style = await getSpeakConfigValue(STYLE_KEY, DEFAULT_STYLE);
    let posted = 0;
    /** Exposed so callers that care (the tests) can wait for the repair pass. */
    let verification = null;

    const delivered = [];
    const failed = [];
    for (const tweet of selected) {
        // The claim is what makes two overlapping containers safe, and it has
        // to happen before the send: claiming after would let both post first.
        if (!(await claimTweet(tweet.id))) continue;
        try {
            const message = await channel.send(style === 'embed'
                ? { embeds: [renderEmbed(tweet)] }
                : { content: linkFor(tweet.handle, tweet.id, LINK_HOSTS[0]) });
            posted += 1;
            // Guarded rather than assumed: it is already on screen by now, so
            // anything odd about the returned object is a bookkeeping problem,
            // and letting it throw would log a successful post as a failure.
            if (message?.id) {
                delivered.push({ tweet, message });
                // So that replying to this post does not wake the bot up.
                recordMirrorMessage(tweet.id, message.id)
                    .catch(e => logger.warn('[TWEETS] Could not record message id', { error: e.message }));
            }
        } catch (error) {
            // Hand the claim back and hold the cursor short of this post, so
            // the next poll gets to try again. Without that pair, the single
            // most likely failure here (pointed at a channel the bot cannot
            // type in) silently drops every post while the panel keeps
            // reporting a healthy, spending mirror.
            failed.push(tweet);
            await releaseTweet(tweet.id).catch(() => {});
            logger.error('[TWEETS] Could not post', { tweetId: tweet.id, error: error.message });
        }
    }

    // After everything is on screen, and deliberately not awaited: this is
    // seconds of waiting per message, and none of it should hold up the next
    // post or the cursor write below. Losing it to a shutdown costs nothing,
    // because the un-repaired state is the one that works nearly always.
    if (style !== 'embed' && delivered.length) {
        verification = Promise.all(delivered.map(d =>
            repairEmbed(channel, d.tweet, d.message, { sleep }).catch(e =>
                logger.warn('[TWEETS] Embed check failed', { tweetId: d.tweet.id, error: e.message }))
        ));
    }

    // Normally to the newest thing seen: anything older was delivered,
    // deliberately dropped, or claimed by the other container, and none of
    // those wants looking at again.
    //
    // When a send failed, the cursor stops just short of the oldest failure
    // instead, so the next poll refetches it. That window cannot grow without
    // bound because the lookback clamp above outruns it after two hours, which
    // is what keeps a permanently unpostable tweet from wedging the mirror
    // forever while still giving a transient failure several chances.
    const oldestFailure = failed.length
        ? failed.reduce((a, b) => (a.atMs <= b.atMs ? a : b))
        : null;
    if (oldestFailure) {
        complainOnce(`send:${channelId}`, 'error', '[TWEETS] Posting failed; holding the cursor so nothing is lost', {
            channelId, failed: failed.length, posted,
        });
    } else {
        resolved('send:');
    }
    let nextSince = oldestFailure ? oldestFailure.atMs - 1 : found[found.length - 1].atMs;
    // A later page failed: the posts it held are older than everything just
    // posted, so moving the cursor to the newest would skip them for good.
    // Holding it costs the next poll one page it has already seen (the claims
    // stop any repeat post), and the two-hour clamp still bounds the window.
    if (result.partial) {
        nextSince = Math.min(nextSince, sinceMs);
        logger.warn('[TWEETS] A later page failed; holding the cursor so the next poll fetches it', {
            posted, found: found.length,
        });
    }
    await setSpeakConfigValue(SINCE_KEY, nextSince);

    if (posted > 0) {
        logger.info('[TWEETS] Posted', { posted, found: found.length, spentUsd: newSpend.usd });
        await recordPosted(posted).catch(() => { /* bookkeeping, never the tick */ });
        pruneMirroredTweets().catch(e => logger.warn('[TWEETS] Prune failed', { error: e.message }));
    }

    return { posted, found: found.length, dropped, spend: newSpend, verification };
}

// ── Proving it works ────────────────────────────────────────────────────────

/**
 * Fetches a deliberately wide window so there is certainly something to find,
 * and reports what came back.
 *
 * This exists because "0 posts fetched" is both what a working mirror looks
 * like on a quiet half hour and what a broken one looks like forever, and the
 * last vendor's call log did not distinguish them either: it showed no calls
 * at all for a request that had demonstrably been billed.
 *
 * One page only. It is a test, and a second page would double its price to
 * prove nothing the first one did not.
 *
 * Deliberately does not move the cursor and does not claim anything, so it
 * cannot eat a post the real poller would have made. It does record the
 * spend, because the money is just as real as any other request.
 *
 * @returns {Promise<object>} what it found, or why it could not look
 */
async function testFetch({ hoursBack = 6 } = {}) {
    const key = apiKey();
    if (!key) return { ok: false, reason: `no ${KEY_ENV} set` };

    const accounts = await getSpeakConfigValue(ACCOUNTS_KEY, DEFAULT_ACCOUNTS);
    if (!Array.isArray(accounts) || accounts.length === 0) return { ok: false, reason: 'no accounts set' };

    const budget = Number(await getSpeakConfigValue(BUDGET_KEY, DEFAULT_BUDGET_USD)) || DEFAULT_BUDGET_USD;
    const spend = await readSpend();
    if (spend.usd >= budget) return { ok: false, reason: 'budget reached' };

    const sinceMs = Date.now() - hoursBack * 60 * 60 * 1000;
    const query = buildQuery(accounts, sinceMs / 1000);
    if (!query) return { ok: false, reason: 'no usable handles (letters, numbers and _ only, max 15)' };

    const result = await searchTweets({ apiKey: key, query });

    if (!result.ok) {
        const reason = result.status === 401 || result.status === 403 ? `the key was rejected (${result.status})`
            : result.status === 402 ? 'out of prepaid credit (402)'
                : `request failed (${result.status})`;
        return { ok: false, reason, error: result.error, query };
    }

    const newSpend = await recordSpend(result.tweets.length);
    const found = result.tweets.map(normalizeTweet).filter(Boolean).sort((a, b) => b.atMs - a.atMs);

    // Per handle, because "12 tweets" could still be one account working and
    // two silently misspelled.
    const perAccount = {};
    for (const t of found) perAccount[t.handle] = (perAccount[t.handle] ?? 0) + 1;

    // X handles are case-insensitive and the API answers in the account's own
    // casing, so a watch list entry of "shiinabr" would never match the
    // "ShiinaBR" that comes back, and a perfectly healthy account would be
    // reported as silent every single time.
    const answered = new Set(Object.keys(perAccount).map(h => h.toLowerCase()));

    return {
        ok: true,
        hoursBack,
        query,
        raw: result.tweets.length,
        found: found.length,
        perAccount,
        // Which of the watched handles returned nothing. A silent account is
        // usually just quiet, but it is also what a typo looks like, and the
        // caller cannot tell the two apart without knowing who was asked.
        silent: accounts
            .map(a => String(a).trim().replace(/^@/, ''))
            .filter(a => a && !answered.has(a.toLowerCase())),
        // Saying "found 20" without saying there were more turns a truncated
        // sample into a wrong answer. Saying "found 7+" when seven is the
        // whole truth is the same disease pointing the other way, which is
        // what believing a bare "more" flag produced: the panel put a "+" on
        // every check it ever ran. Only a full page can have more behind it.
        more: Boolean(result.nextCursor) && result.tweets.length >= FULL_PAGE_MIN,
        newest: found[0] ?? null,
        // What THIS request cost, kept separate from the running total. The
        // two are trivially confusable and one of them is the number that
        // answers "should I be worried".
        callUsd: COST_PER_CALL_USD,
        budgetUsd: budget,
        spend: newSpend,
    };
}

// ── Scheduling ──────────────────────────────────────────────────────────────

/**
 * Polls if the chosen interval has passed since the last search.
 *
 * Driven by a cheap one-minute tick rather than a timer set to the interval,
 * for two reasons: a new interval from the panel applies at once without a
 * restart, and a deploy no longer means an extra billed poll a minute after
 * boot, since the last poll time lives in the database and survives it.
 */
async function pollIfDue(client, { now = Date.now(), sleep } = {}) {
    const intervalMs = (await readIntervalMin()) * 60_000;
    const last = Number(await getSpeakConfigValue(LAST_POLL_KEY, 0)) || 0;
    if (now - last < intervalMs - DUE_SLACK_MS) return { skipped: 'not due' };
    return runOnce(client, { now, sleep });
}

function startTweetMirror(client) {
    if (timer) return;

    const tick = () => {
        pollIfDue(client).catch(e => logger.error('[TWEETS] Poll threw', { error: e.message }));
    };

    timer = setInterval(tick, SCHEDULER_TICK_MS);
    timer.unref();

    logger.info('[TWEETS] Mirror scheduled', { checkEverySeconds: SCHEDULER_TICK_MS / 1000 });
}

function stopTweetMirror() {
    if (timer) { clearInterval(timer); timer = null; }
}

/** What a month of checks costs at a given interval, found or not. */
function monthlyUsdAt(intervalMin) {
    const pollsPerMonth = (30 * 24 * 60) / intervalMin;
    return Number((pollsPerMonth * COST_PER_CALL_USD).toFixed(2));
}

/** Everything the /tweets_settings panel needs, in one read. */
async function mirrorStatus({ refreshBalance = false } = {}) {
    const [channelId, enabled, accounts, lastPoll, budget, style, intervalMin] = await Promise.all([
        getSpeakConfigValue(CHANNEL_KEY, null),
        getSpeakConfigValue(ENABLED_KEY, true),
        getSpeakConfigValue(ACCOUNTS_KEY, DEFAULT_ACCOUNTS),
        getSpeakConfigValue(LAST_POLL_KEY, 0),
        getSpeakConfigValue(BUDGET_KEY, DEFAULT_BUDGET_USD),
        getSpeakConfigValue(STYLE_KEY, DEFAULT_STYLE),
        readIntervalMin(),
    ]);
    const spend = await readSpend();

    // One call, only when somebody is looking at the panel, and cached for
    // five minutes so the Refresh button cannot turn into a poller.
    const balance = await accountBalance(apiKey(), { force: refreshBalance })
        .catch(() => null);

    return {
        hasKey: Boolean(apiKey()),
        keyEnv: KEY_ENV,
        channelId: channelId || null,
        enabled: enabled !== false,
        accounts: Array.isArray(accounts) ? accounts : DEFAULT_ACCOUNTS,
        lastPollMs: Number(lastPoll) || 0,
        budgetUsd: Number(budget) || DEFAULT_BUDGET_USD,
        style: style === 'embed' ? 'embed' : 'link',
        spend,
        balance,
        running: Boolean(timer),
        intervalMin,
        intervalMs: intervalMin * 60_000,
        // Since every call is billed, this is not a floor any more so much as
        // the bill itself; busy days add the odd second page on top.
        floorUsdPerMonth: monthlyUsdAt(intervalMin),
    };
}

module.exports = {
    startTweetMirror,
    stopTweetMirror,
    runOnce,
    pollIfDue,
    testFetch,
    mirrorStatus,
    monthlyUsdAt,
    postCapFor,
    buildQuery,
    normalizeTweet,
    renderEmbed,
    repairEmbed,
    embedLanded,
    linkFor,
    LINK_HOSTS,
    EMBED_GRACE_MS,
    readSpend,
    recordSpend,
    recordPosted,
    accountBalance,
    monthKey,
    BALANCE_KEY,
    CHANNEL_KEY,
    ENABLED_KEY,
    ACCOUNTS_KEY,
    SINCE_KEY,
    SPEND_KEY,
    BUDGET_KEY,
    STYLE_KEY,
    INTERVAL_KEY,
    LAST_POLL_KEY,
    INTERVAL_CHOICES_MIN,
    DEFAULT_INTERVAL_MIN,
    DEFAULT_ACCOUNTS,
    DEFAULT_BUDGET_USD,
    KEY_ENV,
    searchTweets,
    SEARCH_PAGE_SIZE,
    FULL_PAGE_MIN,
    MAX_PAGES,
    MAX_LOOKBACK_MS,
    COST_PER_CALL_USD,
};
