import { loadConfig, siteUrl } from "./config.js";
import { log } from "./log.js";
import { sleep } from "./util.js";
import type { AmcResponse, Session } from "./types.js";

const maxRetries = 6;
const baseDelay = Number(process.env.RETRY_BASE_MS ?? 500);
const requestTimeout = 30_000;

let dryRun = false;
let writesLeft = Number.POSITIVE_INFINITY;

export function configureWrites(options: { dryRun: boolean; limit: number }): void {
  dryRun = options.dryRun;
  writesLeft = options.limit;
}

export function isDryRun(): boolean {
  return dryRun;
}

export function canWrite(needed = 1): boolean {
  return dryRun || writesLeft >= needed;
}

function logParams(params: Record<string, string | number>): Record<string, string | number> {
  const { source: _source, ...rest } = params;
  return rest;
}

async function request(url: string, init: RequestInit): Promise<Response> {
  return fetch(url, { ...init, signal: AbortSignal.timeout(requestTimeout) });
}

export async function callAmc(
  session: Session,
  params: Record<string, string | number>
): Promise<AmcResponse | null> {
  const config = loadConfig();
  const body = new URLSearchParams({
    wikidot_token7: session.token7,
    ...Object.fromEntries(Object.entries(params).map(([key, value]) => [key, String(value)])),
  }).toString();

  for (let attempt = 0; attempt < maxRetries; attempt++) {
    try {
      const res = await request(`${siteUrl()}/ajax-module-connector.php`, {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          "User-Agent": config.userAgent,
          Referer: `${siteUrl()}/`,
          Cookie: session.cookie,
        },
        body,
      });

      if (res.status !== 429 && res.status < 500) {
        const json = (await res.json()) as AmcResponse;
        if (json.status !== "try_again") return json;
      }
    } catch (err) {
      log.warn({ err, attempt, params: logParams(params) }, "amc request error");
    }
    if (attempt < maxRetries - 1) await sleep(baseDelay * 2 ** attempt);
  }

  log.warn({ params: logParams(params) }, "amc gave up");
  return null;
}

export async function writeAmc(
  session: Session,
  params: Record<string, string | number>,
  alreadyDone: string[] = []
): Promise<{ ok: boolean; status: string; response: AmcResponse | null }> {
  if (dryRun) {
    log.info({ params: logParams(params) }, "dry run, write skipped");
    return { ok: true, status: "ok", response: { status: "ok" } };
  }
  writesLeft--;
  const response = await callAmc(session, { moduleName: "Empty", callbackIndex: 1, ...params });
  const status = response?.status ?? "no_response";
  const ok = status === "ok" || alreadyDone.includes(status);
  if (ok) log.info({ params: logParams(params), status }, "write done");
  else log.warn({ params: logParams(params), status, message: response?.message }, "write failed");
  await sleep(Math.min(baseDelay, 300));
  return { ok, status, response };
}

export async function fetchPage(
  session: Session,
  url: string
): Promise<{ status: number; location: string | null; text: string } | null> {
  const config = loadConfig();

  for (let attempt = 0; attempt < maxRetries; attempt++) {
    try {
      const res = await request(url, {
        headers: {
          "User-Agent": config.userAgent,
          Referer: `${siteUrl()}/`,
          Cookie: session.cookie,
        },
        redirect: "manual",
      });
      if (res.status !== 429 && res.status < 500) {
        return { status: res.status, location: res.headers.get("location"), text: await res.text() };
      }
    } catch (err) {
      log.warn({ err, attempt, url }, "fetch error");
    }
    if (attempt < maxRetries - 1) await sleep(baseDelay * 2 ** attempt);
  }

  return null;
}

export async function fetchText(session: Session, url: string): Promise<string | null> {
  const page = await fetchPage(session, url);
  return page && page.status === 200 ? page.text : null;
}
