const westernDigits = (text: string) => text.replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x660)).replace(/[۰-۹]/g, (d) => String(d.charCodeAt(0) - 0x6f0));

/** A phone typed where a person's name belongs: seven digits or more and no letters. */
export const looksLikePhone = (text: string) => {
  const plain = westernDigits(text);
  return !/\p{L}/u.test(plain) && plain.replace(/\D/g, '').length >= 7;
};

/**
 * «عناية» and the mobile of a supplier or customer. Some records hold the phone in the contact name, which printed it in
 * the «عناية» box: it goes to the mobile when that is empty, and the name is left out.
 */
export function contactOf(attn?: string | null, mobile?: string | null): { attn: string | null; mobile: string | null } {
  const name = attn?.trim() || null;
  const phone = mobile?.trim() || null;
  if (!name || !looksLikePhone(name)) return { attn: name, mobile: phone };
  return { attn: null, mobile: phone ?? name };
}
