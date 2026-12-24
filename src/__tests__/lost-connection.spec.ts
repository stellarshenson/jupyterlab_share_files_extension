/**
 * A lost connection to the Jupyter server: what the API layer calls one, and
 * what the panel shows for it (ACC-PANEL-246 to ACC-PANEL-259). The requests
 * are answered through a spy on `ServerConnection.makeRequest`; everything
 * above it is the shipped code.
 */

import { Notification } from '@jupyterlab/apputils';
import { ServerConnection } from '@jupyterlab/services';
import { CommandRegistry } from '@lumino/commands';
import { Widget } from '@lumino/widgets';

import { deleteShare, errorMessage, listShares } from '../api';
import { ShareFilesPanel } from '../widget';

const SETTINGS = {
  baseUrl: 'http://localhost:8888/',
  wsUrl: 'ws://localhost:8888/'
} as ServerConnection.ISettings;
const LOST = 'No connection to the server';
const STRIP = `${LOST} - retrying.`;
const HTML = '<!DOCTYPE html><html><body>Sign in</body></html>';

type Answer = () => Promise<Response>;

const answer =
  (status: number, body: unknown, statusText = ''): Answer =>
  async () =>
    ({
      ok: status >= 200 && status < 300,
      status,
      statusText,
      text: async () => (typeof body === 'string' ? body : JSON.stringify(body))
    }) as unknown as Response;

const failed: Answer = () => Promise.reject(new TypeError('Failed to fetch'));

/** The four ways a connection is lost, and the variants of each. */
const LOSSES: [string, Answer][] = [
  ['LOST-FAIL: the request fails', failed],
  [
    'LOST-FAIL: the body read breaks off',
    async () =>
      ({
        ok: true,
        status: 200,
        text: () => Promise.reject(new TypeError('network error'))
      }) as unknown as Response
  ],
  ['LOST-PAGE: a page answers 200', answer(200, HTML)],
  ['LOST-PAGE: an empty body answers 200', answer(200, '')],
  ['LOST-GATE: a page answers 502', answer(502, HTML)],
  ['LOST-GATE: a page answers 530', answer(530, HTML)],
  ['LOST-GATE: a text answers 530', answer(530, 'error code: 1033')],
  ['LOST-HUB: a page answers 424', answer(424, HTML)],
  [
    'LOST-HUB: JupyterHub answers 424',
    answer(424, { status: 424, message: 'server not running' })
  ]
];

let makeRequest: jest.SpyInstance;

beforeEach(() => {
  makeRequest = jest.spyOn(ServerConnection, 'makeRequest');
});

afterEach(() => {
  jest.restoreAllMocks();
});

const caught = (promise: Promise<unknown>): Promise<any> =>
  promise.then(
    value => ({ resolved: value }),
    error => error
  );

describe('what counts as no connection', () => {
  it.each(LOSSES)('ACC-PANEL-248 to 251 %s', async (_name, loss) => {
    makeRequest.mockImplementation(loss);
    const error = await caught(listShares(SETTINGS));
    expect(error).toBeInstanceOf(ServerConnection.NetworkError);
    expect(error.message).toBe(LOST);
  });

  it.each([
    [502, { error: 'Could not reach the peer' }, 'Could not reach the peer'],
    [424, { error: 'the hub answered 424' }, 'the hub answered 424'],
    [409, { error: 'name taken' }, 'name taken'],
    [403, { message: 'Forbidden' }, 'Forbidden'],
    [500, { message: 'Unhandled error' }, 'Unhandled error']
  ])(
    'ACC-PANEL-257-LOST-WORDS a %i with its own text keeps it',
    async (status, body, text) => {
      makeRequest.mockImplementation(answer(status, body));
      const error = await caught(listShares(SETTINGS));
      expect(error).toBeInstanceOf(ServerConnection.ResponseError);
      expect(error.message).toBe(text);
    }
  );

  it('ACC-PANEL-258-LOST-SOURCE a refusal that is a page is named by its status', async () => {
    makeRequest.mockImplementation(answer(404, HTML));
    const error = await caught(deleteShare(SETTINGS, 'A'));
    expect(error).toBeInstanceOf(ServerConnection.ResponseError);
    expect(error.message).toBe('HTTP 404');
  });
});

describe("ACC-PANEL-259-LOST-ACTION the text of a JupyterLab service's failure", () => {
  const refusal = (status: number, message?: string) =>
    new ServerConnection.ResponseError(
      { status, statusText: 'Status' } as Response,
      message
    );

  it.each([
    ['a failed request', new ServerConnection.NetworkError(new TypeError('x'))],
    ['a 200 page', new SyntaxError('Unexpected token <')],
    ['a gateway page', refusal(502)],
    ["the hub's 424", refusal(424, 'server not running')]
  ])('%s is no connection', (_name, error) => {
    expect(errorMessage(error)).toBe(LOST);
  });

  it.each([
    ['a refusal', refusal(404, 'No such file'), 'No such file'],
    [
      'a gateway refusal with a message',
      refusal(502, 'Bucket is down'),
      'Bucket is down'
    ],
    [
      'a code error',
      new TypeError('x is not a function'),
      'x is not a function'
    ],
    ['a plain value', 'stopped', 'stopped']
  ])('%s keeps its text', (_name, error, text) => {
    expect(errorMessage(error)).toBe(text);
  });
});

describe('the panel while the connection is lost', () => {
  const share = {
    id: 'ABCDEFGH',
    kind: 'share',
    name: 'Kept Share',
    link: 'http://localhost:8888/x',
    entries: []
  };
  const peer = {
    key: 'share:peer:ZZZZ2345',
    kind: 'share',
    name: 'Kept Peer',
    link: 'http://peer/x',
    id: 'ZZZZ2345'
  };
  const contents = { copy: jest.fn() };
  let panel: ShareFilesPanel;
  /** Answers every request but the manifest of a connected peer. */
  let server: Answer | null;
  let manifest: Answer;
  let debug: jest.SpyInstance;
  let error: jest.SpyInstance;

  const strip = () =>
    panel.node.querySelector<HTMLElement>('.jp-ShareFilesPanel-error')!;
  const rows = () =>
    panel.node.querySelector('.jp-ShareFilesPanel-body')!.textContent;
  const listed = () =>
    makeRequest.mock.calls.filter(([url]) => url.endsWith('api/shares')).length;
  const healthy = async (url: string) =>
    answer(200, {
      mode: 'standalone',
      shares: [share],
      requests: [],
      connections: [peer]
    })();

  beforeEach(async () => {
    server = null;
    manifest = answer(200, { ...peer, entries: [] });
    makeRequest.mockImplementation((url: string) =>
      url.endsWith('/manifest') ? manifest() : server ? server() : healthy(url)
    );
    debug = jest.spyOn(console, 'debug').mockImplementation(() => undefined);
    error = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    jest.spyOn(Notification, 'error').mockReturnValue('');
    panel = new ShareFilesPanel({
      serverSettings: SETTINGS,
      commands: new CommandRegistry(),
      settings: {
        enableShares: true,
        enableRequests: true,
        showHiddenFiles: false,
        tunnelAutostart: false,
        pollIntervalSeconds: 15,
        peerDownloadMaxGb: 10
      },
      contents: contents as any,
      docManager: {} as any,
      getCurrentDir: () => '',
      revealInFileBrowser: async () => undefined
    });
    await panel.refresh();
    expect(rows()).toContain('Kept Share');
    expect(rows()).toContain('Kept Peer');
  });

  afterEach(() => {
    jest.useRealTimers();
    panel.dispose();
  });

  it('ACC-PANEL-247-LOST-PLACE the strip stands between the filter field and the lists, hidden', () => {
    const order = Array.from(panel.node.children).map(el => el.className);
    expect(order.slice(0, 4)).toEqual([
      'jp-ShareFilesPanel-header',
      'jp-ShareFilesPanel-filterBox',
      'jp-ShareFilesPanel-error',
      'jp-ShareFilesPanel-body'
    ]);
    expect(strip().getAttribute('role')).toBe('status');
    expect(strip().hidden).toBe(true);
    expect(strip().textContent).toBe('');
  });

  it.each(LOSSES)(
    'ACC-PANEL-246-LOST-TEXT, ACC-PANEL-252-LOST-ROWS, DEF-PANEL-150-PAGE-WIPE %s',
    async (_name, loss) => {
      server = loss;
      await panel.refresh();
      expect(rows()).toContain('Kept Share');
      expect(rows()).toContain('Kept Peer');
      expect(strip().textContent).toBe(STRIP);
      expect(strip().hidden).toBe(false);
      expect(error).not.toHaveBeenCalled();
    }
  );

  it('ACC-PANEL-73, ACC-PANEL-74 a streak is logged once and its end once', async () => {
    debug.mockClear();
    server = failed;
    await panel.refresh();
    await panel.refresh();
    expect(debug).toHaveBeenCalledTimes(1);
    server = null;
    await panel.refresh();
    await panel.refresh();
    expect(debug).toHaveBeenCalledTimes(2);
  });

  it('ACC-PANEL-253-LOST-POLL an answered poll removes the strip while a peer does not answer', async () => {
    jest.useFakeTimers();
    Widget.attach(panel, document.body);
    server = failed;
    await jest.advanceTimersByTimeAsync(15000);
    expect(strip().textContent).toBe(STRIP);
    server = null;
    manifest = () => new Promise(() => undefined);
    await jest.advanceTimersByTimeAsync(15000);
    expect(strip().hidden).toBe(true);
    expect(strip().textContent).toBe('');
  });

  it('ACC-PANEL-253-LOST-POLL on a hub the poll runs while the lists fail and the stream stays open', async () => {
    jest.useFakeTimers();
    const socket = window.WebSocket;
    window.WebSocket = class {
      close(): void {
        /* nothing to close */
      }
    } as any;
    try {
      (panel as any)._state.info = { mode: 'hub' };
      // the mode stays: the info request fails with the lists
      server = failed;
      Widget.attach(panel, document.body);
      void panel.refresh();
      await jest.advanceTimersByTimeAsync(0);
      expect(strip().hidden).toBe(false);
      const before = listed();
      await jest.advanceTimersByTimeAsync(15000);
      expect(listed()).toBe(before + 1);
    } finally {
      window.WebSocket = socket;
    }
  });

  it.each([
    ['open', true],
    ['still connecting', false]
  ])(
    'ACC-PANEL-253-LOST-POLL, ACC-HUBM-136 on a hub with the change stream %s a loss shows the strip and the lists are read until an answer',
    async (_name, opens) => {
      jest.useFakeTimers();
      const socket = window.WebSocket;
      const streams: any[] = [];
      window.WebSocket = class {
        constructor() {
          streams.push(this);
        }
        close(): void {
          /* nothing to close */
        }
      } as any;
      try {
        const hub: Answer = answer(200, {
          mode: 'hub',
          shares: [share],
          requests: [],
          connections: [peer]
        });
        server = hub;
        Widget.attach(panel, document.body);
        void panel.refresh();
        await jest.advanceTimersByTimeAsync(0);
        expect(streams).toHaveLength(1);
        streams[0].onopen();
        await jest.advanceTimersByTimeAsync(1000);
        server = failed;
        manifest = failed;
        if (!opens) {
          streams[0].onclose();
        }
        await jest.advanceTimersByTimeAsync(30000);
        expect(strip().textContent).toBe(STRIP);
        expect(rows()).toContain('Kept Peer');
        expect(rows()).not.toContain('offline');
        expect(streams).toHaveLength(opens ? 1 : 2);
        let before = listed();
        await jest.advanceTimersByTimeAsync(60000);
        expect(listed()).toBe(before + 4);
        expect(strip().hidden).toBe(false);
        server = hub;
        manifest = answer(200, { ...peer, entries: [] });
        await jest.advanceTimersByTimeAsync(15000);
        expect(strip().hidden).toBe(true);
        before = listed();
        await jest.advanceTimersByTimeAsync(60000);
        expect(listed()).toBe(before);
      } finally {
        window.WebSocket = socket;
      }
    }
  );

  it('ACC-PANEL-254-LOST-CLICK a click on Refresh asks at once and an answer removes the strip', async () => {
    jest.useFakeTimers();
    const refresh = panel.node.querySelector<HTMLElement>(
      'button[title="Refresh"]'
    )!;
    server = failed;
    let before = listed();
    refresh.click();
    await jest.advanceTimersByTimeAsync(0);
    expect(listed()).toBe(before + 1);
    expect(strip().textContent).toBe(STRIP);
    server = null;
    before = listed();
    refresh.click();
    await jest.advanceTimersByTimeAsync(0);
    expect(listed()).toBe(before + 1);
    expect(strip().hidden).toBe(true);
  });

  it.each([
    ['answered', null],
    ['refused', answer(500, { error: 'disk is full' })]
  ])(
    'ACC-PANEL-255-LOST-LATE an older failure after a newer refresh was %s',
    async (_name, newer) => {
      let fail: (reason: Error) => void = () => undefined;
      server = () =>
        new Promise((_resolve, reject) => {
          fail = reject;
        });
      // the mode is read first; let that pass so the lists are what is held
      jest
        .spyOn(panel as any, '_syncLiveness')
        .mockImplementation(() => undefined);
      makeRequest.mockImplementationOnce(failed);
      const older = panel.refresh();
      await new Promise(resolve => setTimeout(resolve, 0));
      server = newer;
      await panel.refresh();
      expect(strip().hidden).toBe(true);
      debug.mockClear();
      fail(new TypeError('Failed to fetch'));
      await older;
      expect(strip().hidden).toBe(true);
      expect(debug).not.toHaveBeenCalled();
    }
  );

  it('ACC-PANEL-256-LOST-REFUSED a refusal removes the strip and goes to console.error', async () => {
    server = failed;
    await panel.refresh();
    expect(strip().hidden).toBe(false);
    server = answer(502, {
      error: 'could not reach the hub',
      reason: 'hub_unavailable'
    });
    await panel.refresh();
    expect(strip().hidden).toBe(true);
    expect(error).toHaveBeenCalledTimes(1);
  });

  it('ACC-PANEL-78 a peer that does not answer is not a lost connection', async () => {
    manifest = answer(502, { error: 'Could not reach the peer' });
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {
      /* the peer's own line */
    });
    await panel.refresh();
    expect(strip().hidden).toBe(true);
    expect(rows()).toContain('offline');
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('ACC-PANEL-259-LOST-ACTION an own action and a JupyterLab service say the same', async () => {
    server = answer(200, HTML);
    await panel.uploadToConnectionFlow(peer.key, ['a.txt']);
    expect(Notification.error).toHaveBeenLastCalledWith(
      `Could not upload: ${LOST}`,
      expect.anything()
    );
    contents.copy.mockRejectedValue(
      new ServerConnection.NetworkError(new TypeError('Failed to fetch'))
    );
    await (panel as any)._copyEntryToCurrentDir('a.txt', 'a.txt');
    expect(Notification.error).toHaveBeenLastCalledWith(
      `Could not copy: ${LOST}`,
      expect.anything()
    );
  });

  it('ACC-PANEL-259-LOST-ACTION Disconnect in the row menu reports its failure', async () => {
    server = failed;
    await (panel as any)._commands.execute('share-files-panel:disconnect', {
      key: peer.key
    });
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(Notification.error).toHaveBeenLastCalledWith(
      `Could not disconnect: ${LOST}`,
      expect.anything()
    );
  });
});
