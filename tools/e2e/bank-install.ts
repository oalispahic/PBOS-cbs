// Shared by the end-to-end tests: make sure the bank under test is
// installed (a fresh stack starts NEW and answers 91 to everything else),
// and learn its identity, since account numbers, GL accounts and PANs carry
// the bank code, branch and card BIN chosen at installation.

import { randomBytes } from 'node:crypto';
import { IsoLink, messages, sender, ADMIN, parseKv } from '@pbos/iso8583';

export type BankIdentity = { bank: string; branch: string; bin: string; capitalGl: string; vaultGl: string };

export async function ensureInstalled(cbs: IsoLink): Promise<BankIdentity> {
  const bo = sender('BACKOFF1', '2');
  let st = parseKv((await cbs.request(messages.admin(bo, ADMIN.STATUS, {}))).response.f(48));
  if (st.BANK_STATUS !== 'OPEN') {
    // Defaults, as the setup wizard proposes them; the admin password is thrown away.
    const e = await cbs.request(messages.admin(bo, ADMIN.INSTALL_BANK, {
      f48: {
        BANK_NAME: 'MAREX BANKING SYSTEM', BANK_CODE: '777', COUNTRY: 'BA', BRANCH_CODE: '001',
        BRANCH_NAME: 'MAREX HEAD OFFICE', CARD_BIN: '777001', OPR: 'E2EADMIN', PWD: randomBytes(12).toString('hex'),
      },
    }));
    if (e.response.f(39) !== '00') throw new Error(`could not install the bank: ${e.response.f(39)}`);
    st = parseKv((await cbs.request(messages.admin(bo, ADMIN.STATUS, {}))).response.f(48));
  }
  return { bank: st.BANK, branch: st.BRANCH, bin: st.CARD_BIN, capitalGl: `GL30001${st.BRANCH}`, vaultGl: `GL10001${st.BRANCH}` };
}
