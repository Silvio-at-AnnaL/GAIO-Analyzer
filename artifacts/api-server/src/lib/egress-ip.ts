import { isIP } from "node:net";
import { logger } from "./logger.js";
import { usageEnvironment } from "./usage-events.js";

const EGRESS_IP_SOURCES = [
  { name: "api.ipify.org", url: "https://api.ipify.org" },
  { name: "checkip.amazonaws.com", url: "https://checkip.amazonaws.com" },
] as const;

const EGRESS_IP_TIMEOUT_MS = 3_000;

export async function lookupEgressIp(
  fetchImpl: typeof fetch = fetch,
): Promise<{ ip: string | null; source: string | null; durationMs: number; reason?: string }> {
  const startedAt = Date.now();
  let lastReason: "timeout" | "invalid_response" | "fetch_failed" = "fetch_failed";

  for (const source of EGRESS_IP_SOURCES) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), EGRESS_IP_TIMEOUT_MS);
    timer.unref?.();
    try {
      const response = await fetchImpl(source.url, { signal: controller.signal });
      if (!response.ok) {
        lastReason = "fetch_failed";
        continue;
      }
      const value = (await response.text()).trim();
      if (isIP(value) !== 0) {
        return {
          ip: value,
          source: source.name,
          durationMs: Date.now() - startedAt,
        };
      }
      lastReason = "invalid_response";
    } catch (err) {
      if (controller.signal.aborted || (err instanceof Error && err.name === "AbortError")) {
        lastReason = "timeout";
      } else {
        lastReason = "fetch_failed";
      }
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    ip: null,
    source: null,
    durationMs: Date.now() - startedAt,
    reason: lastReason,
  };
}

export function logEgressIp(): void {
  try {
    void lookupEgressIp()
      .then(({ ip, source, durationMs, reason }) => {
        logger.info(
          {
            ip,
            source,
            env: usageEnvironment,
            durationMs,
            ...(reason ? { reason } : {}),
          },
          "egress ip determined",
        );
      })
      .catch(() => {
        // Diagnostic only — never delay or fail a run.
      });
  } catch {
    // Diagnostic only — never delay or fail a run.
  }
}
