import assert from 'node:assert/strict';
import test from 'node:test';
import { parseSkuSpec } from '../src/coupon-delivery.js';
import { mapXianyuOrder, mapXianyuOrderPage } from '../src/xianyu-order-mapper.js';

function liveOrder(itemVO: Record<string, unknown>, overrides: Record<string, unknown> = {}) {
  return {
    commonData: {
      orderId: 'X-LIVE-1',
      itemId: '1110569356643',
      itemTitle: '测试一下',
      orderStatus: '待发货',
      inRefund: 'false',
    },
    buyerInfoVO: { buyerId: 'buyer-live', nick: '买家昵称', name: '买家姓名' },
    priceVO: { totalPrice: '1.00', buyNum: '1' },
    rightVO: { btnList: [] },
    itemVO,
    ...overrides,
  };
}

test('maps sold-orders itemVO.itemInfoLines spec into parseSkuSpec-compatible skuSpec', () => {
  const page = mapXianyuOrderPage({
    ret: ['SUCCESS::调用成功'],
    data: {
      module: {
        nextPage: 'false',
        items: [liveOrder({ itemInfoLines: [{ key: '规格', value: '120 点' }] })],
      },
    },
  });

  assert.equal(page.items.length, 1);
  assert.equal(page.items[0].skuSpec, '规格: 120 点');
  assert.deepEqual(parseSkuSpec(page.items[0].skuSpec), { specName: '规格', specValue: '120 点' });
});

test('prefers the 规格 or 款式 line when itemInfoLines has multiple rows', () => {
  const withSpec = mapXianyuOrder(liveOrder({
    itemInfoLines: [
      { key: '编号', value: 'A-001' },
      { key: '规格', value: '750 点' },
      { key: '备注', value: '加急' },
    ],
  }));
  assert.equal(withSpec?.skuSpec, '规格: 750 点');

  const withStyle = mapXianyuOrder(liveOrder({
    itemInfoLines: [
      { key: '编号', value: 'B-002' },
      { key: '款式', value: '豪华版' },
    ],
  }));
  assert.equal(withStyle?.skuSpec, '款式: 豪华版');
  assert.deepEqual(parseSkuSpec(withStyle?.skuSpec), { specName: '款式', specValue: '豪华版' });
});

test('falls back to the first valid itemInfoLines row when no 规格 or 款式 row exists', () => {
  const mapped = mapXianyuOrder(liveOrder({
    itemInfoLines: [
      { key: '', value: '忽略空键' },
      { key: '编号', value: 'C-003' },
      { key: '颜色', value: '蓝色' },
    ],
  }));
  assert.equal(mapped?.skuSpec, '编号: C-003');

  const absent = mapXianyuOrder(liveOrder({}));
  assert.equal(absent?.skuSpec, undefined);

  const empty = mapXianyuOrder(liveOrder({ itemInfoLines: [{ key: '规格', value: '   ' }] }));
  assert.equal(empty?.skuSpec, undefined);
});

test('keeps legacy spec fields working and prefers a complete legacy pair over itemInfoLines', () => {
  const page = mapXianyuOrderPage({
    data: {
      module: {
        items: [{
          commonData: { orderId: 'X-LEGACY-1', itemId: 'item-1', itemInfo: { itemName: '测试商品', specName: '颜色', specValue: '红色' }, orderStatus: '待发货' },
          buyerInfoVO: { buyerId: 'buyer-1' },
          itemVO: { itemInfoLines: [{ key: '规格', value: '120 点' }] },
        }],
      },
    },
  });
  assert.equal(page.items[0].skuSpec, '颜色:红色');

  const direct = mapXianyuOrder({ orderNo: 'X-LEGACY-2', skuName: '套餐', skuValue: '30天' });
  assert.equal(direct?.skuSpec, '套餐:30天');

  const nested = mapXianyuOrder({ orderNo: 'X-LEGACY-3', itemInfo: { specName: '颜色', specValue: '蓝色' } });
  assert.equal(nested?.skuSpec, '颜色:蓝色');
});
