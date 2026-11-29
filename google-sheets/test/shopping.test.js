// Shopping, a Melody Duet: the catalogue and cart kept in the Home – Groceries sheet.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createGas } from './gas-mock.js';

const NAS = 'naser@example.com';
const SANDI = 'sandi@example.com';

// Sunday 22 Nov 2026, 10:00 in London.
function household({ linked = true } = {}) {
  const gas = createGas({ owner: NAS, start: '2026-11-22T10:00:00Z' });
  gas.as(NAS);
  gas.context.setup();
  gas.call(SANDI, 'joinHousehold', 'Sandi');
  if (linked) setSetting(gas, 'Groceries sheet', `https://docs.google.com/spreadsheets/d/${gas.GROCERIES_ID}/edit#gid=0`);
  gas.context.forgetShared_('settings');
  const keys = { nas: gas.context.keyFor_(NAS, false), sandi: gas.context.keyFor_(SANDI, false) };
  const api = (who, fn, ...args) => {
    const r = gas.api(keys[who], fn, ...args);
    if (!r.ok) throw new Error(r.message);
    return r.result;
  };
  return { gas, api };
}

function setSetting(gas, key, value) {
  const i = gas.rows('Settings').findIndex((r) => r.Setting === key);
  gas.sheet('Settings').getRange(i + 2, 2).setValue(value);
}

const SLIM = { slim: true };
const nameOf = (shop, line) => shop.items.find((i) => i.id === line.itemId).name;

test('without the Groceries link, Shopping says so and nothing opens another sheet', () => {
  const { gas, api } = household({ linked: false });
  assert.deepEqual(api('nas', 'getShopping'), { linked: false });
  assert.equal(gas.opened.length, 0);
  assert.throws(() => api('nas', 'addToCart', { name: 'Milk' }, 1, SLIM), /isn't linked to the Home – Groceries sheet yet/);
  // The To-do side doesn't touch the Groceries sheet at all.
  api('nas', 'getState');
  assert.equal(gas.opened.length, 0);
});

test('a link to a sheet the app cannot open gives a plain message', () => {
  const { gas, api } = household({ linked: false });
  setSetting(gas, 'Groceries sheet', 'https://docs.google.com/spreadsheets/d/1SomeoneElsesSheetIdXYZ1234/edit');
  gas.context.forgetShared_('settings');
  assert.throws(() => api('nas', 'getShopping'), /can't open the Home – Groceries sheet/);
});

test('first visit adds the Items and Requests tabs and the cart columns, keeping what is there', () => {
  const { gas, api } = household();
  const shop = api('nas', 'getShopping');
  assert.equal(shop.linked, true);
  assert.deepEqual(shop.cart, []);
  assert.deepEqual(gas.groceries.getSheets().map((s) => s.name),
    ['Read me', 'Order history', 'Item insights', 'Shopping list', 'Store rules', 'Favourites', 'Items', 'Requests']);
  assert.deepEqual(gas.gsheet('Shopping list').data[0],
    ['Item', 'Qty', 'Added by', 'Added on', '1st choice store', '2nd choice store', 'Notes', 'Status', 'Size', 'Brand', 'Item ID', 'Missed at']);
});

test('typing a new thing adds it to the catalogue and the cart in one step, with its aisle and who added it', () => {
  const { gas, api } = household();
  const shop = api('sandi', 'addToCart', { name: 'Blueberries' }, 1, SLIM).shopping;
  assert.equal(shop.items.length, 1);
  assert.deepEqual(shop.items[0], { id: 1, name: 'Blueberries', size: '', brand: '', heart: false, aisle: 'Fruit and veg', addedBy: 'Sandi' });
  assert.deepEqual(shop.cart, [{ itemId: 1, qty: 1, addedBy: 'Sandi' }]);
  const row = gas.grows('Shopping list')[0];
  assert.equal(row.Item, 'Blueberries');
  assert.equal(row.Status, 'Needed');
  assert.equal(row['Added on'], '2026-11-22');
  assert.equal(row['Item ID'], 1);
  assert.equal(gas.grows('Items')[0].Aisle, 'Fruit and veg');
});

test('the same name again reuses the item and adds one more; plurals and case match', () => {
  const { api } = household();
  api('nas', 'addToCart', { name: 'Organic eggs' }, 1, SLIM);
  const shop = api('sandi', 'addToCart', { name: 'organic Egg' }, 1, SLIM).shopping;
  assert.equal(shop.items.length, 1);
  assert.deepEqual(shop.cart, [{ itemId: 1, qty: 2, addedBy: 'Naser' }]);
});

test('quantities go up and down; zero takes the line out but keeps the item', () => {
  const { gas, api } = household();
  api('nas', 'addToCart', { name: 'Laban' }, 1, SLIM);
  assert.equal(api('nas', 'setCartQty', 1, 3, SLIM).shopping.cart[0].qty, 3);
  assert.equal(gas.grows('Shopping list')[0].Qty, 3);
  const shop = api('nas', 'setCartQty', 1, 0, SLIM).shopping;
  assert.deepEqual(shop.cart, []);
  assert.equal(shop.items.length, 1, 'still in the catalogue for next time');
  assert.equal(gas.grows('Shopping list').length, 0);
  assert.throws(() => api('nas', 'setCartQty', 99, 1, SLIM), /isn't in the catalogue/);
});

test('editing an item: size, brand and heart; the cart line follows, and an empty brand means any', () => {
  const { gas, api } = household();
  api('sandi', 'addToCart', { name: 'Toilet paper' }, 1, SLIM);
  const shop = api('nas', 'saveItem', { id: 1, name: 'Toilet paper', size: '12 rolls', brand: 'Kleenex', heart: true }, SLIM).shopping;
  assert.deepEqual(shop.items[0], { id: 1, name: 'Toilet paper', size: '12 rolls', brand: 'Kleenex', heart: true, aisle: 'Household', addedBy: 'Sandi' });
  const line = gas.grows('Shopping list')[0];
  assert.equal(line.Size, '12 rolls');
  assert.equal(line.Brand, 'Kleenex');
  assert.equal(line['Added by'], 'Sandi', 'who added the line stays');
  assert.equal(gas.grows('Items')[0].Heart, 'Yes');
  assert.throws(() => api('nas', 'saveItem', { id: 1, name: '  ' }, SLIM), /needs a name/);
  // Only what's sent changes.
  assert.equal(api('nas', 'saveItem', { id: 1, heart: false }, SLIM).shopping.items[0].brand, 'Kleenex');
});

test('the aisle comes from the name, and "eggplant" is not eggs', () => {
  const { gas } = household();
  const aisle = gas.context.aisleFor_;
  assert.equal(aisle('Eggplant'), 'Fruit and veg');
  assert.equal(aisle('Egg whites'), 'Dairy and eggs');
  assert.equal(aisle('Chicken breast'), 'Meat and fish');
  assert.equal(aisle('Oat bowls'), 'Pantry');
  assert.equal(aisle('Rice'), 'Pantry');
  assert.equal(aisle('Kleenex toilet paper'), 'Household');
  assert.equal(aisle('Something odd'), 'Other');
});

test('rows typed straight into the Shopping list tab show up, matched to the catalogue or added to it', () => {
  const { gas, api } = household();
  api('nas', 'addToCart', { name: 'Blueberries' }, 1, SLIM);
  gas.gsheet('Shopping list').appendRow(['blueberries', '2', 'Sandi', '2026-11-21', '', '', '', 'Needed']);
  gas.gsheet('Shopping list').appendRow(['Dish soap', '', 'Sandi', '2026-11-21', '', '', '', '']);
  gas.gsheet('Shopping list').appendRow(['Old milk', '1', 'Naser', '2026-11-01', '', '', '', 'Ordered']);
  const shop = api('nas', 'getShopping');
  assert.deepEqual(shop.cart.map((l) => [nameOf(shop, l), l.qty]), [['Blueberries', 3], ['Dish soap', 1]]);
  assert.equal(shop.items.length, 2, 'ordered rows are not the cart');
  assert.equal(gas.grows('Shopping list').filter((r) => r['Item ID']).length, 3);
});

test("what Claude learned is shown, never typed: prices, usual store, and what's usually due by now", () => {
  const { gas, api } = household();
  const insights = gas.gsheet('Item insights');
  insights.appendRow(['Laban', '', 'Kibsons', 'Deliveroo Hop', '4.75', '1 L', '4.25', 'Deliveroo Hop', '9', '2026-11-12', '8', '']);
  insights.appendRow(['Egg whites', 'Dairy and eggs', 'Kibsons', '', '14', '500 ml', '', '', '4', '2026-11-01', '10', '']);
  insights.appendRow(['Oat bowls', '', 'Deliveroo Hop', '', '', '', '', '', '3', '2026-11-20', '14', '']);
  api('nas', 'addToCart', { name: 'Laban' }, 2, SLIM);
  const shop = api('nas', 'getShopping');
  assert.deepEqual(shop.items[0].learned, { usual: 'Kibsons', price: 4.75, cheapest: 4.25, cheapestAt: 'Deliveroo Hop', every: 8, last: '2026-11-12' });
  assert.deepEqual(shop.known, ['Egg whites', 'Oat bowls'], 'seen in orders, not added yet: the search offers them');
  // Laban is due too, but it's already in the cart; oat bowls were bought two days ago.
  assert.deepEqual(shop.due, [{ id: null, name: 'Egg whites' }]);
  // Adding a due thing by name makes it an item, in Claude's category.
  const after = api('sandi', 'addToCart', { name: 'Egg whites' }, 1, SLIM).shopping;
  assert.deepEqual(after.due, []);
  assert.equal(after.items.find((i) => i.name === 'Egg whites').aisle, 'Dairy and eggs');
});

test('Get prices parks one waiting request for Claude, and never orders anything', () => {
  const { gas, api } = household();
  assert.throws(() => api('nas', 'requestPrices', SLIM), /cart's empty/);
  api('sandi', 'addToCart', { name: 'Blueberries', size: '1.5 kg' }, 1, SLIM);
  api('sandi', 'addToCart', { name: 'Chicken breast', size: '1 kg', brand: 'Al Ain' }, 2, SLIM);
  setSettingIn(gas.gsheet('Settings') || gas.groceries.insertSheet('Settings'), 'baskets.runner', 'Sandi');
  const shop = api('nas', 'requestPrices', SLIM).shopping;
  assert.equal(shop.runner, 'Sandi');
  assert.deepEqual(shop.request, { id: 1, status: 'waiting', askedBy: 'Naser', askedOn: '2026-11-22 10:00', note: '', started: '', finished: '', saved: null, dropped: [] });
  assert.equal(shop.locked, true, 'the list is with Claude now');
  assert.equal(shop.after, '18:00', 'the scheduled run starts at 18:00 unless baskets.after says otherwise');
  assert.equal(gas.grows('Requests')[0].Items, 'Blueberries 1.5 kg ×1; Chicken breast 1 kg (Al Ain) ×2');
  // Asking again while one waits doesn't pile up requests: Claude reads the latest cart when it runs.
  api('sandi', 'requestPrices', SLIM);
  assert.equal(gas.grows('Requests').length, 1);
  // Once Claude has finished, a new ask is a new request.
  gas.gsheet('Requests').getRange(2, 2).setValue('ready');
  assert.equal(api('sandi', 'requestPrices', SLIM).shopping.request.id, 2);
  assert.equal(gas.outbox.length, 0);
});

test("whose Claude hunts for prices: the admin's by default, only the admin changes it, and it never swaps on its own", () => {
  const { gas, api } = household();
  // Nothing set yet: the admin (Naser, who deployed the app) runs the baskets while he tests.
  let shop = api('sandi', 'getShopping');
  assert.equal(shop.runner, 'Naser');
  assert.deepEqual(shop.runnerChoices, ['Naser', 'Sandi']);
  assert.equal(shop.canSetRunner, false, 'Sandi sees it but cannot change it');
  assert.equal(shop.admin, 'Naser');
  assert.equal(api('nas', 'getShopping').canSetRunner, true);
  assert.throws(() => api('sandi', 'setRunner', 'Sandi', SLIM), /Only Naser can change/);
  assert.equal(gas.gsheet('Settings'), null, 'a refused change writes nothing');

  // Naser switches it to Sandi: the Settings tab gets the key in A1 and her name in B1.
  shop = api('nas', 'setRunner', 'sandi', SLIM).shopping;
  assert.equal(shop.runner, 'Sandi');
  assert.deepEqual(gas.gsheet('Settings').data, [['baskets.runner', 'Sandi']]);
  // Sandi now sees her own Claude is on duty, still read-only.
  assert.equal(api('sandi', 'getShopping').runner, 'Sandi');
  // And back: the same row is updated, not a second one added.
  api('nas', 'setRunner', 'Naser', SLIM);
  assert.deepEqual(gas.gsheet('Settings').data, [['baskets.runner', 'Naser']]);
  assert.throws(() => api('nas', 'setRunner', 'Bob', SLIM), /Bob isn't in the household/);
});

test('the runner row typed by hand still works: other rows, short names and unknown names', () => {
  const { gas, api } = household();
  const sh = gas.groceries.insertSheet('Settings');
  sh.appendRow(['Setting', 'Value']);
  sh.appendRow(['baskets.after', '18:00']);
  sh.appendRow(['baskets.runner', 'Nas']);
  assert.equal(api('sandi', 'getShopping').runner, 'Naser', '"Nas" is Naser');
  sh.getRange(3, 2).setValue('Somebody');
  assert.equal(api('sandi', 'getShopping').runner, 'Somebody', 'an unknown name is shown as typed, never swapped for someone else');
  api('nas', 'setRunner', 'Sandi', SLIM);
  assert.deepEqual(gas.gsheet('Settings').data[2], ['baskets.runner', 'Sandi']);
  assert.equal(gas.gsheet('Settings').data.length, 3);
});

function setSettingIn(sh, key, value) {
  sh.appendRow([key, value]);
}

test('shopping calls need a member key, and the To-do state stays as it was', () => {
  const { gas, api } = household();
  assert.equal(gas.api('nope', 'getShopping').error, 'link');
  const state = api('nas', 'getState');
  assert.equal('shopping' in state, false, 'Shopping loads on its own, so To-dos stay quick');
});

test('a finished price run shows its baskets in the app: the pick first, its items, and only https cart links', () => {
  const { gas, api } = household();
  api('nas', 'addToCart', { name: 'Eggs', size: '12 pack', brand: 'Organic' }, 1, SLIM);
  api('nas', 'addToCart', { name: 'Blueberries', size: '1 kg' }, 1, SLIM);
  api('nas', 'requestPrices', SLIM);
  // Nothing to show while Claude hasn't finished, and the app never makes Claude's tabs itself.
  assert.deepEqual(api('nas', 'getShopping').baskets, []);
  assert.equal(gas.gsheet('Baskets'), null);

  // Claude's run writes the tabs (columns as the melody-shopping-run skill writes them).
  const baskets = gas.groceries.insertSheet('Baskets');
  baskets.appendRow(['Request ID', 'Option', 'Store', 'Items found', 'Missing', 'Subtotal (AED)', 'Delivery (AED)', 'Credit (AED)', 'Total (AED)', 'Pick', 'Filled', 'Why', 'Cart link', 'Checked on', 'Logged by']);
  baskets.appendRow([1, 'Kibsons', 'Kibsons', 2, '', '92.76', '8', '0', '100.76', '', 'No', 'Only store with a 12-pack.', 'https://www.kibsons.com/en/cart', '2026-11-22', 'Naser']);
  baskets.appendRow([1, 'Spinneys', 'Spinneys', 1, 'Eggs', '65.25', '0', '0', '65.25', '', 'No', 'No organic eggs.', 'javascript:alert(1)', '2026-11-22', 'Naser']);
  baskets.appendRow([1, 'Deliveroo HOP', 'Deliveroo Hop', 2, '', '70.72', '3.95', '7.07', '67.60', 'Yes', 'Yes', 'Cheapest after the 10% credit.', 'https://deliveroo.ae/en/menu/Dubai/hopmc/deliveroo-hop-motor-city', '2026-11-22', 'Naser']);
  const lines = gas.groceries.insertSheet('Basket lines');
  lines.appendRow(['Request ID', 'Store', 'Item', 'Qty', 'Product matched', 'Pack size', 'Price (AED)', 'Line total (AED)', 'Unit price', 'Status', 'Note', 'Checked on', 'Logged by']);
  lines.appendRow([1, 'Deliveroo Hop', 'Eggs', 1, 'Gardenz Organic Eggs 10', '10 eggs', '23.44', '23.44', '2.34 / egg', 'swapped', 'No 12-pack at HOP', '2026-11-22', 'Naser']);
  lines.appendRow([1, 'Deliveroo Hop', 'Blueberries', 1, 'Blueberries 500g', '500 g', '47.28', '47.28', '9.46 / 100 g', 'found', '', '2026-11-22', 'Naser']);
  lines.appendRow([1, 'Kibsons', 'Eggs', 1, 'Organic Eggs 12', '12 eggs', '55.86', '55.86', '4.66 / egg', 'found', '', '2026-11-22', 'Naser']);
  lines.appendRow([0, 'Deliveroo Hop', 'Milk', 1, 'An older run', '', '5', '5', '', 'found', '', '2026-11-20', 'Naser']);

  // Still running: nothing yet.
  gas.gsheet('Requests').getRange(2, 2).setValue('running');
  assert.deepEqual(api('nas', 'getShopping').baskets, []);

  gas.gsheet('Requests').getRange(2, 2).setValue('ready');
  const shop = api('sandi', 'getShopping');
  assert.deepEqual(shop.baskets.map((b) => b.option), ['Deliveroo HOP', 'Spinneys', 'Kibsons'], 'the pick first, then cheapest');
  const [pick, spinneys] = shop.baskets;
  assert.equal(pick.pick, true);
  assert.equal(pick.total, 67.6);
  assert.equal(pick.credit, 7.07);
  assert.equal(pick.filled, 'yes');
  assert.equal(pick.why, 'Cheapest after the 10% credit.');
  assert.deepEqual(pick.links, [{ store: 'Deliveroo Hop', url: 'https://deliveroo.ae/en/menu/Dubai/hopmc/deliveroo-hop-motor-city' }]);
  assert.deepEqual(pick.lines.map((l) => [l.item, l.product, l.status, l.total]),
    [['Eggs', 'Gardenz Organic Eggs 10', 'swapped', 23.44], ['Blueberries', 'Blueberries 500g', 'found', 47.28]]);
  assert.deepEqual(spinneys.missing, ['Eggs']);
  assert.deepEqual(spinneys.links, [], 'a link that is not https is dropped');
  assert.equal(gas.outbox.length, 0);
});

test('a split basket keeps one cart link per store', () => {
  const { gas, api } = household();
  api('nas', 'addToCart', { name: 'Eggs' }, 1, SLIM);
  api('nas', 'requestPrices', SLIM);
  const baskets = gas.groceries.insertSheet('Baskets');
  baskets.appendRow(['Request ID', 'Option', 'Store', 'Items found', 'Missing', 'Subtotal (AED)', 'Delivery (AED)', 'Credit (AED)', 'Total (AED)', 'Pick', 'Filled', 'Why', 'Cart link', 'Checked on', 'Logged by']);
  baskets.appendRow([1, 'Split: Kibsons + HOP', 'Kibsons + Deliveroo Hop', 6, '', '184.24', '11.95', '8.72', '187.47', 'Yes', 'Yes', 'Saves about AED 44.',
    'Kibsons: https://www.kibsons.com/en/cart ; HOP: https://deliveroo.ae/en/menu/Dubai/hopmc/deliveroo-hop-motor-city', '2026-11-22', 'Naser']);
  gas.gsheet('Requests').getRange(2, 2).setValue('ready');
  const [split] = api('nas', 'getShopping').baskets;
  assert.deepEqual(split.stores, ['Kibsons', 'Deliveroo Hop']);
  assert.deepEqual(split.links, [
    { store: 'Kibsons', url: 'https://www.kibsons.com/en/cart' },
    { store: 'HOP', url: 'https://deliveroo.ae/en/menu/Dubai/hopmc/deliveroo-hop-motor-city' },
  ]);
  assert.deepEqual(split.lines, [], 'no Basket lines tab yet is fine');
});

// ---------------------------------------------------------------- Submit to basket: the lock, Pull it back, Ordered it?

const BASKET_HEAD = ['Request ID', 'Option', 'Store', 'Items found', 'Missing', 'Subtotal (AED)', 'Delivery (AED)', 'Credit (AED)', 'Total (AED)', 'Pick', 'Filled', 'Why', 'Cart link', 'Checked on', 'Logged by'];
const LINE_HEAD = ['Request ID', 'Store', 'Item', 'Qty', 'Product matched', 'Pack size', 'Price (AED)', 'Line total (AED)', 'Unit price', 'Status', 'Note', 'Checked on', 'Logged by', 'Was (AED)'];

/** Sandi sends eggs and blueberries; Nas's Claude prices them at HOP (the pick) and Kibsons. */
function pricedRun() {
  const h = household();
  h.api('sandi', 'addToCart', { name: 'Organic eggs', size: '12 pack' }, 1, SLIM);
  h.api('sandi', 'addToCart', { name: 'Blueberries' }, 2, SLIM);
  h.api('sandi', 'requestPrices', SLIM);
  const b = h.gas.groceries.insertSheet('Baskets');
  [BASKET_HEAD,
    [1, 'Deliveroo HOP', 'Deliveroo Hop', 2, '', '76.25', '0', '7.63', '68.62', 'Yes', 'Yes', 'AED 30 less than Kibsons.', 'https://deliveroo.ae/en/menu/Dubai/hopmc/deliveroo-hop-motor-city', '2026-11-22', 'Naser'],
    [1, 'Kibsons', 'Kibsons', 2, '', '90.65', '8', '0', '98.65', '', 'No', 'Needs a slot.', 'https://www.kibsons.com/en/cart', '2026-11-22', 'Naser']]
    .forEach((r) => b.appendRow(r));
  const l = h.gas.groceries.insertSheet('Basket lines');
  [LINE_HEAD,
    [1, 'Deliveroo Hop', 'Organic eggs', 1, 'Gardenz Organic Eggs 12', '12 eggs', '26.50', '26.50', '2.21 / egg', 'found', '', '2026-11-22', 'Naser', '29.00'],
    [1, 'Deliveroo Hop', 'Blueberries', 2, 'Blueberries 500g', '500 g', '24.75', '49.50', '4.95 / 100 g', 'swapped', 'the 1 kg was out', '2026-11-22', 'Naser', ''],
    [1, 'Kibsons', 'Organic eggs', 1, 'Organic Eggs 12', '12 eggs', '55.86', '55.86', '4.66 / egg', 'found', '', '2026-11-22', 'Naser', '']]
    .forEach((r) => l.appendRow(r));
  return h;
}

test('once sent, the cart is locked on the server too: an old copy on the other phone cannot +1 it', () => {
  const { gas, api } = household();
  api('sandi', 'addToCart', { name: 'Milk' }, 1, SLIM);
  assert.equal(api('sandi', 'getShopping').locked, false);
  api('sandi', 'requestPrices', SLIM);
  assert.throws(() => api('nas', 'addToCart', { name: 'Yoghurt' }, 1, SLIM), /with Claude right now. Pull it back/);
  assert.throws(() => api('nas', 'setCartQty', 1, 3, SLIM), /with Claude right now/);
  gas.gsheet('Requests').getRange(2, 2).setValue('running');
  assert.throws(() => api('nas', 'setCartQty', 1, 0, SLIM), /with Claude right now/);
  assert.equal(gas.grows('Shopping list').length, 1, 'nothing was written');
  assert.equal(gas.grows('Shopping list')[0].Qty, 1);
  // Editing what an item is (its heart, its size) is still fine: it doesn't change what's being priced.
  api('nas', 'saveItem', { id: 1, heart: true }, SLIM);
});

test('Pull it back opens the cart again, from either phone, whether Claude has started or not', () => {
  const { gas, api } = household();
  api('sandi', 'addToCart', { name: 'Milk' }, 1, SLIM);
  api('sandi', 'requestPrices', SLIM);
  let shop = api('nas', 'pullBack', SLIM).shopping;
  assert.equal(shop.request.status, 'pulled back');
  assert.equal(shop.locked, false);
  const row = gas.grows('Requests')[0];
  assert.equal(row.Note, 'Pulled back by Naser');
  assert.equal(row.Finished, '2026-11-22 10:00');
  // Both phones tapping it is fine, and changes nothing more.
  api('sandi', 'pullBack', SLIM);
  assert.equal(gas.grows('Requests')[0].Note, 'Pulled back by Naser');
  // The cart is editable again, and Get prices makes a fresh request.
  api('sandi', 'addToCart', { name: 'Yoghurt' }, 1, SLIM);
  shop = api('sandi', 'requestPrices', SLIM).shopping;
  assert.equal(shop.request.id, 2);
  // Once Claude has started, Pull it back still works: the skill checks the status before it writes.
  gas.gsheet('Requests').getRange(3, 2).setValue('running');
  assert.equal(api('nas', 'pullBack', SLIM).shopping.request.status, 'pulled back');
});

test('a ready basket shows its savings: credit back plus offers (Was), and Claude can give its own figure', () => {
  const { gas, api } = pricedRun();
  gas.gsheet('Requests').getRange(2, 2).setValue('ready');
  const shop = api('nas', 'getShopping');
  assert.equal(shop.locked, true, 'a ready basket keeps the list as it was priced');
  const [hop, kibsons] = shop.baskets;
  assert.equal(hop.offers, 2.5);
  assert.equal(hop.saved, 10.13, '7.63 credit + 2.50 off the eggs');
  assert.equal(hop.lines[0].was, 29);
  assert.equal(hop.lines[1].was, null);
  assert.equal(kibsons.saved, 0);
  assert.throws(() => api('sandi', 'addToCart', { name: 'Bread' }, 1, SLIM), /Tap Change the list/);
  gas.gsheet('Baskets').getRange(1, 16).setValue('Saved (AED)');
  gas.gsheet('Baskets').getRange(2, 16).setValue('24.50');
  assert.equal(api('nas', 'getShopping').baskets[0].saved, 24.5);
});

test('Ordered it? yes clears the cart, files the order and adds its saving to the month', () => {
  const { gas, api } = pricedRun();
  assert.throws(() => api('nas', 'markOrdered', 'yes', SLIM), /no basket waiting/);
  gas.gsheet('Requests').getRange(2, 2).setValue('ready');
  const shop = api('nas', 'markOrdered', 'yes', SLIM).shopping;
  assert.deepEqual(shop.cart, []);
  assert.equal(shop.locked, false);
  assert.equal(shop.request.status, 'ordered');
  assert.equal(shop.request.saved, 10.13);
  assert.equal(shop.savedMonth, 10.13);
  assert.equal(shop.baskets[0].option, 'Deliveroo HOP', 'the Ordered screen can say where it went');
  assert.deepEqual(gas.grows('Shopping list').map((r) => r.Status), ['Ordered', 'Ordered'], 'rows are kept, just out of the cart');
  assert.equal(gas.grows('Requests')[0].Note, 'Ordered at Deliveroo HOP by Naser');
  assert.throws(() => api('sandi', 'markOrdered', 'yes', SLIM), /no basket waiting/, 'the other phone answering too changes nothing');
  assert.equal(gas.outbox.length, 0);
});

test('Ordered it? "we went another way" clears the cart without counting a saving', () => {
  const { gas, api } = pricedRun();
  gas.gsheet('Requests').getRange(2, 2).setValue('ready');
  const shop = api('sandi', 'markOrdered', 'elsewhere', SLIM).shopping;
  assert.deepEqual(shop.cart, []);
  assert.equal(shop.request.status, 'closed');
  assert.equal(shop.savedMonth, 0);
  assert.deepEqual(gas.grows('Shopping list').map((r) => r.Status), ['Done', 'Done']);
  assert.equal(gas.grows('Requests')[0].Note, 'Sandi went another way');
  assert.throws(() => api('sandi', 'markOrdered', 'maybe', SLIM), /yes or elsewhere/);
});

/** pricedRun plus egg whites (HOP doesn't sell them) and 2 chicken breasts (HOP had 1). */
function gappyRun() {
  const h = household();
  h.api('sandi', 'addToCart', { name: 'Organic eggs' }, 1, SLIM);
  h.api('sandi', 'addToCart', { name: 'Egg whites' }, 1, SLIM);
  h.api('nas', 'addToCart', { name: 'Chicken breast' }, 2, SLIM);
  h.api('sandi', 'requestPrices', SLIM);
  const b = h.gas.groceries.insertSheet('Baskets');
  [BASKET_HEAD,
    [1, 'Deliveroo HOP', 'Deliveroo Hop', 2, 'Egg whites', '64.50', '0', '0', '64.50', 'Yes', 'Yes', '', '', '2026-11-22', 'Naser'],
    [1, 'Kibsons', 'Kibsons', 3, '', '120.00', '8', '0', '128.00', '', 'No', '', '', '2026-11-22', 'Naser']]
    .forEach((r) => b.appendRow(r));
  const l = h.gas.groceries.insertSheet('Basket lines');
  [LINE_HEAD,
    [1, 'Deliveroo Hop', 'Organic eggs', 1, 'Eggs 12', '12 eggs', '26.50', '26.50', '', 'found', '', '2026-11-22', 'Naser', ''],
    [1, 'Deliveroo Hop', 'Egg whites', 1, '', '', '', '', '', 'not sold', '', '2026-11-22', 'Naser', ''],
    [1, 'Deliveroo Hop', 'Chicken breast', 1, 'Al Ain 1 kg', '1 kg', '38.00', '38.00', '', 'short', 'only 1 left', '2026-11-22', 'Naser', ''],
    [1, 'Kibsons', 'Egg whites', 1, 'Egg whites 1 L', '1 L', '12.75', '12.75', '', 'found', '', '2026-11-22', 'Naser', '']]
    .forEach((r) => l.appendRow(r));
  h.gas.gsheet('Requests').getRange(2, 2).setValue('ready');
  return h;
}

test('Yes, ordered keeps what the pick did not have on the list, tagged with the store, and only what is still needed', () => {
  const { gas, api } = gappyRun();
  const shop = api('nas', 'markOrdered', 'yes', SLIM).shopping;
  assert.deepEqual(shop.cart.map((l) => [nameOf(shop, l), l.qty, l.missedAt]), [['Egg whites', 1, 'Deliveroo Hop'], ['Chicken breast', 1, 'Deliveroo Hop']]);
  assert.equal(shop.locked, false);
  assert.deepEqual(gas.grows('Shopping list').map((r) => [r.Item, r.Status, r.Qty]),
    [['Organic eggs', 'Ordered', 1], ['Egg whites', 'Needed', 1], ['Chicken breast', 'Needed', 1]]);
});

test('Drop takes a missing thing off the next list, Undo puts it back, from either phone', () => {
  const { gas, api } = gappyRun();
  assert.deepEqual(api('nas', 'getShopping').request.dropped, []);
  assert.deepEqual(api('sandi', 'setDropped', 'Egg whites', true, SLIM).shopping.request.dropped, ['Egg whites']);
  api('nas', 'setDropped', 'egg whites', true, SLIM);
  assert.equal(gas.grows('Requests')[0].Dropped, 'egg whites', 'the same thing twice is still one drop');
  assert.deepEqual(api('nas', 'setDropped', 'Egg whites', false, SLIM).shopping.request.dropped, []);
  api('sandi', 'setDropped', 'Egg whites', true, SLIM);
  const shop = api('nas', 'markOrdered', 'yes', SLIM).shopping;
  assert.deepEqual(shop.cart.map((l) => nameOf(shop, l)), ['Chicken breast']);
  assert.equal(gas.grows('Shopping list')[1].Status, 'Ordered');
  assert.throws(() => api('nas', 'setDropped', 'Chicken breast', true, SLIM), /no basket waiting/);
});

test('"We went another way" carries nothing over', () => {
  const { api } = gappyRun();
  assert.deepEqual(api('sandi', 'markOrdered', 'elsewhere', SLIM).shopping.cart, []);
});

test('Change the list on a ready basket puts it aside, and a failed run unlocks the cart but keeps what was priced', () => {
  const { gas, api } = pricedRun();
  gas.gsheet('Requests').getRange(2, 2).setValue('failed');
  let shop = api('nas', 'getShopping');
  assert.equal(shop.locked, false);
  assert.equal(shop.baskets.length, 2, 'what Claude did price is still there to see');
  api('nas', 'addToCart', { name: 'Bread' }, 1, SLIM);
  gas.gsheet('Requests').getRange(2, 2).setValue('ready');
  shop = api('nas', 'pullBack', SLIM).shopping;
  assert.equal(shop.request.status, 'pulled back');
  assert.deepEqual(shop.baskets, []);
});

test('the scheduled run time comes from baskets.after in the Groceries Settings tab', () => {
  const { gas, api } = household();
  const sh = gas.groceries.insertSheet('Settings');
  sh.appendRow(['baskets.runner', 'Naser']);
  sh.appendRow(['baskets.after', '19:30']);
  assert.equal(api('nas', 'getShopping').after, '19:30');
});
