import { createHash, randomBytes, timingSafeEqual } from "node:crypto"
import { ConnectionError, ConnectionService } from "./connection"
import { ExchangedCredentials, PLATFORM, TlyApiError } from "./public-api"
import { SealedRecords, Snapshot } from "./records"
import { SealedValueUnreadable } from "./secret-box"

/** Server-side state of one authorization; sealed at rest because it holds the PKCE verifier. */
export type PendingConnect = {
  stateHash: string
  verifier: string
  expiresAt: number
  userId: string
  /** Dashboard page that started, where the callback hands `state` and `code` back. */
  adminUrl: string
  popup: boolean
  redirectUri: string
  currency: string
  code: string | null
  credentials: ExchangedCredentials | null
}

export type ConnectResult = { result: string; retry: boolean }

/** Browser-local names of the connect handshake the Dashboard listens to (`dashboard/logic.ts`). */
const CONNECT_CHANNEL = "tly-pay-connect"
const CONNECT_STORAGE_KEY = "tly-pay-connect-result"
const CONNECT_RESULT_TYPE = "tly-pay-connect-result"

const STATE = /^[A-Za-z0-9_-]{43}$/
const EXPIRED_TEXT = "This TLY Pay connection request expired. Start the connection again in the Vendure Dashboard."

/**
 * The page `/tly-pay/connect/return` answers when nothing is pending, so the window it ran in is unknown:
 * it relays `connection_expired` to the Dashboard tab like the popup does and closes. A tab that cannot
 * close (the same-tab flow) keeps the message. The CSP allows only its script.
 */
export function expiredReturnPage(): { html: string; csp: string } {
  const json = (value: unknown) => JSON.stringify(value).replace(/</g, "\\u003c")
  const script = `(function(){var payload=${json({ type: CONNECT_RESULT_TYPE, result: "connection_expired", retry: "" })};`
    + `try{new BroadcastChannel(${json(CONNECT_CHANNEL)}).postMessage(payload);}catch(e){}`
    + `try{localStorage.setItem(${json(CONNECT_STORAGE_KEY)},JSON.stringify({type:payload.type,result:payload.result,`
    + "retry:payload.retry,at:Date.now()}));}catch(e){}"
    + "try{window.close();}catch(e){}})();"
  const hash = createHash("sha256").update(script).digest("base64")
  return {
    html: "<!doctype html><meta charset=\"utf-8\"><meta name=\"robots\" content=\"noindex\"><title>TLY Pay</title>"
      + `<p>${EXPIRED_TEXT}</p><script>${script}</script>`,
    csp: `default-src 'none'; script-src 'sha256-${hash}'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
  }
}

/**
 * Account connection through the TLY Pay consent page.
 *
 * Start keeps the PKCE verifier, the browser state hash, the starting Administrator, the Dashboard
 * page and whether a popup runs the flow, sealed server-side for the packaged connection TTL; starting
 * again supersedes the pending authorization. The callback URL sent to TLY Pay never changes. TLY Pay
 * returns to `/tly-pay/connect/return`, which needs no session and only forwards `state` and `code`
 * into the Dashboard. The signed-in Administrator who started then completes it: the one-time code is
 * exchanged at `POST /v1/plugins/vendure/exchange` with the installed API Key for lost-response
 * recovery, the credentials are saved with the pending state before they are validated, and a
 * retryable failure keeps the authorization for Retry within the same lifetime.
 */
export class ConnectFlow {
  constructor(private readonly records: SealedRecords, private readonly connections: ConnectionService,
    private readonly nowSecs: () => number = () => Math.floor(Date.now() / 1000)) {}

  /** Returns the consent page URL to open in the popup or the current tab. */
  async start(input: { userId: string; adminUrl: string; popup: boolean; currency: string }): Promise<string> {
    const release = await this.connections.release()
    if (release === null) throw new ConnectionError("connection_unavailable")
    if (input.userId === "" || !validAdminUrl(input.adminUrl)) throw new ConnectionError("forbidden")
    if (!/^[A-Z]{3}$/.test(input.currency)) throw new ConnectionError("currency_mismatch")
    const urls = this.connections.urls()
    const existing = await this.connections.get()
    const state = token()
    const verifier = token()
    const pending: PendingConnect = {
      stateHash: sha256(state), verifier, expiresAt: this.nowSecs() + release.connectionTtlSecs,
      userId: input.userId, adminUrl: input.adminUrl, popup: input.popup, redirectUri: urls.callback,
      currency: input.currency, code: null, credentials: null,
    }
    await this.records.overwrite("pending_connect", pending)
    const query = new URLSearchParams({
      state,
      code_challenge: createHash("sha256").update(verifier).digest("base64url"),
      redirect_uri: urls.callback,
      webhook_url: urls.webhook,
      currency: input.currency,
      bound_store_id: existing?.storeId ?? "",
    })
    return `${release.consoleOrigin}/connect/${PLATFORM}?${query.toString()}`
  }

  /**
   * Where the callback sends the browser: the Dashboard page of the pending authorization with
   * `state` and `code` (empty when cancelled), or with `connection_expired` for a state that is not the
   * current one. Null when nothing is pending.
   */
  async returnTarget(state: string, code: string): Promise<string | null> {
    const pending = await this.pending()
    if (pending === null) return null
    const query = new URLSearchParams({ tly_popup: pending.data.popup ? "1" : "0" })
    if (this.matches(pending.data, state)) {
      query.set("tly_state", state)
      query.set("tly_code", /^[\x21-\x7e]{1,512}$/.test(code) ? code : "")
    } else {
      query.set("tly_result", "connection_expired")
    }
    return `${pending.data.adminUrl}?${query.toString()}`
  }

  /**
   * Finishes an authorization with the code from the callback, or retries it with the saved code when
   * `code` is null.
   */
  async complete(state: string, code: string | null, userId: string): Promise<ConnectResult> {
    let pending = await this.pending()
    if (pending === null || !this.matches(pending.data, state) || userId === "" || pending.data.userId !== userId) {
      return { result: "connection_expired", retry: false }
    }
    if (code === "") {
      await this.records.delete("pending_connect")
      return { result: "connection_cancelled", retry: false }
    }
    const saved = pending.data.code
    if (code === null ? saved === null : saved !== null && saved !== code) {
      return { result: "connection_expired", retry: false }
    }
    try {
      if (saved === null) pending = await this.save(pending, { ...pending.data, code })
      if (pending.data.credentials === null) {
        const existing = await this.connections.get()
        let credentials: ExchangedCredentials
        try {
          credentials = await (await this.connections.api()).exchangeConnection(pending.data.code as string,
            pending.data.verifier, pending.data.redirectUri, existing?.apiKey ?? "")
        } catch (error) {
          if (error instanceof TlyApiError) throw ConnectionError.fromApi(error)
          throw error
        }
        pending = await this.save(pending, { ...pending.data, credentials })
      }
      const latest = await this.pending()
      if (latest === null || !this.matches(latest.data, state)) return { result: "connection_expired", retry: false }
      await this.connections.install(pending.data.credentials as ExchangedCredentials, pending.data.currency)
    } catch (error) {
      if (!(error instanceof ConnectionError)) throw error
      if (!retryable(error)) {
        await this.records.delete("pending_connect")
        return { result: error.code, retry: false }
      }
      return { result: error.code, retry: true }
    }
    await this.records.delete("pending_connect")
    return { result: "saved", retry: false }
  }

  private async save(current: Snapshot<PendingConnect>, next: PendingConnect): Promise<Snapshot<PendingConnect>> {
    if (!await this.records.replace("pending_connect", current, next)) throw new ConnectionError("connection_expired")
    return { data: next, revision: current.revision + 1 }
  }

  private async pending(): Promise<Snapshot<PendingConnect> | null> {
    try {
      return await this.records.read<PendingConnect>("pending_connect")
    } catch (error) {
      if (error instanceof SealedValueUnreadable) return null
      throw error
    }
  }

  private matches(pending: PendingConnect, state: string): boolean {
    if (!STATE.test(state)) return false
    const expected = Buffer.from(pending.stateHash, "hex")
    const actual = Buffer.from(sha256(state), "hex")
    return expected.byteLength === actual.byteLength && timingSafeEqual(expected, actual)
      && pending.expiresAt > this.nowSecs()
  }
}

/**
 * A lost response, an outage or a validation failure the merchant can correct in TLY Pay keeps the
 * authorization; a rejected authorization or binding is final and needs a new connection.
 */
export function retryable(err: ConnectionError): boolean {
  return !err.rejected && !err.code.startsWith("platform_")
    && !["unauthorized", "forbidden", "not_found"].includes(err.code)
}

function validAdminUrl(value: string): boolean {
  try {
    const url = new URL(value)
    return (url.protocol === "https:" || url.protocol === "http:") && url.hostname !== "" && !url.username
      && !url.password && !url.search && !url.hash && value.length <= 2048
  } catch {
    return false
  }
}

function token(): string {
  return randomBytes(32).toString("base64url")
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex")
}
