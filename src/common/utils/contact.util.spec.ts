import { contactOf } from './contact.util';

describe('contactOf', () => {
  it('keeps a name and its mobile', () => expect(contactOf(' أ. سالم ', '0551234567')).toEqual({ attn: 'أ. سالم', mobile: '0551234567' }));
  it('moves a phone typed as the name to the empty mobile', () => expect(contactOf('٠٥٥ ١٢٣ ٤٥٦٧', '')).toEqual({ attn: null, mobile: '٠٥٥ ١٢٣ ٤٥٦٧' }));
  it('drops it when the mobile is known', () => expect(contactOf('+966 55 123 4567', '0148000000')).toEqual({ attn: null, mobile: '0148000000' }));
  it('leaves a name that carries a number', () => expect(contactOf('مكتب 1234567', null)).toEqual({ attn: 'مكتب 1234567', mobile: null }));
});
