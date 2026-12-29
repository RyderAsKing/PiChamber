// Shared wall-clock ticker: subscribers of the same interval share one timer
// and one `now`, so N live readers cost one interval rather than N. A leaf with
// no app imports so `WorkingMark` can tick on the same channel as the duration
// counters without pulling the hooks or stores in.

type Subscriber = (now: number) => void;

type TickerChannel = {
    subscribers: Set<Subscriber>;
    timerId: number | null;
};

const tickerChannels = new Map<number, TickerChannel>();

const getTickerChannel = (intervalMs: number): TickerChannel => {
    const existing = tickerChannels.get(intervalMs);
    if (existing) {
        return existing;
    }

    const created: TickerChannel = {
        subscribers: new Set<Subscriber>(),
        timerId: null,
    };
    tickerChannels.set(intervalMs, created);
    return created;
};

/** Calls `subscriber` once with the baseline `now`, then on every shared tick of `intervalMs`. */
export const subscribeToTicker = (intervalMs: number, subscriber: Subscriber): (() => void) => {
    const channel = getTickerChannel(intervalMs);
    channel.subscribers.add(subscriber);
    subscriber(Date.now());

    if (channel.timerId === null && typeof window !== 'undefined') {
        channel.timerId = window.setInterval(() => {
            const now = Date.now();
            channel.subscribers.forEach((listener) => {
                listener(now);
            });
        }, intervalMs);
    }

    return () => {
        const tracked = tickerChannels.get(intervalMs);
        if (!tracked) {
            return;
        }

        tracked.subscribers.delete(subscriber);
        if (tracked.subscribers.size > 0) {
            return;
        }

        if (tracked.timerId !== null && typeof window !== 'undefined') {
            window.clearInterval(tracked.timerId);
        }
        tickerChannels.delete(intervalMs);
    };
};
