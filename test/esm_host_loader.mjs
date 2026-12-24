// Node.js module.register hook that redirects SillyTavern host relative imports
// (../../../extensions.js, ../../../../script.js, ../../../popup.js) to test/esm_host_stub.mjs
// for faithful native-ESM integration tests.

const STUB_URL = new URL('./esm_host_stub.mjs', import.meta.url).href;
const HOST_TARGETS = new Set([
    '../../../extensions.js',
    '../../../../script.js',
    '../../../popup.js',
]);

export async function resolve(specifier, context, nextResolve) {
    if (HOST_TARGETS.has(specifier)) {
        return { url: STUB_URL, shortCircuit: true };
    }
    return nextResolve(specifier, context);
}
