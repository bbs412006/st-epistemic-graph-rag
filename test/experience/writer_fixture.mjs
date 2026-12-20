import assert from 'node:assert/strict';

// Verify the embedded writer byte for byte against a local factory. Never
// evaluate code obtained from the input preset.
export async function checkedWriter(source,resolveModule) {
    return (await checkedFactories(source,resolveModule)).mountRubyWriting;
}

export async function checkedFactories(source,resolveModule) {
    const {mountRubyWriting,createHaroSummaryOrder}=await import(resolveModule('transam_ruby.js'));
    const text=source.replaceAll('\r\n','\n');
    if (!text.includes('/* Haro scoped analysis v1 */')) {
        assert.ok(text.includes(mountRubyWriting.toString().replaceAll('\r\n','\n')));
        return {mountRubyWriting, createHaroSummaryOrder};
    }
    const {patchScopedWorkflow}=await import(resolveModule('transam_scoped.js'));
    const skeleton='const haroSummaryOrder = ('+createHaroSummaryOrder.toString()+')();\n('+
        mountRubyWriting.toString()+')({\n    host, doc, ctx,';
    const patched=patchScopedWorkflow(skeleton);
    assert.ok(patched.includes('/* Haro scoped analysis v1 */'));
    const expected=patched.slice(patched.indexOf('function mountRubyWriting('),patched.lastIndexOf(')({\n    host, doc, ctx,'));
    assert.ok(text.includes(expected),'scoped writer differs from shipped factory');
    assert.ok(text.includes(patched.slice(0,patched.indexOf('\n(function mountRubyWriting('))),'archive coordinator must match writer');
    const order=patched.slice('const haroSummaryOrder = ('.length,patched.indexOf(')();\n'));
    return {mountRubyWriting:Function('return ('+expected+')')(),
        createHaroSummaryOrder:Function('return ('+order+')')()};
}
