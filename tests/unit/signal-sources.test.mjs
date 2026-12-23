import { test } from 'node:test';
import assert from 'node:assert/strict';
import GLib from 'gi://GLib';
import { makeSelf } from '../helpers.mjs';

function withFakeSources(fn) {
  const orig = { timeout_add: GLib.timeout_add, idle_add: GLib.idle_add, source_remove: GLib.source_remove };
  let next = 100;
  const callbacks = new Map();
  const removed = [];
  GLib.timeout_add = (_priority, _ms, cb) => { const id = next++; callbacks.set(id, cb); return id; };
  GLib.idle_add = (_priority, cb) => { const id = next++; callbacks.set(id, cb); return id; };
  GLib.source_remove = (id) => { removed.push(id); return true; };
  try {
    return fn({ callbacks, removed });
  } finally {
    GLib.timeout_add = orig.timeout_add;
    GLib.idle_add = orig.idle_add;
    GLib.source_remove = orig.source_remove;
  }
}

test('Signals: removeSource untracks once and removeAllSources drains the set', () => {
  withFakeSources(({ removed }) => {
    const self = makeSelf();
    const t1 = self.signals.addTimeout(50, () => GLib.SOURCE_REMOVE);
    const i1 = self.signals.addIdle(() => GLib.SOURCE_CONTINUE);
    const t2 = self.signals.addTimeout(75, () => GLib.SOURCE_CONTINUE);
    assert.deepEqual([...self._sourceIds].sort((a, b) => a - b), [t1, i1, t2].sort((a, b) => a - b));

    self.signals.removeSource(t2);
    self.signals.removeSource(t2);
    assert.deepEqual(removed, [t2]);
    assert.equal(self._sourceIds.has(t2), false);

    self.signals.removeAllSources();
    assert.deepEqual(removed.sort((a, b) => a - b), [t1, i1, t2].sort((a, b) => a - b));
    assert.equal(self._sourceIds.size, 0);
  });
});

test('Signals: one-shot callbacks auto-untrack when they return SOURCE_REMOVE', () => {
  withFakeSources(({ callbacks, removed }) => {
    const self = makeSelf();
    const id = self.signals.addTimeout(10, () => GLib.SOURCE_REMOVE);
    assert.equal(self._sourceIds.has(id), true);
    assert.equal(callbacks.get(id)(), GLib.SOURCE_REMOVE);
    assert.equal(self._sourceIds.has(id), false);
    self.signals.removeSource(id);
    assert.deepEqual(removed, []);
  });
});

test('Signals: repeating callbacks stay tracked until removed', () => {
  withFakeSources(({ callbacks, removed }) => {
    const self = makeSelf();
    const id = self.signals.addTimeout(10, () => GLib.SOURCE_CONTINUE);
    assert.equal(callbacks.get(id)(), GLib.SOURCE_CONTINUE);
    assert.equal(self._sourceIds.has(id), true);
    self.signals.removeSource(id);
    assert.deepEqual(removed, [id]);
    assert.equal(self._sourceIds.size, 0);
  });
});

test('Signals: an id the tracker does not hold is never removed', () => {
  withFakeSources(({ removed }) => {
    const self = makeSelf();
    self.signals.removeSource(0);
    self.signals.removeSource(4242);
    self.signals.removeSource({ token: 'a signal connection' });
    assert.deepEqual(removed, []);
  });
});

test('Signals: a callback that throws is untracked, as GLib drops it', () => {
  withFakeSources(({ callbacks, removed }) => {
    const self = makeSelf();
    for (const add of [cb => self.signals.addTimeout(10, cb), cb => self.signals.addIdle(cb)]) {
      const id = add(() => { throw new Error('boom'); });
      assert.throws(() => callbacks.get(id)(), /boom/);
      assert.equal(self._sourceIds.has(id), false);
    }
    assert.deepEqual(removed, []);
  });
});

test('Signals: a source removed while the set drains is removed once', () => {
  withFakeSources(({ removed }) => {
    const self = makeSelf();
    const a = self.signals.addTimeout(1, () => true), b = self.signals.addTimeout(1, () => true);
    const real = GLib.source_remove;
    GLib.source_remove = (id) => { real(id); self.signals.removeSource(b); return true; };
    self.signals.removeAllSources();
    assert.deepEqual(removed, [a, b]);
  });
});

test('shutdown removes every timer, the per-window ones too', () => {
  withFakeSources(({ callbacks, removed }) => {
    const self = makeSelf({ enabled: true }, { _shuttingDown: false });
    const win = {};
    win._plaidInvisibleTimer = self.signals.addTimeout(2500, () => false);
    win._plaidSettlePollId = self.signals.addTimeout(400, () => true);
    self._backgroundAppKeepAliveId = self.signals.addTimeout(3600000, () => true);
    self.signals.scheduleBorders();
    self.signals.scheduleRetile({});
    self.signals.onShellShutdown();
    assert.deepEqual(removed.sort((a, b) => a - b), [...callbacks.keys()]);
    assert.equal(callbacks.size, 5);
    assert.equal(self._sourceIds.size, 0);
  });
});
