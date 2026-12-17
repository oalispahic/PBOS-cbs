import { h, api, panel, note, input, formGrid, formData, validate, busy, button, exchangeView, report, toast, day } from '../lib.js';

// BANK.SETUP: first-time installation, one 0600 / 900000 message. Real core
// banking systems are "parameterised" like this once, before the first
// customer; changing a bank code later would change every account number.

export async function setupPage({ setKeys }) {
  const o = await api.get('/bank/overview');
  const installed = o.info?.bank_status === 'OPEN';
  const out = h('div');
  const today = new Date().toISOString().slice(0, 10);

  const form = h('form', { class: 'stack', onsubmit: (e) => { e.preventDefault(); install(); } },
    panel('The institution', formGrid([
      { label: 'BANK.NAME', control: input('bankName', { required: true, value: 'MAREX BANKING SYSTEM', maxlength: 60, style: { width: '300px' } }) },
      { label: 'BANK.CODE', control: input('bankCode', { required: true, value: '777', maxlength: 3, cls: 'mono', style: { width: '60px' } }), hint: '3 digits; inside every account number (the IBAN bank code)' },
      { label: 'COUNTRY', control: input('country', { required: true, value: 'BA', maxlength: 2, cls: 'mono', style: { width: '50px' } }), hint: 'ISO 3166; also the IBAN prefix' },
      { label: 'BUSINESS.DATE', control: input('businessDate', { type: 'date', value: today, cls: 'mono', style: { width: '150px' } }), hint: 'moves only when end of day runs' },
      { label: 'Currency', control: h('div', { class: 'in ro mono', style: { width: '120px' } }, 'BAM (977)') },
    ])),
    panel('Head office branch', formGrid([
      { label: 'BRANCH.CODE', control: input('branchCode', { required: true, value: '001', maxlength: 3, cls: 'mono', style: { width: '60px' } }), hint: 'GL accounts are numbered per branch, e.g. GL10001001' },
      { label: 'BRANCH.NAME', control: input('branchName', { required: true, value: 'MAREX HEAD OFFICE', maxlength: 60, style: { width: '300px' } }) },
    ])),
    panel('Cards and limits', formGrid([
      { label: 'CARD.BIN', control: input('cardBin', { required: true, value: '777001', maxlength: 6, cls: 'mono', style: { width: '90px' } }), hint: 'first 6 digits of every card number' },
      { label: 'CARD.VALIDITY', control: input('cardValidityMonths', { value: '48', inputmode: 'numeric', cls: 'mono right', style: { width: '70px' } }), hint: 'months' },
      { label: 'CARD.TXN.LIMIT', control: input('cardTxnLimit', { value: '200.00', inputmode: 'decimal', cls: 'mono right', style: { width: '110px' } }), hint: 'BAM; largest card purchase, 0 = none; above it RC 61' },
      { label: 'OFFLINE.LIMIT', control: input('defaultOfflineLimit', { value: '20.00', inputmode: 'decimal', cls: 'mono right', style: { width: '110px' } }), hint: 'BAM; given to new POS terminals' },
    ])),
    panel('First administrator', formGrid([
      { label: 'OPERATOR.ID', control: input('operatorId', { required: true, maxlength: 8, cls: 'mono', placeholder: 'e.g. OMAR', style: { width: '120px' } }), hint: 'signs on to the operator console, role ADMIN' },
      { label: 'NAME', control: input('operatorName', { maxlength: 40, style: { width: '260px' } }) },
      { label: 'PASSWORD', control: input('password', { type: 'password', required: true, minlength: 8, style: { width: '200px' } }), hint: '8 or more; stored as a bcrypt hash, never logged' },
      { label: 'REPEAT', control: input('password2', { type: 'password', required: true, minlength: 8, style: { width: '200px' } }) },
    ])));

  async function install() {
    if (installed) return toast('E-301 The bank is already installed', 'bad');
    if (validate(form).length) return toast('E-101 Mandatory fields missing', 'bad');
    const b = formData(form);
    if (b.password !== b.password2) return toast('E-102 The two passwords do not match', 'bad');
    try {
      const r = await busy(form.parentElement.querySelector('.btn.primary'), api.post('/ops/setup', b));
      out.replaceChildren(exchangeView(r, { title: 'Install bank — 0600 / 900000' }));
      await report(r, 'Install bank');
      if (r.ok) setTimeout(() => { location.hash = '#/overview'; location.reload(); }, 1200);
    } catch (err) {
      toast(`E-400 ${err.message}`, 'bad');
    }
  }
  setKeys([{ key: 'F10', label: 'Install', run: install }]);

  return h('div', { class: 'stack' },
    installed
      ? note(h('b', {}, `${o.info.name} is installed`), ` (bank ${o.info.bank_code}, business date ${day(o.info.business_date)}). To start over, scrap it: Administration › Danger zone.`)
      : note(h('b', {}, 'This bank is not installed yet. '), 'Nothing else works until it is: the CBS answers 91 to everything but installation. The same can be done on the server with ', h('span', { class: 'mono' }, 'marex setup --file bank-setup.ini'), '.'),
    form,
    h('div', { class: 'bar' }, h('span', { class: 'grow' }, 'Yellow fields are mandatory · sent from terminal BACKOFF1 as 0600 / 900000'),
      button('Clear', () => form.reset()), h('button', { class: 'btn primary', type: 'button', disabled: installed, onclick: install }, 'Install the bank')),
    out);
}
