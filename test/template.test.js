// GTM template tests, run outside GTM. Run: npm test
// 1. Runs the template's own ___TESTS___ scenarios against a small stand-in for the
//    GTM sandbox test API (mock, runCode, assertThat, assertApi).
// 2. Checks the permissions and the script URL field.
// 3. Runs the template's sandboxed code in jsdom, with injectScript mapped to the
//    local tracker file, and checks the tracker starts with the template's config.
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { JSDOM } = require('jsdom');

const root = path.join(__dirname, '..');
const tracker = fs.readFileSync(path.join(root, 'dist', 'bigcommerce-ecommerce-tracker.js'), 'utf8');
const VERSION = (tracker.match(/var VERSION = '([^']+)'/) || [])[1];
const tpl = fs.readFileSync(path.join(root, 'template', 'template.tpl'), 'utf8');
const section = (name) => {
  const m = tpl.split(/^___([A-Z_]+)___\s*$/m);
  const i = m.indexOf(name);
  if (i < 0) throw new Error('missing section ' + name);
  return m[i + 1].trim();
};
const code = section('SANDBOXED_JS_FOR_WEB_TEMPLATE');
const params = JSON.parse(section('TEMPLATE_PARAMETERS'));
const perms = JSON.parse(section('WEB_PERMISSIONS'));
const info = JSON.parse(section('INFO'));

let pass = 0, fail = 0;
const check = (name, ok, extra) => {
  if (ok) { pass++; console.log('PASS', name); }
  else { fail++; console.log('FAIL', name, extra === undefined ? '' : JSON.stringify(extra).slice(0, 400)); }
};
const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const runSandbox = (apis, data) => vm.runInNewContext('(function(){' + code + '\n})()', {
  require: (n) => { if (!(n in apis)) throw new Error('API not provided: ' + n); return apis[n]; },
  data,
});
const baseApis = () => ({
  setInWindow: () => true,
  injectScript: (u, ok) => ok(),
  logToConsole: () => {},
  makeString: (v) => (v === undefined || v === null ? '' : String(v)),
});

// --- 1. the template's own test scenarios ------------------------------------
const testsYaml = section('TESTS');
const setup = testsYaml.split(/^setup: \|-\n/m)[1].replace(/^  /gm, '');
const scenarios = [...testsYaml.matchAll(/^- name: (.*)\n  code: \|-\n((?:    .*\n?|\n)*)/gm)]
  .map((m) => ({ name: m[1], body: m[2].replace(/^    /gm, '') }));
check('template has 4 test scenarios', scenarios.length === 4, scenarios.map((s) => s.name));
for (const sc of scenarios) {
  const apis = baseApis();
  const calls = {};
  let ok = true, why = '';
  const fail_ = (msg) => { ok = false; why = why || msg; };
  const assertThat = (v) => ({
    isEqualTo: (x) => { if (!eq(v, x)) fail_(JSON.stringify(v) + ' != ' + JSON.stringify(x)); },
    isTrue: () => { if (v !== true) fail_(v + ' is not true'); },
    isFalse: () => { if (v !== false) fail_(v + ' is not false'); },
  });
  try {
    vm.runInNewContext(setup + '\n' + sc.body, {
      mock: (n, fn) => { apis[n] = function () { calls[n] = 1; return fn.apply(null, arguments); }; },
      assertThat,
      assertApi: (n) => ({
        wasCalled: () => { if (!calls[n]) fail_(n + ' not called'); },
        wasNotCalled: () => { if (calls[n]) fail_(n + ' was called'); },
      }),
      runCode: (d) => {
        const data = Object.assign({}, d, {
          gtmOnSuccess: () => { calls.gtmOnSuccess = 1; },
          gtmOnFailure: () => { calls.gtmOnFailure = 1; },
        });
        runSandbox(apis, data);
      },
    });
  } catch (e) { fail_(String(e)); }
  check('scenario: ' + sc.name, ok, why);
}

// --- 2. info, permissions and fields ------------------------------------------
check('description is 200 characters or fewer', info.description.length <= 200, info.description.length);
check('no em dashes in the template', !/\u2014/.test(tpl));
const permIds = perms.map((p) => p.instance.key.publicId).sort();
check('permissions are exactly access_globals, inject_script, logging', eq(permIds, ['access_globals', 'inject_script', 'logging']), permIds);
const gKeys = perms.find((p) => p.instance.key.publicId === 'access_globals').instance.param[0].value.listItem
  .map((it) => it.mapValue.map((v) => (v.type === 1 ? v.string : v.boolean)));
check('access_globals only covers BC_ECOM_CONFIG, read and write, no execute', eq(gKeys, [['BC_ECOM_CONFIG', true, true, false]]), gKeys);
const urlPerm = JSON.stringify(perms.find((p) => p.instance.key.publicId === 'inject_script'));
check('inject_script only allows this repo on jsDelivr', urlPerm.includes('https://cdn.jsdelivr.net/gh/Iyke76/bigcommerce-gtm-ecommerce-tracker@*') && (urlPerm.match(/https:\/\//g) || []).length === 1);
const logPerm = JSON.stringify(perms.find((p) => p.instance.key.publicId === 'logging'));
check('logging is limited to debug', logPerm.includes('"debug"'));
const flat = [];
const walk = (ps) => ps.forEach((p) => { flat.push(p); if (p.subParams) walk(p.subParams); });
walk(params);
const field = (n) => flat.find((p) => p.name === n);
const DEFAULT_URL = field('scriptUrl').defaultValue;
const urlRe = new RegExp(field('scriptUrl').valueValidators[0].args[0]);
check('default URL is pinned to a full commit', /@[0-9a-f]{40}\/dist\/bigcommerce-ecommerce-tracker\.min\.js$/.test(DEFAULT_URL), DEFAULT_URL);
check('code fallback URL matches the field default', code.includes("'" + DEFAULT_URL + "'"));
check('default script URL passes its own validator', urlRe.test(DEFAULT_URL));
check('validator accepts a version tag', urlRe.test('https://cdn.jsdelivr.net/gh/Iyke76/bigcommerce-gtm-ecommerce-tracker@1.0.0/dist/bigcommerce-ecommerce-tracker.js'));
check('validator rejects other hosts and repos', !urlRe.test('https://evil.example.com/dist/bigcommerce-ecommerce-tracker.js') &&
  !urlRe.test('https://cdn.jsdelivr.net/gh/someone/bigcommerce-gtm-ecommerce-tracker@1/dist/bigcommerce-ecommerce-tracker.js'));
const dlRe = new RegExp(field('dataLayerName').valueValidators[0].args[0]);
check('dataLayer name validator', dlRe.test('dataLayer') && dlRe.test('shop_layer') && !dlRe.test('data layer') && !dlRe.test('1x'));
check('customer data is off by default for new template installs', field('userData').defaultValue === 'off');
check('other template defaults match the tracker defaults', field('purchaseValue').defaultValue === 'net' &&
  field('testCoupons').defaultValue === '' && field('healthEvents').defaultValue === true && field('dataLayerName').defaultValue === 'dataLayer' && field('debug').defaultValue === false);

// --- 3. end to end: template code + real tracker in jsdom ---------------------
const ORDER = {
  orderId: 1001, currency: { code: 'USD' }, orderAmount: 30, taxTotal: 2, shippingCostTotal: 8, handlingCostTotal: 0,
  giftWrappingCostTotal: 0, fees: [], coupons: [],
  lineItems: { physicalItems: [{ id: 'l1', parentId: null, variantId: 11, productId: 10, sku: 'DEMO-1', name: 'Demo Mug', quantity: 1,
    brand: 'Demo', discountAmount: 0, couponAmount: 0, originalPrice: 20, listPrice: 20, salePrice: 20 }], digitalItems: [], giftCertificates: [], customItems: [] },
  billingAddress: { firstName: 'Jane', lastName: 'Doe', email: 'jane@example.com', address1: '1 Example St', city: 'Springfield',
    stateOrProvinceCode: 'IL', countryCode: 'US', postalCode: '62701', phone: '2175550100' }
};
async function confirmPage(data, order) {
  const dom = new JSDOM('<!doctype html><body></body>', { url: 'https://shop.test/checkout/order-confirmation', runScripts: 'outside-only', pretendToBeVisual: true });
  const w = dom.window;
  Object.defineProperty(w, 'crypto', { value: require('crypto').webcrypto, configurable: true });
  w.TextEncoder = TextEncoder;
  w.Promise = Promise;
  const requests = [];
  w.fetch = (u) => {
    requests.push(String(u));
    const body = String(u).includes('/orders/') ? order : {};
    return Promise.resolve({ ok: true, status: 200, json: async () => JSON.parse(JSON.stringify(body)) });
  };
  w.bodl = { events: [], shopper: {}, data_consent: { advertising: true } };
  w.bcOrderId = '1001';
  let injected = null, result = '';
  const apis = baseApis();
  apis.setInWindow = (k, v, override) => { if (k !== 'BC_ECOM_CONFIG') return false; if (w[k] && !override) return false; w[k] = JSON.parse(JSON.stringify(v)); return true; };
  apis.injectScript = (url, ok, bad) => { injected = url; try { w.eval(tracker); ok(); } catch (e) { console.error(e); bad(); } };
  runSandbox(apis, Object.assign({}, data, { gtmOnSuccess: () => { result = 'success'; }, gtmOnFailure: () => { result = 'failure'; } }));
  await sleep(200);
  return { w, injected, result, requests };
}

(async () => {
  const blank = await confirmPage({ scriptUrl: '' }, ORDER);
  const pb = (blank.w.dataLayer || []).find((e) => e.event === 'purchase');
  check('a tag with no customer data setting sends none', !!pb && !pb.user_data && blank.w.__bcEcom.status().config.userData === 'off', pb);

  const base = { userData: 'plain', purchaseValue: 'net', testCoupons: '', healthEvents: true, dataLayerName: 'dataLayer', debug: false, scriptUrl: '' };

  const a = await confirmPage(base, ORDER);
  const st = a.w.__bcEcom && a.w.__bcEcom.status();
  const p = (a.w.dataLayer || []).find((e) => e.event === 'purchase');
  check('template loads the default pinned URL when the field is blank', a.injected === DEFAULT_URL, a.injected);
  check('tag reports success after the tracker loads', a.result === 'success', a.result);
  check('tracker started with the template config', !!st && st.version === VERSION && st.config.userData === 'plain' && st.config.purchaseValue === 'net', st && st.config);
  check('purchase pushed with the net value and plain user_data', !!p && p.ecommerce.transaction_id === '1001' && p.ecommerce.value === 20 &&
    p.ecommerce.order_total === 30 && !!p.user_data && p.user_data.email === 'jane@example.com', p);
  check('only the store Orders API was called', a.requests.length > 0 && a.requests.every((u) => u.indexOf('/api/storefront/') === 0), a.requests);

  const order2 = JSON.parse(JSON.stringify(ORDER));
  order2.coupons = [{ code: 'testone' }];
  const b = await confirmPage(Object.assign({}, base, { userData: 'hashed', purchaseValue: 'total', testCoupons: 'TESTONE', dataLayerName: 'shopLayer' }), order2);
  const pt = (b.w.shopLayer || []).find((e) => e.event === 'purchase_test');
  check('renamed dataLayer, total value and test coupon work through the template', !!pt && pt.ecommerce.value === 30 && !pt.user_data &&
    !(b.w.shopLayer || []).some((e) => e.event === 'purchase'), b.w.shopLayer);

  const c = await confirmPage(Object.assign({}, base, { userData: 'off' }), ORDER);
  const p3 = (c.w.dataLayer || []).find((e) => e.event === 'purchase');
  check('userData off sends no customer data', !!p3 && !p3.user_data && !p3.meta_user_data, p3);

  const d = await confirmPage(Object.assign({}, base, { userData: 'hashed' }), ORDER);
  const p4 = (d.w.dataLayer || []).find((e) => e.event === 'purchase');
  check('hashed mode puts no readable email in the dataLayer', !!p4 && !!p4.user_data && !JSON.stringify(p4).includes('jane@example.com'), p4);

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(2); });
