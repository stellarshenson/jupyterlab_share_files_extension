/**
 * Typed API client for the share-files server extension.
 */

import { URLExt } from '@jupyterlab/coreutils';
import { ServerConnection } from '@jupyterlab/services';
import { nullTranslator } from '@jupyterlab/translation';

import {
  ICertificate,
  IConnection,
  IRemoteRequest,
  IRemoteShare,
  IRequest,
  IShare
} from './types';

const NAMESPACE = 'jupyterlab-share-files-extension';
const trans = nullTranslator.load('jupyterlab_share_files_extension');

const NO_CONNECTION = 'No connection to the server';

/** The one error for "no answer from this extension's server". */
function noConnection(): Error {
  return new ServerConnection.NetworkError(new TypeError(NO_CONNECTION));
}

/** A proxy's or a hub's status. JupyterHub answers 424 for a stopped lab
 * server; this server never sends 424. */
function isGatewayStatus(status: number): boolean {
  return status >= 502 || status === 424;
}

/** The text of a failed action that may have called a JupyterLab service.
 * Those raise a parse error for a 200 answer that is not JSON, and a gateway
 * page gets JupyterLab's default message; `requestAPI` throws neither. */
export function errorMessage(err: any): string {
  if (
    err instanceof ServerConnection.NetworkError ||
    err instanceof SyntaxError ||
    (err instanceof ServerConnection.ResponseError &&
      isGatewayStatus(err.response.status) &&
      (err.response.status === 424 ||
        err.message ===
          `Invalid response: ${err.response.status} ${err.response.statusText}`))
  ) {
    return NO_CONNECTION;
  }
  return String(err?.message || err);
}

/** Low-level request to the server extension's API namespace. A refusal
 * the server names with a slug carries it on the thrown error as `reason`.
 * No answer from this server - the request or its body read failed, or a
 * proxy, a hub or a sign-in page answered in its place - is a NetworkError. */
async function requestAPI<T>(
  endPoint: string,
  serverSettings: ServerConnection.ISettings,
  init: RequestInit = {}
): Promise<T> {
  const requestUrl = URLExt.join(serverSettings.baseUrl, NAMESPACE, endPoint);
  let response: Response;
  let data: any;
  try {
    response = await ServerConnection.makeRequest(
      requestUrl,
      init,
      serverSettings
    );
    data = await response.text();
  } catch {
    throw noConnection();
  }
  try {
    data = JSON.parse(data);
  } catch {
    // every answer of this server is JSON
    if (response.ok) {
      throw noConnection();
    }
  }
  if (!response.ok) {
    // this server's own 502 and the hub's relayed one carry `error`
    if (isGatewayStatus(response.status) && !data?.error) {
      throw noConnection();
    }
    const reason = data && typeof data.reason === 'string' ? data.reason : '';
    const message =
      (reason && hubReasonText(reason)) ||
      (data && data.error) ||
      (data && data.message) ||
      // never the body itself: it may be the source of a page
      `HTTP ${response.status}`;
    throw Object.assign(new ServerConnection.ResponseError(response, message), {
      reason,
      // a connect the peer's certificate stopped: what the trust dialog shows
      certificate: (data && data.certificate) as ICertificate | undefined
    });
  }
  return data as T;
}

function jsonBody(body: any): RequestInit {
  return {
    method: 'POST',
    body: JSON.stringify(body),
    headers: { 'Content-Type': 'application/json' }
  };
}

// --------------------------------------------------------------------------- //
// Info
// --------------------------------------------------------------------------- //

/** Hub mode: what the hub allows this user, from GET capabilities. */
export interface IHubInfo {
  /** The hub answered; false carries reason and message instead. */
  available: boolean;
  allow_share?: boolean;
  allow_request?: boolean;
  /** Refusal slug (closed set, see hubReasonText) - '' when nothing refuses */
  reason?: string;
  message?: string;
  /** The hub's fileshare app is serving recipients */
  serving?: boolean;
  /** The group policy requires a password on every share and request */
  password_required?: boolean;
  max_share_bytes?: number | null;
  max_upload_bytes?: number | null;
  max_shares?: number | null;
  retention_days?: number | null;
}

export interface IExtensionInfo {
  storage_path: string;
  shares_subdir: string;
  requests_subdir: string;
  /** 'hub' when the lab was spawned by galaxahub with SHARE_FILES_PUBLIC_ZONE=hub;
   * absent or 'standalone' otherwise. */
  mode?: 'standalone' | 'hub';
  /** Hub mode only */
  hub?: IHubInfo;
  /** Configured external origin (e.g. a Cloudflare tunnel host) links are
   * rewritten to; empty when none is configured OR the tunnel is off. */
  public_base_url?: string;
  /** A tunnel is set up (cloudflare setup ran), regardless of the toggle. */
  tunnel_configured?: boolean;
  /** Tunnel toggle: public links when true, private when false. */
  tunnel_active?: boolean;
  /** Server brings the tunnel up at startup. */
  tunnel_autostart?: boolean;
  /** The cloudflared daemon process is running. */
  tunnel_running?: boolean;
  /** Hub mode: the group policy has a tunnel at all - the header icon is
   * shown only while this is true. */
  tunnel_available?: boolean;
  /** Hub mode: the hub's tunnel connector is up and serving. */
  tunnel_ready?: boolean;
  /** Hub mode: the lab's stored default - every new share and request is
   * switched on to the tunnel while true. */
  tunnel_default?: boolean;
}

export function getInfo(
  s: ServerConnection.ISettings
): Promise<IExtensionInfo> {
  return requestAPI('api/info', s);
}

export interface ITunnelState {
  tunnel_configured: boolean;
  tunnel_active: boolean;
  tunnel_autostart: boolean;
  tunnel_running: boolean;
}

/** Toggle the Cloudflare tunnel (active: public vs private links) or
 * persist the autostart preference. Returns the new state. In hub mode
 * `active` flips the Cloudflare switch on every share and request and
 * sets the default for the next one. */
export function setTunnel(
  s: ServerConnection.ISettings,
  body: { active?: boolean; autostart?: boolean }
): Promise<ITunnelState> {
  return requestAPI('api/tunnel', s, jsonBody(body));
}

/** Hub mode: the panel's change stream (a WebSocket). The browser cannot
 * set headers on a WebSocket, so the token rides the query string when the
 * server settings say it must. */
export function streamUrl(s: ServerConnection.ISettings): string {
  const url = URLExt.join(s.wsUrl, NAMESPACE, 'api', 'stream');
  return s.appendToken && s.token
    ? `${url}?token=${encodeURIComponent(s.token)}`
    : url;
}

/** Provision Cloudflare sharing from the panel - same inputs and sequence
 * as `cloudflare setup` (token, account id, hostname, private_base_url). */
export function setupTunnel(
  s: ServerConnection.ISettings,
  body: {
    token: string;
    account_id: string;
    hostname: string;
    private_base_url: string;
  }
): Promise<ITunnelState> {
  return requestAPI('api/tunnel/setup', s, jsonBody(body));
}

/** Reset Cloudflare sharing - same as `cloudflare reset`: credentials,
 * tunnel state and base URLs cleared; Cloudflare-side resources kept. */
export function resetTunnel(
  s: ServerConnection.ISettings
): Promise<ITunnelState & { reset: string[] }> {
  return requestAPI('api/tunnel/reset', s, jsonBody({}));
}

export interface ILinkCheck {
  reachable: boolean;
  /** The address the lab server opened */
  link?: string;
  /** The HTTP status the link answered */
  status?: number;
  /** Why nothing answered, in plain words */
  error?: string;
}

/** Server-side probe of a generated public link - the server fetches its
 * own link (through the Cloudflare edge when configured) and reports
 * whether it answers. A frontend fetch would be blocked by CORS. */
export function checkLink(
  s: ServerConnection.ISettings,
  kind: 'share' | 'request',
  id: string
): Promise<ILinkCheck> {
  return requestAPI(`api/link-check?kind=${kind}&id=${id}`, s);
}

// --------------------------------------------------------------------------- //
// Shares
// --------------------------------------------------------------------------- //

export function listShares(
  s: ServerConnection.ISettings
): Promise<{ shares: IShare[] }> {
  return requestAPI('api/shares', s);
}

export function createShare(
  s: ServerConnection.ISettings,
  name: string,
  paths: string[],
  password = ''
): Promise<IShare> {
  return requestAPI('api/shares', s, jsonBody({ name, paths, password }));
}

export function getShare(
  s: ServerConnection.ISettings,
  id: string
): Promise<IShare> {
  return requestAPI(`api/shares/${id}`, s);
}

export function deleteShare(
  s: ServerConnection.ISettings,
  id: string
): Promise<{ ok: boolean }> {
  return requestAPI(`api/shares/${id}`, s, { method: 'DELETE' });
}

/** `folder` is the workspace path of a folder inside the share; without it
 * the items land at the top of the share. */
export function addShareItems(
  s: ServerConnection.ISettings,
  id: string,
  paths: string[],
  folder?: string
): Promise<IShare> {
  return requestAPI(`api/shares/${id}/items`, s, jsonBody({ paths, folder }));
}

export function removeShareItems(
  s: ServerConnection.ISettings,
  id: string,
  names: string[]
): Promise<IShare> {
  // Names go in query params - DELETE bodies are unreliable through proxies
  const qs = names.map(n => `name=${encodeURIComponent(n)}`).join('&');
  return requestAPI(`api/shares/${id}/items?${qs}`, s, { method: 'DELETE' });
}

/** Hub mode: rename one entry of a share; a `newName` under another folder
 * of the share moves it there. */
export function renameShareItem(
  s: ServerConnection.ISettings,
  id: string,
  name: string,
  newName: string
): Promise<{ ok: boolean }> {
  return requestAPI(`api/shares/${id}/items`, s, {
    ...jsonBody({ name, new_name: newName }),
    method: 'PUT'
  });
}

/** Give a share a new name; its id and link stay. */
export function renameShare(
  s: ServerConnection.ISettings,
  id: string,
  name: string
): Promise<{ id: string; name: string }> {
  return requestAPI(`api/shares/${id}/name`, s, {
    ...jsonBody({ name }),
    method: 'PUT'
  });
}

// --------------------------------------------------------------------------- //
// Requests
// --------------------------------------------------------------------------- //

export function listRequests(
  s: ServerConnection.ISettings
): Promise<{ requests: IRequest[] }> {
  return requestAPI('api/requests', s);
}

export function createRequest(
  s: ServerConnection.ISettings,
  name: string,
  password = ''
): Promise<IRequest> {
  return requestAPI('api/requests', s, jsonBody({ name, password }));
}

export function getRequest(
  s: ServerConnection.ISettings,
  id: string
): Promise<IRequest> {
  return requestAPI(`api/requests/${id}`, s);
}

export function deleteRequest(
  s: ServerConnection.ISettings,
  id: string
): Promise<{ ok: boolean }> {
  return requestAPI(`api/requests/${id}`, s, { method: 'DELETE' });
}

export function removeRequestUpload(
  s: ServerConnection.ISettings,
  id: string,
  uploader: string,
  name: string
): Promise<IRequest> {
  const qs = `uploader=${encodeURIComponent(uploader)}&name=${encodeURIComponent(name)}`;
  return requestAPI(`api/requests/${id}/uploads?${qs}`, s, {
    method: 'DELETE'
  });
}

/** Hub mode: remove one recipient upload from the hub. The hub answers 404
 * for an upload it does not hold or has not committed, and 409
 * `fetch_running` while it fetches the whole inbox. */
export function removeHubUpload(
  s: ServerConnection.ISettings,
  id: string,
  uploadId: string
): Promise<{ ok: boolean }> {
  return requestAPI(
    `api/requests/${id}/uploads/${encodeURIComponent(uploadId)}`,
    s,
    { method: 'DELETE' }
  );
}

/** Hub mode: copy one recipient upload into the workspace through the
 * hub's transfer job. `targetDir` is the folder the panel names (the file
 * browser's current directory); the server picks a fresh directory under it
 * named after `name`, and answers with the landed path. */
export function fetchRequestUpload(
  s: ServerConnection.ISettings,
  id: string,
  uploadId: string,
  targetDir: string,
  name: string
): Promise<{ ok: boolean; path: string }> {
  return requestAPI(
    `api/requests/${id}/uploads/${encodeURIComponent(uploadId)}/fetch`,
    s,
    jsonBody({ target_dir: targetDir, name })
  );
}

/** Hub mode: does any record carry a tunnel switch the hub has not applied
 * yet? A transient refusal changes nothing on the hub, so it rings nothing on
 * the change stream; the panel polls its lists while one record says pending,
 * and that list read is the probe that ends the wait (DEF-HUB-135). */
export function hasTunnelPending(
  records: Array<Partial<IShare | IRequest>>
): boolean {
  return records.some(record => record.tunnel_reason === 'tunnel_pending');
}

/** The hub's refusal slugs (a closed set, `fileshare/reasons.py` on the
 * hub) in plain words. An unknown slug is returned as-is. */
export function hubReasonText(slug: string): string {
  const text: Record<string, string> = {
    not_granted: 'Your group does not grant file sharing on this hub.',
    share_not_granted: 'Your group does not allow sharing files out.',
    request_not_granted: 'Your group does not allow requesting files.',
    downloads_blocked:
      'Your group blocks file downloads, so files cannot be shared out.',
    hub_unavailable: 'The hub could not be reached.',
    no_capacity: 'You have reached the number of shares your group allows.',
    volume_watermark: 'The hub has no free space for new shares.',
    sidecar_image_absent:
      'Sharing service unavailable - ask the administrator.',
    sidecar_not_serving: 'The hub file sharing service is not serving yet.',
    tunnel_not_ready: "The hub's Cloudflare tunnel is not connected yet.",
    busy: 'The hub is busy copying other files - try again shortly.',
    fetch_running:
      "The hub is fetching this request's uploads right now - remove this upload again when that fetch finishes.",
    rate_limited:
      'The hub is switching tunnels too quickly - wait a few seconds and try again.',
    source_unreadable: 'The hub could not read the files from your workspace.',
    grant_revoked: 'The grant this share was created under was revoked.',
    expired: 'The retention period has passed.',
    over_cap: 'The files are larger than your group allows for one share.',
    bad_filename: 'A file name was rejected by the hub.',
    name_taken: 'The share already holds an entry with that name.',
    unknown_entry: 'The share no longer holds that entry.',
    no_reason: 'The hub gave no reason.',
    lab_failed: 'The lab could not send this add.',
    closed: 'The owner closed this share or request, or it expired.',
    password_required:
      'Your group requires a password on every share and request.',
    password_changed:
      "The owner set or changed this record's password - choose Connect Again in its row menu to enter the new one.",
    certificate_untrusted:
      'The host presents a certificate this connection does not trust - choose Connect Again in its row menu to decide whether to trust it.',
    tunnel_not_available:
      'Your group policy has Cloudflare turned off - links work on the hub network only.',
    tunnel_not_switched_on:
      'The hub did not switch this record on - its link works on the hub network only.',
    tunnel_pending:
      "The hub has not applied this record's tunnel switch yet. The panel checks again and the switch takes effect when the hub is ready.",
    policy_conflict:
      'Two groups claim file sharing on this hub - ask the administrator.'
  };
  // an unknown slug comes from a hub newer than this extension - the hub is
  // versioned separately and renamed its whole vocabulary once already. The
  // owner reads a sentence rather than a field name (DEF-HUB-87); the slug
  // itself stays reachable in the refused row's hover.
  return (
    text[slug] ||
    (slug
      ? 'The hub refused this and named a reason this version does not know - ask the administrator.'
      : '')
  );
}

/** Why the hub refused an add. Each add carries the share's password, so
 * these two slugs mean the lab no longer holds it, not the group rule that
 * `hubReasonText` names for a create. */
export function addReasonText(slug: string): string {
  return slug === 'password_required' || slug === 'password_wrong'
    ? "The hub asks for this share's password before it adds files, and the lab does not hold the current one - open Change Password in the share's menu, enter the same password again, then add the files."
    : hubReasonText(slug);
}

/** The link dialog's reachability line: what answered, in plain words, and
 * what the lab server opened unless it is `shown`, the link the dialog
 * already shows. */
export function linkCheckText(res: ILinkCheck, shown = ''): string {
  if (res.reachable) {
    return '✓  Link is reachable';
  }
  const got = res.status ? `HTTP ${res.status}` : res.error || 'no answer';
  const opened =
    res.link === shown ? '' : ` opened ${res.link || 'the link'} and`;
  return `✗  Link is not reachable - the lab server${opened} got ${got}`;
}

/** The result line after saving a connected share: the first path written,
 * or, when the server wrote nothing - an empty share - that nothing was
 * saved. Reading `saved[0]` unguarded printed `./undefined` (DEF-PEER-133). */
export function savedFromConnectionNotice(
  name: string,
  saved: string[] | undefined
): { message: string; type: 'success' | 'warning' } {
  if (!saved || !saved.length) {
    return {
      message: `Nothing saved from ${name}: the share is empty`,
      type: 'warning'
    };
  }
  return { message: `Saved ${name} to ./${saved[0]}`, type: 'success' };
}

/** Hub mode: the header cloud icon's look, whether it reads pressed, and its
 * tooltip (two lines at most). `switching` is the direction of a switch
 * still in flight. The look follows the lab's stored default and the hub's
 * tunnel: on only while both hold, pending while the default is on and the
 * hub's tunnel is not up yet, armed while the default is on and no record
 * (`wanted`) asks the hub for a tunnel, off otherwise. `hidden` is a hub
 * that does not answer or a group policy with no tunnel at all - the icon is
 * not shown.
 * A click switches off when the icon reads pressed, on otherwise. */
export function hubTunnelLook(
  info: IExtensionInfo,
  switching: '' | 'on' | 'off',
  wanted = true
): {
  look: 'on' | 'off' | 'armed' | 'pending' | 'hidden';
  pressed: boolean | 'mixed';
  title: string;
} {
  if (switching) {
    return {
      look: 'pending',
      pressed: switching === 'on',
      title: `Switching Cloudflare sharing ${switching}`
    };
  }
  if (!info.hub?.available || !info.tunnel_available) {
    return { look: 'hidden', pressed: false, title: '' };
  }
  if (info.tunnel_default && !info.tunnel_ready && !wanted) {
    // the hub starts its tunnel for a record that asks for one, and no record
    // does: nothing is on the way, so the icon stays still (DEF-PANEL-89). The
    // silhouette stays - the filled cloud is the hub's confirmation
    return {
      look: 'armed',
      pressed: true,
      title: trans.__(
        'Cloudflare sharing on - no tunnel up yet\nClick to switch it off'
      )
    };
  }
  if (info.tunnel_default) {
    return info.tunnel_ready
      ? {
          look: 'on',
          pressed: true,
          title: trans.__('Cloudflare sharing on\nClick to switch it off')
        }
      : {
          // mixed: a record is switched on but the hub's tunnel is not up
          // yet, so that record's link is on the hub's network until it comes
          // up - the hub brings the tunnel up because the record asked for it
          look: 'pending',
          pressed: 'mixed',
          title: trans.__(
            'Cloudflare sharing on - waiting for the hub\nClick to switch it off'
          )
        };
  }
  return {
    look: 'off',
    pressed: false,
    title: trans.__(
      'Cloudflare sharing off - hub network only\nClick to switch it on'
    )
  };
}

/** The entries a shift-click selects: every name of `order` from `anchor` to
 * `target`, both included, in display order; `target` alone when `anchor` is
 * not in `order`. */
export function entryRange(
  order: string[],
  anchor: string,
  target: string
): string[] {
  const from = order.indexOf(anchor);
  const to = order.indexOf(target);
  if (from < 0) {
    return [target];
  }
  return order.slice(Math.min(from, to), Math.max(from, to) + 1);
}

/** Kind and id from a share or request link: the standalone
 * `/public/<kind>/<id>` form, or the hub's `/s/<policy id>/<id>` form where a
 * request id carries the `r_` prefix. The record id is the last segment of
 * the hub's path. Null for anything else. */
export function linkRef(
  link: string
): { kind: 'share' | 'request'; id: string } | null {
  const own = link.match(/\/public\/(share|request)\/([A-Z2-7]{6,16})$/);
  if (own) {
    return { kind: own[1] as 'share' | 'request', id: own[2] };
  }
  const hub = link.match(/\/s\/[^/]+\/([A-Za-z0-9_-]{6,64})$/);
  if (hub) {
    return { kind: hub[1].startsWith('r_') ? 'request' : 'share', id: hub[1] };
  }
  return null;
}

export function markRequestSeen(
  s: ServerConnection.ISettings,
  id: string
): Promise<{ ok: boolean }> {
  return requestAPI(`api/requests/${id}/seen`, s, {
    method: 'POST',
    body: '{}'
  });
}

// --------------------------------------------------------------------------- //
// Passwords
// --------------------------------------------------------------------------- //

/** Owner-side: read the stored plaintext password ('' when none is set). */
export function getPassword(
  s: ServerConnection.ISettings,
  kind: 'share' | 'request',
  id: string
): Promise<{ id: string; password: string }> {
  const plural = kind === 'share' ? 'shares' : 'requests';
  return requestAPI(`api/${plural}/${id}/password`, s);
}

/** Owner-side: set, change, or clear (empty string) the password. */
export function setPassword(
  s: ServerConnection.ISettings,
  kind: 'share' | 'request',
  id: string,
  password: string
): Promise<IShare | IRequest> {
  const plural = kind === 'share' ? 'shares' : 'requests';
  return requestAPI(`api/${plural}/${id}/password`, s, jsonBody({ password }));
}

/** Generate an xkcd-style passphrase (server-side, via xkcdpass). */
export function generatePassword(
  s: ServerConnection.ISettings
): Promise<{ password: string }> {
  return requestAPI('api/generate-password', s);
}

// --------------------------------------------------------------------------- //
// Connections
// --------------------------------------------------------------------------- //

export function listConnections(
  s: ServerConnection.ISettings
): Promise<{ connections: IConnection[] }> {
  return requestAPI('api/connections', s);
}

/**
 * Connect to a link.
 *
 * @param trust - the SHA-256 fingerprint of the certificate the user chose
 *   to trust in the dialog; the connection keeps that certificate.
 */
export function addConnection(
  s: ServerConnection.ISettings,
  link: string,
  password = '',
  trust = ''
): Promise<IConnection> {
  return requestAPI('api/connections', s, jsonBody({ link, password, trust }));
}

export function removeConnection(
  s: ServerConnection.ISettings,
  key: string
): Promise<{ ok: boolean }> {
  return requestAPI(`api/connections/${encodeURIComponent(key)}`, s, {
    method: 'DELETE'
  });
}

/**
 * Save items from a connected share into the user's workspace.
 *
 * @param names - undefined or null means "save all" (downloads the whole share
 *   into a folder named after the share). Otherwise a list of entry names from
 *   the remote share's top level.
 * @param maxGb - GB the save may carry, unpacked (the peerDownloadMaxGb
 *   setting); the server stops past it and leaves nothing behind.
 * @param archive - 'zip' saves the whole share as one archive named after it;
 *   only with `names` null.
 */
export function saveFromConnection(
  s: ServerConnection.ISettings,
  key: string,
  targetDir: string,
  names: string[] | null,
  maxGb: number,
  archive: '' | 'zip' = ''
): Promise<{ ok: boolean; saved: string[] }> {
  const body: any = { target_dir: targetDir, max_gb: maxGb, archive };
  if (names !== null) {
    body.names = names;
  }
  return requestAPI(
    `api/connections/${encodeURIComponent(key)}/save`,
    s,
    jsonBody(body)
  );
}

/**
 * Write a whole share or request into the file browser's current folder.
 * `archive` empty puts the files in a folder named after the record, 'zip'
 * puts one archive of that name there instead. `name` takes one entry out of
 * the record rather than the whole of it. On a hub the bytes never pass
 * through the lab - the hub writes them itself.
 */
export function saveRecord(
  s: ServerConnection.ISettings,
  kind: 'shares' | 'requests',
  id: string,
  targetDir: string,
  archive: '' | 'zip' = '',
  name = ''
): Promise<{ ok: boolean; path: string }> {
  return requestAPI(
    `api/${kind}/${id}/save`,
    s,
    jsonBody({ target_dir: targetDir, archive, name })
  );
}

/**
 * Upload local items into a connected request.
 */
export function uploadToConnection(
  s: ServerConnection.ISettings,
  key: string,
  paths: string[],
  uploader: string
): Promise<{ ok: boolean; uploaded: string[] }> {
  return requestAPI(
    `api/connections/${encodeURIComponent(key)}/upload`,
    s,
    jsonBody({ paths, uploader })
  );
}

// --------------------------------------------------------------------------- //
// Connected peers, read by our own server (api/connections/<key>/...)
// --------------------------------------------------------------------------- //

/** Explain why a peer refresh failed, for the panel's offline badge.
 *
 * The peer is read by our own server (`fetchConnectionManifest`), so the
 * error is either that server's answer - a sentence that already names the
 * peer's fault, reported as fact - or a bare `TypeError`, which `fetch`
 * throws for every transport failure and here can only mean our own server
 * did not answer: nothing is known about the peer until it is back.
 */
export function offlineReason(err: any): string {
  const message = typeof err?.message === 'string' ? err.message.trim() : '';
  const raw =
    message && message !== '[object Object]' && message !== 'undefined'
      ? message
      : '';
  if (err instanceof TypeError) {
    return `${raw || 'the request failed'} - this lab's own server did not answer, so nothing is known about the peer until it is back.`;
  }
  return raw || 'the request failed';
}

/** A connected peer's manifest, read by our server
 * (`api/connections/<key>/manifest`): same-origin for the browser, so a
 * Content-Security-Policy or CORS rule cannot stop it, and the stored
 * password unlocks a protected peer on the server. Never served from a
 * cache: ServerConnection sends `no-store` on every request and the server
 * answers with it, so each poll reads what the peer holds now. */
export async function fetchConnectionManifest(
  serverSettings: ServerConnection.ISettings,
  key: string
): Promise<IRemoteShare | IRemoteRequest> {
  return requestAPI<IRemoteShare | IRemoteRequest>(
    `api/connections/${encodeURIComponent(key)}/manifest`,
    serverSettings
  );
}

/** Same-origin download URL for one entry of a connected share - our server
 * fetches it from the peer (`api/connections/<key>/download`), at most
 * `maxGb` (the peerDownloadMaxGb setting). */
export function connectionDownloadUrl(
  serverSettings: ServerConnection.ISettings,
  key: string,
  entryName: string,
  maxGb: number
): string {
  return (
    URLExt.join(
      serverSettings.baseUrl,
      NAMESPACE,
      'api',
      'connections',
      encodeURIComponent(key),
      'download'
    ) + `?name=${encodeURIComponent(entryName)}&max_gb=${maxGb}`
  );
}
