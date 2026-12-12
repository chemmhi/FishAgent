import assert from 'node:assert/strict';
import test from 'node:test';
import { autoReplyAdmissionCode } from '../src/auto-reply-enqueue-gate.js';
import { MemoryStore } from '../src/store-memory.js';
import { ProductService } from '../src/services.js';

const enabledAt = '2026-12-13T01:00:00.000Z';
const productEnabledAt = '2026-12-13T02:00:00.000Z';

test('auto reply admission keeps messages before enable out of the queue', () => {
  assert.equal(autoReplyAdmissionCode({ enabled: false, messageAt: '2026-12-13T02:00:00.000Z', productAutoReplyEnabled: true }), 'AUTO_REPLY_DISABLED');
  assert.equal(autoReplyAdmissionCode({ enabled: true, enabledAt, messageAt: '2026-12-13T00:59:00.000Z', productAutoReplyEnabled: true }), 'AUTO_REPLY_BEFORE_ENABLE');
  assert.equal(autoReplyAdmissionCode({ enabled: true, enabledAt, messageAt: enabledAt, productAutoReplyEnabled: true }), undefined);
  assert.equal(autoReplyAdmissionCode({ enabled: true, enabledAt, messageAt: '2026-12-13T01:01:00.000Z', productAutoReplyEnabled: false }), 'PRODUCT_AUTO_REPLY_DISABLED');
  assert.equal(autoReplyAdmissionCode({ enabled: true, messageAt: '2020-01-01T00:00:00.000Z', productAutoReplyEnabled: true }), undefined);
  assert.equal(autoReplyAdmissionCode({ enabled: true, enabledAt, productAutoReplyEnabledAt: productEnabledAt, messageAt: '2026-12-13T01:30:00.000Z', productAutoReplyEnabled: true }), 'PRODUCT_AUTO_REPLY_BEFORE_ENABLE');
  assert.equal(autoReplyAdmissionCode({ enabled: true, enabledAt, productAutoReplyEnabledAt: productEnabledAt, messageAt: productEnabledAt, productAutoReplyEnabled: true }), undefined);
  assert.equal(autoReplyAdmissionCode({ enabled: true, enabledAt: productEnabledAt, productAutoReplyEnabledAt: enabledAt, messageAt: '2026-12-13T01:30:00.000Z', productAutoReplyEnabled: true }), 'AUTO_REPLY_BEFORE_ENABLE');
});

test('product auto reply switch records its own enable time and survives catalog sync', async () => {
  const store = new MemoryStore();
  const admin = await store.createAdmin({ email: 'product-auto-reply@example.com', passwordHash: 'hash', displayName: 'Product Auto Reply' });
  const account = await store.createAccount({ adminId: admin.id, platform: 'xianyu', sellerRef: 'product-auto-reply-seller' });
  const products = new ProductService(store, async () => 'audit');
  const created = await store.upsertExternalProduct({
    adminId: admin.id,
    accountId: account.id,
    syncedAt: '2026-12-13T01:00:00.000Z',
    item: { externalProductRef: 'item-idle', title: '闲置相机', imageUrls: [], attributes: {}, sourcePayloadDigest: 'digest' },
  });
  assert.equal(created.product.autoReplyEnabled, true);
  assert.equal(created.product.autoReplyEnabledAt, '2026-12-13T01:00:00.000Z');
  const disabled = await products.update({ adminId: admin.id, productId: created.product.id, accountId: account.id, expectedConfigVersion: created.product.configVersion, patch: { autoReplyEnabled: false, autoReplyEnabledAt: '2000-01-01T00:00:00.000Z' }, requestId: 'req-off', traceId: 'trace-off' });
  assert.equal(disabled.autoReplyEnabled, false);
  assert.equal(disabled.autoReplyEnabledAt, undefined);
  const syncedOff = await store.upsertExternalProduct({
    adminId: admin.id,
    accountId: account.id,
    syncedAt: '2026-12-13T01:30:00.000Z',
    item: { externalProductRef: 'item-idle', title: '闲置相机', imageUrls: [], attributes: {}, sourcePayloadDigest: 'digest-2' },
  });
  assert.equal(syncedOff.action, 'updated');
  assert.equal(syncedOff.product.autoReplyEnabled, false);
  assert.equal(syncedOff.product.autoReplyEnabledAt, undefined);
  assert.deepEqual(await store.findProductAutoReplyEnabled(admin.id, account.id, 'item-idle'), { enabled: false });
  assert.deepEqual(await store.findProductAutoReplyEnabled(admin.id, account.id, 'missing-item'), { enabled: true });
  const enabled = await products.update({ adminId: admin.id, productId: created.product.id, accountId: account.id, expectedConfigVersion: syncedOff.product.configVersion, patch: { autoReplyEnabled: true, autoReplyEnabledAt: '2000-01-01T00:00:00.000Z' }, requestId: 'req-on', traceId: 'trace-on' });
  assert.equal(enabled.autoReplyEnabled, true);
  assert.notEqual(enabled.autoReplyEnabledAt, '2000-01-01T00:00:00.000Z');
  assert.notEqual(enabled.autoReplyEnabledAt, created.product.autoReplyEnabledAt);
  assert.ok(enabled.autoReplyEnabledAt && Math.abs(Date.parse(enabled.autoReplyEnabledAt) - Date.now()) < 60_000);
  const syncedOn = await store.upsertExternalProduct({
    adminId: admin.id,
    accountId: account.id,
    syncedAt: '2026-12-13T03:00:00.000Z',
    item: { externalProductRef: 'item-idle', title: '闲置相机', imageUrls: [], attributes: {}, sourcePayloadDigest: 'digest-3' },
  });
  assert.equal(syncedOn.product.autoReplyEnabledAt, enabled.autoReplyEnabledAt);
  assert.deepEqual(await store.findProductAutoReplyEnabled(admin.id, account.id, 'item-idle'), { enabled: true, enabledAt: enabled.autoReplyEnabledAt });
});
