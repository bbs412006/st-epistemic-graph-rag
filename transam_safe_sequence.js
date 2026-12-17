import { upgradeRubyWriting } from './transam_ruby.js';

// When upgrading a linked P31 console, install the review first. If a
// customised console cannot acquire P32, preserve its original scheduler.
export function patchSafeSequence(source) {
    return source.includes('/* P32-haro-review */') ? upgradeRubyWriting(source) : source;
}
