import assert from 'node:assert/strict';
import test from 'node:test';
import { autoReplyAdmissionCode } from '../src/auto-reply-enqueue-gate.js';
import { MemoryStore } from '../src/store-memory.js';

const enabledAt = '2026-12-13T01:00:00.000Z';

test('auto reply admission keeps messages before enable out of the queue', () => {
  assert.equal(autoReplyAdmissionCode({ enabled: false, messageAt: '2026-12-13T02:00:00.000Z', productAutoReplyEnabled: true }), 'AUTO_REPLY_DISABLED');
  assert.equal(autoReplyAdmissionCode({ enabled: true, enabledAt, messageAt: '2026-12-13T00:59:00.000Z', productAutoReplyEnabled: true }), 'AUTO_REPLY_BEFORE_ENABLE');
  assert.equal(autoReplyAdmissionCode({ enabled: true, enabledAt, messageAt: enabledAt, productAutoReplyEnabled: true }), undefined);
  assert.equal(autoReplyAdmissionCode({ enabled: true, enabledAt, messageAt: '2026-12-13T01:01:00.000Z', productAutoReplyEnabled: false }), 'PRODUCT_AUTO_REPLY_DISABLED');
  assert.equal(autoReplyAdmissionCode({ enabled: true, messageAt: '2020-01-01T00:00:00.000Z', productAutoReplyEnabled: true }), undefined);
});

test('product auto reply switch survives catalog sync', async () => {
  const store = new MemoryStore();
  const admin = await store.createAdmin({ email: 'product-auto-reply@example.com', passwordHash: 'hash', displayName: 'Product Auto Reply' });
  const account = await store.createAccount({ adminId: admin.id, platform: 'xianyu', sellerRef: 'product-auto-reply-seller' });
  const created = await store.createProduct({ adminId: admin.id, accountId: account.id, externalProductRef: 'item-idle', title: '闲置相机' });
  assert.equal(created.autoReplyEnabled, true);
  const disabled = await store.updateProduct({ adminId: admin.id, productId: created.id, expectedConfigVersion: created.configVersion, patch: { autoReplyEnabled: false } });
  assert.equal(disabled?.autoReplyEnabled, false);
  const synced = await store.upsertExternalProduct({
    adminId: admin.id,
    accountId: account.id,
    syncedAt: '2026-12-13T01:00:00.000Z',
    item: { externalProductRef: 'item-idle', title: '闲置相机', imageUrls: [], attributes: {}, sourcePayloadDigest: 'digest' },
  });
  assert.equal(synced.product.autoReplyEnabled, false);
  assert.equal(await store.findProductAutoReplyEnabled(admin.id, account.id, 'item-idle'), false);
  assert.equal(await store.findProductAutoReplyEnabled(admin.id, account.id, 'missing-item'), true);
});
