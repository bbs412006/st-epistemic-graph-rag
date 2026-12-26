// The server receives only encrypted ciphertext in extension settings.
const enc = new TextEncoder();
const dec = new TextDecoder();
const ITERATIONS = 310000;
const b64 = bytes => btoa(String.fromCharCode(...new Uint8Array(bytes)));
const unb64 = value => Uint8Array.from(atob(value), c => c.charCodeAt(0));
function cryptoApi() {
    if (!globalThis.crypto?.subtle) throw Error('加密密钥需要 HTTPS 或 localhost 安全环境');
    return globalThis.crypto;
}
function aad(kind, config) {
    return enc.encode(JSON.stringify(['haro-vault-v1', kind, config.baseUrl, config.apiFormat || 'auto']));
}
export function validVault(v) {
    return Boolean(v && v.version === 1 && v.iterations === ITERATIONS &&
        typeof v.salt === 'string' && v.salt.length === 24 &&
        typeof v.iv === 'string' && v.iv.length === 16 &&
        typeof v.ciphertext === 'string' && v.ciphertext.length >= 24 && v.ciphertext.length <= 12000);
}
async function derive(passphrase, salt) {
    if (typeof passphrase !== 'string' || passphrase.length < 12 || passphrase.length > 1024) throw Error('请输入至少 12 字符的独立密钥保险库密码');
    const subtle = cryptoApi().subtle;
    const material = await subtle.importKey('raw', enc.encode(passphrase), 'PBKDF2', false, ['deriveKey']);
    return subtle.deriveKey({name:'PBKDF2', salt, iterations:ITERATIONS, hash:'SHA-256'}, material, {name:'AES-GCM',length:256}, false, ['encrypt','decrypt']);
}
export async function encryptProviderKey(kind, config, key, passphrase) {
    if(typeof key !== 'string' || !key.trim() || key.length > 8000) throw Error('请填写有效 API Key');
    const c = cryptoApi(), salt = c.getRandomValues(new Uint8Array(16)), iv = c.getRandomValues(new Uint8Array(12));
    const secret = await derive(passphrase,salt);
    const cipher = await c.subtle.encrypt({name:'AES-GCM',iv,additionalData:aad(kind,config)}, secret, enc.encode(key.trim()));
    return {version:1,iterations:ITERATIONS,salt:b64(salt),iv:b64(iv),ciphertext:b64(cipher)};
}
export async function decryptProviderKey(kind, config, vault, passphrase) {
    if (!validVault(vault)) throw Error('没有有效的加密密钥，请重新保存');
    const secret = await derive(passphrase, unb64(vault.salt));
    try {
        const plain = await cryptoApi().subtle.decrypt({name:'AES-GCM',iv:unb64(vault.iv),additionalData:aad(kind,config)},secret,unb64(vault.ciphertext));
        return dec.decode(plain);
    } catch { throw Error('保险库密码错误、接口地址已变化或密文损坏'); }
}
export function sameVaultBinding(a,b) {
    const direct = mode => mode === 'openai-compatible' || mode === 'rerank-api';
    return direct(a?.mode) && a?.mode === b?.mode &&
        a.baseUrl === b.baseUrl && (a.apiFormat || 'auto') === (b.apiFormat || 'auto');
}
