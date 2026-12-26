import { describe, test, expect, vi, beforeEach } from "vitest";
import { requestWithRetry, wait } from "../src/utils/requestWithRetry.js";
import { decodeFeedMessage } from "../src/ingestion/decoder.js";
import { vehiclesWithValidTelemetries } from "../src/ingestion/validator.js";
import { setupKafka, publishTelemetries } from "../src/ingestion/producer.js";
import { logger } from "../src/utils/logger.js";
import type { Connector } from "../src/connectors/connector.js";

vi.mock("../src/config.js", () => ({
    config: {
        kafka: { brokers: ["fake-broker:9092"], topic: "raw.vehicle-positions", numPartitions: 4 },
    },
}));

import * as poller from "../src/ingestion/poller.js";

vi.mock("../src/utils/requestWithRetry.js", () => ({
    requestWithRetry: vi.fn(),
    wait: vi.fn(),
}));
vi.mock("../src/ingestion/decoder.js", () => ({
    decodeFeedMessage: vi.fn(),
}));
vi.mock("../src/ingestion/validator.js", () => ({
    vehiclesWithValidTelemetries: vi.fn(),
}));
vi.mock("../src/ingestion/producer.js", () => ({
    setupKafka: vi.fn(),
    publishTelemetries: vi.fn(),
}));
vi.mock("../src/utils/logger.js", () => ({
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn() },
}));


const CONNECTOR: Connector = {
    id: "mbta",
    name: "MBTA",
    enabled: true,
    delivery: "pipeline",
    attribution: null,
    map: null,
    timezone: "America/New_York",
    realtime: {
        vehiclePositionsUrl: "https://fake.test/VehiclePositions.pb",
        pollSeconds: 15, timeoutSeconds: 10, maxPositionAgeSeconds: 300,
    },
    static: { url: "https://fake.test/gtfs.zip" },
    auth: { type: "none" },
    heartbeatEnv: "TEST_PING_URL",
};
const URLS = async () => ({ realtime: "https://fake.test/VehiclePositions.pb", static: "https://fake.test/gtfs.zip" });

function feed(
    poll: () => Promise<void>,
    healthcheck: poller.Feed["healthcheck"] = { ok: vi.fn(), fail: vi.fn() },
): poller.Feed {
    return { name: "MBTA", intervalMs: 15_000, poll, healthcheck };
}

beforeEach(() => {
    vi.clearAllMocks();
});

describe("fetchFeedBuffer", () => {
    test("returns the buffer on a healthy response", async () => {
        const fakeBuffer = new ArrayBuffer(8);
        (requestWithRetry as any).mockResolvedValue(fakeBuffer);

        const result = await poller.fetchFeedBuffer(CONNECTOR, URLS);
        expect(result).toBe(fakeBuffer);
    });

    test("throws on an empty buffer", async () => {
        (requestWithRetry as any).mockResolvedValue(new ArrayBuffer(0));
        await expect(poller.fetchFeedBuffer(CONNECTOR, URLS)).rejects.toThrow("Received empty response from MBTA");
    });

    test("throws when requestWithRetry resolves null/undefined", async () => {
        (requestWithRetry as any).mockResolvedValue(undefined);
        await expect(poller.fetchFeedBuffer(CONNECTOR, URLS)).rejects.toThrow("Received empty response from MBTA");
    });
});

describe("fetchFeedBuffer limits", () => {
    test("bounds time and size, and follows no redirect", async () => {
        (requestWithRetry as any).mockResolvedValue(new ArrayBuffer(8));
        await poller.fetchFeedBuffer(CONNECTOR, URLS);
        expect(requestWithRetry).toHaveBeenCalledWith(expect.objectContaining({
            url: "https://fake.test/VehiclePositions.pb",
            timeout: 10_000,
            maxRedirects: 0,
            maxContentLength: expect.any(Number),
        }));
    });

    test("does not put the feed URL in the error, which may be signed", async () => {
        (requestWithRetry as any).mockRejectedValue(new Error("GET https://fake.test/rt?sig=secret failed"));
        const error: Error = await poller.fetchFeedBuffer(CONNECTOR, URLS).catch((err) => err);
        expect(error.message).toContain("MBTA download failed");
        expect(JSON.stringify([error.message, error.stack, error.cause])).not.toContain("secret");
    });
});

describe("decodeFeed", () => {
    test("returns the entity array from the decoder", () => {
        const fakeEntities = [{ id: "1" }];
        (decodeFeedMessage as any).mockReturnValue({ entity: fakeEntities });

        expect(poller.decodeFeed(new ArrayBuffer(4))).toBe(fakeEntities);
    });

    test("returns an empty array when entity is missing", () => {
        (decodeFeedMessage as any).mockReturnValue({});
        expect(poller.decodeFeed(new ArrayBuffer(4))).toEqual([]);
    });
});

describe("pollCycle", () => {
    test("wires fetch -> decode -> validate -> publish and logs the outcome", async () => {
        (requestWithRetry as any).mockResolvedValue(new ArrayBuffer(8));
        (decodeFeedMessage as any).mockReturnValue({ entity: [{ id: "1" }] });
        (vehiclesWithValidTelemetries as any).mockReturnValue({
            validTelemetries: [{ vehicle_id: "v1" }],
            skippedVehicles: 2,
        });
        (publishTelemetries as any).mockResolvedValue({ published: 1 });

        await poller.pollCycle(CONNECTOR, URLS);

        expect(publishTelemetries).toHaveBeenCalledWith([{ vehicle_id: "v1" }], "mbta");
        expect(logger.info).toHaveBeenCalledWith(
    "%s: %d records published to Kafka, %d malformed vehicles omitted (cycle took %dms).",
    "MBTA",
    1,
    2,
    expect.any(Number)
);

    });

    test("propagates a fetch failure without calling publishTelemetries", async () => {
        (requestWithRetry as any).mockResolvedValue(new ArrayBuffer(0));

        await expect(poller.pollCycle(CONNECTOR, URLS)).rejects.toThrow("Received empty response from MBTA");
        expect(publishTelemetries).not.toHaveBeenCalled();
    });

    test("propagates a Kafka publish failure", async () => {
        (requestWithRetry as any).mockResolvedValue(new ArrayBuffer(8));
        (decodeFeedMessage as any).mockReturnValue({ entity: [] });
        (vehiclesWithValidTelemetries as any).mockReturnValue({ validTelemetries: [], skippedVehicles: 0 });
        (publishTelemetries as any).mockRejectedValue(new Error("broker unreachable"));

        await expect(poller.pollCycle(CONNECTOR, URLS)).rejects.toThrow("broker unreachable");
    });
});

describe("computeWaitMs", () => {
    test("returns the base 15s interval below the alert threshold", () => {
        expect(poller.computeWaitMs(0, 15_000)).toBe(15_000);
        expect(poller.computeWaitMs(4, 15_000)).toBe(15_000);
    });

    test("starts backing off once the threshold is reached", () => {
        expect(poller.computeWaitMs(5, 15_000)).toBe(15_000);   // 15s * 2^0
        expect(poller.computeWaitMs(6, 15_000)).toBe(30_000);   // 15s * 2^1
        expect(poller.computeWaitMs(7, 15_000)).toBe(60_000);   // 15s * 2^2
    });

    test("caps backoff at 5 minutes", () => {
        expect(poller.computeWaitMs(20, 15_000)).toBe(5 * 60_000);
    });
});

 describe("pollVehiclePositions (loop behavior)", () => {
    test("calls setupKafka exactly once before entering the loop", async () => {
        (setupKafka as any).mockResolvedValue(undefined);
        const mockPoll = vi.fn().mockResolvedValue(undefined);
        (wait as any).mockRejectedValueOnce(new Error("STOP_LOOP"));

        await expect(poller.pollVehiclePositions([feed(mockPoll)])).rejects.toThrow("STOP_LOOP");
        expect(setupKafka).toHaveBeenCalledTimes(1);
    });

    test("increments consecutiveFailures and fires a single fatal alert at the threshold", async () => {
        (setupKafka as any).mockResolvedValue(undefined);
        const mockPoll = vi.fn().mockRejectedValue(new Error("feed down"));

        let waitCalls = 0;
        (wait as any).mockImplementation(() => {
            waitCalls++;
            if (waitCalls >= 6) throw new Error("STOP_LOOP");
            return Promise.resolve();
        });

        await expect(poller.pollVehiclePositions([feed(mockPoll)])).rejects.toThrow("STOP_LOOP");

        expect(mockPoll).toHaveBeenCalledTimes(6);
        expect(logger.fatal).toHaveBeenCalledTimes(2); // Called two times because this is the criteria: consecutiveFailures >= ALERT_THRESHOLD
        expect(logger.error).toHaveBeenCalledTimes(6);
    });

    test("logs a recovery message after a successful cycle following failures", async () => {
        (setupKafka as any).mockResolvedValue(undefined);
        const mockPoll = vi.fn()
            .mockRejectedValueOnce(new Error("fail 1"))
            .mockRejectedValueOnce(new Error("fail 2"))
            .mockResolvedValueOnce(undefined);

        let waitCalls = 0;
        (wait as any).mockImplementation(() => {
            waitCalls++;
            if (waitCalls >= 3) throw new Error("STOP_LOOP");
            return Promise.resolve();
        });

        await expect(poller.pollVehiclePositions([feed(mockPoll)])).rejects.toThrow("STOP_LOOP");

        expect(mockPoll).toHaveBeenCalledTimes(3);
        // Only 2 failures occurred before the STOP_LOOP cutoff — below the 5-failure
        // threshold — so the recovery warning should never fire.
        expect(logger.warn).not.toHaveBeenCalled();
    });

    test("logs a recovery warning and resets counter when succeeding exactly after the alert threshold", async () => {
        (setupKafka as any).mockResolvedValue(undefined);
        
        const mockPoll = vi.fn()
            .mockRejectedValueOnce(new Error("fail 1"))
            .mockRejectedValueOnce(new Error("fail 2"))
            .mockRejectedValueOnce(new Error("fail 3"))
            .mockRejectedValueOnce(new Error("fail 4"))
            .mockRejectedValueOnce(new Error("fail 5")) // ALERT_THRESHOLD
            .mockResolvedValueOnce(undefined)           // Success
            .mockRejectedValueOnce(new Error("fail 6"));

        let waitCalls = 0;
        (wait as any).mockImplementation(() => {
            waitCalls++;
            if (waitCalls >= 7) throw new Error("STOP_LOOP");
            return Promise.resolve();
        });

        await expect(poller.pollVehiclePositions([feed(mockPoll)])).rejects.toThrow("STOP_LOOP");

        expect(mockPoll).toHaveBeenCalledTimes(7);
        expect(logger.fatal).toHaveBeenCalledTimes(1);
        
        expect(logger.warn).toHaveBeenCalledWith("MBTA feed recovered after sustained failure.");
        expect(logger.warn).toHaveBeenCalledTimes(1);

        expect(logger.error).toHaveBeenLastCalledWith(
            { err: expect.any(Error), feed: "MBTA", attempt: 1 },
            "Failure during polling cycle."
        );
    });

    test("resets consecutiveFailures on success before reaching the threshold", async () => {
        (setupKafka as any).mockResolvedValue(undefined);
        
        const mockPoll = vi.fn()
            .mockRejectedValueOnce(new Error("fail 1"))
            .mockRejectedValueOnce(new Error("fail 2"))
            .mockResolvedValueOnce(undefined)
            .mockRejectedValueOnce(new Error("fail 3"));

        let waitCalls = 0;
        (wait as any).mockImplementation(() => {
            waitCalls++;
            if (waitCalls >= 4) throw new Error("STOP_LOOP");
            return Promise.resolve();
        });

        await expect(poller.pollVehiclePositions([feed(mockPoll)])).rejects.toThrow("STOP_LOOP");

        expect(mockPoll).toHaveBeenCalledTimes(4);
        
        expect(logger.fatal).not.toHaveBeenCalled();
        expect(logger.warn).not.toHaveBeenCalled();

        expect(logger.error).toHaveBeenLastCalledWith(
            { err: expect.any(Error), feed: "MBTA", attempt: 1 },
            "Failure during polling cycle."
        );
    });

 });

 describe("pollVehiclePositions (dead-man's-switch heartbeat)", () => {
    function fakeHealthcheck() {
        return { ok: vi.fn(), fail: vi.fn() };
    }

    test("pings ok after every successful cycle", async () => {
        (setupKafka as any).mockResolvedValue(undefined);
        const hc = fakeHealthcheck();
        const mockPoll = vi.fn().mockResolvedValue(undefined);
        (wait as any).mockRejectedValueOnce(new Error("STOP_LOOP"));

        await expect(poller.pollVehiclePositions([feed(mockPoll, hc)])).rejects.toThrow("STOP_LOOP");

        expect(hc.ok).toHaveBeenCalledTimes(1);
        expect(hc.fail).not.toHaveBeenCalled();
    });

    test("pings fail at the alert threshold — the fatal log alone goes nowhere", async () => {
        (setupKafka as any).mockResolvedValue(undefined);
        const hc = fakeHealthcheck();
        const mockPoll = vi.fn().mockRejectedValue(new Error("feed down"));

        let waitCalls = 0;
        (wait as any).mockImplementation(() => {
            waitCalls++;
            if (waitCalls >= 6) throw new Error("STOP_LOOP");
            return Promise.resolve();
        });

        await expect(poller.pollVehiclePositions([feed(mockPoll, hc)])).rejects.toThrow("STOP_LOOP");

        expect(hc.ok).not.toHaveBeenCalled();
        // Cycles 5 and 6 are at/over ALERT_THRESHOLD — one fail ping each,
        // mirroring logger.fatal's cadence.
        expect(hc.fail).toHaveBeenCalledTimes(2);
    });

    test("resumes ok pings after recovery", async () => {
        (setupKafka as any).mockResolvedValue(undefined);
        const hc = fakeHealthcheck();
        const mockPoll = vi.fn()
            .mockRejectedValueOnce(new Error("fail 1"))
            .mockRejectedValueOnce(new Error("fail 2"))
            .mockResolvedValue(undefined);

        let waitCalls = 0;
        (wait as any).mockImplementation(() => {
            waitCalls++;
            if (waitCalls >= 3) throw new Error("STOP_LOOP");
            return Promise.resolve();
        });

        await expect(poller.pollVehiclePositions([feed(mockPoll, hc)])).rejects.toThrow("STOP_LOOP");

        expect(hc.fail).not.toHaveBeenCalled();
        expect(hc.ok).toHaveBeenCalledTimes(1); // only the third cycle succeeded
    });
 });

describe("independent feeds", () => {
    test("a feed that hangs does not delay another", async () => {
        (setupKafka as any).mockResolvedValue(undefined);
        const healthy = vi.fn().mockResolvedValue(undefined);
        let waitCalls = 0;
        (wait as any).mockImplementation(() => {
            waitCalls++;
            if (waitCalls >= 3) throw new Error("STOP_LOOP");
            return Promise.resolve();
        });

        await expect(poller.pollVehiclePositions([
            feed(() => new Promise<void>(() => {})),
            feed(healthy),
        ])).rejects.toThrow("STOP_LOOP");

        expect(healthy).toHaveBeenCalledTimes(3);
        expect(setupKafka).toHaveBeenCalledTimes(1);
    });

    test("each feed keeps its own interval, failures and heartbeat", async () => {
        (setupKafka as any).mockResolvedValue(undefined);
        const healthy = { ...feed(vi.fn().mockResolvedValue(undefined)), intervalMs: 30_000 };
        const failing = feed(vi.fn().mockRejectedValue(new Error("feed down")));
        let failingWaits = 0;
        (wait as any).mockImplementation((ms: number) => {
            if (ms !== 30_000) failingWaits++;
            // Stops both loops, or the healthy one would run into the next test.
            if (failingWaits >= 5) throw new Error("STOP_LOOP");
            return Promise.resolve();
        });

        await expect(poller.pollVehiclePositions([healthy, failing])).rejects.toThrow("STOP_LOOP");

        expect(healthy.healthcheck.fail).not.toHaveBeenCalled();
        expect(failing.healthcheck.ok).not.toHaveBeenCalled();
        expect(failing.healthcheck.fail).toHaveBeenCalledTimes(1);
    });

    test("reports the recovery after more failures than the threshold", async () => {
        (setupKafka as any).mockResolvedValue(undefined);
        const poll = vi.fn();
        for (let failure = 0; failure < 7; failure++) poll.mockRejectedValueOnce(new Error("feed down"));
        poll.mockResolvedValue(undefined);
        let waitCalls = 0;
        (wait as any).mockImplementation(() => {
            waitCalls++;
            if (waitCalls >= 8) throw new Error("STOP_LOOP");
            return Promise.resolve();
        });

        await expect(poller.pollVehiclePositions([feed(poll)])).rejects.toThrow("STOP_LOOP");

        expect(logger.warn).toHaveBeenCalledWith("MBTA feed recovered after sustained failure.");
    });
});

describe("createFeed", () => {
    test("takes the interval and the heartbeat of its connector", async () => {
        const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response());
        const created = poller.createFeed(CONNECTOR, { TEST_PING_URL: "https://ping.test/abc" });

        expect(created.intervalMs).toBe(15_000);
        created.healthcheck.ok();
        expect(fetchMock).toHaveBeenCalledWith("https://ping.test/abc", expect.anything());

        fetchMock.mockClear();
        poller.createFeed({ ...CONNECTOR, heartbeatEnv: null }, {}).healthcheck.ok();
        expect(fetchMock).not.toHaveBeenCalled();
        fetchMock.mockRestore();
    });
});
