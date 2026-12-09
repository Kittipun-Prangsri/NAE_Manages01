// How the bot reads the NHSO portal's save result.  The helper extension has the
// same rules in extension/nhso-endpoint-helper/rules.js (it cannot import this).

// "ไม่สำเร็จ" contains "สำเร็จ", so a failure must be recognised before success.
const SAVE_FAILURE = /ไม่สำเร็จ|ล้มเหลว|ผิดพลาด|ไม่สามารถ|ไม่สมบูรณ์|ไม่ถูกต้อง|\b(error|fail|failed)\b/i;

export const isSaveFailureText = text => SAVE_FAILURE.test(String(text || ''));
export const isSaveSuccessText = text => !isSaveFailureText(text) && /พิมพ์|สำเร็จ/.test(String(text || ''));
