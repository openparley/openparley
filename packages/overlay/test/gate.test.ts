import { beforeEach, describe, expect, test } from 'bun:test';
import { gateOpen, hashRequestsOverlay, memberKey, onProduction, readFlag, setFlag } from '../src/gate';

const SERVER = 'https://parley.example.com';

beforeEach(() => localStorage.clear());

test('always loads by default', () => {
  expect(gateOpen({})).toBe(true);
  expect(gateOpen({ launcher: 'always' }, '')).toBe(true);
});

test('#openparley=off is not mistaken for a thread link', () => {
  expect(hashRequestsOverlay('#openparley')).toBe(true);
  expect(hashRequestsOverlay('#parley=t.abc')).toBe(true);
  expect(hashRequestsOverlay('#tab=2&openparley')).toBe(true);
  expect(hashRequestsOverlay('#openparley=off')).toBe(false);
  expect(hashRequestsOverlay('#section-openparley')).toBe(false);
  expect(hashRequestsOverlay('')).toBe(false);
});

describe('auto', () => {
  test('stays off until switched on, then remembers until switched off', () => {
    expect(gateOpen({ launcher: 'auto' }, '')).toBe(false);
    expect(gateOpen({ launcher: 'auto' }, '#openparley')).toBe(true);
    expect(gateOpen({ launcher: 'auto' }, '')).toBe(true);
    expect(gateOpen({ launcher: 'auto' }, '#openparley=off')).toBe(false);
    expect(gateOpen({ launcher: 'auto' }, '')).toBe(false);
  });
});

describe('members', () => {
  const members = { launcher: 'members' as const, server: SERVER };

  test('loads nothing for ordinary visitors', () => {
    expect(gateOpen(members, '')).toBe(false);
    expect(gateOpen(members, '#pricing')).toBe(false);
  });

  test('#openparley loads it once but does not make the browser a member', () => {
    expect(gateOpen(members, '#openparley')).toBe(true);
    expect(gateOpen(members, '')).toBe(false);
  });

  test('a team thread link loads it', () => {
    expect(gateOpen(members, '#parley=t.abc123')).toBe(true);
  });

  test('loads on every visit after a sign-in, until #openparley=off', () => {
    setFlag(memberKey(SERVER), true);
    expect(gateOpen(members, '')).toBe(true);
    expect(gateOpen(members, '#openparley=off')).toBe(false);
    expect(readFlag(memberKey(SERVER))).toBe(false);
  });

  test('membership is per server and ignores trailing slashes', () => {
    setFlag(memberKey(`${SERVER}/`), true);
    expect(gateOpen(members, '')).toBe(true);
    expect(gateOpen({ launcher: 'members', server: 'https://other.example.com' }, '')).toBe(false);
  });

  test('never loads without a server', () => {
    expect(gateOpen({ launcher: 'members' }, '#openparley')).toBe(false);
  });
});

describe('production sites', () => {
  const entries = ['https://shop.example.com', 'https://*.prod.example.com'];

  test('match exactly or as a subdomain of a wildcard, with the same scheme and port', () => {
    expect(onProduction(entries, 'https://shop.example.com')).toBe(true);
    expect(onProduction(entries, 'https://eu.prod.example.com')).toBe(true);
    expect(onProduction(entries, 'https://a.b.prod.example.com')).toBe(true);
  });

  test('everything else is not production: local dev, previews, look-alikes', () => {
    expect(onProduction(entries, 'http://localhost:5173')).toBe(false);
    expect(onProduction(entries, 'https://feature-x.preview.example.com')).toBe(false);
    expect(onProduction(entries, 'http://shop.example.com')).toBe(false);
    expect(onProduction(entries, 'https://shop.example.com:8443')).toBe(false);
    expect(onProduction(entries, 'https://prod.example.com')).toBe(false);
    expect(onProduction(entries, 'https://evilprod.example.com')).toBe(false);
    expect(onProduction(entries, 'http://eu.prod.example.com')).toBe(false);
    expect(onProduction(['https://*.prod.example.com:8443'], 'https://eu.prod.example.com:8443')).toBe(true);
    expect(onProduction(['https://*.prod.example.com:8443'], 'https://eu.prod.example.com')).toBe(false);
    expect(onProduction([], 'https://shop.example.com')).toBe(false);
  });
});
