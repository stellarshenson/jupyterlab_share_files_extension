/**
 * ShareFilesPanel - Lumino side panel widget for the share-files extension.
 *
 * Vanilla DOM rendering, refresh on a timer (standalone) or on the hub's
 * change stream (hub mode), drag-drop targets, and
 * row-level context menus via Lumino's Menu and CommandRegistry.
 */

import {
  Dialog,
  InputDialog,
  Notification,
  showDialog
} from '@jupyterlab/apputils';
import { IDocumentManager } from '@jupyterlab/docmanager';
import { Contents, ServerConnection } from '@jupyterlab/services';
import { nullTranslator } from '@jupyterlab/translation';
import {
  checkIcon,
  copyIcon,
  editIcon,
  filterIcon,
  launchIcon,
  MenuSvg,
  pasteIcon
} from '@jupyterlab/ui-components';
import { CommandRegistry } from '@lumino/commands';
import { MimeData } from '@lumino/coreutils';
import { Drag } from '@lumino/dragdrop';
import { Menu, Widget } from '@lumino/widgets';
import qrcode from 'qrcode-generator';

import {
  addConnection,
  addShareItems,
  checkLink,
  connectionDownloadUrl,
  createRequest,
  createShare,
  deleteRequest,
  deleteShare,
  entryRange,
  errorMessage,
  fetchConnectionManifest,
  fetchRequestUpload,
  generatePassword,
  getInfo,
  getPassword,
  hasTunnelPending,
  addReasonText,
  hubReasonText,
  hubTunnelLook,
  IExtensionInfo,
  linkCheckText,
  linkRef,
  listConnections,
  listRequests,
  listShares,
  offlineReason,
  removeConnection,
  removeHubUpload,
  removeRequestUpload,
  removeShareItems,
  renameShare,
  renameShareItem,
  resetTunnel,
  saveFromConnection,
  saveRecord,
  savedFromConnectionNotice,
  setPassword,
  setTunnel,
  streamUrl,
  setupTunnel,
  uploadToConnection
} from './api';
import { clearClip, getClip, setClip, type ShareClip } from './clipboard';
import {
  addIcon,
  closeIcon,
  cloudIcon,
  cloudOffIcon,
  disconnectIcon,
  downloadIcon,
  fileIcon,
  folderIcon,
  inboxIcon,
  linkIcon,
  passwordIcon,
  refreshIcon,
  shareIcon,
  trashIcon,
  zipIcon
} from './icons';
import {
  ICertificate,
  IConnection,
  IRemoteRequest,
  IRemoteShare,
  IRequest,
  IShare,
  IShareEntry,
  IUploaderEntry
} from './types';

const trans = nullTranslator.load('jupyterlab_share_files_extension');
const DEFAULT_POLL_INTERVAL_SECONDS = 15;
// one breath of the switching cloud: share-files-breathe in style/base.css
const CLOUD_BREATH_MS = 1600;
const MIN_POLL_INTERVAL_SECONDS = 2;
/** Hub mode: how long the panel waits after a ring before fetching, so a
 * burst of rings costs one fetch. */
const STREAM_REFRESH_DELAY_MS = 300;
// hub mode: how soon a connected request is read again while this lab's
// upload into it runs
const UPLOAD_FOLLOW_MS = 1000;
// hub mode: how soon the share list is read again while a row reads adding or
// staging
const ADD_FOLLOW_MS = 1000;
// the lab's toast cuts a message at this many characters
const TOAST_MAX_CHARS = 140;
const CONTENTS_MIME = 'application/x-jupyter-icontents';
// Our own MIME for dragging a connected (remote) share entry out of the panel.
// Carries `[{ key, name, type }]`; the file browser drop patch resolves it to a
// server-side `saveFromConnection` (the bytes live on a peer, not locally).
const REMOTE_MIME = 'application/x-share-files-remote';
// Lumino dock-panel drop MIME: data is a thunk returning the Widget to dock.
// Setting this lets share entries be dropped onto the tab bar / dock area to
// open the file - the same mechanism the file browser uses for its own drags.
const FACTORY_MIME = 'application/vnd.lumino.widget-factory';
/** A file or folder of a hub share, dragged inside the panel to move it */
const HUB_ENTRY_MIME = 'application/x-share-files-hub-entry';
// at most this many names in one remove call, so its query string stays short
const REMOVE_CHUNK = 50;
// the row menu's two removal labels, one command behind both
const REMOVE_LABEL = trans.__('Remove');
const REMOVE_FROM_SHARE_LABEL = trans.__('Remove from Share');
// design system, "Destructive menu entry": the label and icon of an entry
// that deletes data that cannot be recovered take the error colour
const DANGER_MENU_CLASS = 'jp-ShareFilesPanelContextMenu-danger';

/** A click that selects entries runs none of the row's other actions. */
function selects(evt: MouseEvent): boolean {
  return evt.ctrlKey || evt.metaKey || evt.shiftKey;
}

interface IPanelState {
  shares: IShare[];
  requests: IRequest[];
  connections: IConnection[];
  connectionData: Map<string, IRemoteShare | IRemoteRequest | null>;
  busyKeys: Set<string>;
  offlineKeys: Set<string>;
  /** Why a connection is offline, keyed by conn.key - shown in the badge
   * tooltip so a user can report the actual cause, not just "offline". */
  offlineReasons: Map<string, string>;
  expanded: { shares: boolean; requests: boolean; connected: boolean };
  expandedItems: Set<string>;
  /** Uploader groups the user folded, keyed `request:<id>/<uploader>`; the
   * panel state survives a refresh, so a folded group stays folded. */
  foldedUploaders: Set<string>;
  lastSeenUploads: Map<string, number>;
  info: IExtensionInfo | null;
  /** Sub-path inside each owned share's data dir (workspace-relative). Missing key = at root. */
  shareSubPath: Map<string, string>;
  /** Cached entries by workspace-relative folder path (Contents API result). */
  subEntries: Map<string, IShareEntry[]>;
}

/** The record an entry row belongs to; its menu offers Remove where the store
 * can address the row on its own. */
interface IEntryOwner {
  kind: 'share' | 'request';
  id: string;
  /** Standalone request uploads: the pool the upload sits in */
  uploader?: string;
  /** Offer Remove; false inside a folder, whose names the store refuses */
  remove?: boolean;
}

export interface IShareFilesSettings {
  enableShares: boolean;
  enableRequests: boolean;
  showHiddenFiles: boolean;
  /** Bring the Cloudflare tunnel up at server startup (public links). */
  tunnelAutostart: boolean;
  /** Panel poll interval in seconds (one tick refreshes all shares/requests).
   * Standalone only: a hub-managed lab refreshes on the hub's change stream
   * and polls only while the browser has closed that stream. */
  pollIntervalSeconds: number;
  /** GB one download from a connected share may carry - a save into the
   * workspace or an item handed to the browser; sent with each request, the
   * server enforces it. */
  peerDownloadMaxGb: number;
}

export interface IShareFilesPanelOptions {
  serverSettings: ServerConnection.ISettings;
  commands: CommandRegistry;
  settings: IShareFilesSettings;
  /** JupyterLab contents service for copy-to-file-browser */
  contents: Contents.IManager;
  /** Document manager - opens a share entry in a tab when dropped on the dock */
  docManager: IDocumentManager;
  /** Returns the file browser's current relative directory */
  getCurrentDir: () => string;
  /** Navigate the file browser to a given relative directory and select a name */
  revealInFileBrowser: (dirPath: string, name?: string) => Promise<void>;
}

/** A dialog body that makes the dialog check its fields as soon as it opens.
 * `Dialog` validates on input events only, so an empty required field would
 * leave the accept button enabled until the field is edited. */
class ValidatedBody extends Widget {
  constructor(node: HTMLElement, field: HTMLInputElement) {
    super({ node });
    this._field = field;
  }

  protected onAfterAttach(): void {
    // the dialog starts listening for input events in its own after-attach,
    // which runs after this one - the microtask lands once it listens
    queueMicrotask(() =>
      this._field.dispatchEvent(new Event('input', { bubbles: true }))
    );
  }

  private _field: HTMLInputElement;
}

export class ShareFilesPanel extends Widget {
  constructor(options: IShareFilesPanelOptions) {
    super();
    this.id = 'jupyterlab-share-files-extension-panel';
    this.title.caption = trans.__('Share Files');
    this.title.icon = shareIcon;
    this.addClass('jp-ShareFilesPanel');

    this._serverSettings = options.serverSettings;
    this._commands = options.commands;
    this._settings = { ...options.settings };
    this._contents = options.contents;
    this._docManager = options.docManager;
    this._getCurrentDir = options.getCurrentDir;
    this._revealInFileBrowser = options.revealInFileBrowser;
    this._state = {
      shares: [],
      requests: [],
      connections: [],
      connectionData: new Map(),
      busyKeys: new Set(),
      offlineKeys: new Set(),
      offlineReasons: new Map(),
      expanded: { shares: true, requests: true, connected: true },
      expandedItems: new Set(),
      foldedUploaders: new Set(),
      lastSeenUploads: new Map(),
      info: null,
      shareSubPath: new Map(),
      subEntries: new Map()
    };
    this._registerCommands();
    this._buildShell();
    this._render();
    void this.refresh();
  }

  // ------------------------------------------------------------------ //
  // Public API
  // ------------------------------------------------------------------ //

  /** Current effective settings - read-only view for outside callers. */
  get settings(): Readonly<IShareFilesSettings> {
    return this._settings;
  }

  /** True on a hub-managed lab: shares and requests live on the hub, the
   * lab mounts no recipient route, and peers cannot be connected. */
  private get _hubMode(): boolean {
    return this._state.info?.mode === 'hub';
  }

  /** Why the hub refuses to create `kind` right now, in plain words; '' when
   * it allows it, and always '' outside hub mode. */
  private _hubRefusal(kind: 'share' | 'request'): string {
    const hub = this._state.info?.hub;
    if (!this._hubMode || !hub) {
      return '';
    }
    if (!hub.available) {
      return hubReasonText(hub.reason || 'hub_unavailable');
    }
    const allowed = kind === 'share' ? hub.allow_share : hub.allow_request;
    return allowed ? '' : hubReasonText(hub.reason || '');
  }

  /** Hub mode: the group policy requires a password on every share and
   * request, so the create dialog asks for one up front. */
  private get _passwordRequired(): boolean {
    return this._hubMode && !!this._state.info?.hub?.password_required;
  }

  /** A freshly created row the cloud toggle could not be applied to: say
   * why its link stayed on the hub's network. The server already turned the
   * toggle off when the group policy refused it; the next info fetch shows
   * the icon accordingly. */
  private _noteCloudRefusal(reason?: string): void {
    if (reason) {
      // the tunnel_ sentences each name the consequence
      // themselves - prefixing one would state 'hub network only' twice
      Notification.warning(
        reason.startsWith('tunnel_')
          ? hubReasonText(reason)
          : `Link works on the hub network only - ${hubReasonText(reason)}`,
        { autoClose: 8000 }
      );
    }
  }

  /** A button that shows a whole message the toast would cut. */
  private _showAll(text: string): Notification.IAction[] {
    if (text.length <= TOAST_MAX_CHARS) {
      return [];
    }
    return [
      {
        label: trans.__('Show all'),
        callback: () => {
          void showDialog({
            title: this.title.caption,
            body: text,
            buttons: [Dialog.okButton()]
          });
        }
      }
    ];
  }

  /** A hub add or create was accepted without these chosen names. */
  private _noteLeftOut(names?: string[]): void {
    if (names?.length) {
      const text = `A hub share takes no name starting with . or ~. Not added: ${names.join(', ')}`;
      Notification.warning(text, {
        autoClose: 8000,
        actions: this._showAll(text)
      });
    }
  }

  /** A refusal reaches the panel on a read, after the add's answer: say so
   * once, when the row first carries it. */
  private _noteAddRefused(before: IShare[], now: IShare[]): void {
    // shortcut: a second refusal with the same reason raises no second notice, count refusals on the row if that matters
    for (const share of now) {
      const seen = before.find(s => s.id === share.id);
      if (seen && share.add_reason && share.add_reason !== seen.add_reason) {
        const text = `${share.name}: ${this._addRefusedText(share.add_reason)}`;
        Notification.warning(text, {
          autoClose: 8000,
          actions: this._showAll(text)
        });
      }
    }
  }

  /** Take one read of the share list, unless a read that started later was
   * taken first: reads may answer out of order. */
  private _applyShares(read: number, shares: IShare[]): void {
    if (read < this._sharesTaken) {
      return;
    }
    this._sharesTaken = read;
    this._noteAddRefused(this._state.shares, shares);
    this._state.shares = shares;
  }

  /** A share edit the server did not apply: a refusal the hub named is a
   * warning in its own words; anything else carries the server's sentence. */
  private _noteEditFailure(what: string, err: any): void {
    if (err?.reason) {
      Notification.warning(hubReasonText(err.reason), { autoClose: 8000 });
    } else {
      const text = `Could not ${what}: ${err?.message || err}`;
      Notification.error(text, {
        autoClose: 8000,
        actions: this._showAll(text)
      });
    }
  }

  /** A Cloudflare switch the server did not apply: a refusal the hub named
   * (a group policy, the hub unreachable) is a warning in its own words;
   * anything else is an error. */
  private _noteCloudSwitchFailure(err: any): void {
    if (err?.reason) {
      Notification.warning(hubReasonText(err.reason), { autoClose: 8000 });
    } else {
      Notification.error(
        `Could not switch Cloudflare sharing: ${err?.message || err}`,
        { autoClose: 8000 }
      );
    }
  }

  /** Apply new settings from the SettingRegistry. */
  updateSettings(next: IShareFilesSettings): void {
    const prevInterval = this._settings.pollIntervalSeconds;
    const prevAutostart = this._settings.tunnelAutostart;
    this._settings = { ...next };
    this._render();
    // Restart the poll loop if the interval changed and we are attached.
    if (next.pollIntervalSeconds !== prevInterval && this._pollHandle) {
      this._restartPolling();
    }
    if (next.pollIntervalSeconds !== prevInterval && this._connectionPoll) {
      this._stopConnectionPolling();
      this._startConnectionPolling();
    }
    // Persist the autostart preference server-side - the server reads it at
    // startup to decide whether to bring the tunnel up.
    if (next.tunnelAutostart !== prevAutostart) {
      void setTunnel(this._serverSettings, {
        autostart: next.tunnelAutostart
      }).catch(() => {
        /* standalone refuses before Cloudflare is set up; a hub lab has
           stored the preference before the hub answer that failed */
      });
    }
  }

  /**
   * Create a share from the given workspace-relative paths.
   * Used by both the context menu and the drop zone flow.
   */
  async createShareFlow(paths: string[]): Promise<void> {
    if (!this._settings.enableShares) {
      Notification.warning(
        'File sharing is disabled in Settings. Enable it to create a share.',
        { autoClose: 5000 }
      );
      return;
    }
    const refusedShare = this._hubRefusal('share');
    if (refusedShare) {
      Notification.warning(refusedShare, { autoClose: 5000 });
      return;
    }
    const suggested = this._suggestName(paths);
    const spec = await this._promptForNameAndPassword(
      'Create new share',
      suggested,
      this._passwordRequired
    );
    if (!spec) {
      return;
    }
    const { name, password } = spec;
    const tempKey = '__pending_share';
    this._state.busyKeys.add(tempKey);
    this._render();
    // creating the link can take a moment - show a spinner toast meanwhile
    const pending = Notification.emit(
      `Creating share "${name}"...`,
      'in-progress',
      {
        autoClose: false
      }
    );
    try {
      const share = await createShare(
        this._serverSettings,
        name,
        paths,
        password
      );
      // a share the hub is still copying has only its hub-network link yet;
      // its Cloudflare link comes when the copy is done (DEF-HUB-128)
      const copied =
        share.tunnel_reason !== 'tunnel_pending' &&
        (await this._copyLinkToClipboard(share.link));
      Notification.update({
        id: pending,
        message: `Share "${share.name}" created${copied ? ' - link copied' : ''}`,
        type: 'success',
        autoClose: 5000
      });
      this._noteCloudRefusal(share.tunnel_reason);
      this._noteLeftOut(share.left_out);
    } catch (err: any) {
      const text = `Could not create share: ${err.message || err}`;
      // the lab refuses in milliseconds, and an update ahead of the first toast's render is lost
      Notification.dismiss(pending);
      Notification.error(text, {
        autoClose: 8000,
        actions: this._showAll(text)
      });
    } finally {
      this._state.busyKeys.delete(tempKey);
      await this.refresh();
    }
  }

  /** Create a new file request via the [+] menu. */
  async createRequestFlow(): Promise<void> {
    if (!this._settings.enableRequests) {
      Notification.warning(
        'File requests are disabled in Settings. Enable them to create a request.',
        { autoClose: 5000 }
      );
      return;
    }
    const refusedRequest = this._hubRefusal('request');
    if (refusedRequest) {
      Notification.warning(refusedRequest, { autoClose: 5000 });
      return;
    }
    const spec = await this._promptForNameAndPassword(
      'Create new file request',
      '',
      this._passwordRequired
    );
    if (!spec) {
      return;
    }
    const { name, password } = spec;
    try {
      const req = await createRequest(this._serverSettings, name, password);
      // no success toast - the new row appearing in the panel is feedback
      // enough and the link lands on the clipboard silently
      await this._copyLinkToClipboard(req.link);
      this._noteCloudRefusal(req.tunnel_reason);
    } catch (err: any) {
      Notification.error(`Could not create request: ${err.message || err}`, {
        autoClose: 8000
      });
    } finally {
      await this.refresh();
    }
  }

  /** Add files (workspace-relative paths) to an existing share by id, into
   * `folder` when given. Resolves to whether the server took the add. */
  async addToShareFlow(
    shareId: string,
    paths: string[],
    folder?: string
  ): Promise<boolean> {
    this._state.busyKeys.add(shareId);
    this._render();
    try {
      const share = await addShareItems(
        this._serverSettings,
        shareId,
        paths,
        folder
      );
      // on a hub the copy runs after the answer: the row says the hub is
      // copying and says when the hub refused
      if (!this._hubMode) {
        Notification.success(`${paths.length} item(s) added`, {
          autoClose: 5000
        });
      } else {
        this._addsAccepted += 1;
        // ACC-PROG-229: the row opens on its files once, and the owner may close it again
        if (!this._state.expandedItems.has(`share:${shareId}`)) {
          // files in transit are drawn at the top only, and a closed row keeps its folder
          this._state.shareSubPath.delete(shareId);
          this._state.expandedItems.add(`share:${shareId}`);
        }
      }
      this._noteLeftOut(share.left_out);
      return true;
    } catch (err: any) {
      this._noteEditFailure('add items', err);
      return false;
    } finally {
      this._state.busyKeys.delete(shareId);
      await this.refresh();
    }
  }

  /** Upload local files to a connected request. Resolves to whether the
   * server took the upload. */
  async uploadToConnectionFlow(
    connectionKey: string,
    paths: string[]
  ): Promise<boolean> {
    const reason = this._state.offlineKeys.has(connectionKey)
      ? this._state.offlineReasons.get(connectionKey)
      : undefined;
    // on a hub a closed record, a changed password or a certificate no longer
    // trusted takes no upload, and the row would never show its end: say so
    // instead of sending. A plain 'offline' may pass by itself, so it sends.
    if (
      this._hubMode &&
      reason &&
      ['closed', 'password_changed', 'certificate_untrusted'].some(
        slug => reason === hubReasonText(slug)
      )
    ) {
      Notification.warning(`The upload was not sent: ${reason}`, {
        autoClose: 8000
      });
      return false;
    }
    this._state.busyKeys.add(connectionKey);
    this._render();
    try {
      await uploadToConnection(this._serverSettings, connectionKey, paths, '');
      // on a hub this lab sends the files after the answer: the row carries
      // the upload, and its end is announced by _refreshConnection. It may
      // end before the next read, so the row reads it as running until then.
      const cached = this._state.connectionData.get(connectionKey);
      if (!this._hubMode) {
        Notification.success(`${paths.length} item(s) uploaded`, {
          autoClose: 5000
        });
      } else if (cached?.kind === 'request') {
        this._uploadAcceptedAt.set(connectionKey, ++this._reads);
        this._state.connectionData.set(connectionKey, {
          ...cached,
          uploading: true
        });
        if (this._state.offlineKeys.has(connectionKey)) {
          // the row reads offline, so its meta does not show this upload
          // now: say that it started
          Notification.info(`The upload to ${cached.name} has started.`, {
            autoClose: 8000
          });
        }
      }
      if (this._hubMode) {
        // ACC-PROG-229, as for an add
        this._state.expandedItems.add(`conn:${connectionKey}`);
      }
      return true;
    } catch (err: any) {
      if (this._hubMode && err?.response?.status === 413) {
        // the lab read the request's limit and sent nothing: the same
        // outcome as a row that takes no upload
        Notification.warning(`The upload was not sent: ${err.message}`, {
          autoClose: 8000
        });
      } else {
        Notification.error(`Could not upload: ${err.message || err}`, {
          autoClose: 8000
        });
      }
      return false;
    } finally {
      this._state.busyKeys.delete(connectionKey);
      await this.refresh();
    }
  }

  /** Force-refresh from the server. The icon animation is feedback for an
   * explicit click only (spin=true) - background polls and programmatic
   * refreshes run without it. */
  async refresh(spin = false): Promise<void> {
    if (spin && this._refreshBtn) {
      this._refreshBtn.classList.add('jp-mod-spinning');
    }
    // Local fetches return in <100 ms - without a floor the spinner runs for
    // a single frame and reads as "nothing happened". Hold for at least
    // ~600 ms so the click visibly registers.
    const minSpin = new Promise<void>(resolve =>
      window.setTimeout(resolve, spin ? 600 : 0)
    );
    const work = (async () => {
      let read = 0;
      try {
        // info first: it names the mode (standalone or hub) the lists depend
        // on, and it is refetched each tick because public_base_url can
        // change at runtime (cloudflare --setup / --reset apply without a
        // server restart)
        try {
          const info = await getInfo(this._serverSettings);
          this._state.info = info;
        } catch {
          // keep the previous value - we just won't update the hints
        }
        read = ++this._shareReads;
        const [s, r, c] = await Promise.all([
          listShares(this._serverSettings),
          listRequests(this._serverSettings),
          listConnections(this._serverSettings)
        ]);
        this._noteAnswered(read);
        this._applyShares(read, s.shares || []);
        this._state.requests = r.requests || [];
        this._state.connections = c.connections || [];
        // Drop per-connection bookkeeping for connections that no longer
        // exist, so a re-added peer never shows the previous one's failure.
        const liveKeys = new Set(this._state.connections.map(x => x.key));
        for (const m of [
          this._state.offlineReasons,
          this._loggedOfflineKeys,
          this._uploadAcceptedAt
        ]) {
          for (const k of Array.from(m.keys())) {
            if (!liveKeys.has(k)) {
              m.delete(k);
            }
          }
        }
        for (const k of Array.from(this._state.offlineKeys)) {
          if (!liveKeys.has(k)) {
            this._state.offlineKeys.delete(k);
          }
        }
        // Drilled-in folder listings come from the Contents API and can go
        // stale after files are added/removed - read each again when it is next
        // drawn; the old one stays until then, so the list keeps its height
        // under a held drag.
        this._staleSubPaths = new Set(this._state.subEntries.keys());
        this._detectNewUploads();
        this._updateCloudIndicator();
        // refresh connection data in parallel
        await Promise.all(
          this._state.connections.map(conn => this._refreshConnection(conn))
        );
      } catch (err: any) {
        // draw the icon from the last-good state: a switch hands its settled
        // look to this refresh, and a failed one must not leave it switching
        this._updateCloudIndicator();
        // A dropped fetch (offline, tab suspended, server restarting) throws
        // ServerConnection.NetworkError - a TypeError subclass - whereas a real
        // HTTP error is a ServerConnection.ResponseError (extends Error). Ride
        // out the transient case quietly: the last-good lists are still in
        // `_state` (only assigned on success above), so the panel keeps showing
        // them and the next poll recovers. The strip under the header says so.
        // A failure older than the newest answer says nothing about now.
        if (this._isTransientNetworkError(err)) {
          if (read > this._readAnswered) {
            this._setOffline(true);
          }
        } else {
          // A real error means the server answered - we are not offline.
          this._noteAnswered(read);
          console.error('Share Files: refresh failed', err);
          if (err?.reason === 'hub_unavailable') {
            // the icon, drawn above, is hidden while the hub does not answer;
            // a clicked Refresh says so
            if (spin) {
              Notification.warning(hubReasonText('hub_unavailable'), {
                autoClose: 5000
              });
            }
          }
        }
      }
      this._render();
      this._syncLiveness();
    })();
    await Promise.all([work, minSpin]);
    if (spin && this._refreshBtn) {
      this._refreshBtn.classList.remove('jp-mod-spinning');
    }
  }

  /** The server answered a read of the lists, with them or with a refusal. */
  private _noteAnswered(read: number): void {
    this._readAnswered = Math.max(this._readAnswered, read);
    this._setOffline(false);
  }

  /** Show or remove the strip that names a lost connection. Logs once per
   * offline streak, not every tick. */
  private _setOffline(offline: boolean): void {
    if (offline === this._networkOffline) {
      return;
    }
    this._networkOffline = offline;
    this._errorStrip!.textContent = offline
      ? trans.__('No connection to the server - retrying.')
      : '';
    this._errorStrip!.hidden = !offline;
    console.debug(
      offline
        ? 'Share Files: server unreachable, keeping last view; will retry'
        : 'Share Files: server reachable again'
    );
  }

  /** True for a transient loss of connectivity (offline, tab suspended, server
   * restarting) as opposed to a real server error. The API layer wraps a failed
   * fetch in ServerConnection.NetworkError; a real HTTP error is a
   * ServerConnection.ResponseError (extends Error), which must still surface.
   * Key on the wrapper type only - matching the whole TypeError hierarchy would
   * swallow ordinary code bugs, and `!navigator.onLine` would misclassify a real
   * error whenever the browser reports the WAN down (e.g. a localhost 500). */
  private _isTransientNetworkError(err: any): boolean {
    return err instanceof ServerConnection.NetworkError;
  }

  /** Submit a link to connect to. Used by the connect input. Resolves true
   * when the connection was stored, false when it was refused, failed, or
   * the password prompt or the certificate dialog was cancelled - the input
   * keeps the link then. */
  async connectToLink(link: string): Promise<boolean> {
    if (!link) {
      return false;
    }
    // Refuse to connect to ourselves - that produces a loop and is never
    // useful. On JupyterHub, two users share the same host but live at
    // different `/user/<name>/` prefixes, so a plain host compare would
    // wrongly flag every link from another user on the same hub as our
    // own. Compare the full extension URL prefix instead: our own
    // share-files-extension lives under `serverSettings.baseUrl +
    // jupyterlab-share-files-extension/`; any link with that exact prefix
    // is ours, links with a different `/user/<name>/` prefix belong to
    // someone else and must go through to the backend.
    try {
      const ownPrefix = new URL(
        'jupyterlab-share-files-extension/',
        new URL(this._serverSettings.baseUrl, window.location.origin)
      ).href;
      if (link.startsWith(ownPrefix)) {
        await showDialog({
          title: trans.__('Cannot connect to your own link'),
          body:
            'This share or request is hosted on your own server, so you ' +
            'already own it. Look for it in My Shares or My Requests, ' +
            'or paste a link from someone else.',
          buttons: [Dialog.okButton({ label: trans.__('OK') })]
        });
        return false;
      }
    } catch {
      // malformed URL - let the backend handle the error message
    }
    // Protected resources answer 401 password_required on connect - prompt
    // and retry with the password. A wrong password comes back as another
    // 401 so the prompt repeats until cancel (rate limited server-side). A
    // certificate the system does not trust comes back with its details:
    // the user decides, and a trusted one is sent with every retry.
    let password = '';
    let trust = '';
    let added: IConnection;
    for (;;) {
      try {
        added = await addConnection(
          this._serverSettings,
          link,
          password,
          trust
        );
        break;
      } catch (err: any) {
        if (err?.certificate) {
          if (!(await this._trustCertificate(err.certificate))) {
            return false; // not trusted
          }
          trust = err.certificate.fingerprint;
          continue;
        }
        const status = err?.response?.status;
        if (status === 401) {
          const entered = await this._promptForConnectPassword(
            password
              ? 'Wrong password - try again'
              : 'This link is password protected'
          );
          if (entered === null) {
            return false; // cancelled
          }
          password = entered;
          continue;
        }
        Notification.error(`Could not connect: ${err.message || err}`, {
          autoClose: 8000
        });
        return false;
      }
    }
    await this.refresh();
    // the new row may sit in a collapsed section or below the fold
    this._state.expanded.connected = true;
    this._render();
    this._byFocusKey(`conn:${added.key}`)?.scrollIntoView({ block: 'nearest' });
    return true;
  }

  /** Ask whether to trust a certificate the system does not; Enter and
   * Escape both leave it untrusted. */
  private async _trustCertificate(cert: ICertificate): Promise<boolean> {
    const body = document.createElement('div');
    const lead = document.createElement('p');
    lead.textContent = `${cert.host} presents a certificate this lab does not trust: ${cert.reason}.`;
    const advice = document.createElement('p');
    advice.textContent =
      'Trust it only if you know this host uses its own certificate. ' +
      'Once trusted, the connection accepts this certificate until you remove ' +
      'the connection, as long as the certificate has not expired. ' +
      "If the host later presents a different one, the row shows 'untrusted' " +
      'and Connect Again in its menu asks about the new one.';
    const label = document.createElement('p');
    label.textContent = trans.__('SHA-256 fingerprint:');
    const print = document.createElement('code');
    print.className = 'jp-ShareFilesPanel-fingerprint';
    print.textContent = cert.fingerprint;
    body.append(lead, advice, label, print);
    const result = await showDialog({
      title: trans.__('Trust this certificate?'),
      body: new Widget({ node: body }),
      buttons: [
        Dialog.cancelButton({ label: trans.__('Do Not Trust') }),
        Dialog.warnButton({ label: trans.__('Trust') })
      ],
      defaultButton: 0
    });
    return result.button.accept;
  }

  /** Prompt for the password of a protected link being connected to. */
  private async _promptForConnectPassword(
    title: string
  ): Promise<string | null> {
    const input = document.createElement('input');
    input.type = 'password';
    input.placeholder = trans.__('Password');
    input.autocomplete = 'off';
    input.style.cssText = 'width: 100%; padding: 6px 8px; font-size: 14px;';
    const widget = new Widget({ node: input });
    const result = await showDialog({
      title,
      body: widget,
      buttons: [
        Dialog.cancelButton(),
        Dialog.okButton({ label: trans.__('Connect') })
      ]
    });
    if (!result.button.accept) {
      return null;
    }
    return input.value;
  }

  // ------------------------------------------------------------------ //
  // Lifecycle
  // ------------------------------------------------------------------ //

  protected onAfterAttach(): void {
    // The mode may not be known yet (the first info fetch is in flight):
    // start on the timer and let _syncLiveness swap it for the hub's change
    // stream - now, when the mode is already known, else after that fetch.
    this._startPolling();
    this._syncLiveness();
  }

  protected onBeforeDetach(): void {
    this._stopPolling();
    this._closeStream();
    if (this._addFollower) {
      window.clearTimeout(this._addFollower);
      this._addFollower = null;
    }
  }

  /** Pick the refresh source for the mode the server reported: the hub's
   * change stream on a hub-managed lab, the timer everywhere else. Called
   * after every refresh, so a mode change takes effect on the next tick.
   * A switch the hub refused as busy or rate limited changed nothing on the
   * hub, so no ring arrives and the stream alone cannot end the wait: the
   * list poll is the probe, and it runs while any row says tunnel_pending
   * (DEF-HUB-135). It also runs while the lists cannot be read: the stream
   * can stay open through that and then rings nothing. */
  private _syncLiveness(): void {
    if (!this.isAttached) {
      return;
    }
    this._followAdd();
    if (this._hubMode && typeof WebSocket !== 'undefined') {
      if (this._tunnelPending() || this._networkOffline) {
        this._startPolling();
      } else {
        this._stopPolling();
      }
      this._openStream();
    } else {
      this._closeStream();
      this._startPolling();
    }
  }

  /** Hub mode: is any share or request still waiting for the hub to apply its
   * tunnel switch? The panel's own list read is what finishes it. */
  private _tunnelPending(): boolean {
    return hasTunnelPending([...this._state.shares, ...this._state.requests]);
  }

  /** Hub mode: one WebSocket to the lab's `api/stream`, which holds none of
   * the browser's six connections per origin. The lab holds one stream to
   * the hub for all its panels and relays each ring as a message; the panel
   * fetches its lists once per ring and once per open, so a ring lost while
   * disconnected is covered by the next open. */
  private _openStream(): void {
    if (this._stream) {
      return;
    }
    this._startConnectionPolling();
    const stream = new WebSocket(streamUrl(this._serverSettings));
    stream.onopen = () => this._scheduleRefresh();
    stream.onmessage = () => this._scheduleRefresh();
    // A WebSocket never reconnects: the timer's next refresh reopens this one
    stream.onclose = () => {
      this._closeStream();
      this._startPolling();
    };
    this._stream = stream;
  }

  private _closeStream(): void {
    if (this._stream) {
      // a close asked for here reports later and must not end a newer stream
      this._stream.onclose = null;
      this._stream.close();
      this._stream = null;
    }
    if (this._refreshTimer) {
      window.clearTimeout(this._refreshTimer);
      this._refreshTimer = null;
    }
    this._stopConnectionPolling();
  }

  /** Hub mode: a record another user owns rings nothing on this lab's
   * stream, so connected rows are read again on the poll interval. */
  private _startConnectionPolling(): void {
    if (this._connectionPoll) {
      return;
    }
    const seconds = Math.max(
      MIN_POLL_INTERVAL_SECONDS,
      this._settings.pollIntervalSeconds || DEFAULT_POLL_INTERVAL_SECONDS
    );
    this._connectionPoll = window.setInterval(() => {
      void Promise.all(
        this._state.connections.map(conn => this._refreshConnection(conn))
      ).then(() => this._render());
    }, seconds * 1000);
  }

  private _stopConnectionPolling(): void {
    if (this._connectionPoll) {
      window.clearInterval(this._connectionPoll);
      this._connectionPoll = null;
    }
    for (const timer of this._uploadFollowers.values()) {
      window.clearTimeout(timer);
    }
    this._uploadFollowers.clear();
  }

  /** Hub mode: this lab sends an upload into a connected request itself, so
   * the row is read again each second while it runs - its progress moves and
   * its end is announced without waiting for the poll. */
  private _followUpload(conn: IConnection): void {
    if (this._uploadFollowers.has(conn.key)) {
      return;
    }
    this._uploadFollowers.set(
      conn.key,
      window.setTimeout(() => {
        this._uploadFollowers.delete(conn.key);
        void this._refreshConnection(conn).then(() => this._render());
      }, UPLOAD_FOLLOW_MS)
    );
  }

  /** Hub mode: the end of a copy may ring nothing this panel hears, so while
   * a row reads adding or staging the share list is read each second. Only
   * that list: a refresh also reads each connection's peer page and each
   * request's uploads. Each accepted add is read at least once by a timer
   * armed after it, because the hub reports an add 0.01 to 0.02 s after its
   * answer and the read that follows the answer can come first. */
  private _followAdd(): void {
    if (
      this._addFollower ||
      (this._addsFollowed === this._addsAccepted &&
        !this._state.shares.some(s => s.adding || s.state === 'staging'))
    ) {
      return;
    }
    const accepted = this._addsAccepted;
    const timer = window.setTimeout(async () => {
      const read = ++this._shareReads;
      let shares: IShare[] | undefined;
      try {
        shares = (await listShares(this._serverSettings)).shares || [];
      } catch (err) {
        console.warn('Share Files: could not read the shares', err);
      }
      // the panel was detached during the read
      if (this._addFollower !== timer) {
        return;
      }
      this._addFollower = null;
      if (shares) {
        this._addsFollowed = accepted;
        this._noteAnswered(read);
        this._applyShares(read, shares);
        this._updateCloudIndicator();
        this._render();
      }
      // after a failed read the last rows read decide, so a copy goes on being read
      this._followAdd();
    }, ADD_FOLLOW_MS);
    this._addFollower = timer;
  }

  /** Coalesce a burst of rings (the hub rings once per changed record, and
   * the open rings too) into one fetch. */
  private _scheduleRefresh(): void {
    if (this._refreshTimer) {
      return;
    }
    this._refreshTimer = window.setTimeout(() => {
      this._refreshTimer = null;
      void this.refresh();
    }, STREAM_REFRESH_DELAY_MS);
  }

  /** (Re)start the single poll loop. One tick refreshes all shares/requests. */
  private _startPolling(): void {
    if (this._pollHandle) {
      return;
    }
    const seconds = Math.max(
      MIN_POLL_INTERVAL_SECONDS,
      this._settings.pollIntervalSeconds || DEFAULT_POLL_INTERVAL_SECONDS
    );
    this._pollHandle = window.setInterval(() => {
      void this.refresh();
    }, seconds * 1000);
  }

  private _stopPolling(): void {
    if (this._pollHandle) {
      window.clearInterval(this._pollHandle);
      this._pollHandle = null;
    }
  }

  private _restartPolling(): void {
    this._stopPolling();
    this._startPolling();
  }

  // ------------------------------------------------------------------ //
  // Internal: rendering
  // ------------------------------------------------------------------ //

  private _buildShell(): void {
    const root = this.node;
    root.innerHTML = '';

    // header
    const header = document.createElement('div');
    header.className = 'jp-ShareFilesPanel-header';
    const title = document.createElement('span');
    title.className = 'jp-ShareFilesPanel-headerTitle';
    title.textContent = trans.__('Share Files');
    header.appendChild(title);

    const addBtn = this._makeIconButton(
      addIcon.svgstr,
      'New share or request',
      evt => {
        this._openNewMenu(evt);
      }
    );
    header.appendChild(addBtn);

    this._filterBtn = this._makeIconButton(
      filterIcon.svgstr,
      'Toggle filter',
      () => {
        this._toggleFilter();
      }
    );
    // cloud indicator - shown when a Cloudflare tunnel is configured.
    // The filled cloud when the tunnel is on (public links), dashed
    // silhouette when off (private links); clicking toggles between the two.
    this._cloudIndicator = document.createElement('span');
    this._cloudIndicator.className = 'jp-ShareFilesPanel-cloudIndicator';
    this._cloudIndicator.style.display = 'none';
    this._cloudIndicator.appendChild(this._svgNode(cloudIcon.svgstr));
    // a toggle button for the keyboard and screen readers: Enter and Space
    // act like a click, aria-pressed follows the on/off state
    this._cloudIndicator.tabIndex = 0;
    this._cloudIndicator.setAttribute('role', 'button');
    this._cloudIndicator.setAttribute(
      'aria-label',
      trans.__('Cloudflare sharing')
    );
    this._cloudIndicator.setAttribute('aria-pressed', 'false');
    this._cloudIndicator.addEventListener('click', () => {
      void this._toggleTunnel();
    });
    this._cloudIndicator.addEventListener('keydown', evt => {
      if (evt.key === 'Enter' || evt.key === ' ') {
        evt.preventDefault();
        void this._toggleTunnel();
      }
    });
    header.appendChild(this._cloudIndicator);

    header.appendChild(this._filterBtn);

    this._refreshBtn = this._makeIconButton(
      refreshIcon.svgstr,
      'Refresh',
      () => {
        void this.refresh(true);
      }
    );
    header.appendChild(this._refreshBtn);

    root.appendChild(header);

    // collapsible filter input - hidden by default, toggled by the toolbar
    // filter button. matches the file browser's "Toggle File Filter" behaviour.
    this._filterBox = document.createElement('div');
    this._filterBox.className = 'jp-ShareFilesPanel-filterBox';
    this._filterBox.style.display = 'none';
    this._filterInput = document.createElement('input');
    this._filterInput.type = 'search';
    this._filterInput.className = 'jp-ShareFilesPanel-filterInput';
    this._filterInput.placeholder = trans.__('Filter shares and requests');
    this._filterInput.addEventListener('input', () => {
      this._filterText = this._filterInput!.value.trim().toLowerCase();
      this._render();
    });
    this._filterBox.appendChild(this._filterInput);
    root.appendChild(this._filterBox);

    // names a lost connection; announced politely to a screen reader
    this._errorStrip = document.createElement('div');
    this._errorStrip.className = 'jp-ShareFilesPanel-error';
    this._errorStrip.setAttribute('role', 'status');
    this._errorStrip.hidden = true;
    root.appendChild(this._errorStrip);

    // body
    this._body = document.createElement('div');
    this._body.className = 'jp-ShareFilesPanel-body';
    this._body.addEventListener(
      'lm-dragover',
      evt => {
        const { clientX, clientY } = evt as MouseEvent;
        this._dragPoint = { clientX, clientY };
      },
      true
    );
    root.appendChild(this._body);

    // bottom drop zone
    this._dropZone = document.createElement('div');
    this._dropZone.className = 'jp-ShareFilesPanel-dropZone';
    this._dropZone.textContent = trans.__('Drag files here to share');
    root.appendChild(this._dropZone);

    // connect row
    const connectRow = document.createElement('div');
    connectRow.className = 'jp-ShareFilesPanel-connect';
    const connectInput = document.createElement('input');
    connectInput.type = 'text';
    connectInput.placeholder = trans.__('Paste a share or request link');
    connectInput.className = 'jp-ShareFilesPanel-connectInput';
    const connectBtn = document.createElement('button');
    connectBtn.className = 'jp-ShareFilesPanel-connectButton';
    connectBtn.textContent = trans.__('Connect');
    // usable only while the input holds more than spaces and no connection
    // is being made; a value set from code fires no input event, so the end
    // of a connection sets the state again
    let connecting = false;
    const syncConnect = () => {
      connectBtn.disabled = connecting || !connectInput.value.trim();
      connectBtn.setAttribute('aria-busy', String(connecting));
    };
    syncConnect();
    connectInput.addEventListener('input', syncConnect);
    connectBtn.addEventListener('click', () => {
      const link = connectInput.value.trim();
      if (link) {
        // a disabled button drops the keyboard focus to the page, so the
        // input takes it first, and a dialog the connection opens returns it
        connectInput.focus();
        connecting = true;
        syncConnect();
        void this.connectToLink(link).then(connected => {
          if (connected) {
            connectInput.value = '';
          }
          connecting = false;
          syncConnect();
        });
      }
    });
    connectInput.addEventListener('keydown', ev => {
      if (ev.key === 'Enter') {
        connectBtn.click();
      }
    });
    connectRow.appendChild(connectInput);
    connectRow.appendChild(connectBtn);
    root.appendChild(connectRow);

    this._attachDropTargetOnZone();
  }

  private _render(): void {
    if (!this._body) {
      return;
    }
    // a refresh must not take an open rename field, and the typed name with
    // it; closing the field renders
    if (this._body.querySelector('.jp-ShareFilesPanel-entryRename')) {
      return;
    }
    // every row is rebuilt below - remember what held the focus (a row
    // header, a row button or an entry button) and whether the keyboard
    // put it there
    const active = document.activeElement as HTMLElement | null;
    const focusedKey = this._body.contains(active)
      ? active?.dataset.rowKey || active?.dataset.focusKey
      : undefined;
    const byKeyboard = !!active?.matches(':focus-visible');
    // the focused row's neighbours, by key, so a row the rebuild drops (a
    // confirmed delete) can hand the focus to the one that took its place -
    // a position would move when rows above it came or went meanwhile
    let neighbourKeys: string[] = [];
    // and the section it sits in, for a delete that leaves no row at all
    let focusedSection = '';
    if (focusedKey) {
      const row = active?.closest<HTMLElement>('[data-row-key]');
      if (row) {
        const rows = Array.from(
          this._body.querySelectorAll<HTMLElement>('[data-row-key]')
        );
        const at = rows.indexOf(row);
        neighbourKeys = [rows[at + 1], rows[at - 1]]
          .map(r => r?.dataset.rowKey || '')
          .filter(Boolean);
      }
      focusedSection =
        active
          ?.closest('.jp-ShareFilesPanel-section')
          ?.querySelector<HTMLElement>('.jp-ShareFilesPanel-sectionHeader')
          ?.dataset.focusKey || '';
    }
    const dragged = !!this._body.querySelector('.jp-mod-dropTarget');
    this._body.innerHTML = '';
    const visibleShares = this._applyNameFilter(this._state.shares);
    const visibleRequests = this._applyNameFilter(this._state.requests);
    const visibleConnections = this._applyNameFilter(this._state.connections);
    if (this._settings.enableShares) {
      this._renderSection('shares', 'My Shares', visibleShares.length, () =>
        this._renderShares(visibleShares)
      );
    }
    if (this._settings.enableRequests) {
      this._renderSection(
        'requests',
        'My Requests',
        visibleRequests.length,
        () => this._renderRequests(visibleRequests)
      );
    }
    this._renderSection(
      'connected',
      'Connected',
      visibleConnections.length,
      () => this._renderConnections(visibleConnections)
    );
    // The drop zone is for creating a new share - hide it if shares are off.
    if (this._dropZone) {
      this._dropZone.style.display = this._settings.enableShares ? '' : 'none';
    }
    if (focusedKey) {
      this._restoreFocus(focusedKey, byKeyboard, neighbourKeys, focusedSection);
    }
    if (dragged) {
      // Lumino looks for the drop target only when the pointer moves; without
      // this a still drag loses its mark with the replaced row
      document.dispatchEvent(new PointerEvent('pointermove', this._dragPoint));
    }
  }

  /** The element in the list that `key` names - a re-render replaces the
   * node, the key survives it. */
  private _byFocusKey(key: string): HTMLElement | null {
    const all = this._body?.querySelectorAll<HTMLElement>(
      '[data-row-key], [data-focus-key]'
    );
    for (const el of Array.from(all || [])) {
      if (el.dataset.rowKey === key || el.dataset.focusKey === key) {
        return el;
      }
    }
    return null;
  }

  /** Put the focus back on what `key` names after a re-render - the element
   * itself, else the row that took a deleted row's place, else the header of
   * the section the row sat in, so a keyboard user who deletes the last row
   * stays in the panel (DEF-PANEL-70). Keyboard focus also scrolls back into
   * view when rows added above have pushed the element out of the list; a
   * clicked row keeps the scroll position. */
  private _restoreFocus(
    key: string,
    byKeyboard: boolean,
    neighbourKeys: string[] = [],
    fallbackSection = ''
  ): void {
    let el = this._byFocusKey(key);
    for (const neighbour of neighbourKeys) {
      // the named row is gone (deleted) - the one that took its place, else
      // the one above it
      el = el || this._byFocusKey(neighbour);
    }
    if (!el && fallbackSection) {
      // no row at all - the section header, by its own focus key
      el = this._byFocusKey(fallbackSection);
    }
    if (!el) {
      return;
    }
    el.focus({ preventScroll: true });
    if (!byKeyboard) {
      return;
    }
    const row = el.getBoundingClientRect();
    const list = this._body!.getBoundingClientRect();
    if (row.top < list.top || row.bottom > list.bottom) {
      el.scrollIntoView({ block: 'nearest' });
    }
  }

  /** Remember what holds the keyboard focus before a dialog opens and give
   * it back once the dialog closes: the element itself while it is still in
   * the list, else the one that replaced it, else its row header. A dialog
   * leaves the focus on the body when a re-render replaced its opener. */
  private _keepFocus(): () => void {
    const opener = document.activeElement as HTMLElement | null;
    const key = opener?.dataset.rowKey || opener?.dataset.focusKey;
    const rowKey =
      opener?.closest<HTMLElement>('[data-row-key]')?.dataset.rowKey;
    return () => {
      const back =
        opener && opener.isConnected
          ? opener
          : (key && this._byFocusKey(key)) ||
            (rowKey && this._byFocusKey(rowKey));
      if (back) {
        back.focus({ preventScroll: true });
      }
    };
  }

  private _renderSection(
    key: 'shares' | 'requests' | 'connected',
    label: string,
    count: number,
    renderBody: () => HTMLElement
  ): void {
    const section = document.createElement('div');
    section.className = 'jp-ShareFilesPanel-section';
    const expanded = this._state.expanded[key];
    if (!expanded) {
      section.classList.add('jp-mod-collapsed');
    }

    const header = document.createElement('div');
    header.className = 'jp-ShareFilesPanel-sectionHeader';
    header.title = expanded
      ? trans.__('Click to collapse')
      : trans.__('Click to expand');
    // focusable by script only (see `_restoreFocus`) and named across a
    // re-render; Enter and Space toggle it like a click
    header.tabIndex = -1;
    header.dataset.focusKey = `section:${key}`;
    header.setAttribute('role', 'button');
    header.setAttribute('aria-expanded', String(expanded));
    header.addEventListener('keydown', evt => {
      if (evt.key === 'Enter' || evt.key === ' ') {
        evt.preventDefault();
        this._state.expanded[key] = !this._state.expanded[key];
        this._render();
      }
    });
    const caret = document.createElement('span');
    caret.className = 'jp-ShareFilesPanel-sectionTwisty';
    caret.textContent = expanded ? '▾' : '▸'; // ▾ / ▸
    // decoration: aria-expanded carries the state, the glyph has no name
    caret.setAttribute('aria-hidden', 'true');
    header.appendChild(caret);
    const title = document.createElement('span');
    title.className = 'jp-ShareFilesPanel-sectionTitle';
    title.textContent = label;
    header.appendChild(title);
    const counter = document.createElement('span');
    counter.className = 'jp-ShareFilesPanel-sectionCount';
    counter.textContent = `(${count})`;
    header.appendChild(counter);
    header.addEventListener('click', () => {
      this._state.expanded[key] = !this._state.expanded[key];
      this._render();
    });
    section.appendChild(header);

    if (expanded) {
      section.appendChild(renderBody());
    }
    this._body!.appendChild(section);
  }

  private _renderShares(shares: IShare[]): HTMLElement {
    const list = document.createElement('div');
    list.className = 'jp-ShareFilesPanel-list';
    if (shares.length === 0) {
      list.appendChild(
        this._renderEmpty(
          this._filterText
            ? 'No shares match the filter.'
            : 'No shares yet. Drag files in to start.'
        )
      );
      return list;
    }
    for (const share of shares) {
      list.appendChild(this._renderShareItem(share));
    }
    return list;
  }

  private _renderShareItem(share: IShare): HTMLElement {
    const item = document.createElement('div');
    item.className = 'jp-ShareFilesPanel-item';
    item.dataset.shareId = share.id;
    // The row is a drop target in both modes: a drop adds to the share.
    this._attachDropTargetOnItem(item, 'share', share.id);

    const expanded = this._state.expandedItems.has(`share:${share.id}`);
    const header = document.createElement('div');
    header.className = 'jp-ShareFilesPanel-itemHeader';

    // the row's toggle is its own button: the header holds buttons, so it
    // cannot be one itself, and a name on the button keeps the glyph
    // unspoken. Its click bubbles to the header's toggle below.
    const twisty = document.createElement('button');
    twisty.className = 'jp-ShareFilesPanel-itemTwisty';
    twisty.textContent = expanded ? '▾' : '▸';
    twisty.setAttribute(
      'aria-label',
      expanded ? trans.__('Collapse') : trans.__('Expand')
    );
    twisty.setAttribute('aria-expanded', String(expanded));
    twisty.dataset.focusKey = `share:${share.id}/toggle`;
    header.appendChild(twisty);

    const name = document.createElement('span');
    name.className = 'jp-ShareFilesPanel-itemName';
    name.textContent = share.name;
    header.appendChild(name);

    const meta = document.createElement('span');
    meta.className = 'jp-ShareFilesPanel-itemMeta';
    if (
      this._state.busyKeys.has(share.id) ||
      share.state === 'staging' ||
      share.adding
    ) {
      meta.appendChild(this._spinnerNode());
      // what is happening, in one word; how far along is the row's own tint
      if (share.state === 'staging') {
        meta.appendChild(document.createTextNode(' staging'));
        meta.title = trans.__('The hub is copying the files');
      } else if (share.adding) {
        meta.appendChild(document.createTextNode(' adding'));
        meta.title = trans.__('The hub is copying the new files');
      }
    } else if (share.state === 'refused') {
      // the reason sentence on one line, cut when the row is narrow (see
      // base.css); the hover holds the whole sentence and the slug, which is
      // where a slug this version does not know stays readable
      const slug = share.reason || 'unknown';
      const sentence = hubReasonText(slug);
      meta.classList.add('jp-mod-refused');
      meta.textContent = sentence;
      meta.title = `${sentence}\nrefused: ${slug}`;
    } else {
      meta.textContent = `${share.entries.length} item${share.entries.length === 1 ? '' : 's'}`;
      if (share.add_reason) {
        // a collapsed row must still say an add did not happen
        meta.classList.add('jp-mod-refused');
        meta.textContent += ' - add refused';
        meta.title = `${this._addRefusedText(share.add_reason)}\nrefused: ${share.add_reason}`;
      }
    }
    header.appendChild(meta);

    const copyBtn = this._makeRowIconButton(
      linkIcon.svgstr,
      'Copy link',
      `share:${share.id}/copy`,
      evt => {
        evt.stopPropagation();
        void this._copyLinkWithFeedback(share.link, copyBtn, {
          kind: 'share',
          id: share.id
        });
      }
    );
    header.appendChild(copyBtn);

    const trashBtn = this._makeRowIconButton(
      trashIcon.svgstr,
      'Delete share',
      `share:${share.id}/delete`,
      evt => {
        evt.stopPropagation();
        void this._deleteShare(share.id);
      }
    );
    trashBtn.classList.add('jp-mod-danger');
    header.appendChild(trashBtn);

    // ACC-PROG-172: a transfer in flight tints its own row instead of
    // carrying a bar beside it. The row must be transferring, not merely
    // carry the hub's numbers: a row the hub has settled keeps no tint even
    // if its `progress` is left behind. Appended last so the layer paints
    // over the name, the meta and the buttons.
    if ((share.state === 'staging' || share.adding) && share.progress?.total) {
      header.appendChild(
        this._progressOverlay(
          share.progress.copied / share.progress.total,
          `Copying ${share.name}`
        )
      );
    }

    header.addEventListener('click', () => {
      const key = `share:${share.id}`;
      if (this._state.expandedItems.has(key)) {
        this._state.expandedItems.delete(key);
      } else {
        this._state.expandedItems.add(key);
      }
      this._render();
    });
    header.addEventListener('contextmenu', evt => {
      evt.preventDefault();
      this._openShareContextMenu(evt, share);
    });
    this._attachKeyboardMenu(header, `share:${share.id}`, evt =>
      this._openShareContextMenu(evt, share)
    );

    item.appendChild(header);

    if (expanded) {
      item.appendChild(this._renderShareEntries(share));
    }

    return item;
  }

  private _renderShareEntries(share: IShare): HTMLElement {
    const list = document.createElement('div');
    list.className = 'jp-ShareFilesPanel-entryList';
    // the owner selects entries here, and aria-selected needs this role
    // shortcut: the .. row and rows in transit sit in the listbox with no option role, and an option holds the remove button, upgrade to a grid when an accessibility checker must pass
    list.setAttribute('role', 'listbox');
    list.setAttribute('aria-multiselectable', 'true');
    list.setAttribute('aria-label', `Entries of ${share.name}`);
    if (this._hubMode) {
      return this._renderHubShareEntries(share, list);
    }
    const subPath = this._state.shareSubPath.get(share.id) || '';
    // shortcut: entries inside a sub-folder take no selection, as they take no remove, upgrade when they can be removed
    this._keepSelection(
      share.id,
      subPath,
      subPath ? [] : this._applyHiddenFilter(share.entries).map(e => e.name)
    );
    // At the share root we use share.entries (synced via the extension's own
    // /api/shares listing). Inside a sub-folder we query JupyterLab's
    // Contents API on demand and cache the result for the current render.
    const drillIn = (entry: IShareEntry) => {
      if (entry.path) {
        this._state.shareSubPath.set(share.id, entry.path);
        this._render();
      }
    };
    // a folder row takes a drop into itself, as in the file browser
    const takeDrop = (row: HTMLElement, entry: IShareEntry) => {
      const folder = entry.path;
      if (entry.type === 'directory' && folder) {
        this._attachDropTarget(
          row,
          paths => {
            void this.addToShareFlow(share.id, paths, folder);
          },
          `folder:${folder}`
        );
      }
      return row;
    };
    if (!subPath) {
      const visible = this._applyHiddenFilter(share.entries);
      if (visible.length === 0) {
        const empty = document.createElement('div');
        empty.className = 'jp-ShareFilesPanel-empty';
        empty.textContent =
          share.entries.length === 0
            ? trans.__('Empty - drag files onto this share to add')
            : trans.__('No visible files (hidden ones filtered)');
        list.appendChild(empty);
        return list;
      }
      for (const entry of visible) {
        const row = this._renderEntryRow(
          entry,
          () => {
            void this._removeEntry(share.id, entry.name);
          },
          1,
          drillIn,
          `share:${share.id}/${entry.name}`,
          { kind: 'share', id: share.id, remove: true }
        );
        this._attachSelect(row, share.id, '', entry.name);
        list.appendChild(takeDrop(row, entry));
      }
      return list;
    }
    // Inside a sub-folder: prepend a `..` row, then list cached entries.
    list.appendChild(this._renderUpRow(share.id, subPath));
    const cached = this._state.subEntries.get(subPath);
    if (cached === undefined || this._staleSubPaths.delete(subPath)) {
      // Trigger a fetch; re-render lands when the cache fills.
      void this._fetchSubEntries(subPath);
    }
    if (cached === undefined) {
      const loading = document.createElement('div');
      loading.className = 'jp-ShareFilesPanel-empty';
      loading.textContent = trans.__('Loading...');
      list.appendChild(loading);
      return list;
    }
    const visibleCached = this._applyHiddenFilter(cached);
    if (visibleCached.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'jp-ShareFilesPanel-empty';
      empty.textContent =
        cached.length === 0
          ? trans.__('Folder is empty')
          : trans.__('No visible files (hidden ones filtered)');
      list.appendChild(empty);
      return list;
    }
    for (const entry of visibleCached) {
      list.appendChild(
        takeDrop(this._renderEntryRow(entry, undefined, 1, drillIn), entry)
      );
    }
    return list;
  }

  /** Hub mode: the files live on the hub, which lists them flat with `/` in
   * a nested name. The folder view is derived here and every edit goes
   * through the hub's content route. */
  private _renderHubShareEntries(
    share: IShare,
    list: HTMLElement
  ): HTMLElement {
    let folder = this._state.shareSubPath.get(share.id) || '';
    if (folder && !share.entries.some(e => e.name.startsWith(`${folder}/`))) {
      // the folder went with its last file
      folder = '';
      this._state.shareSubPath.delete(share.id);
    }
    const prefix = folder ? `${folder}/` : '';
    const rows = new Map<string, IShareEntry>();
    for (const e of share.entries) {
      if (!e.name.startsWith(prefix)) {
        continue;
      }
      const rest = e.name.slice(prefix.length);
      const cut = rest.indexOf('/');
      const name = cut < 0 ? rest : rest.slice(0, cut);
      const row = rows.get(name);
      if (row) {
        row.size += e.size;
      } else {
        rows.set(name, {
          name,
          type: cut < 0 ? 'file' : 'directory',
          size: e.size
        });
      }
    }
    const visible = this._applyHiddenFilter([...rows.values()]);
    this._keepSelection(
      share.id,
      folder,
      visible.map(e => prefix + e.name)
    );
    // the hub lists an add's files only once it lands, so the lab draws them meanwhile
    const coming = folder
      ? []
      : (share.pending || []).filter(p => !rows.has(p.name));
    if (folder) {
      list.appendChild(this._renderUpRow(share.id, folder));
    }
    if (share.adding) {
      list.appendChild(this._renderEmpty('The hub is copying the new files'));
    }
    if (share.add_reason) {
      list.appendChild(
        this._renderEmpty(this._addRefusedText(share.add_reason))
      );
    }
    if (visible.length === 0 && !share.adding && coming.length === 0) {
      list.appendChild(
        this._renderEmpty(
          share.state === 'staging'
            ? 'Staging - the hub is copying the files'
            : share.state === 'refused'
              ? `Refused - ${hubReasonText(share.reason || '')}`
              : rows.size === 0
                ? 'Empty - drag files onto this share to add'
                : 'No visible files (hidden ones filtered)'
        )
      );
    }
    for (const entry of visible) {
      const row = this._renderHubEntryRow(share.id, prefix + entry.name, entry);
      this._attachSelect(row, share.id, folder, prefix + entry.name);
      list.appendChild(row);
    }
    for (const p of coming) {
      list.appendChild(
        this._renderTransferRow(p.name, p.size, p.fraction, `Copying ${p.name}`)
      );
    }
    return list;
  }

  /** A file in transit (ACC-PROG-216, ACC-PROG-217): the entry row's look
   * with its own tint, and nothing to act on until it has landed. */
  private _renderTransferRow(
    name: string,
    size: number,
    fraction: number,
    label: string
  ): HTMLElement {
    // shortcut: pending and files name no type, so a folder in transit shows the file icon and no trailing /, upgrade when they carry the type
    const row = this._renderEntryRow({ name, type: 'file', size });
    if (fraction < 1) {
      row.appendChild(this._progressOverlay(fraction, label));
    }
    return row;
  }

  /** A refusal stays on the row until a drop after a read has carried it, and
   * later held adds may land before that, so this does not say which add it
   * was. */
  private _addRefusedText(reason: string): string {
    // the lab's hold task stopped, and the hub refused nothing
    return reason === 'lab_failed'
      ? hubReasonText(reason)
      : `The hub refused an add - ${addReasonText(reason)}`;
  }

  /** Why an upload into another user's request was refused. Its size limit
   * is the request's, not the uploader's group policy hubReasonText names. */
  private _uploadReasonText(reason: string): string {
    const text: Record<string, string> = {
      over_cap: 'A file is larger than this request accepts.',
      volume_watermark: 'The hub has no free space for new uploads.',
      too_large:
        'A file arrived too slowly and the hub stopped waiting for it.',
      // past tense and no instruction: the row reads the reason only once
      // Connect Again has given the new password
      password_changed: "The owner had set or changed this record's password."
    };
    // the lab's own sentence - the hub was not reached - passes as it is
    return (
      text[reason] ||
      (this._hubRefused(reason) ? hubReasonText(reason) : reason)
    );
  }

  /** A reason slug is the hub's refusal; a sentence is the lab's own failure
   * to send. */
  private _hubRefused(reason: string): boolean {
    return /^[a-z_]+$/.test(reason);
  }

  private _uploadRefusedText(reason: string, uploaded = 0): string {
    const landed = uploaded ? ` after ${uploaded} item(s) uploaded` : '';
    return this._hubRefused(reason)
      ? `The hub refused the last upload${landed} - ${this._uploadReasonText(reason)}`
      : `The last upload stopped${landed} - ${reason}`;
  }

  /** One file or folder of a hub share: save a file and rename (the menu,
   * F2 renames too), remove, open a folder, and move by dragging a row onto
   * a folder row. */
  private _renderHubEntryRow(
    shareId: string,
    fullName: string,
    entry: IShareEntry
  ): HTMLElement {
    const key = `share:${shareId}/${fullName}`;
    const remove = () => void this._removeEntry(shareId, fullName);
    const row = this._renderEntryRow(entry, remove, 1, undefined, key);
    row.classList.add('jp-mod-clickable');
    const menu = (evt: MouseEvent): Menu => {
      const m = new MenuSvg({ commands: this._commands });
      // a hub entry carries no workspace path: the save reads it from the
      // hub, and a folder is fetched with the whole record and moved out
      // (ACC-SAVE-170, ACC-ROWS-237)
      m.addItem({
        command: 'share-files-panel:save-hub-entry',
        args: { id: shareId, name: fullName }
      });
      m.addItem({ type: 'separator' });
      m.addItem({
        command: 'share-files-panel:rename-hub-entry',
        args: { id: shareId, name: fullName }
      });
      m.addItem({ type: 'separator' });
      m.addItem({
        command: 'share-files-panel:remove-entry',
        args: { id: shareId, name: fullName }
      });
      m.open(evt.clientX, evt.clientY);
      return m;
    };
    row.addEventListener('contextmenu', evt => {
      evt.preventDefault();
      evt.stopPropagation();
      menu(evt);
    });
    this._attachKeyboardMenu(row, key, menu);
    const openFolder = (evt: Event) => {
      if (entry.type === 'directory') {
        evt.preventDefault();
        evt.stopPropagation();
        this._state.shareSubPath.set(shareId, fullName);
        this._render();
      }
    };
    row.addEventListener('dblclick', evt => {
      if (!selects(evt)) {
        openFolder(evt);
      }
    });
    row.addEventListener('keydown', evt => {
      if (evt.target !== row) {
        return;
      }
      if (evt.key === 'Enter') {
        openFolder(evt);
      } else if (evt.key === 'F2') {
        evt.preventDefault();
        this._renameHubEntry(shareId, fullName);
      } else if (evt.key === 'Delete') {
        evt.preventDefault();
        remove();
      }
    });
    this._attachHubEntryDrag(row, shareId, fullName);
    if (entry.type === 'directory') {
      this._attachHubFolderDrop(row, shareId, fullName);
    }
    if (this._state.busyKeys.has(key)) {
      row.appendChild(this._progressOverlay(null, `Downloading ${entry.name}`));
    }
    return row;
  }

  /** Rename in place, the way the file browser does: Enter or leaving the
   * field commits, Escape abandons. */
  private _renameHubEntry(shareId: string, fullName: string): void {
    const key = `share:${shareId}/${fullName}`;
    const label = this._byFocusKey(key)?.querySelector(
      '.jp-ShareFilesPanel-entryName'
    );
    if (!label) {
      return;
    }
    const slash = fullName.lastIndexOf('/');
    const parent = fullName.slice(0, slash + 1);
    const base = fullName.slice(slash + 1);
    const input = document.createElement('input');
    input.className = 'jp-ShareFilesPanel-entryRename';
    input.value = base;
    input.spellcheck = false;
    input.setAttribute('aria-label', `New name for ${base}`);
    // the move syntax is the keyboard's only way to move, so it is on
    // screen while the field is open, not in a hover
    const hint = this._renderEmpty(
      'Enter renames, Escape abandons. folder/name moves it into that ' +
        'folder, /name to the top of the share'
    );
    hint.id = 'jp-ShareFilesPanel-renameHint';
    input.setAttribute('aria-describedby', hint.id);
    label.replaceWith(input);
    input.closest('.jp-ShareFilesPanel-entry')?.after(hint);
    input.focus();
    const dot = base.lastIndexOf('.');
    input.setSelectionRange(0, dot > 0 ? dot : base.length);
    let done = false;
    const finish = (commit: boolean): boolean => {
      if (done) {
        return false;
      }
      done = true;
      const typed = input.value.trim();
      // _render holds still while the field is on screen
      input.replaceWith(label);
      hint.remove();
      if (!commit || !typed || typed === base) {
        // the label is back in place, so nothing is rebuilt under a pointer
        // that closed the field with a click (DEF-PANEL-96), and the blur
        // path never moves the focus; a refresh held back while the field
        // was open is fetched now
        void this.refresh();
        return false;
      }
      const target = typed.startsWith('/') ? typed.slice(1) : parent + typed;
      void this._moveHubEntry(shareId, fullName, target);
      return true;
    };
    input.addEventListener('keydown', evt => {
      evt.stopPropagation();
      // a keyboard close that sends nothing gives the focus back to the row;
      // a sent rename is focused by _moveHubEntry under its new key
      if (evt.key === 'Enter') {
        if (!finish(true)) {
          this._byFocusKey(key)?.focus();
        }
      } else if (evt.key === 'Escape') {
        finish(false);
        this._byFocusKey(key)?.focus();
      }
    });
    for (const type of ['mousedown', 'dblclick', 'contextmenu']) {
      input.addEventListener(type, evt => evt.stopPropagation());
    }
    input.addEventListener('blur', () => finish(true));
  }

  private async _moveHubEntry(
    shareId: string,
    name: string,
    target: string
  ): Promise<void> {
    try {
      await renameShareItem(this._serverSettings, shareId, name, target);
    } catch (err: any) {
      this._noteEditFailure('rename', err);
    }
    await this.refresh();
    // the row under its new name, the row that stayed after a refusal, or -
    // when the entry left the folder on screen - the share's own row
    const row =
      this._byFocusKey(`share:${shareId}/${target}`) ||
      this._byFocusKey(`share:${shareId}/${name}`) ||
      this._byFocusKey(`share:${shareId}`);
    // the owner may have clicked elsewhere while the hub answered, and that
    // focus stays
    if (document.activeElement === document.body) {
      row?.focus();
    }
  }

  /** Remove `name`, or every selected entry when the selection holds it
   * (ACC-EDIT-212). Two or more ask once and give their count; one asks in
   * hub mode and when the row menu asks (ACC-EDIT-228, ACC-ROWS-238). */
  private async _removeEntry(
    shareId: string,
    name: string,
    confirm = false
  ): Promise<void> {
    const sel = this._selection;
    const ofSelection = sel?.shareId === shareId && sel.names.has(name);
    const names = ofSelection ? [...sel.names] : [name];
    if (names.length > 1 || this._hubMode || confirm) {
      const restore = this._keepFocus();
      const where = this._hubMode ? 'The hub' : 'The share';
      const result = await showDialog({
        title:
          names.length > 1
            ? `Remove ${names.length} entries from the share?`
            : `Remove "${name}" from the share?`,
        body:
          names.length > 1
            ? `${where} deletes its copies. The files in your workspace stay.`
            : `${where} deletes its copy. The file in your workspace stays.`,
        buttons: [
          Dialog.cancelButton(),
          Dialog.warnButton({ label: REMOVE_LABEL })
        ]
      });
      restore();
      if (!result.button.accept) {
        return;
      }
    }
    await this._removeEntriesFromShare(shareId, names);
  }

  /** At render: a name the folder no longer lists leaves the selection, so a
   * ring or a refresh keeps the rest, and a selection made in another folder
   * of the share is dropped (ACC-EDIT-213). */
  private _keepSelection(
    shareId: string,
    folder: string,
    listed: string[]
  ): void {
    const sel = this._selection;
    if (sel?.shareId !== shareId) {
      return;
    }
    if (sel.folder !== folder) {
      this._selection = null;
      return;
    }
    // display order, which is the order a removal sends them in
    sel.names = new Set(listed.filter(n => sel.names.has(n)));
    if (!listed.includes(sel.anchor)) {
      sel.anchor = '';
    }
  }

  /** Make `row` an entry the owner can select: ctrl or cmd toggles it, shift
   * selects the range from the anchor, a plain click selects it alone, and
   * Space toggles it from the keyboard (ACC-EDIT-210, 211, 224, 227). */
  private _attachSelect(
    row: HTMLElement,
    shareId: string,
    folder: string,
    name: string
  ): void {
    const sel = this._selection;
    const on = sel?.shareId === shareId && sel.names.has(name);
    row.classList.toggle('jp-mod-selected', on);
    row.setAttribute('role', 'option');
    row.setAttribute('aria-selected', String(on));
    row.dataset.selectName = name;
    row.addEventListener('mousedown', evt => {
      // a shift-click selects the rows, not their text
      if (evt.shiftKey) {
        evt.preventDefault();
      }
    });
    row.addEventListener('click', evt => {
      if (!(evt.target as HTMLElement).closest('button, input')) {
        this._select(row, shareId, folder, name, evt);
      }
    });
    row.addEventListener('keydown', evt => {
      if (evt.key === ' ' && evt.target === row) {
        // Space would scroll the panel
        evt.preventDefault();
        this._select(row, shareId, folder, name);
      }
    });
  }

  /** Apply a click, or Space when `evt` is absent, on the entry `name`. */
  private _select(
    row: HTMLElement,
    shareId: string,
    folder: string,
    name: string,
    evt?: MouseEvent
  ): void {
    let sel = this._selection;
    if (sel?.shareId !== shareId || sel.folder !== folder) {
      sel = { shareId, folder, names: new Set(), anchor: '' };
      this._selection = sel;
    }
    const toggle = !evt || evt.ctrlKey || evt.metaKey;
    if (evt?.shiftKey) {
      const order = Array.from(
        row.parentElement?.querySelectorAll<HTMLElement>(
          '[data-select-name]'
        ) || [],
        r => r.dataset.selectName || ''
      );
      if (!toggle) {
        sel.names.clear();
      }
      sel.anchor = sel.anchor || name;
      for (const n of entryRange(order, sel.anchor, name)) {
        sel.names.add(n);
      }
    } else {
      if (!toggle) {
        sel.names.clear();
        sel.names.add(name);
      } else if (!sel.names.delete(name)) {
        sel.names.add(name);
      }
      sel.anchor = name;
    }
    this._render();
  }

  /** A hub entry row is dragged inside the panel only - the bytes are on the
   * hub, so there is nothing to drop on the file browser. */
  private _attachHubEntryDrag(
    row: HTMLElement,
    shareId: string,
    name: string
  ): void {
    row.addEventListener('mousedown', down => {
      const target = down.target as HTMLElement;
      if (down.button !== 0 || target.closest('button, input')) {
        return;
      }
      const onMove = (move: MouseEvent) => {
        if (
          Math.abs(move.clientX - down.clientX) < 5 &&
          Math.abs(move.clientY - down.clientY) < 5
        ) {
          return;
        }
        onUp();
        const mimeData = new MimeData();
        mimeData.setData(HUB_ENTRY_MIME, { shareId, name });
        // eslint-disable-next-line jupyter/require-disposable-ownership -- @lumino/dragdrop disposes a Drag when start() settles and the promise has no reject path
        const drag = new Drag({
          mimeData,
          dragImage: this._createEntryDragImage(row),
          proposedAction: 'move',
          supportedActions: 'move',
          source: this
        });
        void drag.start(move.clientX, move.clientY);
      };
      const onUp = () => {
        document.removeEventListener('mousemove', onMove, true);
        document.removeEventListener('mouseup', onUp, true);
      };
      document.addEventListener('mousemove', onMove, true);
      document.addEventListener('mouseup', onUp, true);
    });
  }

  /** A folder row of a hub share takes an entry of the same share. A drop
   * onto the folder the entry already sits in does nothing. */
  private _attachHubFolderDrop(
    row: HTMLElement,
    shareId: string,
    folder: string
  ): void {
    const dragged = (event: any): string | null => {
      const data = event.mimeData?.getData(HUB_ENTRY_MIME);
      return data && data.shareId === shareId && data.name !== folder
        ? data.name
        : null;
    };
    const over = (event: any) => {
      if (dragged(event) === null) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      event.dropAction = 'move';
      row.classList.add('jp-mod-dropTarget');
    };
    row.addEventListener('lm-dragenter', over);
    row.addEventListener('lm-dragover', over);
    row.addEventListener('lm-dragleave', () =>
      row.classList.remove('jp-mod-dropTarget')
    );
    row.addEventListener('lm-drop', (event: any) => {
      const name = dragged(event);
      if (name === null) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      row.classList.remove('jp-mod-dropTarget');
      const target = `${folder}/${name.slice(name.lastIndexOf('/') + 1)}`;
      if (target !== name) {
        void this._moveHubEntry(shareId, name, target);
      }
    });
  }

  private _toggleFilter(): void {
    this._filterVisible = !this._filterVisible;
    if (this._filterBox) {
      this._filterBox.style.display = this._filterVisible ? '' : 'none';
    }
    if (this._filterBtn) {
      this._filterBtn.classList.toggle('jp-mod-active', this._filterVisible);
    }
    if (this._filterVisible) {
      this._filterInput?.focus();
    } else if (this._filterText) {
      // Hiding clears the filter so rows are not silently hidden.
      this._filterText = '';
      if (this._filterInput) {
        this._filterInput.value = '';
      }
      this._render();
    }
  }

  private _applyNameFilter<T extends { name: string }>(items: T[]): T[] {
    if (!this._filterText) {
      return items;
    }
    return items.filter(i => i.name.toLowerCase().includes(this._filterText));
  }

  private _applyHiddenFilter(entries: IShareEntry[]): IShareEntry[] {
    if (this._settings.showHiddenFiles) {
      return entries;
    }
    return entries.filter(e => !e.name.startsWith('.'));
  }

  private _renderUpRow(shareId: string, currentSubPath: string): HTMLElement {
    const row = document.createElement('div');
    row.className = 'jp-ShareFilesPanel-entry jp-mod-clickable';
    row.title = trans.__('Double-click or Enter to go up one level');
    // the keyboard's double-click: the row takes focus and Enter goes up;
    // the key lets the re-render after _goUp give the focus back to the
    // row ('..' is not an entry name, so it collides with no entry key)
    row.tabIndex = 0;
    row.dataset.rowKey = `share:${shareId}/..`;
    const indent = document.createElement('span');
    indent.className = 'jp-ShareFilesPanel-entryIndent';
    row.appendChild(indent);
    const icon = this._svgNode(
      folderIcon.svgstr,
      'jp-ShareFilesPanel-entryIcon'
    );
    row.appendChild(icon);
    const name = document.createElement('span');
    name.className = 'jp-ShareFilesPanel-entryName';
    name.textContent = '..';
    row.appendChild(name);
    const handler = (ev: Event) => {
      ev.preventDefault();
      ev.stopPropagation();
      this._goUp(shareId, currentSubPath);
    };
    row.addEventListener('dblclick', handler);
    row.addEventListener('keydown', ev => {
      if (ev.key === 'Enter') {
        handler(ev);
      }
    });
    return row;
  }

  private _goUp(shareId: string, currentSubPath: string): void {
    const share = this._state.shares.find(s => s.id === shareId);
    if (!share) {
      return;
    }
    // Trim the last path segment. If that lands us at or above the share's
    // data dir (or we can no longer detect one because the backend has not
    // been restarted to ship share.path), drop back to root.
    const slash = currentSubPath.lastIndexOf('/');
    const parent = slash > 0 ? currentSubPath.slice(0, slash) : '';
    const dataRoot = share.path || '';
    if (!parent || (dataRoot && parent === dataRoot)) {
      this._state.shareSubPath.delete(shareId);
    } else if (dataRoot && !parent.startsWith(dataRoot)) {
      this._state.shareSubPath.delete(shareId);
    } else {
      this._state.shareSubPath.set(shareId, parent);
    }
    this._render();
  }

  private async _fetchSubEntries(subPath: string): Promise<void> {
    try {
      const model = await this._contents.get(subPath, {
        content: true,
        type: 'directory'
      });
      const children = Array.isArray(model.content) ? model.content : [];
      const entries: IShareEntry[] = children
        .map((c: any): IShareEntry => ({
          name: c.name,
          type: c.type === 'directory' ? 'directory' : 'file',
          size: typeof c.size === 'number' ? c.size : 0,
          path: c.path,
          // Contents API gives an ISO string; the tooltip wants unix seconds
          mtime: c.last_modified
            ? Math.floor(new Date(c.last_modified).getTime() / 1000)
            : undefined
        }))
        .sort((a: IShareEntry, b: IShareEntry) => {
          // directories first, then alphabetical
          if (a.type !== b.type) {
            return a.type === 'directory' ? -1 : 1;
          }
          return a.name.localeCompare(b.name);
        });
      this._state.subEntries.set(subPath, entries);
    } catch (err: any) {
      this._state.subEntries.set(subPath, []);
      Notification.error(`Could not list folder: ${errorMessage(err)}`, {
        autoClose: 8000
      });
    }
    this._render();
  }

  private _renderRequests(requests: IRequest[]): HTMLElement {
    const list = document.createElement('div');
    list.className = 'jp-ShareFilesPanel-list';
    if (requests.length === 0) {
      list.appendChild(
        this._renderEmpty(
          this._filterText
            ? 'No requests match the filter.'
            : 'No requests yet. Use [+] to create one.'
        )
      );
      return list;
    }
    for (const req of requests) {
      list.appendChild(this._renderRequestItem(req));
    }
    return list;
  }

  private _renderRequestItem(req: IRequest): HTMLElement {
    const item = document.createElement('div');
    item.className = 'jp-ShareFilesPanel-item';

    const expanded = this._state.expandedItems.has(`request:${req.id}`);
    const header = document.createElement('div');
    header.className = 'jp-ShareFilesPanel-itemHeader';

    // the row's toggle, as the share row
    const twisty = document.createElement('button');
    twisty.className = 'jp-ShareFilesPanel-itemTwisty';
    twisty.textContent = expanded ? '▾' : '▸';
    twisty.setAttribute(
      'aria-label',
      expanded ? trans.__('Collapse') : trans.__('Expand')
    );
    twisty.setAttribute('aria-expanded', String(expanded));
    twisty.dataset.focusKey = `request:${req.id}/toggle`;
    header.appendChild(twisty);

    const name = document.createElement('span');
    name.className = 'jp-ShareFilesPanel-itemName';
    name.textContent = req.name;
    header.appendChild(name);

    const meta = document.createElement('span');
    meta.className = 'jp-ShareFilesPanel-itemMeta';
    if (this._state.busyKeys.has(req.id)) {
      meta.appendChild(this._spinnerNode());
    } else {
      meta.textContent = `${req.upload_count} upload${req.upload_count === 1 ? '' : 's'}`;
    }
    header.appendChild(meta);

    const copyBtn = this._makeRowIconButton(
      linkIcon.svgstr,
      'Copy link',
      `request:${req.id}/copy`,
      evt => {
        evt.stopPropagation();
        void this._copyLinkWithFeedback(req.link, copyBtn, {
          kind: 'request',
          id: req.id
        });
      }
    );
    header.appendChild(copyBtn);

    const trashBtn = this._makeRowIconButton(
      trashIcon.svgstr,
      'Delete request',
      `request:${req.id}/delete`,
      evt => {
        evt.stopPropagation();
        void this._deleteRequest(req.id);
      }
    );
    trashBtn.classList.add('jp-mod-danger');
    header.appendChild(trashBtn);

    header.addEventListener('click', () => {
      const key = `request:${req.id}`;
      if (this._state.expandedItems.has(key)) {
        this._state.expandedItems.delete(key);
      } else {
        this._state.expandedItems.add(key);
      }
      this._render();
    });
    header.addEventListener('contextmenu', evt => {
      evt.preventDefault();
      this._openRequestContextMenu(evt, req);
    });
    this._attachKeyboardMenu(header, `request:${req.id}`, evt =>
      this._openRequestContextMenu(evt, req)
    );

    item.appendChild(header);

    if (expanded) {
      item.appendChild(this._renderRequestUploads(req));
    }
    return item;
  }

  private _renderRequestUploads(req: IRequest): HTMLElement {
    const list = document.createElement('div');
    list.className = 'jp-ShareFilesPanel-entryList';
    if (!req.uploaders || req.uploaders.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'jp-ShareFilesPanel-empty';
      empty.textContent = trans.__(
        'No uploads yet. Share the link to invite people.'
      );
      list.appendChild(empty);
      return list;
    }
    for (const uploader of req.uploaders) {
      const uploaderKey = uploader.hash;
      const groupKey = `request:${req.id}/${uploaderKey}`;
      const label = this._uploaderLabel(uploader);
      const folded = this._state.foldedUploaders.has(groupKey);

      // the group's header is a row like a record header: its twisty folds
      // the group, a click anywhere on the row does the same, and its menu
      // removes every upload the person made
      const groupRow = document.createElement('div');
      groupRow.className = 'jp-ShareFilesPanel-uploaderHeader';
      const twisty = document.createElement('button');
      twisty.className = 'jp-ShareFilesPanel-itemTwisty';
      twisty.textContent = folded ? '▸' : '▾';
      twisty.setAttribute(
        'aria-label',
        folded ? trans.__('Expand') : trans.__('Collapse')
      );
      twisty.setAttribute('aria-expanded', String(!folded));
      twisty.dataset.focusKey = `${groupKey}/group-toggle`;
      groupRow.appendChild(twisty);
      const iconNode = this._svgNode(
        folderIcon.svgstr,
        'jp-ShareFilesPanel-entryIcon'
      );
      groupRow.appendChild(iconNode);
      const nameNode = document.createElement('span');
      nameNode.className = 'jp-ShareFilesPanel-uploaderName';
      nameNode.textContent = label;
      groupRow.appendChild(nameNode);
      groupRow.addEventListener('click', () =>
        this._toggleUploaderFold(groupKey)
      );
      if (uploader.entries.length > 0) {
        groupRow.addEventListener('contextmenu', evt => {
          evt.preventDefault();
          this._openUploaderContextMenu(evt, req, uploader, label);
        });
        this._attachKeyboardMenu(groupRow, groupKey, evt =>
          this._openUploaderContextMenu(evt, req, uploader, label)
        );
      }
      list.appendChild(groupRow);

      if (folded) {
        continue;
      }
      for (const entry of uploader.entries) {
        const key = `request:${req.id}/${uploaderKey}/${entry.name}`;
        const row = this._hubMode
          ? // the bytes sit on the hub's volume: the row fetches them in, and
            // Remove asks the hub to delete that upload
            this._renderHubUploadRow(req, entry, key)
          : this._renderEntryRow(
              entry,
              () => {
                void this._removeUpload(req.id, uploaderKey, entry.name);
              },
              0,
              undefined,
              key,
              {
                kind: 'request',
                id: req.id,
                uploader: uploaderKey,
                remove: true
              }
            );
        list.appendChild(row);
      }
    }
    return list;
  }

  /** The uploader's name as its group header shows it: a short hash suffix
   * keeps several uploaders with the same display name apart. */
  private _uploaderLabel(uploader: IUploaderEntry): string {
    return uploader.hash && uploader.hash !== uploader.name
      ? `${uploader.name} (${uploader.hash.slice(0, 4).toLowerCase()})`
      : uploader.name;
  }

  private _toggleUploaderFold(key: string): void {
    if (this._state.foldedUploaders.has(key)) {
      this._state.foldedUploaders.delete(key);
    } else {
      this._state.foldedUploaders.add(key);
    }
    this._render();
  }

  private _openUploaderContextMenu(
    evt: MouseEvent,
    req: IRequest,
    uploader: IUploaderEntry,
    label: string
  ): Menu {
    const menu = new MenuSvg({ commands: this._commands });
    // design system, "Destructive menu entry": its own group at the end,
    // under a separator
    menu.addItem({ type: 'separator' });
    menu.addItem({
      command: 'share-files-panel:remove-uploads',
      args: {
        id: req.id,
        uploader: uploader.hash,
        uploaderName: label
      }
    });
    menu.open(evt.clientX, evt.clientY);
    return menu;
  }

  /** Remove every upload one person made to a request, one at a time. An
   * upload already gone from the store is skipped; the first refusal stops
   * the loop and the notice says how many uploads stayed and their names. */
  private async _removeUploaderUploads(
    reqId: string,
    uploaderKey: string
  ): Promise<void> {
    const req = this._state.requests.find(r => r.id === reqId);
    const uploader = req?.uploaders.find(u => u.hash === uploaderKey);
    if (!req || !uploader || uploader.entries.length === 0) {
      return;
    }
    const entries = uploader.entries;
    const total = entries.length;
    const label = this._uploaderLabel(uploader);
    const restore = this._keepFocus();
    const result = await showDialog({
      title: trans.__('Remove all uploads from %1?', label),
      body: trans.__(
        'This removes %1 from the request. The uploader still has the original files.',
        trans._n('%1 upload', '%1 uploads', total)
      ),
      buttons: [
        Dialog.cancelButton(),
        Dialog.warnButton({ label: REMOVE_LABEL })
      ]
    });
    restore();
    if (!result.button.accept) {
      return;
    }
    this._state.busyKeys.add(reqId);
    this._render();
    let removed = 0;
    let refusal = '';
    let stayed: string[] = [];
    try {
      for (let i = 0; i < entries.length; i += 1) {
        const entry = entries[i];
        try {
          if (this._hubMode) {
            if (!entry.upload_id) {
              continue;
            }
            await removeHubUpload(this._serverSettings, reqId, entry.upload_id);
          } else {
            await removeRequestUpload(
              this._serverSettings,
              reqId,
              uploaderKey,
              entry.name
            );
          }
          removed += 1;
        } catch (err: any) {
          if (err?.response?.status === 404) {
            // gone between the listing and this call - nothing stayed
            continue;
          }
          refusal =
            err?.reason === 'fetch_running'
              ? hubReasonText('fetch_running')
              : `Could not remove: ${err.message || err}`;
          stayed = entries.slice(i).map(e => e.name);
          break;
        }
      }
    } finally {
      this._state.busyKeys.delete(reqId);
      await this.refresh();
    }
    if (refusal) {
      const text = `Removed ${removed} of ${trans._n('%1 upload', '%1 uploads', total)} from ${label}. ${stayed.length} stayed (${stayed.join(', ')}): ${refusal}`;
      Notification.warning(text, {
        autoClose: 8000,
        actions: this._showAll(text)
      });
    }
  }

  private _renderConnections(connections: IConnection[]): HTMLElement {
    const list = document.createElement('div');
    list.className = 'jp-ShareFilesPanel-list';
    if (connections.length === 0) {
      list.appendChild(
        this._renderEmpty(
          this._filterText
            ? 'No connections match the filter.'
            : 'No connections yet. Paste a link below.'
        )
      );
      return list;
    }
    for (const conn of connections) {
      list.appendChild(this._renderConnectionItem(conn));
    }
    return list;
  }

  private _renderConnectionItem(conn: IConnection): HTMLElement {
    const item = document.createElement('div');
    item.className = 'jp-ShareFilesPanel-item';
    if (conn.kind === 'request') {
      this._attachDropTargetOnItem(item, 'connection-request', conn.key);
    }

    const expanded = this._state.expandedItems.has(`conn:${conn.key}`);
    const header = document.createElement('div');
    header.className = 'jp-ShareFilesPanel-itemHeader';

    // the row's toggle, as the share row
    const twisty = document.createElement('button');
    twisty.className = 'jp-ShareFilesPanel-itemTwisty';
    twisty.textContent = expanded ? '▾' : '▸';
    twisty.setAttribute(
      'aria-label',
      expanded ? trans.__('Collapse') : trans.__('Expand')
    );
    twisty.setAttribute('aria-expanded', String(expanded));
    twisty.dataset.focusKey = `conn:${conn.key}/toggle`;
    header.appendChild(twisty);

    const data = this._state.connectionData.get(conn.key);
    const name = document.createElement('span');
    name.className = 'jp-ShareFilesPanel-itemName';
    name.textContent = (data && data.name) || conn.name || conn.id;
    header.appendChild(name);

    if (this._state.offlineKeys.has(conn.key)) {
      const offline = document.createElement('span');
      offline.className = 'jp-ShareFilesPanel-offline';
      const reason = this._state.offlineReasons.get(conn.key);
      // a changed password or certificate is a step for the user, and a
      // closed record is gone - none of them an outage to wait out
      offline.textContent =
        this._hubMode && reason === hubReasonText('password_changed')
          ? trans.__('password changed')
          : this._hubMode && reason === hubReasonText('closed')
            ? trans.__('closed')
            : reason === hubReasonText('certificate_untrusted')
              ? trans.__('untrusted')
              : trans.__('offline');
      // "unavailable", not "could not reach" - a 401 or 404 means the peer
      // answered fine and the fault is the password or a deleted resource.
      // A hub record has an owner, not a peer, and its reason says it all.
      offline.title = this._hubMode
        ? reason || trans.__('Unavailable')
        : reason
          ? `Peer unavailable: ${reason}`
          : trans.__('Peer unavailable');
      header.appendChild(offline);
    }

    const meta = document.createElement('span');
    meta.className = 'jp-ShareFilesPanel-itemMeta';
    if (this._state.busyKeys.has(conn.key)) {
      meta.appendChild(this._spinnerNode());
    } else if (data && conn.kind === 'share') {
      const shareData = data as IRemoteShare;
      meta.textContent = `${shareData.entries.length} item${shareData.entries.length === 1 ? '' : 's'}`;
    } else if (conn.kind === 'request') {
      const requestData = data as IRemoteRequest | undefined;
      const reason = requestData?.upload_reason;
      if (requestData?.uploading && !this._state.offlineKeys.has(conn.key)) {
        meta.textContent = trans.__('uploading');
      } else if (reason) {
        // a collapsed row must still say the last upload did not happen
        meta.classList.add('jp-mod-refused');
        meta.textContent = this._hubRefused(reason)
          ? trans.__('request - upload refused')
          : trans.__('request - upload stopped');
        // a hub slug stays readable on hover; the lab's own sentence is
        // already the whole text
        meta.title = this._hubRefused(reason)
          ? `${this._uploadRefusedText(reason, requestData.uploaded)}\nrefused: ${reason}`
          : this._uploadRefusedText(reason, requestData.uploaded);
      } else {
        meta.textContent = trans.__('request');
      }
    }
    header.appendChild(meta);

    const disconnectBtn = this._makeRowIconButton(
      disconnectIcon.svgstr,
      'Disconnect',
      `conn:${conn.key}/disconnect`,
      evt => {
        evt.stopPropagation();
        void this._disconnect(conn);
      }
    );
    header.appendChild(disconnectBtn);

    // ACC-HUBM-180: an upload in flight tints the row it goes to, as every
    // other transfer does (ACC-PROG-172)
    const upload = data as IRemoteRequest | undefined;
    // a row that went offline keeps its last manifest: no upload shows on it
    if (
      upload?.uploading &&
      upload.progress?.total &&
      !this._state.offlineKeys.has(conn.key)
    ) {
      header.appendChild(
        this._progressOverlay(
          upload.progress.copied / upload.progress.total,
          `Uploading to ${name.textContent}`
        )
      );
    }

    header.addEventListener('click', () => {
      const k = `conn:${conn.key}`;
      if (this._state.expandedItems.has(k)) {
        this._state.expandedItems.delete(k);
      } else {
        this._state.expandedItems.add(k);
      }
      this._render();
    });
    header.addEventListener('contextmenu', evt => {
      evt.preventDefault();
      this._openConnectionContextMenu(evt, conn);
    });
    this._attachKeyboardMenu(header, `conn:${conn.key}`, evt =>
      this._openConnectionContextMenu(evt, conn)
    );

    item.appendChild(header);

    if (expanded) {
      if (conn.kind === 'share' && data) {
        const shareData = data as IRemoteShare;
        item.appendChild(this._renderConnectedShareEntries(conn, shareData));
      } else if (conn.kind === 'request') {
        const requestData = data as IRemoteRequest | undefined;
        const reason = requestData?.upload_reason;
        if (reason && !requestData.uploading) {
          item.appendChild(
            this._renderEmpty(
              this._uploadRefusedText(reason, requestData.uploaded)
            )
          );
        }
        if (requestData?.uploading && !this._state.offlineKeys.has(conn.key)) {
          const files = document.createElement('div');
          files.className = 'jp-ShareFilesPanel-entryList';
          for (const f of requestData.files || []) {
            files.appendChild(
              this._renderTransferRow(
                f.name,
                f.size,
                f.fraction,
                `Uploading ${f.name}`
              )
            );
          }
          item.appendChild(files);
        }
        const hint = document.createElement('div');
        hint.className = 'jp-ShareFilesPanel-empty';
        hint.textContent = trans.__(
          'Drag files here to upload to this request'
        );
        item.appendChild(hint);
      } else if (!data) {
        const hint = document.createElement('div');
        hint.className = 'jp-ShareFilesPanel-empty';
        hint.textContent = trans.__('Loading...');
        item.appendChild(hint);
      }
    }
    return item;
  }

  private _renderConnectedShareEntries(
    conn: IConnection,
    share: IRemoteShare
  ): HTMLElement {
    const list = document.createElement('div');
    list.className = 'jp-ShareFilesPanel-entryList';
    if (share.entries.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'jp-ShareFilesPanel-empty';
      empty.textContent = trans.__('Share is empty.');
      list.appendChild(empty);
      return list;
    }
    for (const entry of share.entries) {
      const row = document.createElement('div');
      row.className = 'jp-ShareFilesPanel-entry jp-mod-clickable';
      const indent = document.createElement('span');
      indent.className = 'jp-ShareFilesPanel-entryIndent';
      row.appendChild(indent);
      const iconNode = this._svgNode(
        entry.type === 'directory' ? folderIcon.svgstr : fileIcon.svgstr,
        'jp-ShareFilesPanel-entryIcon'
      );
      row.appendChild(iconNode);
      const name = document.createElement('span');
      name.className = 'jp-ShareFilesPanel-entryName';
      name.textContent = entry.name + (entry.type === 'directory' ? '/' : '');
      row.appendChild(name);
      const size = document.createElement('span');
      size.className = 'jp-ShareFilesPanel-entrySize';
      size.textContent = this._formatSize(entry.size);
      row.appendChild(size);
      const url = connectionDownloadUrl(
        this._serverSettings,
        conn.key,
        entry.name,
        this._settings.peerDownloadMaxGb
      );
      row.title = this._entryTooltip(entry, false);
      row.classList.add('jp-mod-clickable');
      row.addEventListener('dblclick', evt => {
        evt.preventDefault();
        evt.stopPropagation();
        void this._openConnectedEntry(conn, entry);
      });
      row.addEventListener('contextmenu', evt => {
        evt.preventDefault();
        evt.stopPropagation();
        this._openConnectedEntryContextMenu(evt, conn, entry, url);
      });
      this._attachKeyboardMenu(row, `conn:${conn.key}/${entry.name}`, evt =>
        this._openConnectedEntryContextMenu(evt, conn, entry, url)
      );
      this._attachRemoteEntryDragSource(row, conn, entry);
      if (this._state.busyKeys.has(`conn:${conn.key}/${entry.name}`)) {
        row.appendChild(
          this._progressOverlay(null, `Downloading ${entry.name}`)
        );
      }
      list.appendChild(row);
    }
    return list;
  }

  /**
   * Attach a drag source to a connected (remote) share entry. Unlike own-share
   * entries (which carry a local CONTENTS_MIME path), a connected entry's bytes
   * live on a peer's server, so we tag the drag with REMOTE_MIME and let the
   * file browser drop patch (see `installCopyDrop` in the plugin) resolve it to
   * a server-side `saveFromConnection`. Mirrors `_attachEntryDragSource`: a
   * plain click still downloads; a drag past the threshold starts the Drag.
   */
  private _attachRemoteEntryDragSource(
    row: HTMLElement,
    conn: IConnection,
    entry: IShareEntry
  ): void {
    const DRAG_THRESHOLD = 5;
    const onDown = (down: MouseEvent) => {
      if (down.button !== 0) {
        return;
      }
      down.preventDefault();
      const startX = down.clientX;
      const startY = down.clientY;
      let dragStarted = false;
      const onMove = (move: MouseEvent) => {
        if (dragStarted) {
          return;
        }
        const dx = Math.abs(move.clientX - startX);
        const dy = Math.abs(move.clientY - startY);
        if (dx < DRAG_THRESHOLD && dy < DRAG_THRESHOLD) {
          return;
        }
        dragStarted = true;
        document.removeEventListener('mousemove', onMove, true);
        document.removeEventListener('mouseup', onUp, true);
        this._startRemoteEntryDrag(
          conn,
          entry,
          row,
          move.clientX,
          move.clientY
        );
      };
      const onUp = () => {
        document.removeEventListener('mousemove', onMove, true);
        document.removeEventListener('mouseup', onUp, true);
      };
      document.addEventListener('mousemove', onMove, true);
      document.addEventListener('mouseup', onUp, true);
    };
    row.addEventListener('mousedown', onDown);
    row.setAttribute('draggable', 'false');
    row.addEventListener('dragstart', e => e.preventDefault());
  }

  private _startRemoteEntryDrag(
    conn: IConnection,
    entry: IShareEntry,
    row: HTMLElement,
    x: number,
    y: number
  ): void {
    const mimeData = new MimeData();
    mimeData.setData(REMOTE_MIME, [
      { key: conn.key, name: entry.name, type: entry.type }
    ]);
    const dragImage = this._createEntryDragImage(row);
    // eslint-disable-next-line jupyter/require-disposable-ownership -- @lumino/dragdrop disposes a Drag when start() settles and the promise has no reject path
    const drag = new Drag({
      mimeData,
      dragImage,
      proposedAction: 'copy',
      supportedActions: 'copy',
      source: this
    });
    void drag.start(x, y);
  }

  /**
   * Save a single entry from a connected share into `destDir` (workspace
   * relative). Invoked by the file browser drop patch when a REMOTE_MIME drag
   * lands. The download + (folder) zip extraction happens server-side in
   * `ConnectionSaveHandler`, so no peer credentials touch the browser.
   */
  /** Save every entry of a connected share into the file browser's current
   * folder (ACC-SAVE-171). `names: null` is the server's "all"; the bytes
   * come from the peer through this server, never through the browser. */
  async saveConnectionFlow(
    connKey: string,
    name: string,
    archive: '' | 'zip' = ''
  ): Promise<void> {
    const target = this._getCurrentDir();
    this._state.busyKeys.add(connKey);
    this._render();
    const pending = Notification.emit(`Saving ${name}...`, 'in-progress');
    try {
      const { saved } = await saveFromConnection(
        this._serverSettings,
        connKey,
        target,
        null,
        this._settings.peerDownloadMaxGb,
        archive
      );
      Notification.update({
        id: pending,
        ...savedFromConnectionNotice(name, saved),
        autoClose: 5000
      });
      await this._revealInFileBrowser(target);
    } catch (err: any) {
      Notification.update({
        id: pending,
        message: `Could not save ${name}: ${errorMessage(err)}`,
        type: 'error',
        autoClose: 8000
      });
    } finally {
      this._state.busyKeys.delete(connKey);
      this._render();
    }
  }

  async saveRemoteEntryTo(
    connKey: string,
    name: string,
    destDir: string
  ): Promise<void> {
    const key = `conn:${connKey}/${name}`;
    if (this._state.busyKeys.has(key)) {
      return;
    }
    this._state.busyKeys.add(connKey);
    this._state.busyKeys.add(key);
    this._render();
    try {
      await saveFromConnection(
        this._serverSettings,
        connKey,
        destDir,
        [name],
        this._settings.peerDownloadMaxGb
      );
      Notification.success(`Saved "${name}"`, { autoClose: 5000 });
      await this._revealInFileBrowser(destDir);
    } catch (err: any) {
      Notification.error(`Could not save "${name}": ${errorMessage(err)}`, {
        autoClose: 8000
      });
    } finally {
      this._state.busyKeys.delete(connKey);
      this._state.busyKeys.delete(key);
      this._render();
    }
  }

  /**
   * Open a connected (remote) entry. The bytes live on a peer, so there is no
   * local path to open: save the entry into the file browser's current folder
   * (server-side, via saveFromConnection), then open the saved copy in a tab.
   * Folders cannot open in a tab - they are just saved (picked up).
   */
  private async _openConnectedEntry(
    conn: IConnection,
    entry: IShareEntry
  ): Promise<void> {
    const destDir = this._getCurrentDir();
    this._state.busyKeys.add(conn.key);
    this._render();
    try {
      const res = await saveFromConnection(
        this._serverSettings,
        conn.key,
        destDir,
        [entry.name],
        this._settings.peerDownloadMaxGb
      );
      const saved = res.saved && res.saved[0];
      if (entry.type === 'directory') {
        Notification.success(`Saved "${entry.name}"`, { autoClose: 5000 });
        await this._revealInFileBrowser(destDir);
      } else if (saved) {
        await this._commands.execute('docmanager:open', { path: saved });
      }
    } catch (err: any) {
      Notification.error(
        `Could not open "${entry.name}": ${errorMessage(err)}`,
        { autoClose: 8000 }
      );
    } finally {
      this._state.busyKeys.delete(conn.key);
      this._render();
    }
  }

  private _openConnectedEntryContextMenu(
    evt: MouseEvent,
    conn: IConnection,
    entry: IShareEntry,
    downloadUrl: string
  ): Menu {
    const menu = new MenuSvg({ commands: this._commands });
    // on a hub a connected entry is saved into the workspace only: the hub
    // routes mount no connections/<key>/download, so there is nothing to relay
    if (!this._hubMode) {
      menu.addItem({
        command: 'share-files-panel:download-remote-entry',
        args: {
          url: downloadUrl,
          filename: entry.name + (entry.type === 'directory' ? '.zip' : '')
        }
      });
    }
    menu.addItem({
      command: 'share-files-panel:save-remote-entry',
      args: { key: conn.key, name: entry.name }
    });
    menu.addItem({ type: 'separator' });
    menu.addItem({
      command: 'share-files-panel:copy-remote-entry',
      args: { key: conn.key, name: entry.name, type: entry.type }
    });
    menu.open(evt.clientX, evt.clientY);
    return menu;
  }

  /**
   * Download a file of a connected peer through our server's download route
   * (see `connectionDownloadUrl`) by clicking a hidden anchor: the browser
   * streams it to disk itself, and lists a failed download on a 4xx/5xx.
   */
  private _downloadRemote(url: string, filename: string): void {
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.style.display = 'none';
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
  }

  /** One upload under a hub request: the menu saves it into the current
   * folder, or removes it from the hub (hub author, 2026-11-18). */
  private _renderHubUploadRow(
    req: IRequest,
    entry: IShareEntry,
    key: string
  ): HTMLElement {
    const row = this._renderEntryRow(entry, undefined, 0, undefined, key);
    const menu = (evt: MouseEvent): Menu => {
      const m = new MenuSvg({ commands: this._commands });
      m.addItem({
        command: 'share-files-panel:save-hub-upload',
        args: { id: req.id, uploadId: entry.upload_id || '' }
      });
      m.addItem({ type: 'separator' });
      m.addItem({
        command: 'share-files-panel:remove-entry',
        args: { hub: true, id: req.id, uploadId: entry.upload_id || '' }
      });
      m.open(evt.clientX, evt.clientY);
      return m;
    };
    row.addEventListener('contextmenu', evt => {
      evt.preventDefault();
      evt.stopPropagation();
      menu(evt);
    });
    this._attachKeyboardMenu(row, key, menu);
    if (this._state.busyKeys.has(key)) {
      row.appendChild(this._progressOverlay(null, `Downloading ${entry.name}`));
    }
    return row;
  }

  private _renderEntryRow(
    entry: IShareEntry,
    onRemove?: () => void,
    // indent steps before the icon; the row's own left padding is not one
    indentSteps = 1,
    onOpenFolder?: (entry: IShareEntry) => void,
    // names the row's button across a re-render (see `_byFocusKey`); rows
    // without a button need none
    focusKey?: string,
    // the record whose row menu offers Remove
    owner?: IEntryOwner
  ): HTMLElement {
    const row = document.createElement('div');
    row.className = 'jp-ShareFilesPanel-entry';
    for (let i = 0; i < indentSteps; i++) {
      const ind = document.createElement('span');
      ind.className = 'jp-ShareFilesPanel-entryIndent';
      row.appendChild(ind);
    }
    const iconNode = this._svgNode(
      entry.type === 'directory' ? folderIcon.svgstr : fileIcon.svgstr,
      'jp-ShareFilesPanel-entryIcon'
    );
    row.appendChild(iconNode);
    const name = document.createElement('span');
    name.className = 'jp-ShareFilesPanel-entryName';
    name.textContent = entry.name + (entry.type === 'directory' ? '/' : '');
    row.appendChild(name);
    const size = document.createElement('span');
    size.className = 'jp-ShareFilesPanel-entrySize';
    size.textContent = this._formatSize(entry.size);
    row.appendChild(size);
    row.title = this._entryTooltip(entry);
    if (onRemove) {
      const btn = document.createElement('button');
      btn.className = 'jp-ShareFilesPanel-entryRemove';
      btn.title = REMOVE_LABEL;
      btn.dataset.focusKey = `${focusKey}/remove`;
      btn.appendChild(this._svgNode(closeIcon.svgstr));
      btn.addEventListener('click', ev => {
        ev.stopPropagation();
        onRemove();
      });
      row.appendChild(btn);
    }
    if (entry.path) {
      row.classList.add('jp-mod-clickable');
      row.addEventListener('contextmenu', evt => {
        evt.preventDefault();
        evt.stopPropagation();
        this._openEntryContextMenu(evt, entry, owner);
      });
      this._attachKeyboardMenu(
        row,
        focusKey ?? `entry:${entry.path}`,
        // the attach sits inside `if (entry.path)`, so the opener never
        // fires without one
        evt => this._openEntryContextMenu(evt, entry, owner) as Menu
      );
      const open = (evt: Event) => {
        evt.preventDefault();
        evt.stopPropagation();
        if (entry.type === 'directory' && onOpenFolder) {
          onOpenFolder(entry);
        } else {
          void this._openEntry(entry);
        }
      };
      row.addEventListener('dblclick', evt => {
        // only a row that takes a selection reads the click as one
        if (row.dataset.selectName === undefined || !selects(evt)) {
          open(evt);
        }
      });
      // the keyboard's double-click: Enter on the focused row itself, not on
      // a button inside it (a button's Enter is its click)
      row.addEventListener('keydown', evt => {
        if (evt.key === 'Enter' && evt.target === row) {
          open(evt);
        }
      });
      this._attachEntryDragSource(row, entry);
    }
    // the copy into the current folder reports no fraction, so the running
    // row wears the fixed wash (ACC-ROWS-242)
    if (entry.path && this._state.busyKeys.has(`download:${entry.path}`)) {
      row.appendChild(this._progressOverlay(null, `Downloading ${entry.name}`));
    }
    return row;
  }

  /**
   * Attach mousedown-based drag source so entries can be dragged out of the
   * panel. Files and folders both carry `application/x-jupyter-icontents`;
   * dropping into the file browser copies the source path (handled by our
   * capture-phase patch in the plugin, see `installFileBrowserCopyDrop`).
   * Files additionally carry the dock-panel factory MIME so dropping onto a
   * tab opens the file.
   */
  private _attachEntryDragSource(row: HTMLElement, entry: IShareEntry): void {
    const DRAG_THRESHOLD = 5;
    // Use mousedown (not pointerdown) because Lumino's Drag itself listens
    // for mouse* events internally - mixing pointer/mouse on the source can
    // confuse the gesture handover when drag.start() takes over.
    const onDown = (down: MouseEvent) => {
      if (down.button !== 0 || !entry.path) {
        return;
      }
      const target = down.target as HTMLElement | null;
      if (target && target.closest('.jp-ShareFilesPanel-entryRemove')) {
        return;
      }
      // Suppress the browser's native HTML5 drag (would race Lumino's)
      down.preventDefault();
      const startX = down.clientX;
      const startY = down.clientY;
      let dragStarted = false;
      const onMove = (move: MouseEvent) => {
        if (dragStarted) {
          return;
        }
        const dx = Math.abs(move.clientX - startX);
        const dy = Math.abs(move.clientY - startY);
        if (dx < DRAG_THRESHOLD && dy < DRAG_THRESHOLD) {
          return;
        }
        dragStarted = true;
        document.removeEventListener('mousemove', onMove, true);
        document.removeEventListener('mouseup', onUp, true);
        this._startEntryDrag(entry, row, move.clientX, move.clientY);
      };
      const onUp = () => {
        document.removeEventListener('mousemove', onMove, true);
        document.removeEventListener('mouseup', onUp, true);
      };
      document.addEventListener('mousemove', onMove, true);
      document.addEventListener('mouseup', onUp, true);
    };
    row.addEventListener('mousedown', onDown);
    // Disable native HTML5 drag entirely - we only use Lumino's Drag system
    row.setAttribute('draggable', 'false');
    row.addEventListener('dragstart', e => e.preventDefault());
  }

  private _startEntryDrag(
    entry: IShareEntry,
    row: HTMLElement,
    x: number,
    y: number
  ): void {
    if (!entry.path) {
      return;
    }
    const mimeData = new MimeData();
    // JupyterLab's file browser drop handler iterates this as `string[]`
    // (`paths.map(p => manager.services.contents.localPath(p))`) - sending
    // objects breaks `localPath(obj)` silently. Match that contract.
    mimeData.setData(CONTENTS_MIME, [entry.path]);
    // For files, also advertise the dock-panel factory MIME so the entry can
    // be dropped onto the tab bar / dock area to open it (same thunk pattern
    // the file browser uses). Directories don't open in a doc widget, so they
    // carry only CONTENTS_MIME and remain copy-to-folder drags.
    if (entry.type !== 'directory') {
      const path = entry.path;
      mimeData.setData(FACTORY_MIME, () => {
        const existing = this._docManager.findWidget(path);
        return existing || this._docManager.open(path);
      });
    }
    const dragImage = this._createEntryDragImage(row);
    // proposedAction 'move' matches the file browser's own drag so the cursor
    // is identical (move glyph, no copy badge). The action is cosmetic for our
    // case: the file-browser drop is intercepted in capture phase and always
    // performs a Contents copy, so the shared source is never moved/deleted.
    // eslint-disable-next-line jupyter/require-disposable-ownership -- @lumino/dragdrop disposes a Drag when start() settles and the promise has no reject path
    const drag = new Drag({
      mimeData,
      dragImage,
      proposedAction: 'move',
      supportedActions: 'move',
      source: this
    });
    void drag.start(x, y);
  }

  /**
   * Build a drag image that visually matches the file browser's own drags:
   * clone the source row, replace the entry icon's class with JupyterLab's
   * shared `jp-DragIcon` so the same compact glyph + filename is shown next
   * to the pointer.
   */
  private _createEntryDragImage(row: HTMLElement): HTMLElement {
    const clone = row.cloneNode(true) as HTMLElement;
    clone.style.width = `${row.offsetWidth}px`;
    clone.style.background = 'var(--jp-layout-color1)';
    clone.style.border = '1px solid var(--jp-brand-color1)';
    clone.style.borderRadius = '2px';
    clone.style.opacity = '0.9';
    // Drop the inline trash button from the drag image
    const trash = clone.querySelector('.jp-ShareFilesPanel-entryRemove');
    if (trash) {
      trash.parentElement?.removeChild(trash);
    }
    // Swap the file/folder icon's wrapper class to jp-DragIcon so the same
    // styling as the file browser drag applies (uniform spacing).
    const icon = clone.querySelector('.jp-ShareFilesPanel-entryIcon');
    if (icon) {
      icon.classList.add('jp-DragIcon');
    }
    return clone;
  }

  private async _openEntry(entry: IShareEntry): Promise<void> {
    if (!entry.path) {
      return;
    }
    if (entry.type === 'directory') {
      // Reveal the folder's contents in the file browser
      await this._showEntryInFileBrowser(entry.path, 'directory');
      return;
    }
    // Open via JupyterLab's document manager - it picks the right viewer
    try {
      await this._commands.execute('docmanager:open', { path: entry.path });
    } catch (err: any) {
      Notification.error(`Could not open: ${errorMessage(err)}`, {
        autoClose: 8000
      });
    }
  }

  private _openEntryContextMenu(
    evt: MouseEvent,
    entry: IShareEntry,
    owner?: IEntryOwner
  ): Menu | undefined {
    if (!entry.path) {
      return undefined;
    }
    const menu = new MenuSvg({ commands: this._commands });
    menu.addItem({
      command: 'share-files-panel:copy-entry-to-cwd',
      args: { path: entry.path, name: entry.name }
    });
    menu.addItem({
      command: 'share-files-panel:show-entry-in-browser',
      args: { path: entry.path, type: entry.type }
    });
    menu.addItem({ type: 'separator' });
    menu.addItem({
      command: 'share-files-panel:copy-local-entry',
      args: { path: entry.path }
    });
    if (owner?.remove) {
      menu.addItem({ type: 'separator' });
      menu.addItem({
        command: 'share-files-panel:remove-entry',
        args:
          owner.kind === 'share'
            ? { id: owner.id, name: entry.name }
            : { id: owner.id, uploader: owner.uploader || '', name: entry.name }
      });
    }
    menu.open(evt.clientX, evt.clientY);
    return menu;
  }

  private _renderEmpty(text: string): HTMLElement {
    const empty = document.createElement('div');
    empty.className = 'jp-ShareFilesPanel-empty';
    empty.textContent = text;
    return empty;
  }

  // ------------------------------------------------------------------ //
  // Internal: commands and context menus
  // ------------------------------------------------------------------ //

  private _registerCommands(): void {
    const c = this._commands;
    if (!c.hasCommand('share-files-panel:copy-link')) {
      c.addCommand('share-files-panel:copy-link', {
        icon: linkIcon,
        label: trans.__('Copy Link'),
        describedBy: {
          args: {
            type: 'object',
            properties: {
              link: { type: 'string' },
              kind: { type: 'string' },
              id: { type: 'string' }
            }
          }
        },
        execute: args => {
          const link = String(args.link || '');
          if (!link) {
            return;
          }
          const kind = String(args.kind || '');
          const id = String(args.id || '');
          const ref =
            (kind === 'share' || kind === 'request') && id
              ? { kind: kind as 'share' | 'request', id }
              : undefined;
          const restore = this._keepFocus();
          void this._copyLinkToClipboard(link).then(async ok => {
            await this._showLinkDialog(link, ok, ref);
            restore();
          });
        }
      });
      c.addCommand('share-files-panel:set-password', {
        icon: passwordIcon,
        label: args =>
          args.hasPassword
            ? trans.__('Change Password...')
            : trans.__('Set Password...'),
        describedBy: {
          args: {
            type: 'object',
            properties: {
              kind: { type: 'string' },
              id: { type: 'string' },
              hasPassword: { type: 'boolean' }
            }
          }
        },
        execute: args => {
          const kind = String(args.kind || 'share') as 'share' | 'request';
          const id = String(args.id || '');
          if (id) {
            void this._changePasswordFlow(kind, id);
          }
        }
      });
      c.addCommand('share-files-panel:rename-share', {
        icon: editIcon,
        label: trans.__('Rename Share...'),
        describedBy: {
          args: {
            type: 'object',
            properties: {
              id: { type: 'string' }
            }
          }
        },
        execute: args => this._renameShare(String(args.id || ''))
      });
      c.addCommand('share-files-panel:delete-share', {
        className: DANGER_MENU_CLASS,
        icon: trashIcon,
        label: trans.__('Delete Share'),
        describedBy: {
          args: {
            type: 'object',
            properties: {
              id: { type: 'string' }
            }
          }
        },
        execute: args => {
          const id = String(args.id || '');
          void this._deleteShare(id);
        }
      });
      c.addCommand('share-files-panel:rename-hub-entry', {
        icon: editIcon,
        label: trans.__('Rename'),
        describedBy: {
          args: {
            type: 'object',
            properties: {
              id: { type: 'string' },
              name: { type: 'string' }
            }
          }
        },
        execute: args =>
          this._renameHubEntry(String(args.id || ''), String(args.name || ''))
      });
      c.addCommand('share-files-panel:remove-entry', {
        className: DANGER_MENU_CLASS,
        icon: closeIcon,
        label: args =>
          args.hub || args.uploader !== undefined
            ? REMOVE_LABEL
            : REMOVE_FROM_SHARE_LABEL,
        describedBy: {
          args: {
            type: 'object',
            properties: {
              id: { type: 'string' },
              name: { type: 'string' },
              uploader: { type: 'string' },
              hub: { type: 'boolean' },
              uploadId: { type: 'string' }
            }
          }
        },
        execute: args => {
          const id = String(args.id || '');
          if (args.hub) {
            const req = this._state.requests.find(r => r.id === id);
            for (const uploader of req?.uploaders || []) {
              const entry = uploader.entries.find(
                e => e.upload_id === args.uploadId
              );
              if (req && entry) {
                void this._removeHubUpload(req, entry);
                return;
              }
            }
          } else if (args.uploader === undefined) {
            void this._removeEntry(id, String(args.name || ''), true);
          } else {
            void this._removeUpload(
              id,
              String(args.uploader || ''),
              String(args.name || ''),
              true
            );
          }
        }
      });
      c.addCommand('share-files-panel:delete-request', {
        className: DANGER_MENU_CLASS,
        icon: trashIcon,
        label: trans.__('Delete Request'),
        describedBy: {
          args: {
            type: 'object',
            properties: {
              id: { type: 'string' }
            }
          }
        },
        execute: args => {
          const id = String(args.id || '');
          void this._deleteRequest(id);
        }
      });
      c.addCommand('share-files-panel:remove-uploads', {
        className: DANGER_MENU_CLASS,
        icon: closeIcon,
        label: args =>
          trans.__(
            'Remove All Uploads from %1',
            String(args.uploaderName || '')
          ),
        describedBy: {
          args: {
            type: 'object',
            properties: {
              id: { type: 'string' },
              uploader: { type: 'string' },
              uploaderName: { type: 'string' }
            }
          }
        },
        execute: args => {
          const id = String(args.id || '');
          const uploader = String(args.uploader || '');
          if (id && args.uploader !== undefined) {
            void this._removeUploaderUploads(id, uploader);
          }
        }
      });
      c.addCommand('share-files-panel:disconnect', {
        icon: disconnectIcon,
        label: trans.__('Disconnect'),
        describedBy: {
          args: {
            type: 'object',
            properties: {
              key: { type: 'string' }
            }
          }
        },
        execute: args => {
          const conn = this._state.connections.find(c => c.key === args.key);
          if (conn) {
            void this._disconnect(conn);
          }
        }
      });
      c.addCommand('share-files-panel:open-link', {
        icon: launchIcon,
        label: trans.__('Open in Browser'),
        describedBy: {
          args: {
            type: 'object',
            properties: {
              link: { type: 'string' }
            }
          }
        },
        execute: args => {
          const link = String(args.link || '');
          if (link) {
            window.open(link, '_blank');
          }
        }
      });
      c.addCommand('share-files-panel:download-remote-entry', {
        icon: downloadIcon,
        label: trans.__('Download'),
        describedBy: {
          args: {
            type: 'object',
            properties: {
              url: { type: 'string' },
              filename: { type: 'string' }
            }
          }
        },
        execute: args => {
          const url = String(args.url || '');
          const filename = String(args.filename || 'download');
          if (url) {
            this._downloadRemote(url, filename);
          }
        }
      });
      c.addCommand('share-files-panel:save-remote-entry', {
        icon: downloadIcon,
        label: trans.__('Download to Current Folder'),
        describedBy: {
          args: {
            type: 'object',
            properties: {
              key: { type: 'string' },
              name: { type: 'string' }
            }
          }
        },
        execute: args => {
          const key = String(args.key || '');
          const name = String(args.name || '');
          if (key && name) {
            void this.saveRemoteEntryTo(key, name, this._getCurrentDir());
          }
        }
      });
      c.addCommand('share-files-panel:save-hub-entry', {
        icon: downloadIcon,
        label: trans.__('Download to Current Folder'),
        describedBy: {
          args: {
            type: 'object',
            properties: {
              id: { type: 'string' },
              name: { type: 'string' }
            }
          }
        },
        execute: args =>
          this.saveHubEntryFlow(String(args.id || ''), String(args.name || ''))
      });
      c.addCommand('share-files-panel:save-hub-upload', {
        icon: downloadIcon,
        label: trans.__('Download to Current Folder'),
        describedBy: {
          args: {
            type: 'object',
            properties: {
              id: { type: 'string' },
              uploadId: { type: 'string' }
            }
          }
        },
        execute: args => {
          const req = this._state.requests.find(r => r.id === args.id);
          for (const uploader of req?.uploaders || []) {
            const entry = uploader.entries.find(
              e => e.upload_id === args.uploadId
            );
            if (req && entry) {
              return this._fetchUploadFlow(
                req,
                entry,
                `request:${req.id}/${uploader.hash}/${entry.name}`
              );
            }
          }
        }
      });
      c.addCommand('share-files-panel:new-share', {
        icon: shareIcon,
        label: trans.__('New Share'),
        describedBy: { args: null },
        execute: () => {
          void this.createShareFlow([]);
        }
      });
      c.addCommand('share-files-panel:new-request', {
        icon: inboxIcon,
        label: trans.__('New Request'),
        describedBy: { args: null },
        // offered whatever the grant: a refused request answers with the
        // hub's own sentence from createRequestFlow, which the owner can
        // read, where a greyed entry carried its reason in a caption nothing
        // renders (DEF-PANEL-86)
        execute: () => {
          void this.createRequestFlow();
        }
      });
      c.addCommand('share-files-panel:copy-entry-to-cwd', {
        icon: downloadIcon,
        label: trans.__('Download to Current Folder'),
        describedBy: {
          args: {
            type: 'object',
            properties: {
              path: { type: 'string' },
              name: { type: 'string' }
            }
          }
        },
        execute: args => {
          const path = String(args.path || '');
          const name = String(args.name || '');
          if (!path) {
            return;
          }
          void this._copyEntryToCurrentDir(path, name);
        }
      });
      c.addCommand('share-files-panel:save-connection', {
        icon: downloadIcon,
        label: trans.__('Download to Current Folder'),
        describedBy: {
          args: {
            type: 'object',
            properties: {
              key: { type: 'string' },
              name: { type: 'string' }
            }
          }
        },
        execute: args => {
          void this.saveConnectionFlow(
            String(args.key || ''),
            String(args.name || '')
          );
        }
      });
      c.addCommand('share-files-panel:connect-again', {
        icon: refreshIcon,
        label: trans.__('Connect Again...'),
        describedBy: {
          args: {
            type: 'object',
            properties: {
              link: { type: 'string' }
            }
          }
        },
        execute: args => {
          void this.connectToLink(String(args.link || ''));
        }
      });
      c.addCommand('share-files-panel:save-connection-zip', {
        icon: zipIcon,
        label: trans.__('Save as Zip'),
        describedBy: {
          args: {
            type: 'object',
            properties: {
              key: { type: 'string' },
              name: { type: 'string' }
            }
          }
        },
        execute: args => {
          void this.saveConnectionFlow(
            String(args.key || ''),
            String(args.name || ''),
            'zip'
          );
        }
      });
      c.addCommand('share-files-panel:save-record', {
        icon: downloadIcon,
        label: trans.__('Download to Current Folder'),
        describedBy: {
          args: {
            type: 'object',
            properties: {
              kind: { type: 'string' },
              id: { type: 'string' },
              name: { type: 'string' }
            }
          }
        },
        execute: args => {
          void this.saveRecordFlow(
            args.kind === 'requests' ? 'requests' : 'shares',
            String(args.id || ''),
            String(args.name || ''),
            ''
          );
        }
      });
      c.addCommand('share-files-panel:save-record-zip', {
        icon: zipIcon,
        label: trans.__('Save as Zip'),
        describedBy: {
          args: {
            type: 'object',
            properties: {
              kind: { type: 'string' },
              id: { type: 'string' },
              name: { type: 'string' }
            }
          }
        },
        execute: args => {
          void this.saveRecordFlow(
            args.kind === 'requests' ? 'requests' : 'shares',
            String(args.id || ''),
            String(args.name || ''),
            'zip'
          );
        }
      });
      c.addCommand('share-files-panel:show-entry-in-browser', {
        icon: folderIcon,
        label: trans.__('Show in File Browser'),
        describedBy: {
          args: {
            type: 'object',
            properties: {
              path: { type: 'string' },
              type: { type: 'string' }
            }
          }
        },
        execute: args => {
          const path = String(args.path || '');
          if (!path) {
            return;
          }
          const type = String(args.type || '');
          void this._showEntryInFileBrowser(path, type);
        }
      });
      // Copy a connected (remote) share entry onto the extension clipboard.
      // Pasting in the file browser saves it server-side (see the
      // `filebrowser:paste` hook in the plugin). Remote entries are copy-only -
      // their bytes live on a peer, so there is no cut.
      c.addCommand('share-files-panel:copy-remote-entry', {
        icon: copyIcon,
        label: trans.__('Copy'),
        describedBy: {
          args: {
            type: 'object',
            properties: {
              key: { type: 'string' },
              name: { type: 'string' },
              type: { type: 'string' }
            }
          }
        },
        execute: args => {
          const key = String(args.key || '');
          const name = String(args.name || '');
          const type = String(args.type || 'file');
          if (key && name) {
            setClip({
              kind: 'remote',
              origin: 'panel',
              items: [{ connKey: key, name, type }]
            });
          }
        }
      });
      // Copy a local panel entry (own-share file / request upload) onto the
      // clipboard so it can be pasted into the file browser's current folder.
      c.addCommand('share-files-panel:copy-local-entry', {
        icon: copyIcon,
        label: trans.__('Copy'),
        describedBy: {
          args: {
            type: 'object',
            properties: {
              path: { type: 'string' }
            }
          }
        },
        execute: args => {
          const path = String(args.path || '');
          if (path) {
            setClip({
              kind: 'local',
              origin: 'panel',
              mode: 'copy',
              paths: [path]
            });
          }
        }
      });
      c.addCommand('share-files-panel:paste-into-share', {
        icon: pasteIcon,
        label: trans.__('Paste'),
        describedBy: {
          args: {
            type: 'object',
            properties: {
              id: { type: 'string' }
            }
          }
        },
        execute: args => {
          const id = String(args.id || '');
          const clip = getClip();
          if (id && this._hubMode && clip?.kind === 'local') {
            // the hub copies after its answer, so a cut is pasted as a copy:
            // nothing is deleted on the strength of a 202. A refused paste
            // keeps the clip for the next try.
            void this.addToShareFlow(id, clip.paths).then(sent =>
              this._notePastedCut(sent, clip)
            );
          } else if (id) {
            void this._pasteIntoShare(id);
          }
        }
      });
      c.addCommand('share-files-panel:paste-into-request', {
        icon: pasteIcon,
        label: trans.__('Paste'),
        describedBy: {
          args: {
            type: 'object',
            properties: {
              key: { type: 'string' }
            }
          }
        },
        execute: args => {
          const key = String(args.key || '');
          const clip = getClip();
          if (key && this._hubMode && clip?.kind === 'local') {
            // as a paste into a hub share: the hub copies after its answer,
            // so nothing is deleted on the strength of a 202
            void this.uploadToConnectionFlow(key, clip.paths).then(sent =>
              this._notePastedCut(sent, clip)
            );
          } else if (key) {
            void this._pasteIntoConnectedRequest(key);
          }
        }
      });
    }
  }

  /** A cut the hub took is pasted as a copy: the clip is spent and the
   * originals stay. A refused one leaves the clip for the next try. */
  private _notePastedCut(sent: boolean, clip: ShareClip): void {
    if (sent && clip?.kind === 'local' && clip.mode === 'cut') {
      clearClip(clip);
      Notification.info(
        'A cut is pasted as a copy - the originals stay in your workspace',
        { autoClose: 8000 }
      );
    }
  }

  /**
   * Paste the clipboard's local items into one of my shares. Mirrors the
   * drag-to-share flow (`addToShareFlow`): the server copies each source into
   * the share's own data dir, so a cut can safely delete the originals after
   * the add resolves.
   */
  private async _pasteIntoShare(shareId: string): Promise<void> {
    const clip = getClip();
    if (!clip || clip.kind !== 'local') {
      return;
    }
    const { paths, mode } = clip;
    this._state.busyKeys.add(shareId);
    this._render();
    try {
      // into the folder the share shows, as a drop on the share
      await addShareItems(
        this._serverSettings,
        shareId,
        paths,
        this._shownFolder(shareId)
      );
      if (mode === 'cut') {
        await Promise.all(paths.map(p => this._contents.delete(p)));
        clearClip(clip);
      }
      Notification.success(`${paths.length} item(s) added`, {
        autoClose: 5000
      });
    } catch (err: any) {
      Notification.error(`Could not paste: ${errorMessage(err)}`, {
        autoClose: 8000
      });
    } finally {
      this._state.busyKeys.delete(shareId);
      await this.refresh();
    }
  }

  /**
   * Paste the clipboard's local items into a connected request (upload). The
   * bytes are sent to the peer, so a cut can safely delete the local originals
   * after the upload resolves.
   */
  private async _pasteIntoConnectedRequest(connKey: string): Promise<void> {
    const clip = getClip();
    if (!clip || clip.kind !== 'local') {
      return;
    }
    const { paths, mode } = clip;
    this._state.busyKeys.add(connKey);
    this._render();
    try {
      await uploadToConnection(this._serverSettings, connKey, paths, '');
      if (mode === 'cut') {
        await Promise.all(paths.map(p => this._contents.delete(p)));
        clearClip(clip);
      }
      Notification.success(`${paths.length} item(s) uploaded`, {
        autoClose: 5000
      });
    } catch (err: any) {
      Notification.error(`Could not paste: ${errorMessage(err)}`, {
        autoClose: 8000
      });
    } finally {
      this._state.busyKeys.delete(connKey);
      await this.refresh();
    }
  }

  /** Save one entry of a hub share into the file browser's current folder
   * (ACC-SAVE-170). The hub reads no single entry, so the server fetches the
   * record and moves this one out of it. */
  async saveHubEntryFlow(shareId: string, name: string): Promise<void> {
    const key = `share:${shareId}/${name}`;
    if (this._state.busyKeys.has(key)) {
      return;
    }
    const pending = Notification.emit(`Saving ${name}...`, 'in-progress');
    this._state.busyKeys.add(key);
    this._render();
    try {
      const { path } = await saveRecord(
        this._serverSettings,
        'shares',
        shareId,
        this._getCurrentDir(),
        '',
        name
      );
      Notification.update({
        id: pending,
        message: `Saved ${name} to ./${path}`,
        type: 'success',
        autoClose: 5000
      });
    } catch (err: any) {
      Notification.update({
        id: pending,
        message: `Could not save ${name}: ${err?.message || err}`,
        type: 'error',
        autoClose: 8000
      });
    } finally {
      this._state.busyKeys.delete(key);
      this._render();
    }
  }

  /** Write a whole share or request into the file browser's current folder
   * (ACC-SAVE-171). `archive` empty puts the files in a folder named after
   * the record, 'zip' puts one archive of that name there instead. */
  async saveRecordFlow(
    kind: 'shares' | 'requests',
    id: string,
    name: string,
    archive: '' | 'zip'
  ): Promise<void> {
    const target = this._getCurrentDir();
    const pending = Notification.emit(`Saving ${name}...`, 'in-progress');
    try {
      const { path } = await saveRecord(
        this._serverSettings,
        kind,
        id,
        target,
        archive
      );
      Notification.update({
        id: pending,
        message: `Saved ${name} to ./${path}`,
        type: 'success',
        autoClose: 5000
      });
    } catch (err: any) {
      Notification.update({
        id: pending,
        message: `Could not save ${name}: ${err?.message || err}`,
        type: 'error',
        autoClose: 8000
      });
    }
  }

  private async _copyEntryToCurrentDir(
    sourcePath: string,
    entryName: string
  ): Promise<void> {
    const key = `download:${sourcePath}`;
    // one copy per row at a time: a second would race for the same name
    if (this._state.busyKeys.has(key)) {
      return;
    }
    const target = this._getCurrentDir();
    this._state.busyKeys.add(key);
    this._render();
    try {
      await this._contents.copy(sourcePath, target);
      const dest = target ? `./${target}/` : './';
      Notification.success(`Copied ${entryName} → ${dest}`, {
        autoClose: 5000
      });
    } catch (err: any) {
      Notification.error(`Could not copy: ${errorMessage(err)}`, {
        autoClose: 8000
      });
    } finally {
      this._state.busyKeys.delete(key);
      this._render();
    }
  }

  private async _showEntryInFileBrowser(
    sourcePath: string,
    type: string
  ): Promise<void> {
    // sourcePath is workspace-relative, e.g. "uploads/shares/foo-AB/data/x.txt"
    // For files we cd into the parent and select the file. For directories we
    // cd into the directory itself so the user can browse its contents.
    try {
      if (type === 'directory') {
        await this._revealInFileBrowser(sourcePath);
      } else {
        const slash = sourcePath.lastIndexOf('/');
        const dir = slash >= 0 ? sourcePath.slice(0, slash) : '';
        const name = slash >= 0 ? sourcePath.slice(slash + 1) : sourcePath;
        await this._revealInFileBrowser(dir, name);
      }
    } catch (err: any) {
      Notification.error(`Could not navigate: ${errorMessage(err)}`, {
        autoClose: 8000
      });
    }
  }

  /** Make a row header or an entry row a keyboard stop: Shift+F10 or the
   * ContextMenu key opens its context menu below it. `key` names the row so
   * a re-render puts the focus back on it. */
  private _attachKeyboardMenu(
    header: HTMLElement,
    key: string,
    open: (evt: MouseEvent) => Menu
  ): void {
    header.tabIndex = 0;
    header.dataset.rowKey = key;
    header.addEventListener('keydown', evt => {
      if (evt.key === 'ContextMenu' || (evt.shiftKey && evt.key === 'F10')) {
        evt.preventDefault();
        evt.stopPropagation();
        const box = header.getBoundingClientRect();
        const menu = open(
          new MouseEvent('contextmenu', {
            clientX: box.left,
            clientY: box.bottom
          })
        );
        // Lumino leaves the focus on the body when the menu closes - give it
        // back to the row header, or to its replacement after a re-render
        menu.aboutToClose.connect(() => {
          const row = header.isConnected ? header : this._byFocusKey(key);
          row?.focus();
        });
      }
    });
  }

  private _openShareContextMenu(evt: MouseEvent, share: IShare): Menu {
    const menu = new MenuSvg({ commands: this._commands });
    menu.addItem({
      command: 'share-files-panel:copy-link',
      args: { link: share.link, kind: 'share', id: share.id }
    });
    menu.addItem({
      command: 'share-files-panel:open-link',
      args: { link: share.link }
    });
    if (share.path) {
      menu.addItem({
        command: 'share-files-panel:show-entry-in-browser',
        args: { path: share.path, type: 'directory' }
      });
    }
    const clip = getClip();
    if (clip && clip.kind === 'local') {
      menu.addItem({ type: 'separator' });
      menu.addItem({
        command: 'share-files-panel:paste-into-share',
        args: { id: share.id }
      });
    }
    menu.addItem({ type: 'separator' });
    menu.addItem({
      command: 'share-files-panel:save-record',
      args: { kind: 'shares', id: share.id, name: share.name }
    });
    menu.addItem({
      command: 'share-files-panel:save-record-zip',
      args: { kind: 'shares', id: share.id, name: share.name }
    });
    menu.addItem({ type: 'separator' });
    menu.addItem({
      command: 'share-files-panel:rename-share',
      args: { id: share.id }
    });
    menu.addItem({
      command: 'share-files-panel:set-password',
      args: { kind: 'share', id: share.id, hasPassword: !!share.has_password }
    });
    menu.addItem({ type: 'separator' });
    menu.addItem({
      command: 'share-files-panel:delete-share',
      args: { id: share.id }
    });
    menu.open(evt.clientX, evt.clientY);
    return menu;
  }

  private _openRequestContextMenu(evt: MouseEvent, req: IRequest): Menu {
    const menu = new MenuSvg({ commands: this._commands });
    menu.addItem({
      command: 'share-files-panel:copy-link',
      args: { link: req.link, kind: 'request', id: req.id }
    });
    menu.addItem({
      command: 'share-files-panel:open-link',
      args: { link: req.link }
    });
    if (req.path) {
      menu.addItem({
        command: 'share-files-panel:show-entry-in-browser',
        args: { path: req.path, type: 'directory' }
      });
    }
    menu.addItem({ type: 'separator' });
    menu.addItem({
      command: 'share-files-panel:save-record',
      args: { kind: 'requests', id: req.id, name: req.name }
    });
    menu.addItem({
      command: 'share-files-panel:save-record-zip',
      args: { kind: 'requests', id: req.id, name: req.name }
    });
    menu.addItem({ type: 'separator' });
    menu.addItem({
      command: 'share-files-panel:set-password',
      args: { kind: 'request', id: req.id, hasPassword: !!req.has_password }
    });
    menu.addItem({ type: 'separator' });
    menu.addItem({
      command: 'share-files-panel:delete-request',
      args: { id: req.id }
    });
    menu.open(evt.clientX, evt.clientY);
    return menu;
  }

  private _openConnectionContextMenu(evt: MouseEvent, conn: IConnection): Menu {
    const menu = new MenuSvg({ commands: this._commands });
    const data = this._state.connectionData.get(conn.key);
    // the stored link when no read has succeeded since the page loaded
    const link = (data && data.link) || conn.link || '';
    menu.addItem({
      command: 'share-files-panel:open-link',
      args: { link }
    });
    const clip = getClip();
    if (conn.kind === 'request' && clip && clip.kind === 'local') {
      menu.addItem({ type: 'separator' });
      menu.addItem({
        command: 'share-files-panel:paste-into-request',
        args: { key: conn.key }
      });
    }
    // only a share holds entries to save; a connected request is an inbox
    // this user uploads to
    if (conn.kind === 'share') {
      menu.addItem({ type: 'separator' });
      menu.addItem({
        command: 'share-files-panel:save-connection',
        args: { key: conn.key, name: conn.name }
      });
      menu.addItem({
        command: 'share-files-panel:save-connection-zip',
        args: { key: conn.key, name: conn.name }
      });
    }
    menu.addItem({ type: 'separator' });
    if (this._state.offlineKeys.has(conn.key)) {
      // a password the owner set or changed since: the prompt asks for it;
      // a certificate the user has not trusted: the dialog asks about it
      menu.addItem({
        command: 'share-files-panel:connect-again',
        args: { link: conn.link || conn.id }
      });
    }
    menu.addItem({
      command: 'share-files-panel:disconnect',
      args: { key: conn.key }
    });
    menu.open(evt.clientX, evt.clientY);
    return menu;
  }

  private _openNewMenu(evt: MouseEvent): Menu {
    const menu = new MenuSvg({ commands: this._commands });
    if (this._settings.enableShares) {
      menu.addItem({ command: 'share-files-panel:new-share' });
    }
    if (this._settings.enableRequests) {
      menu.addItem({ command: 'share-files-panel:new-request' });
    }
    // if both are disabled, fall back to disconnect-only - but in that case
    // the [+] button itself is pretty pointless. Show a "nothing to add" item.
    if (!this._settings.enableShares && !this._settings.enableRequests) {
      const noop = document.createElement('div');
      noop.style.padding = '8px 12px';
      noop.style.color = 'var(--jp-ui-font-color3)';
      noop.style.fontStyle = 'italic';
      noop.style.fontSize = 'var(--jp-ui-font-size0)';
      noop.textContent = trans.__('Enable shares or requests in Settings');
      menu.node.appendChild(noop);
    }
    menu.open(evt.clientX, evt.clientY);
    return menu;
  }

  // ------------------------------------------------------------------ //
  // Internal: actions
  // ------------------------------------------------------------------ //

  /** The hub stops at the first name it refuses, so the refusal is shown
   * once and the refresh lists what is left (ACC-EDIT-214). */
  private async _removeEntriesFromShare(
    shareId: string,
    names: string[]
  ): Promise<void> {
    this._state.busyKeys.add(shareId);
    this._render();
    try {
      for (let i = 0; i < names.length; i += REMOVE_CHUNK) {
        await removeShareItems(
          this._serverSettings,
          shareId,
          names.slice(i, i + REMOVE_CHUNK)
        );
      }
    } catch (err: any) {
      this._noteEditFailure('remove', err);
    } finally {
      this._state.busyKeys.delete(shareId);
      await this.refresh();
    }
  }

  private async _removeUpload(
    requestId: string,
    uploader: string,
    name: string,
    confirm = false
  ): Promise<void> {
    if (confirm) {
      const restore = this._keepFocus();
      const result = await showDialog({
        title: `Remove "${name}" from the request?`,
        body: trans.__(
          'The request deletes its copy. The uploader still has the original file.'
        ),
        buttons: [
          Dialog.cancelButton(),
          Dialog.warnButton({ label: REMOVE_LABEL })
        ]
      });
      restore();
      if (!result.button.accept) {
        return;
      }
    }
    this._state.busyKeys.add(requestId);
    this._render();
    try {
      await removeRequestUpload(
        this._serverSettings,
        requestId,
        uploader,
        name
      );
    } catch (err: any) {
      Notification.error(`Could not remove: ${err.message || err}`, {
        autoClose: 8000
      });
    } finally {
      this._state.busyKeys.delete(requestId);
      await this.refresh();
    }
  }

  /** Hub mode: remove one recipient upload from the hub. The hub owns the
   * bytes, so it does the removal: 204 takes the row away, 404 says the
   * upload is gone or not yet committed, and 409 fetch_running names the
   * whole-inbox fetch and leaves the row in place. */
  private async _removeHubUpload(
    req: IRequest,
    entry: IShareEntry
  ): Promise<void> {
    if (!entry.upload_id) {
      return;
    }
    const restore = this._keepFocus();
    const result = await showDialog({
      title: `Remove "${entry.name}" from the request?`,
      body: trans.__(
        'The request deletes its copy. The uploader still has the original file.'
      ),
      buttons: [
        Dialog.cancelButton(),
        Dialog.warnButton({ label: REMOVE_LABEL })
      ]
    });
    restore();
    if (!result.button.accept) {
      return;
    }
    this._state.busyKeys.add(req.id);
    this._render();
    try {
      await removeHubUpload(this._serverSettings, req.id, entry.upload_id);
    } catch (err: any) {
      if (err?.reason === 'fetch_running') {
        Notification.warning(hubReasonText('fetch_running'), {
          autoClose: 8000
        });
      } else if (err?.response?.status === 404) {
        Notification.warning(
          'That upload is gone, or the hub has not committed it yet.',
          { autoClose: 8000 }
        );
      } else {
        Notification.error(`Could not remove: ${err.message || err}`, {
          autoClose: 8000
        });
      }
    } finally {
      this._state.busyKeys.delete(req.id);
      // a running fetch leaves the upload where it is; the refresh only
      // clears the row's spinner and reads the hub's current list
      await this.refresh();
    }
  }

  /** Hub mode: copy one recipient upload into the file browser's current
   * folder through the hub's transfer job - the bytes never pass the panel. */
  private async _fetchUploadFlow(
    req: IRequest,
    entry: IShareEntry,
    key: string
  ): Promise<void> {
    if (!entry.upload_id || this._state.busyKeys.has(key)) {
      return;
    }
    this._state.busyKeys.add(req.id);
    this._state.busyKeys.add(key);
    this._render();
    try {
      const res = await fetchRequestUpload(
        this._serverSettings,
        req.id,
        entry.upload_id,
        this._getCurrentDir(),
        req.name
      );
      Notification.success(`Fetched ${entry.name} to ${res.path}`, {
        autoClose: 5000
      });
    } catch (err: any) {
      Notification.error(`Could not fetch: ${err.message || err}`, {
        autoClose: 8000
      });
    } finally {
      this._state.busyKeys.delete(req.id);
      this._state.busyKeys.delete(key);
      this._render();
    }
  }

  private async _deleteShare(id: string): Promise<void> {
    const restore = this._keepFocus();
    // the dialog names the share so an owner with similar names is not
    // confirming blind
    const name = this._state.shares.find(s => s.id === id)?.name;
    const result = await showDialog({
      title: name ? `Delete share "${name}"?` : trans.__('Delete share?'),
      body: trans.__(
        'This will remove the share permanently. The link will stop working.'
      ),
      buttons: [
        Dialog.cancelButton(),
        Dialog.warnButton({ label: trans.__('Delete') })
      ]
    });
    restore();
    if (!result.button.accept) {
      return;
    }
    try {
      await deleteShare(this._serverSettings, id);
    } catch (err: any) {
      Notification.error(`Could not delete: ${err.message || err}`, {
        autoClose: 8000
      });
    }
    await this.refresh();
  }

  private async _renameShare(id: string): Promise<void> {
    const name = this._state.shares.find(s => s.id === id)?.name ?? '';
    const restore = this._keepFocus();
    const result = await InputDialog.getText({
      title: trans.__('Rename Share'),
      label: trans.__('New name'),
      text: name,
      okLabel: trans.__('Rename')
    });
    restore();
    if (!result.button.accept || result.value === name) {
      return;
    }
    // the hub may take seconds to answer: the row spins until the new name
    // is read back
    this._state.busyKeys.add(id);
    this._render();
    try {
      await renameShare(this._serverSettings, id, result.value ?? '');
    } catch (err: any) {
      Notification.error(`Could not rename: ${err.message || err}`, {
        autoClose: 8000
      });
    } finally {
      this._state.busyKeys.delete(id);
      await this.refresh();
    }
  }

  private async _deleteRequest(id: string): Promise<void> {
    const restore = this._keepFocus();
    const name = this._state.requests.find(r => r.id === id)?.name;
    const result = await showDialog({
      title: name ? `Delete request "${name}"?` : trans.__('Delete request?'),
      body: trans.__(
        'This will remove the request and any uploads permanently.'
      ),
      buttons: [
        Dialog.cancelButton(),
        Dialog.warnButton({ label: trans.__('Delete') })
      ]
    });
    restore();
    if (!result.button.accept) {
      return;
    }
    try {
      await deleteRequest(this._serverSettings, id);
    } catch (err: any) {
      Notification.error(`Could not delete: ${err.message || err}`, {
        autoClose: 8000
      });
    }
    await this.refresh();
  }

  private async _disconnect(conn: IConnection): Promise<void> {
    const data = this._state.connectionData.get(conn.key);
    // what the row showed: the lab sends no further file once it is removed
    const uploading =
      data?.kind === 'request' &&
      data.uploading &&
      !this._state.offlineKeys.has(conn.key);
    try {
      await removeConnection(this._serverSettings, conn.key);
      if (uploading) {
        Notification.info(
          `Disconnected from ${conn.name}: a file already on its way is still sent, and no further file of the upload is sent.`,
          { autoClose: 8000 }
        );
      }
    } catch (err: any) {
      Notification.error(`Could not disconnect: ${err.message || err}`, {
        autoClose: 8000
      });
    }
    await this.refresh();
  }

  // ------------------------------------------------------------------ //
  // Internal: connections - remote manifest refresh
  // ------------------------------------------------------------------ //

  private async _refreshConnection(conn: IConnection): Promise<void> {
    if (!conn.link && !this._linkFor(conn)) {
      // No link to poll - do not leave a previous failure pinned on the badge
      // forever, since no later poll can ever clear it.
      this._state.offlineKeys.delete(conn.key);
      this._state.offlineReasons.delete(conn.key);
      return;
    }
    const link = conn.link || this._linkFor(conn);
    const sent = ++this._reads;
    try {
      // read by our own server - same-origin, whatever policy the page carries
      const data = await fetchConnectionManifest(
        this._serverSettings,
        conn.key
      );
      if (sent < (this._uploadAcceptedAt.get(conn.key) || 0)) {
        // sent before an upload was accepted, so it describes the record
        // without that upload: the reads sent after it replace it
        return;
      }
      const before = this._state.connectionData.get(conn.key);
      this._state.connectionData.set(conn.key, data);
      this._noteUploadLanded(before, data);
      if (this._hubMode && data.kind === 'request' && data.uploading) {
        this._followUpload(conn);
      }
      this._state.offlineKeys.delete(conn.key);
      this._state.offlineReasons.delete(conn.key);
      this._loggedOfflineKeys.delete(conn.key);
    } catch (err: any) {
      if (this._isTransientNetworkError(err)) {
        // our own server did not answer, which says nothing about the peer:
        // the list read decides whether the connection is lost
        this._startPolling();
        return;
      }
      this._state.offlineKeys.add(conn.key);
      // Every distinct failure collapses into one "offline" badge - our
      // server's 502 for a peer it could not reach, its 401 for a rejected
      // password, or its 404 for a removed record. Without the reason a user
      // report of "it just shows offline" cannot be diagnosed, so record it
      // (once per streak) and keep it for the badge tooltip.
      const reason = offlineReason(err);
      this._state.offlineReasons.set(conn.key, reason);
      const data = this._state.connectionData.get(conn.key);
      if (
        this._hubMode &&
        reason === hubReasonText('closed') &&
        data?.kind === 'request' &&
        data.uploading
      ) {
        // a record closed during an upload is read no more, so the end of
        // the upload is said here, once; the row keeps saying closed. The
        // last files may have landed just before the close, so it 'ended'
        Notification.error(`The upload to ${data.name} ended: ${reason}`, {
          autoClose: 8000
        });
        this._state.connectionData.set(conn.key, { ...data, uploading: false });
      }
      // Log once per (link, reason) so a 15s poll does not flood the console,
      // while a peer that starts failing differently - or the same failure on
      // a new link - still gets its own line.
      const logKey = `${link}|${reason}`;
      if (this._loggedOfflineKeys.get(conn.key) !== logKey) {
        this._loggedOfflineKeys.set(conn.key, logKey);
        console.warn(
          `Share Files: peer unavailable (${conn.key}) via ${link} -`,
          err
        );
      }
    }
  }

  /** On a hub an upload into a connected request lands after its answer:
   * say so once, when the manifest stops reporting it running. */
  private _noteUploadLanded(
    before: IRemoteShare | IRemoteRequest | null | undefined,
    now: IRemoteShare | IRemoteRequest
  ): void {
    if (
      before?.kind !== 'request' ||
      !before.uploading ||
      now.kind !== 'request' ||
      now.uploading
    ) {
      return;
    }
    if (now.upload_reason) {
      Notification.error(
        `The upload to ${now.name} ${this._hubRefused(now.upload_reason) ? 'was refused' : 'stopped'} after ${now.uploaded || 0} item(s) uploaded: ${this._uploadReasonText(now.upload_reason)}`,
        { autoClose: 8000 }
      );
    } else {
      Notification.success(
        `${now.uploaded || 0} item(s) uploaded to ${now.name}`,
        { autoClose: 5000 }
      );
    }
  }

  private _linkFor(conn: IConnection): string {
    // The connection's full link is persisted server-side (see
    // ConnectionStore.add). We must NOT reconstruct it from host + id here:
    // on JupyterHub the owner lives under `/user/<name>/`, which the client
    // cannot know, so a reconstructed URL drops that prefix and JupyterHub
    // bounces it to `/hub/...` (404), wrongly marking an online share offline.
    // Return the stored link only; the server refuses an entry without one
    // until it is disconnected and connected again.
    return conn.link || '';
  }

  // ------------------------------------------------------------------ //
  // Internal: drag-and-drop targets
  // ------------------------------------------------------------------ //

  private _attachDropTargetOnZone(): void {
    if (!this._dropZone) {
      return;
    }
    this._attachDropTarget(
      this._dropZone,
      paths => {
        void this.createShareFlow(paths);
      },
      'drop-zone'
    );
  }

  /** The folder an open share shows; a collapsed share shows none, so its adds land at the top. */
  private _shownFolder(id: string): string | undefined {
    return this._state.expandedItems.has(`share:${id}`)
      ? this._state.shareSubPath.get(id)
      : undefined;
  }

  private _attachDropTargetOnItem(
    el: HTMLElement,
    kind: 'share' | 'connection-request',
    id: string
  ): void {
    this._attachDropTarget(
      el,
      paths => {
        if (kind === 'share') {
          // the hub lands every add at the top, and its folder is share-relative
          const folder = this._hubMode ? undefined : this._shownFolder(id);
          void this.addToShareFlow(id, paths, folder);
        } else {
          void this.uploadToConnectionFlow(id, paths);
        }
      },
      `${kind}:${id}`
    );
  }

  private _attachDropTarget(
    node: HTMLElement,
    onDrop: (paths: string[]) => void,
    label = 'unknown'
  ): void {
    const getPaths = (event: any): string[] | null => {
      try {
        const data = event.mimeData && event.mimeData.getData(CONTENTS_MIME);
        if (!data) {
          return null;
        }
        if (Array.isArray(data)) {
          // Contents.IModel objects, or plain strings
          return data
            .map((d: any) => (typeof d === 'string' ? d : d?.path))
            .filter((p: any) => typeof p === 'string');
        }
        if (typeof data === 'string') {
          return [data];
        }
        // jupyterlab file browser ships a Contents.IModel directly
        if (data && typeof data.path === 'string') {
          return [data.path];
        }
        return null;
      } catch (err) {
        console.warn('Share Files: getPaths error', err);
        return null;
      }
    };

    node.addEventListener('lm-dragenter', (event: any) => {
      const paths = getPaths(event);
      if (!paths) {
        return;
      }
      event.preventDefault();
      // do NOT stopPropagation here - parent drop zones may need to know too
      node.classList.add('jp-mod-dropTarget');
    });
    node.addEventListener('lm-dragleave', (event: any) => {
      // Only remove highlight if we're actually leaving the node entirely,
      // not just crossing into a child element. Lumino fires lm-dragleave
      // on the parent when moving into a child, which made the highlight
      // flicker and the user think nothing was happening.
      const related = (event as any).relatedTarget as Node | null;
      if (related && node.contains(related)) {
        return;
      }
      node.classList.remove('jp-mod-dropTarget');
    });
    node.addEventListener('lm-dragover', (event: any) => {
      const paths = getPaths(event);
      if (!paths) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      event.dropAction = event.proposedAction;
      // keep the highlight on - we're a valid drop target
      node.classList.add('jp-mod-dropTarget');
      // one place is marked: a folder row takes the mark from its share
      node.parentElement
        ?.closest('.jp-mod-dropTarget')
        ?.classList.remove('jp-mod-dropTarget');
    });
    node.addEventListener('lm-drop', (event: any) => {
      const paths = getPaths(event);
      if (!paths || paths.length === 0) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      node.classList.remove('jp-mod-dropTarget');
      onDrop(paths);
    });
  }

  // ------------------------------------------------------------------ //
  // Internal: utilities
  // ------------------------------------------------------------------ //

  private _suggestName(paths: string[]): string {
    if (paths.length === 0) {
      return 'shared-files';
    }
    if (paths.length === 1) {
      const base = paths[0].split('/').pop() || 'shared';
      return base.replace(/\.[^.]+$/, '');
    }
    return 'shared-files';
  }

  /** Build a password input row with a "Generate" button (xkcdpass-style
   * passphrase from the server). Returns the row and the input element. */
  private _passwordRow(initial = ''): {
    row: HTMLElement;
    input: HTMLInputElement;
  } {
    const row = document.createElement('div');
    row.style.cssText = 'display: flex; gap: 6px; align-items: stretch;';
    const input = document.createElement('input');
    input.type = 'text';
    input.value = initial;
    input.placeholder = trans.__('Password (optional)');
    input.autocomplete = 'off';
    input.spellcheck = false;
    // Height matches the standard dialog button (32px) so the input and the
    // Generate button line up evenly in the row.
    input.style.cssText =
      'flex: 1; box-sizing: border-box; height: 32px; padding: 0 8px;' +
      ' font-size: 14px; font-family: var(--jp-code-font-family, monospace);';
    const gen = document.createElement('button');
    gen.type = 'button';
    gen.textContent = trans.__('Generate');
    gen.title = trans.__('Generate a memorable passphrase');
    // Small inline button, same height as the input (see .jp-ShareFiles-miniBtn
    // in base.css - resets the inherited button line-height and keeps the focus
    // ring inside so it is not clipped at the dialog edge).
    gen.className = 'jp-ShareFiles-miniBtn';
    gen.addEventListener('click', evt => {
      evt.preventDefault();
      evt.stopPropagation();
      void generatePassword(this._serverSettings)
        .then(r => {
          input.value = r.password || '';
          // assigning the value raises no input event of its own, and the
          // dialog re-checks its fields on that event alone
          input.dispatchEvent(new Event('input', { bubbles: true }));
        })
        .catch((err: any) => {
          Notification.error(
            `Could not generate a password: ${err?.message || err}`,
            { autoClose: 8000 }
          );
        });
    });
    row.appendChild(input);
    row.appendChild(gen);
    return { row, input };
  }

  /** The create dialog: name and an optional password. With `required`
   * (a hub group policy) the password field starts with a generated
   * passphrase and an empty one refuses the create instead of letting the
   * hub refuse it after the fact. */
  private async _promptForNameAndPassword(
    title: string,
    suggested: string,
    required = false
  ): Promise<{ name: string; password: string } | null> {
    const wrap = document.createElement('div');
    wrap.style.cssText = 'display: flex; flex-direction: column; gap: 8px;';
    const input = document.createElement('input');
    input.type = 'text';
    input.value = suggested;
    input.placeholder = trans.__('Name');
    input.style.cssText =
      'width: 100%; box-sizing: border-box; height: 32px; padding: 0 8px;' +
      ' font-size: 14px;';
    wrap.appendChild(input);
    const { row: pwRow, input: pwInput } = this._passwordRow();
    wrap.appendChild(pwRow);
    const hint = document.createElement('div');
    hint.textContent = required
      ? 'Your group requires a password: recipients must enter it before ' +
        'they can see or access the files.'
      : 'With a password set, recipients must enter it before they can ' +
        'see or access the files.';
    hint.style.cssText =
      'font-size: var(--jp-ui-font-size0);' +
      ' color: var(--jp-ui-font-color2);';
    wrap.appendChild(hint);
    if (required) {
      pwInput.placeholder = trans.__('Password (required)');
      pwInput.required = true;
      try {
        pwInput.value =
          (await generatePassword(this._serverSettings)).password || '';
      } catch {
        // the field stays empty - the check below still holds
      }
    }
    // the change dialog's rule holds here too: when the policy requires a
    // password and the field opened empty (generate-password failed), the
    // dialog checks it while it is open, not after Create
    const widget = required
      ? new ValidatedBody(wrap, pwInput)
      : new Widget({ node: wrap });
    const result = await showDialog({
      title,
      body: widget,
      buttons: [
        Dialog.cancelButton(),
        Dialog.okButton({ label: trans.__('Create') })
      ]
    });
    if (!result.button.accept) {
      return null;
    }
    const name = input.value.trim();
    if (!name) {
      return null;
    }
    const password = pwInput.value.trim();
    if (required && !password) {
      Notification.warning(hubReasonText('password_required'), {
        autoClose: 5000
      });
      return null;
    }
    return { name, password };
  }

  /** Set / change / clear the password of an existing share or request
   * (context menu). Pre-filled with the current password. */
  private async _changePasswordFlow(
    kind: 'share' | 'request',
    id: string
  ): Promise<void> {
    let current = '';
    try {
      current = (await getPassword(this._serverSettings, kind, id)).password;
    } catch {
      // resource may have vanished; the save below will surface the error
    }
    const restore = this._keepFocus();
    const wrap = document.createElement('div');
    wrap.style.cssText = 'display: flex; flex-direction: column; gap: 8px;';
    const { row: pwRow, input: pwInput } = this._passwordRow(current);
    wrap.appendChild(pwRow);
    // a group policy that requires a password refuses its removal: the
    // field is required, so the dialog keeps Save disabled while it is empty
    const required = this._passwordRequired;
    if (required) {
      pwInput.placeholder = trans.__('Password (required)');
      pwInput.required = true;
    }
    const hint = document.createElement('div');
    // the invalidation sentence names a consequence that exists only when a
    // password does - a first-time setter has no old unlocks
    const invalidates = current
      ? ' Changing it invalidates everyone who already unlocked with the old one.'
      : '';
    hint.textContent = required
      ? 'Your group requires a password: recipients must enter it before ' +
        'they can see or access the files.' +
        invalidates
      : (current
          ? 'Leave empty to remove the password.'
          : 'Leave empty for no password.') + invalidates;
    hint.style.cssText =
      'font-size: var(--jp-ui-font-size0);' +
      ' color: var(--jp-ui-font-color2);';
    wrap.appendChild(hint);
    // a record that predates the policy opens with an empty field: the
    // dialog checks it before the user types, not after Save
    const widget = required
      ? new ValidatedBody(wrap, pwInput)
      : new Widget({ node: wrap });
    const result = await showDialog({
      title: current ? trans.__('Change password') : trans.__('Set password'),
      body: widget,
      buttons: [
        Dialog.cancelButton(),
        Dialog.okButton({ label: trans.__('Save') })
      ]
    });
    restore();
    if (!result.button.accept) {
      return;
    }
    const password = pwInput.value.trim();
    if (required && !password) {
      // the dialog checks the field only once it is edited: an empty field
      // it never checked is refused here, not by the hub
      Notification.warning(hubReasonText('password_required'), {
        autoClose: 5000
      });
      return;
    }
    try {
      await setPassword(this._serverSettings, kind, id, password);
      Notification.success(password ? 'Password set' : 'Password removed', {
        autoClose: 4000
      });
    } catch (err: any) {
      Notification.error(`Could not save password: ${err.message || err}`, {
        autoClose: 8000
      });
    }
    await this.refresh();
  }

  private async _copyLinkToClipboard(link: string): Promise<boolean> {
    try {
      await navigator.clipboard.writeText(link);
      return true;
    } catch {
      // try legacy fallback
      try {
        const ta = document.createElement('textarea');
        ta.value = link;
        ta.style.position = 'fixed';
        ta.style.left = '-9999px';
        document.body.appendChild(ta);
        ta.select();
        const ok = document.execCommand('copy');
        document.body.removeChild(ta);
        return ok;
      } catch {
        return false;
      }
    }
  }

  /**
   * Copy a link and show a popup with the link + confirmation. The button
   * also flashes briefly to acknowledge the click. No toast - the popup IS
   * the feedback.
   */
  private async _copyLinkWithFeedback(
    link: string,
    btn: HTMLElement,
    ref?: { kind: 'share' | 'request'; id: string }
  ): Promise<void> {
    const restore = this._keepFocus();
    const ok = await this._copyLinkToClipboard(link);
    if (btn) {
      btn.classList.add('jp-mod-copied');
      window.setTimeout(() => btn.classList.remove('jp-mod-copied'), 700);
    }
    await this._showLinkDialog(link, ok, ref);
    restore();
  }

  /**
   * Show a dialog with the link visible and a Copy button. Used by the
   * right-click "Copy Link" command so the user sees what they're copying.
   */
  private async _showLinkDialog(
    link: string,
    alreadyCopied: boolean,
    ref?: { kind: 'share' | 'request'; id: string }
  ): Promise<void> {
    const wrap = document.createElement('div');
    // Wider than the default ~480px dialog so the full link fits on one line
    wrap.style.cssText =
      'display: flex;' +
      ' flex-direction: column;' +
      ' gap: 8px;' +
      ' min-width: min(720px, 90vw);';

    // Order: the link itself first, then the copy confirmation, then the
    // reachability outcome.
    const input = document.createElement('input');
    input.type = 'text';
    input.value = link;
    input.readOnly = true;
    input.style.cssText =
      'width: 100%;' +
      ' padding: 8px 34px 8px 10px;' +
      ' font-family: var(--jp-code-font-family, monospace);' +
      ' font-size: var(--jp-ui-font-size1);' +
      ' color: var(--jp-ui-font-color1);' +
      ' background: var(--jp-layout-color1);' +
      ' border: 1px solid var(--jp-border-color2);' +
      ' border-radius: 2px;' +
      ' box-sizing: border-box;';
    input.addEventListener('focus', () => input.select());
    // Link row: the input with a copy icon embedded at its right edge
    // (browser-URL-bar style) - the auto-copy at creation time is lost as
    // soon as the user copies anything else, so the dialog must offer the
    // link again on demand.
    const linkRow = document.createElement('div');
    linkRow.style.cssText = 'position: relative; width: 100%;';
    linkRow.appendChild(input);
    const linkCopyBtn = document.createElement('button');
    linkCopyBtn.type = 'button';
    linkCopyBtn.title = trans.__('Copy link');
    // CSS class, not inline styles - the dialog auto-applies jp-mod-styled
    // (32px line-height, min-width) to buttons present at build time; see
    // .jp-ShareFiles-copyEmbed in style/base.css
    linkCopyBtn.className = 'jp-ShareFiles-copyEmbed';
    linkCopyBtn.appendChild(this._svgNode(copyIcon.svgstr));
    linkCopyBtn.addEventListener('click', evt => {
      evt.preventDefault();
      void this._copyLinkToClipboard(link).then(ok => {
        const feedback = this._svgNode(ok ? checkIcon.svgstr : copyIcon.svgstr);
        // JupyterLab icon paths carry fill attributes (jp-icon* classes),
        // not currentColor - recolor them directly for the feedback flash
        feedback.querySelectorAll('[fill]').forEach(el => {
          el.setAttribute(
            'fill',
            ok ? 'var(--jp-success-color1)' : 'var(--jp-error-color1)'
          );
        });
        linkCopyBtn.replaceChildren(feedback);
        window.setTimeout(() => {
          linkCopyBtn.replaceChildren(this._svgNode(copyIcon.svgstr));
        }, 1200);
      });
    });
    linkRow.appendChild(linkCopyBtn);
    wrap.appendChild(linkRow);

    const statusLine = (borderVar: string): HTMLElement => {
      const el = document.createElement('div');
      el.style.cssText =
        'display: flex;' +
        ' align-items: center;' +
        ' gap: 6px;' +
        ' padding: 6px 12px;' +
        ' background: var(--jp-layout-color2);' +
        ' color: var(--jp-ui-font-color2);' +
        ` border-left: 2px solid var(${borderVar});` +
        ' border-radius: 2px;' +
        ' font-size: var(--jp-ui-font-size1);' +
        ' font-family: var(--jp-ui-font-family);' +
        ' font-style: italic;';
      return el;
    };

    if (alreadyCopied) {
      const status = statusLine('--jp-success-color1');
      status.textContent = trans.__('✓  Link copied to clipboard');
      wrap.appendChild(status);
    }

    // Kind and id: given by the caller, else read off the link itself (the
    // standalone /public/<kind>/<id> form or the hub's /s/<id> form).
    const m = ref ?? linkRef(link);
    const hub = this._hubMode;

    // Password: protected resources show the password next to the link (the
    // owner hands both to the recipient) with its own copy button. Fetched
    // owner-side; appears only when one is set.
    if (m) {
      void getPassword(this._serverSettings, m.kind, m.id).then(
        res => {
          if (!res.password) {
            return;
          }
          const pwLine = statusLine('--jp-warn-color1');
          pwLine.style.fontStyle = 'normal';
          const label = document.createElement('span');
          label.textContent = trans.__('Password:');
          pwLine.appendChild(label);
          const value = document.createElement('code');
          value.textContent = res.password;
          value.style.cssText =
            'font-family: var(--jp-code-font-family, monospace);' +
            ' color: var(--jp-ui-font-color1);' +
            ' user-select: all;';
          pwLine.appendChild(value);
          const copyBtn = document.createElement('button');
          copyBtn.type = 'button';
          copyBtn.textContent = trans.__('Copy');
          // Plain small button - jp-Dialog-button is dialog-action sized and
          // dwarfs an inline status row.
          copyBtn.style.cssText =
            'margin-left: auto; flex: 0 0 auto; padding: 1px 8px;' +
            ' font-size: var(--jp-ui-font-size0);' +
            ' color: var(--jp-ui-font-color1);' +
            ' background: var(--jp-layout-color2);' +
            ' border: 1px solid var(--jp-border-color1);' +
            ' border-radius: 2px; cursor: pointer;';
          copyBtn.addEventListener('click', evt => {
            evt.preventDefault();
            void this._copyLinkToClipboard(res.password).then(ok => {
              copyBtn.textContent = ok
                ? trans.__('Copied')
                : trans.__('Copy failed');
              window.setTimeout(() => {
                copyBtn.textContent = trans.__('Copy');
              }, 1200);
            });
          });
          pwLine.appendChild(copyBtn);
          // ordering: link, password, copied-status, reachability, QR -
          // the password sits directly below the link row itself
          wrap.insertBefore(pwLine, linkRow.nextSibling);
        },
        () => {
          /* not the owner or gone - no password line */
        }
      );
    }

    const tunnelConfigured = !!this._state.info?.tunnel_configured;
    const tunnelActive = !!this._state.info?.tunnel_active;

    // Cloudflare configured but switched off: the link is private-only -
    // say so instead of probing reachability (which only makes sense for
    // a public Cloudflare link). In hub mode the link itself tells: the
    // server restores the browser origin only for the hub's own address, so
    // a link on this page's origin works on the hub's network only - whether
    // the record is off or the hub's tunnel is not up yet. A record switched
    // on while the tunnel is still coming up says its link moves.
    const hubOnly =
      hub &&
      new URL(link, window.location.origin).origin === window.location.origin;
    if (hub ? hubOnly : tunnelConfigured && !tunnelActive) {
      const moving =
        hub &&
        !this._state.info?.tunnel_ready &&
        [...this._state.shares, ...this._state.requests].some(
          r => r.id === m?.id && r.tunnel
        );
      const offLine = statusLine('--jp-warn-color1');
      offLine.textContent = moving
        ? trans.__(
            "Works on the hub's network only - moves to the Cloudflare hostname once the hub confirms"
          )
        : hub
          ? trans.__("Link works on the hub's network only")
          : trans.__(
              'Cloudflare sharing is not running - link works on this network only'
            );
      wrap.appendChild(offLine);
    }

    // Reachability: the server probes its own public link (a frontend fetch
    // would be blocked by CORS). Kind and id come from the link itself, so
    // every caller gets the check without extra plumbing. A spinner runs
    // while the probe is in flight, and every opening checks again. Only
    // meaningful for Cloudflare sharing - without an active tunnel there is
    // no public link to probe. In hub mode only a tunnel link is probed: the
    // lab cannot open the hub's own address (its API port redirects /s/<id>).
    if (m && (hub ? !hubOnly : tunnelConfigured && tunnelActive)) {
      const reach = statusLine('--jp-border-color2');
      reach.setAttribute('data-reach', '1');
      reach.appendChild(this._spinnerNode());
      reach.appendChild(document.createTextNode('Checking link reachability…'));
      wrap.appendChild(reach);
      void checkLink(this._serverSettings, m.kind, m.id).then(
        res => {
          reach.style.borderLeftColor = res.reachable
            ? 'var(--jp-success-color1)'
            : 'var(--jp-error-color1)';
          reach.textContent = linkCheckText(res, link);
        },
        () => {
          reach.style.borderLeftColor = 'var(--jp-error-color1)';
          reach.textContent = trans.__('✗  Link reachability check failed');
        }
      );
    }

    const qr = qrcode(0, 'M');
    qr.addData(link);
    qr.make();
    // Render to a canvas and export PNG - createDataURL() emits GIF, which
    // pastes poorly from the browser's "Copy Image"; PNG is lossless and
    // universally accepted by paste targets.
    const cell = 4;
    const margin = 8;
    const count = qr.getModuleCount();
    const size = count * cell + margin * 2;
    const canvas = document.createElement('canvas');
    canvas.width = size;
    canvas.height = size;
    const ctx2d = canvas.getContext('2d')!;
    ctx2d.fillStyle = '#fff';
    ctx2d.fillRect(0, 0, size, size);
    ctx2d.fillStyle = '#000';
    for (let r = 0; r < count; r++) {
      for (let c = 0; c < count; c++) {
        if (qr.isDark(r, c)) {
          ctx2d.fillRect(margin + c * cell, margin + r * cell, cell, cell);
        }
      }
    }
    const qrImg = document.createElement('img');
    qrImg.src = canvas.toDataURL('image/png');
    qrImg.alt = trans.__('QR code for the link');
    qrImg.style.cssText =
      'align-self: center;' +
      ' width: 180px;' +
      ' height: 180px;' +
      ' image-rendering: pixelated;' +
      ' background: #fff;' +
      ' padding: 8px;' +
      ' border-radius: 2px;';
    // Let the browser's native context menu (Copy Image etc.) work on the
    // QR code. JupyterLab's Dialog registers a capture-phase contextmenu
    // listener on its own node that calls preventDefault + stopPropagation
    // unconditionally, so a listener on the img fires too late - intercept
    // at document capture (runs before the dialog node's capture handler)
    // and stop propagation so the event reaches the browser untouched.
    const allowNativeMenu = (evt: MouseEvent) => {
      if (evt.target === qrImg) {
        evt.stopPropagation();
      }
    };
    document.addEventListener('contextmenu', allowNativeMenu, true);
    wrap.appendChild(qrImg);

    const widget = new Widget({ node: wrap });
    // auto-select the URL when the dialog opens so user can Ctrl-C if needed
    window.setTimeout(() => {
      input.focus();
      input.select();
    }, 50);

    // eslint-disable-next-line jupyter/require-disposable-ownership -- Dialog disposes itself when it closes
    const dialog = new Dialog({
      title: trans.__('Share link'),
      body: widget,
      buttons: [Dialog.okButton({ label: trans.__('Close') })]
    });

    // Bottom escape hatch: reset Cloudflare sharing (same as `cloudflare
    // reset`) - closes this popup, clears credentials and base URLs; links
    // revert to the private address and the cloud icon goes back to its
    // "click to set up" state.
    if (!hub && this._state.info?.tunnel_configured) {
      const reset = document.createElement('a');
      reset.textContent = trans.__('Reset Cloudflare sharing settings');
      reset.href = '#';
      reset.style.cssText =
        'align-self: center;' +
        ' margin-top: 4px;' +
        ' font-size: var(--jp-ui-font-size0);' +
        ' color: var(--jp-ui-font-color2);' +
        ' text-decoration: underline;' +
        ' cursor: pointer;';
      reset.addEventListener('mouseenter', () => {
        reset.style.color = 'var(--jp-error-color1)';
      });
      reset.addEventListener('mouseleave', () => {
        reset.style.color = 'var(--jp-ui-font-color2)';
      });
      reset.addEventListener('click', evt => {
        evt.preventDefault();
        dialog.resolve(0);
        void resetTunnel(this._serverSettings)
          .then(state => {
            if (this._state.info) {
              this._state.info = { ...this._state.info, ...state };
            }
            Notification.info(
              'Cloudflare sharing reset - links use the private address. ' +
                'Click the cloud icon to configure again.',
              { autoClose: 6000 }
            );
          })
          .catch((err: any) => {
            Notification.error(
              `Could not reset Cloudflare sharing: ${err?.message || err}`,
              { autoClose: 8000 }
            );
          })
          .then(() => {
            this._updateCloudIndicator();
            return this.refresh();
          });
      });
      wrap.appendChild(reset);
    }

    try {
      await dialog.launch();
    } finally {
      document.removeEventListener('contextmenu', allowNativeMenu, true);
    }
  }

  private _detectNewUploads(): void {
    for (const req of this._state.requests) {
      const prev = this._state.lastSeenUploads.get(req.id);
      const last = req.last_upload_at || 0;
      const seen = req.last_seen_upload_at || 0;
      // First poll: just record current state
      if (prev === undefined) {
        this._state.lastSeenUploads.set(req.id, last);
        continue;
      }
      if (last > prev && last > seen) {
        Notification.info(`New upload to "${req.name}"`, { autoClose: 5000 });
        this._state.lastSeenUploads.set(req.id, last);
      }
    }
  }

  /**
   * Hover tooltip for a file/folder row: full name, path, size and date.
   * `includePath` is off for connected (peer) shares so a remote server's
   * workspace path is not surfaced to the recipient.
   */
  private _entryTooltip(entry: IShareEntry, includePath = true): string {
    const lines = [entry.name];
    if (includePath && entry.path) {
      lines.push('Path: ' + entry.path);
    }
    lines.push('Size: ' + this._formatSize(entry.size));
    if (typeof entry.mtime === 'number' && entry.mtime > 0) {
      lines.push('Modified: ' + new Date(entry.mtime * 1000).toLocaleString());
    }
    return lines.join('\n');
  }

  private _formatSize(bytes: number): string {
    if (bytes < 1024) {
      return `${bytes} B`;
    }
    if (bytes < 1024 * 1024) {
      return `${(bytes / 1024).toFixed(1)} KB`;
    }
    if (bytes < 1024 * 1024 * 1024) {
      return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
    }
    return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`;
  }

  private _makeIconButton(
    svg: string,
    title: string,
    onClick: (evt: MouseEvent) => void
  ): HTMLElement {
    const btn = document.createElement('button');
    btn.className = 'jp-ShareFilesPanel-iconButton';
    btn.title = title;
    btn.appendChild(this._svgNode(svg));
    btn.addEventListener('click', onClick);
    return btn;
  }

  /** Small inline icon button shown inside item header rows (on hover). */
  private _makeRowIconButton(
    svg: string,
    title: string,
    focusKey: string,
    onClick: (evt: MouseEvent) => void
  ): HTMLElement {
    const btn = document.createElement('button');
    btn.className = 'jp-ShareFilesPanel-rowIconButton';
    btn.title = title;
    // names the button across a re-render, so the focus comes back to it
    btn.dataset.focusKey = focusKey;
    btn.appendChild(this._svgNode(svg));
    btn.addEventListener('click', onClick);
    return btn;
  }

  private _svgNode(svgString: string, extraClass?: string): HTMLElement {
    const wrap = document.createElement('span');
    if (extraClass) {
      wrap.className = extraClass;
    }
    wrap.innerHTML = svgString;
    return wrap;
  }

  /** Render the header cloud icon from the server-reported tunnel state:
   * the dashed silhouette when no tunnel is configured (a click opens the
   * setup); the filled cloud when the tunnel is
   * on (public links); dashed silhouette when off (private links); the
   * filled cloud breathing in the accent while connecting. Hub mode draws
   * the looks of `hubTunnelLook`. */
  private _updateCloudIndicator(): void {
    if (!this._cloudIndicator) {
      return;
    }
    const info = this._state.info;
    // Always visible once the server has answered: the silhouette doubles
    // as the entry point to configure Cloudflare sharing.
    this._cloudIndicator.style.display = info ? 'flex' : 'none';
    if (!info) {
      return;
    }
    if (this._tunnelToggling) {
      // _toggleTunnel owns the icon while the switch is in flight
      return;
    }
    if (this._hubMode) {
      const wanted = [...this._state.shares, ...this._state.requests].some(
        r => r.tunnel
      );
      this._drawHubCloud(hubTunnelLook(info, '', wanted));
      return;
    }
    const configured = !!info.tunnel_configured;
    if (!configured) {
      this._cloudIndicator.classList.remove('jp-mod-active');
      this._cloudIndicator.classList.remove('jp-mod-connecting');
      this._cloudIndicator.setAttribute('aria-pressed', 'false');
      this._cloudIndicator.innerHTML = '';
      this._cloudIndicator.appendChild(this._svgNode(cloudOffIcon.svgstr));
      this._cloudIndicator.title = trans.__(
        'Cloudflare sharing not set up\nClick to set up public links'
      );
      return;
    }
    const active = !!info?.tunnel_active;
    this._cloudIndicator.classList.toggle('jp-mod-active', active);
    this._cloudIndicator.classList.remove('jp-mod-connecting');
    this._cloudIndicator.setAttribute('aria-pressed', String(active));
    this._cloudIndicator.innerHTML = '';
    this._cloudIndicator.appendChild(
      this._svgNode(active ? cloudIcon.svgstr : cloudOffIcon.svgstr)
    );
    this._cloudIndicator.title = active
      ? trans.__('Cloudflare sharing on - public links\nClick to switch it off')
      : trans.__(
          'Cloudflare sharing off - private links\nClick to switch it on'
        );
  }

  /** Hub mode: draw one look of the header cloud icon. A hub that does not
   * answer or a group policy with no tunnel has nothing to switch, so the
   * icon is not shown at all. */
  private _drawHubCloud(look: ReturnType<typeof hubTunnelLook>): void {
    const el = this._cloudIndicator!;
    if (look.look === 'hidden') {
      el.style.display = 'none';
      return;
    }
    el.style.display = 'flex';
    // The wait for a hub tunnel runs about 90 seconds, and until now the only
    // signal at the end of it was the breathing stopping and the glyph
    // changing colour - an owner who looked away had nothing to look back at
    // (DEF-PANEL-104). One glow grows out of the glyph and fades when the
    // tunnel lands.
    // Keyed on the arrival itself, `pending` to `on`, and on nothing else: a
    // panel opened with the tunnel already up has no arrival to mark, and a
    // Refresh redraws the icon through whatever look the rebuilt rows give
    // it, so a wider rule fires the cue on a click that changed nothing.
    // `animationend` takes the class off so the next arrival plays again.
    if (look.look === 'on' && this._cloudLook === 'pending') {
      el.classList.add('jp-mod-arrived');
      el.addEventListener(
        'animationend',
        () => el.classList.remove('jp-mod-arrived'),
        { once: true }
      );
    } else if (look.look !== 'on') {
      // a tunnel that drops inside the envelope leaves the icon connecting,
      // and the cue has nothing left to mark
      el.classList.remove('jp-mod-arrived');
    }
    this._cloudLook = look.look;
    el.classList.toggle('jp-mod-active', look.look === 'on');
    el.classList.toggle('jp-mod-connecting', look.look === 'pending');
    el.classList.toggle('jp-mod-armed', look.look === 'armed');
    el.setAttribute('aria-pressed', String(look.pressed));
    el.innerHTML = '';
    const icon =
      look.look === 'on'
        ? cloudIcon
        : look.look === 'pending'
          ? cloudIcon
          : cloudOffIcon;
    el.appendChild(this._svgNode(icon.svgstr));
    el.title = look.title;
  }

  /** Click on the cloud icon: switch between public links (tunnel up) and
   * private links (tunnel down). Breathes blue while a switch is in flight,
   * either way, and in hub mode while the hub's tunnel is coming up. */
  private async _toggleTunnel(): Promise<void> {
    if (this._tunnelToggling) {
      return;
    }
    if (this._hubMode) {
      if (!this._state.info?.hub?.available) {
        // The switch lives on the hub; it is offered whenever the hub answers.
        Notification.warning(
          hubReasonText(this._state.info?.hub?.reason || 'hub_unavailable'),
          { autoClose: 5000 }
        );
        return;
      }
    } else if (this._state.info && !this._state.info.tunnel_configured) {
      // No tunnel yet - the icon is the entry point to configure one.
      return this._showTunnelSetupDialog();
    }
    // hub mode: a click switches off while the icon reads pressed - on, or on
    // with the hub's tunnel still coming up - and on otherwise
    const active = this._hubMode
      ? hubTunnelLook(this._state.info!, '').pressed
      : !!this._state.info?.tunnel_active;
    this._tunnelToggling = true;
    if (this._hubMode) {
      this._drawHubCloud(
        hubTunnelLook(this._state.info!, active ? 'off' : 'on')
      );
    } else {
      // stopping the connector takes up to five seconds: the icon shows the
      // switch in flight both ways
      this._cloudIndicator!.classList.remove('jp-mod-active');
      this._cloudIndicator!.classList.add('jp-mod-connecting');
      this._cloudIndicator!.innerHTML = '';
      this._cloudIndicator!.appendChild(this._svgNode(cloudIcon.svgstr));
      this._cloudIndicator!.title = active
        ? trans.__('Switching Cloudflare sharing off')
        : trans.__('Switching Cloudflare sharing on');
    }
    const breath = new Promise<void>(resolve =>
      window.setTimeout(resolve, CLOUD_BREATH_MS)
    );
    try {
      const state = await setTunnel(this._serverSettings, { active: !active });
      if (this._state.info) {
        this._state.info = { ...this._state.info, ...state };
      }
      // a switch the server answers at once would end before the breath has
      // faded at all, so the switching look stays for one whole breath
      await breath;
      // a switch on with nothing shared exposes nothing, and in hub mode no
      // tunnel comes up for it: say so, or the owner waits for a public link.
      // Said here, while a second click is still refused, so it cannot land
      // after a switch off
      if (
        !active &&
        !this._state.shares.length &&
        !this._state.requests.length
      ) {
        Notification.warning(
          'Cloudflare sharing is on, but there is no share or request to expose yet',
          { autoClose: 8000 }
        );
      }
    } catch (err: any) {
      this._noteCloudSwitchFailure(err);
    } finally {
      this._tunnelToggling = false;
    }
    // Links in the panel change host with the toggle - refresh them. The
    // refresh redraws the icon from records read after the switch; drawing it
    // here would read the records from before it, whose hub switch-on shows
    // the off look until the refresh lands
    await this.refresh();
  }

  /**
   * Configuration popup for Cloudflare sharing - same inputs as the CLI's
   * `cloudflare setup`. Opened by clicking the cloud icon while no tunnel
   * is configured.
   */
  private async _showTunnelSetupDialog(): Promise<void> {
    const wrap = document.createElement('div');
    wrap.style.cssText =
      'display: flex;' +
      ' flex-direction: column;' +
      ' gap: 10px;' +
      ' min-width: min(560px, 90vw);';

    const field = (
      label: string,
      hint: string,
      value: string,
      type = 'text'
    ): HTMLInputElement => {
      const block = document.createElement('div');
      block.style.cssText = 'display: flex; flex-direction: column; gap: 2px;';
      const lab = document.createElement('label');
      lab.textContent = label;
      lab.style.cssText =
        'font-size: var(--jp-ui-font-size1);' +
        ' color: var(--jp-ui-font-color1);' +
        ' font-weight: 600;';
      const inp = document.createElement('input');
      inp.type = type;
      inp.value = value;
      // label and input are siblings; the for/id pair is what names the
      // input for a screen reader
      inp.id = `jp-ShareFilesPanel-setup-${label.replace(/\W+/g, '-').toLowerCase()}`;
      lab.htmlFor = inp.id;
      inp.style.cssText =
        'width: 100%;' +
        ' padding: 6px 8px;' +
        ' font-family: var(--jp-code-font-family, monospace);' +
        ' font-size: var(--jp-ui-font-size1);' +
        ' color: var(--jp-ui-font-color1);' +
        ' background: color-mix(in srgb,' +
        ' var(--jp-layout-color1, var(--neutral-fill-input-rest,' +
        ' var(--jp-input-background))) 96%, black);' +
        ' border: 1px solid var(--jp-border-color2);' +
        ' border-radius: 2px;' +
        ' box-sizing: border-box;';
      const hintEl = document.createElement('div');
      hintEl.textContent = hint;
      hintEl.style.cssText =
        'font-size: var(--jp-ui-font-size0);' +
        ' color: var(--jp-ui-font-color2);' +
        ' font-style: italic;';
      block.appendChild(lab);
      block.appendChild(inp);
      block.appendChild(hintEl);
      wrap.appendChild(block);
      return inp;
    };

    const intro = document.createElement('div');
    intro.textContent =
      'Share links publicly through a Cloudflare tunnel. ' +
      'Same configuration as "jupyterlab_share_files cloudflare setup".';
    intro.style.cssText =
      'font-size: var(--jp-ui-font-size1);' +
      ' color: var(--jp-ui-font-color2);';
    wrap.appendChild(intro);

    const tokenInp = field(
      'Cloudflare API token',
      'Cloudflare dashboard → My Profile → API Tokens (or Account API ' +
        'Tokens). Needs Account → Cloudflare Tunnel → Edit and zone-scoped ' +
        'DNS → Edit for your domain.',
      '',
      'password'
    );
    const accountInp = field(
      'Account id',
      'Cloudflare dashboard → your domain → Overview, "Account ID" in the ' +
        'right-hand column (32 hex characters).',
      ''
    );
    const hostnameInp = field(
      'Public hostname',
      'The public address links will carry - a subdomain of a domain ' +
        'managed in your Cloudflare account, e.g. share.example.com. ' +
        'Created/updated for you as a DNS record.',
      ''
    );
    const privateInp = field(
      'Private base URL',
      'This Jupyter server as the cloudflared connector reaches it - ' +
        'usually the address in your browser bar (prefilled). Must be ' +
        'https.',
      this._serverSettings.baseUrl
    );

    const widget = new Widget({ node: wrap });
    const result = await showDialog({
      title: trans.__('Set up Cloudflare sharing'),
      body: widget,
      buttons: [
        Dialog.cancelButton(),
        Dialog.okButton({ label: trans.__('Set up') })
      ]
    });
    if (!result.button.accept) {
      return;
    }
    const notifyId = Notification.emit(
      'Setting up Cloudflare sharing…',
      'in-progress',
      { autoClose: false }
    );
    try {
      const state = await setupTunnel(this._serverSettings, {
        token: tokenInp.value.trim(),
        account_id: accountInp.value.trim(),
        hostname: hostnameInp.value.trim(),
        private_base_url: privateInp.value.trim()
      });
      if (this._state.info) {
        this._state.info = { ...this._state.info, ...state };
      }
      Notification.update({
        id: notifyId,
        message: 'Cloudflare sharing is set up - links are public now.',
        type: 'success',
        autoClose: 5000
      });
    } catch (err: any) {
      Notification.update({
        id: notifyId,
        message: `Could not set up Cloudflare sharing: ${err?.message || err}`,
        type: 'error',
        autoClose: 8000
      });
    }
    this._updateCloudIndicator();
    await this.refresh();
  }

  private _spinnerNode(): HTMLElement {
    const s = document.createElement('span');
    s.className = 'jp-ShareFilesPanel-spinner';
    return s;
  }

  /**
   * The layer a row in transfer wears: an accent tint lying over the row
   * from its left edge to `fraction`, transparent enough to read the row
   * through (ACC-PROG-172). `fraction` null paints the whole row as a fixed
   * wash for a copy whose source reports no progress; the aria value is
   * omitted then, which a reader takes as indeterminate.
   */
  private _progressOverlay(
    fraction: number | null,
    label: string
  ): HTMLElement {
    const pct =
      fraction === null
        ? null
        : Math.max(0, Math.min(100, Math.floor(100 * fraction)));
    const fill = document.createElement('div');
    fill.className = 'jp-ShareFilesPanel-itemProgress';
    fill.style.width = `${pct ?? 100}%`;
    fill.setAttribute('role', 'progressbar');
    fill.setAttribute('aria-valuemin', '0');
    fill.setAttribute('aria-valuemax', '100');
    if (pct !== null) {
      fill.setAttribute('aria-valuenow', String(pct));
    }
    fill.setAttribute('aria-label', label);
    return fill;
  }

  // ------------------------------------------------------------------ //
  // State
  // ------------------------------------------------------------------ //

  private _serverSettings: ServerConnection.ISettings;
  private _commands: CommandRegistry;
  private _settings: IShareFilesSettings;
  private _contents: Contents.IManager;
  private _docManager: IDocumentManager;
  private _getCurrentDir: () => string;
  private _revealInFileBrowser: (
    dirPath: string,
    name?: string
  ) => Promise<void>;
  private _state: IPanelState;
  private _errorStrip: HTMLElement | null = null;
  private _body: HTMLElement | null = null;
  /** Where the last drag over the list was, for `_render`. */
  private _dragPoint = { clientX: 0, clientY: 0 };
  /** Folders in `subEntries` whose listing is older than the last refresh. */
  private _staleSubPaths = new Set<string>();
  private _dropZone: HTMLElement | null = null;
  private _refreshBtn: HTMLElement | null = null;
  private _filterBtn: HTMLElement | null = null;
  private _cloudIndicator: HTMLElement | null = null;
  private _tunnelToggling = false;
  /** Hub mode: the look the cloud icon was last drawn in. The arrival cue
   * marks the moment the tunnel lands, so it fires on a change and not on
   * the first draw of a panel opened with the tunnel already up. */
  private _cloudLook = '';
  private _filterBox: HTMLElement | null = null;
  private _filterInput: HTMLInputElement | null = null;
  private _filterText = '';
  private _filterVisible = false;
  /** The entries the owner selected in one folder of one share; `anchor` is
   * where a shift-click range starts. Rows are rebuilt at every render, so
   * it lives here and each render applies it. */
  private _selection: {
    shareId: string;
    folder: string;
    names: Set<string>;
    anchor: string;
  } | null = null;
  private _pollHandle: number | null = null;
  /** Hub mode: the change stream, open while the panel is attached. */
  private _stream: WebSocket | null = null;
  /** Hub mode: a pending ring-driven refresh, so a burst costs one fetch. */
  private _refreshTimer: number | null = null;
  /** Hub mode: the poll of connected rows, and per connected request the
   * pending read that follows this lab's upload into it. */
  private _connectionPoll: number | null = null;
  private _uploadFollowers = new Map<string, number>();
  /** Hub mode: the read that follows a row reading adding or staging, armed
   * or under way. */
  private _addFollower: number | null = null;
  /** Hub mode: adds the hub accepted, and how many of them a read armed
   * after them has taken. */
  private _addsAccepted = 0;
  private _addsFollowed = 0;
  /** Reads of the share list started so far, and the newest one taken. */
  private _shareReads = 0;
  private _sharesTaken = 0;
  /** The newest read of the lists the server answered or refused. */
  private _readAnswered = 0;
  /** True while the server is unreachable (offline / suspended / restarting),
   * so a poll storm is logged once instead of every tick. */
  private _networkOffline = false;
  /** Last (link, reason) logged per connection, so a 15s poll does not flood
   * the console while a changed failure still gets its own line. */
  private _loggedOfflineKeys = new Map<string, string>();
  /** Manifest reads of connected records sent so far, and per connection the
   * count when its last upload was accepted - a read sent before that
   * describes the record without the upload. */
  private _reads = 0;
  private _uploadAcceptedAt = new Map<string, number>();
}
