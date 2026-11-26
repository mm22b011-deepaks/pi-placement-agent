export function recipientJid(number) {
  if (!/^\+?[1-9]\d{7,14}$/.test(number || '')) throw new Error('Use a phone number with country code, e.g. +919876543210');
  return `${number.replace(/^\+/, '')}@s.whatsapp.net`;
}
