/** CDP debug output must not carry credentials. */
import { describe, expect, spyOn, test } from 'bun:test';
import { createCDPClientFromTransport, redactCdpMessage } from '../../src/cdp/client.ts';

const R = '[REDACTED]';

/** Every secret in the fixtures contains this marker, so one check covers the whole message. */
const SECRET = 'hunter2';

const cases: Array<{ name: string; input: Record<string, unknown>; output: object }> = [
  {
    name: 'Storage.getCookies response',
    input: { id: 7, result: { cookies: [{ name: 'sid', value: SECRET, domain: 'example.com' }] } },
    output: { id: 7, result: { cookies: [{ name: 'sid', value: R, domain: 'example.com' }] } },
  },
  {
    name: 'Storage.setCookies',
    input: {
      method: 'Storage.setCookies',
      params: {
        cookies: [{ name: 'a', value: SECRET, url: `https://a.example/?token=${SECRET}` }],
      },
    },
    output: {
      method: 'Storage.setCookies',
      params: { cookies: [{ name: 'a', value: R, url: `https://a.example/?token=${R}` }] },
    },
  },
  {
    name: 'Network.setCookie',
    input: {
      method: 'Network.setCookie',
      params: { name: 'a', value: SECRET, url: 'https://example.com' },
    },
    output: {
      method: 'Network.setCookie',
      params: { name: 'a', value: R, url: 'https://example.com' },
    },
  },
  {
    name: 'caller-set headers, whatever their names',
    input: {
      method: 'Network.setExtraHTTPHeaders',
      params: {
        headers: { Authorization: SECRET, 'CF-Access-Client-Secret': SECRET, Accept: SECRET },
      },
    },
    output: {
      method: 'Network.setExtraHTTPHeaders',
      params: { headers: { Authorization: R, 'CF-Access-Client-Secret': R, Accept: R } },
    },
  },
  {
    name: 'requestWillBeSentExtraInfo',
    input: {
      method: 'Network.requestWillBeSentExtraInfo',
      params: {
        requestId: '1',
        associatedCookies: [
          { blockedReasons: ['SameSiteLax'], cookie: { name: 'a', value: SECRET } },
        ],
        headers: {
          ':path': `/callback?page=2&access_token=${SECRET}`,
          'User-Agent': 'Chrome',
          authorization: SECRET,
          Cookie: SECRET,
          'Proxy-Authorization': SECRET,
          'X-Team-Pass': SECRET,
          'Content-API-Key': SECRET,
        },
      },
    },
    output: {
      method: 'Network.requestWillBeSentExtraInfo',
      params: {
        requestId: '1',
        associatedCookies: [{ blockedReasons: ['SameSiteLax'], cookie: { name: 'a', value: R } }],
        headers: {
          ':path': `/callback?page=2&access_token=${R}`,
          'User-Agent': 'Chrome',
          authorization: R,
          Cookie: R,
          'Proxy-Authorization': R,
          'X-Team-Pass': R,
          'Content-API-Key': R,
        },
      },
    },
  },
  {
    name: 'responseReceivedExtraInfo',
    input: {
      method: 'Network.responseReceivedExtraInfo',
      params: {
        statusCode: 302,
        headers: { 'Set-Cookie': SECRET, 'Content-Type': 'text/html' },
        headersText: `HTTP/1.1 302\r\nSet-Cookie: ${SECRET}`,
        blockedCookies: [{ cookieLine: SECRET, cookie: { name: 'a', value: SECRET } }],
        exemptedCookies: [{ cookieLine: SECRET, cookie: { name: 'b', value: SECRET } }],
      },
    },
    output: {
      method: 'Network.responseReceivedExtraInfo',
      params: {
        statusCode: 302,
        headers: { 'Set-Cookie': R, 'Content-Type': 'text/html' },
        headersText: R,
        blockedCookies: [{ cookieLine: R, cookie: { name: 'a', value: R } }],
        exemptedCookies: [{ cookieLine: R, cookie: { name: 'b', value: R } }],
      },
    },
  },
  {
    name: 'nested request and response headers, and form credentials',
    input: {
      method: 'Network.requestWillBeSent',
      params: {
        request: {
          url: `https://user:${SECRET}@example.com/login?q=shoes&token=${SECRET}`,
          method: 'POST',
          headers: { Authorization: SECRET, Accept: '*/*' },
          postData: `password=${SECRET}`,
          postDataEntries: [{ bytes: SECRET }],
        },
        redirectResponse: {
          status: 307,
          headers: { Location: `/next#id_token=${SECRET}` },
          requestHeaders: { Cookie: SECRET },
          requestHeadersText: `Cookie: ${SECRET}`,
        },
      },
    },
    output: {
      method: 'Network.requestWillBeSent',
      params: {
        request: {
          url: `https://${R}@example.com/login?q=shoes&token=${R}`,
          method: 'POST',
          headers: { Authorization: R, Accept: '*/*' },
          postData: R,
          postDataEntries: R,
        },
        redirectResponse: {
          status: 307,
          headers: { Location: `/next#id_token=${R}` },
          requestHeaders: { Cookie: R },
          requestHeadersText: R,
        },
      },
    },
  },
  {
    name: 'WebSocket handshake',
    input: {
      method: 'Network.webSocketWillSendHandshakeRequest',
      params: { request: { headers: { 'Sec-WebSocket-Protocol': SECRET, Host: 'example.com' } } },
    },
    output: {
      method: 'Network.webSocketWillSendHandshakeRequest',
      params: { request: { headers: { 'Sec-WebSocket-Protocol': R, Host: 'example.com' } } },
    },
  },
  {
    name: 'Fetch.continueRequest header entries and body',
    input: {
      method: 'Fetch.continueRequest',
      params: {
        headers: [
          { name: 'Authorization', value: SECRET },
          { name: 'Accept', value: '*/*' },
        ],
        postData: SECRET,
      },
    },
    output: {
      method: 'Fetch.continueRequest',
      params: {
        headers: [
          { name: 'Authorization', value: R },
          { name: 'Accept', value: '*/*' },
        ],
        postData: R,
      },
    },
  },
  {
    name: 'Fetch.fulfillRequest response headers',
    input: {
      method: 'Fetch.fulfillRequest',
      params: {
        responseHeaders: [{ name: 'Set-Cookie', value: SECRET }],
        binaryResponseHeaders: SECRET,
      },
    },
    output: {
      method: 'Fetch.fulfillRequest',
      params: { responseHeaders: [{ name: 'Set-Cookie', value: R }], binaryResponseHeaders: R },
    },
  },
  {
    name: 'Fetch.continueWithAuth',
    input: {
      method: 'Fetch.continueWithAuth',
      params: {
        authChallengeResponse: {
          response: 'ProvideCredentials',
          username: SECRET,
          password: SECRET,
        },
      },
    },
    output: {
      method: 'Fetch.continueWithAuth',
      params: {
        authChallengeResponse: { response: 'ProvideCredentials', username: R, password: R },
      },
    },
  },
  {
    name: 'Network.loadNetworkResource response',
    input: { id: 9, result: { resource: { success: true, headers: { 'Set-Cookie': SECRET } } } },
    output: { id: 9, result: { resource: { success: true, headers: { 'Set-Cookie': R } } } },
  },
  {
    name: 'provider WebSocket URL and URL-encoded redirect',
    input: {
      method: 'Page.navigate',
      params: {
        url: `wss://connect.example/?api%4Bey=${SECRET}&region=eu&access%5Ftoken=${SECRET}`,
        referrer: `https://idp.example/?next=https%3A%2F%2Fapp.example%3Fcode%3D${SECRET}`,
      },
    },
    output: {
      method: 'Page.navigate',
      params: {
        url: `wss://connect.example/?api%4Bey=${R}&region=eu&access%5Ftoken=${R}`,
        referrer: `https://idp.example/?next=https%3A%2F%2Fapp.example%3Fcode%3D${R}`,
      },
    },
  },
  {
    name: 'typed text',
    input: { method: 'Input.insertText', params: { text: SECRET, password: SECRET } },
    output: {
      method: 'Input.insertText',
      params: { text: '[REDACTED: 7 characters]', password: R },
    },
  },
  {
    name: 'typed character',
    input: {
      method: 'Input.dispatchKeyEvent',
      params: {
        type: 'keyDown',
        key: 'h',
        code: 'KeyH',
        windowsVirtualKeyCode: 72,
        modifiers: 8,
        text: 'h',
        unmodifiedText: 'h',
      },
    },
    output: {
      method: 'Input.dispatchKeyEvent',
      params: {
        type: 'keyDown',
        key: '[REDACTED: 1 characters]',
        code: R,
        windowsVirtualKeyCode: R,
        modifiers: 8,
        text: '[REDACTED: 1 characters]',
        unmodifiedText: '[REDACTED: 1 characters]',
      },
    },
  },
  {
    name: 'named key',
    input: {
      method: 'Input.dispatchKeyEvent',
      params: {
        type: 'keyDown',
        key: 'Enter',
        code: 'Enter',
        windowsVirtualKeyCode: 13,
        password: SECRET,
      },
    },
    output: {
      method: 'Input.dispatchKeyEvent',
      params: {
        type: 'keyDown',
        key: 'Enter',
        code: 'Enter',
        windowsVirtualKeyCode: 13,
        password: R,
      },
    },
  },
  {
    name: 'script arguments',
    input: {
      method: 'Runtime.callFunctionOn',
      params: {
        objectId: '1.2.3',
        functionDeclaration: 'function(val) { this.value = val; }',
        arguments: [
          { value: SECRET },
          { value: [SECRET, 3, { text: SECRET, password: 1234, postData: [104] }] },
          { objectId: '1.2.4' },
        ],
      },
    },
    output: {
      method: 'Runtime.callFunctionOn',
      params: {
        objectId: '1.2.3',
        functionDeclaration: 'function(val) { this.value = val; }',
        arguments: [
          { value: '[REDACTED: 7 characters]' },
          {
            value: [
              '[REDACTED: 7 characters]',
              3,
              {
                text: '[REDACTED: 7 characters]',
                password: '[REDACTED: 10 characters]',
                postData: '[REDACTED: 10 characters]',
              },
            ],
          },
          { objectId: '1.2.4' },
        ],
      },
    },
  },
];

describe('redactCdpMessage', () => {
  test.each([
    [`//user:${SECRET}@example.com/`, `//${R}@example.com/`],
    [`//a%40b.example:${SECRET}@example.com/`, `//${R}@example.com/`],
    [`//o'neil:${SECRET.repeat(100)}@example.com/`, `//${R}@example.com/`],
    [`/?next=https%3A%2F%2Fuser%3A${SECRET}%40a.example`, `/?next=https%3A%2F%2F${R}%40a.example`],
    [`/?token==${SECRET}`, `/?token=${R}`],
    [`/?next=%2F%23%2Fcb%3Fcode%3D${SECRET}`, `/?next=%2F%23%2Fcb%3Fcode%3D${R}`],
  ])('masks the secret in %s', (url, expected) => {
    expect(redactCdpMessage({ params: { url } })).toEqual({ params: { url: expected } });
  });

  test('masks what a recorder script reports', () => {
    const event = (payload: string) => ({
      method: 'Runtime.bindingCalled',
      params: { name: 'recorder', payload },
    });
    expect(redactCdpMessage(event(SECRET))).toEqual(event('[REDACTED: 7 characters]'));
  });

  test.each(cases)('$name', ({ input, output }) => {
    const before = structuredClone(input);
    expect(redactCdpMessage(input)).toEqual(output as Record<string, unknown>);
    expect(input).toEqual(before);
  });

  test('messages without credentials pass through unchanged', () => {
    const msg = {
      id: 10,
      method: 'Page.navigate',
      params: { url: 'https://example.com/search?q=shoes&author=ann', transitionType: 'typed' },
    };
    expect(redactCdpMessage(msg)).toEqual(msg);
  });
});

test.each([
  ['Runtime.callFunctionOn', SECRET, '[REDACTED: 7 characters]'],
  [
    'Runtime.callFunctionOn',
    { value: SECRET, selectionStart: 7 },
    { value: '[REDACTED: 7 characters]', selectionStart: 7 },
  ],
  [
    'Runtime.evaluate',
    [{ type: 'password', value: SECRET, placeholder: `/?token=${SECRET}` }],
    [{ type: 'password', value: '[REDACTED: 7 characters]', placeholder: `/?token=${R}` }],
  ],
  ['Runtime.evaluate', 'Page title', 'Page title'],
])('a %s reply masks a field value that the script read', (method, value, expected) => {
  const reply = (result: unknown) => ({
    id: 3,
    result: { result: { type: 'any', value: result } },
  });
  expect(redactCdpMessage(reply(value), method)).toEqual(reply(expected));
});

test('CDP client debug output is redacted in both directions', async () => {
  let receive: (raw: string) => void = () => {};
  let fail: (error: Error) => void = () => {};
  let replyResult: unknown = { cookies: [{ name: 'sid', value: SECRET }] };
  const log = spyOn(console, 'debug').mockImplementation(() => {});
  const error = spyOn(console, 'error').mockImplementation(() => {});
  try {
    const cdp = createCDPClientFromTransport(
      {
        send: (raw) => {
          const { id } = JSON.parse(raw) as { id: number };
          receive(JSON.stringify({ id, result: replyResult }));
        },
        close: async () => {},
        onMessage: (handler) => {
          receive = handler;
        },
        onClose: () => {},
        onError: (handler) => {
          fail = handler;
        },
      },
      { debug: true }
    );

    const result = await cdp.send('Network.setExtraHTTPHeaders', { headers: { 'X-Any': SECRET } });
    replyResult = { result: { type: 'string', value: SECRET } };
    await cdp.send('Runtime.callFunctionOn', { arguments: [{ value: SECRET }] });
    replyResult = { result: { type: 'string', value: 'Page title' } };
    await cdp.send('Runtime.evaluate', { expression: 'document.title' });
    // A reply that arrives after its request timed out.
    receive(JSON.stringify({ id: 999, result: { result: { type: 'string', value: SECRET } } }));
    receive(`["${SECRET}"]`);
    receive(`{"params":"${SECRET}"}`);
    // An unreadable line ends the connection, so it comes last.
    receive(`{"method":"broken","params":"${SECRET}`);
    fail(new Error(`cannot reach wss://connect.example/?apiKey=${SECRET}`));

    expect(result).toEqual({ cookies: [{ name: 'sid', value: SECRET }] });
    const output = [...log.mock.calls, ...error.mock.calls].flat().join('\n');
    expect(output).toContain('Network.setExtraHTTPHeaders');
    expect(output).toContain('X-Any');
    expect(output).toContain('sid');
    expect(output).toContain('Page title');
    expect(output).toContain('Ignoring invalid message shape');
    expect(output).toContain('received a message that is not valid JSON');
    expect(output).toContain('cannot reach wss://connect.example/');
    expect(output).not.toContain(SECRET);
  } finally {
    log.mockRestore();
    error.mockRestore();
  }
});
