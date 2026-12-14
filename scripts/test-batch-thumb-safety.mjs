import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const gallerySource = fs.readFileSync(new URL('../cmd/nas-photo/web/gallery.js', import.meta.url), 'utf8');
const runtimeSource = fs.readFileSync(new URL('../cmd/nas-photo/web/runtime.js', import.meta.url), 'utf8');
const swSource = fs.readFileSync(new URL('../cmd/nas-photo/web/sw.js', import.meta.url), 'utf8');

function createGallerySandbox({withIntersectionObserver = false} = {}) {
  let queryAllCalls = 0;
  const liveImgs = [];
  const observedTiles = [];
  let inFlightFetches = 0;
  let maxConcurrentFetches = 0;
  const fetchResolvers = [];

  class FakeIntersectionObserver {
    constructor(cb) {
      this.cb = cb;
    }
    observe(el) {
      observedTiles.push(el);
    }
    unobserve() {}
    disconnect() {}
  }

  const sandbox = {
    console,
    Map,
    Set,
    Uint8Array,
    Promise,
    TextDecoder,
    URLSearchParams,
    Blob: class FakeBlob { constructor(parts, opts) { this.parts = parts; this.opts = opts; } },
    ReadableStream: class FakeReadableStream {},
    URL: Object.assign(function FakeURL() {}, {
      createObjectURL: () => `blob:http://localhost/${Math.random().toString(36).slice(2)}`,
      revokeObjectURL: () => {},
    }),
    location: { protocol: 'http:' },
    state: { layout: 'square', thumbnailVersion: 0, items: [], nextOffset: -1 },
    window: {
      addEventListener: () => {},
      scrollY: 0,
      innerHeight: 800,
    },
    document: {
      querySelectorAll: selector => {
        if (selector === 'img[src^="blob:"]') {
          queryAllCalls += 1;
          return liveImgs;
        }
        return [];
      },
      body: { classList: { contains: () => false } },
      documentElement: { scrollHeight: 800 },
    },
    fetch: () => {
      inFlightFetches += 1;
      maxConcurrentFetches = Math.max(maxConcurrentFetches, inFlightFetches);
      return new Promise(resolve => {
        fetchResolvers.push(() => {
          inFlightFetches -= 1;
          resolve({ ok: false, body: null });
        });
      });
    },
    requestAnimationFrame: () => 0,
    cancelAnimationFrame: () => {},
    setTimeout,
    clearTimeout,
  };
  if (withIntersectionObserver) {
    sandbox.IntersectionObserver = FakeIntersectionObserver;
  }
  vm.createContext(sandbox);
  vm.runInContext(gallerySource, sandbox);
  return {
    sandbox,
    liveImgs,
    observedTiles,
    getQueryAllCalls: () => queryAllCalls,
    getMaxConcurrentFetches: () => maxConcurrentFetches,
    flushOneFetch: () => fetchResolvers.shift()?.(),
    pendingFetchCount: () => fetchResolvers.length,
  };
}

test('setBatchThumbCache avoids O(N^2) DOM scans when >2000 live blob URLs are connected', () => {
  const { sandbox, liveImgs, getQueryAllCalls } = createGallerySandbox();
  for (let i = 0; i < 3000; i += 1) {
    const url = `blob:http://localhost/tile-${i}`;
    liveImgs.push({ getAttribute: attr => (attr === 'src' ? url : null) });
    sandbox.setBatchThumbCache(`/api/media/${i}/thumbnail`, url);
  }
  assert.ok(getQueryAllCalls() < 100, `expected <100 DOM scans, got ${getQueryAllCalls()}`);
});

test('fetchBatchThumbnails caps concurrent batch streams and defers offscreen square tiles', async () => {
  const { sandbox, observedTiles, getMaxConcurrentFetches, flushOneFetch, pendingFetchCount } =
    createGallerySandbox({ withIntersectionObserver: true });

  const makeTile = (i, high) => {
    const img = {
      dataset: { batchThumbSrc: `/api/media/${i}/thumbnail` },
      getAttribute: attr => (attr === 'fetchpriority' && high ? 'high' : null),
    };
    return {
      isConnected: true,
      dataset: { id: `id-${i}` },
      querySelector: sel => (sel.includes('data-batch-thumb-src') ? img : img),
    };
  };

  const tiles = [];
  for (let i = 0; i < 300; i += 1) {
    tiles.push(makeTile(i, i < 16));
  }
  sandbox.fetchBatchThumbnails(tiles);
  await Promise.resolve();
  assert.equal(observedTiles.length, 284, 'non-high-priority square tiles should be observed lazily');
  assert.ok(getMaxConcurrentFetches() <= 3, `expected <=3 concurrent fetches, got ${getMaxConcurrentFetches()}`);

  // Also test enqueuing 300 tiles directly (e.g. river layout) respects concurrency cap of 3
  sandbox.enqueueBatchThumbTiles(observedTiles);
  await Promise.resolve();
  assert.ok(getMaxConcurrentFetches() <= 3, `expected <=3 concurrent fetches under load, got ${getMaxConcurrentFetches()}`);
  while (pendingFetchCount() > 0) {
    flushOneFetch();
    await new Promise(r => setTimeout(r, 0));
  }
});

test('runtime uses single delegated tooltip without MutationObserver over #app', () => {
  assert.doesNotMatch(runtimeSource, /new MutationObserver\s*\(\s*scheduleTooltipSystem\s*\)/);
  assert.match(runtimeSource, /document\.addEventListener\('pointerover'/);
});

test('service worker activates immediately and uses network-first for navigation', () => {
  assert.match(swSource, /self\.skipWaiting\(\)/);
  assert.match(swSource, /event\.request\.mode==='navigate'[\s\S]*await fetch\(event\.request\)/);
});
