import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { isPublicFetchUrl, isSafeImageUrl, isSafeLinkUrl } from '../src/url-safety';

describe('isPublicFetchUrl', () => {
  test('allows public http(s) destinations', () => {
    for (const url of [
      'https://example.com/page',
      'http://sub.example.co.uk/a?b=1',
      'https://8.8.8.8/resolve',
      'https://[2606:4700:4700::1111]/dns',
      'https://172.217.14.206/img.png',
      'https://[3fff:1000::1]/',
      // Globally reachable exceptions inside special-purpose aggregates.
      'https://[2001:1::1]/',
      'https://[2001:1::2]/',
      'https://[2001:3::1]/',
      'https://[2001:4:112::1]/',
      'http://192.0.0.9/',
      'http://192.0.0.10/',
      // 6to4 embedding a public IPv4.
      'http://[2002:0808:0808::1]/',
    ]) {
      assert.equal(isPublicFetchUrl(url), true, url);
    }
  });

  test('rejects loopback, private, link-local and reserved destinations', () => {
    for (const url of [
      'http://localhost/admin',
      'http://localhost:8080/',
      'http://127.0.0.1/',
      'http://2130706433/', // decimal 127.0.0.1
      'http://0x7f000001/', // hex 127.0.0.1
      'http://10.0.0.5/',
      'http://172.16.0.1/',
      'http://172.31.255.255/',
      'http://192.168.1.1/',
      'http://169.254.169.254/latest/meta-data/',
      'http://100.64.0.1/',
      'http://0.0.0.0/',
      'http://[::1]/',
      'http://[::ffff:127.0.0.1]/',
      'http://[fe80::1]/',
      'http://[fd00::1]/',
      'http://192.0.2.1/',
      'http://198.51.100.1/',
      'http://203.0.113.1/',
      'http://[2001:db8::1]/',
      'http://[64:ff9b::a00:1]/',
      'http://[3fff::1]/',
      'http://[3fff:0fff::1]/',
      'http://[5f00::1]/',
      'http://192.88.99.1/',
      'http://192.88.99.2/',
      'http://192.0.0.1/',
      'http://[2001:10::1]/',
      'http://[2001:100::1]/',
      'http://[2001:20::1]/',
      'http://[2002:0a00:0001::1]/',
      'http://[2002:7f00:0001::1]/',
      'https://router.home.arpa/',
      'https://home.arpa/',
      'http://printer/',
      'http://intranet/',
      'http://printer.local/',
      'http://nas.internal/',
      'http://router.lan/',
    ]) {
      assert.equal(isPublicFetchUrl(url), false, url);
    }
  });

  test('rejects non-http schemes, credentials and unparseable input', () => {
    for (const url of [
      'file:///etc/passwd',
      'javascript:alert(1)',
      'data:text/html,hi',
      'ftp://example.com/file',
      'https://user:pass@example.com/',
      'not a url',
      '',
    ]) {
      assert.equal(isPublicFetchUrl(url), false, url);
    }
  });
});

describe('generated-HTML URL policy', () => {
  test('isSafeLinkUrl allows only http/https/mailto/tel and relative refs', () => {
    for (const url of [
      'https://example.com',
      'http://example.com',
      'mailto:a@example.com',
      'tel:+123',
      'notes/page.md',
      '#heading',
      '/absolute/path',
    ]) {
      assert.equal(isSafeLinkUrl(url), true, url);
    }
    for (const url of [
      'javascript:alert(1)',
      'JaVaScRiPt:alert(1)',
      ' javascript:alert(1)',
      'java\tscript:alert(1)',
      '&#106;avascript:alert(1)',
      '&#x6A;avascript:alert(1)',
      'data:text/html;base64,PHNjcmlwdD4=',
      'vbscript:msgbox',
      'file:///etc/passwd',
      'blob:https://example.com/id',
      'about:blank',
      '',
      // Protocol-relative references resolve to a network destination.
      '//127.0.0.1/admin',
      '//example.com/page',
      '\\\\evil.example/x',
      '/\\evil.example/x',
    ]) {
      assert.equal(isSafeLinkUrl(url), false, url);
    }
  });

  test('isSafeImageUrl allows http(s), relative and raster data images only', () => {
    for (const url of [
      'https://example.com/p.png',
      'images/p.png',
      'data:image/png;base64,iVBORw0KGgo=',
      'data:image/jpeg;base64,/9j/4AAQ',
    ]) {
      assert.equal(isSafeImageUrl(url), true, url);
    }
    for (const url of [
      'data:image/svg+xml;base64,PHN2Zz4=',
      'data:text/html;base64,PHNjcmlwdD4=',
      'javascript:alert(1)',
      'file:///tmp/p.png',
      '',
      '//127.0.0.1/admin.png',
      '//example.com/p.png',
    ]) {
      assert.equal(isSafeImageUrl(url), false, url);
    }
  });

  test('out-of-range numeric entities fail closed without throwing', () => {
    for (const url of ['&#x110000;avascript:alert(1)', '&#1114112;javascript:alert(1)']) {
      assert.doesNotThrow(() => isSafeLinkUrl(url));
      assert.equal(isSafeLinkUrl(url), false, url);
      assert.doesNotThrow(() => isSafeImageUrl(url));
      assert.equal(isSafeImageUrl(url), false, url);
    }
  });
});
