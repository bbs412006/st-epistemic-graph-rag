// Only reuse tokenization. Re-evaluate grants, dates, variants, revocations,
// query boosts and budgets on every request. No cache entry confers access.
import {compileDictionary, words} from './graph_primitives.js';

const lexicons = new WeakMap();
export function visibleLexicon(edges,terms) {
    const keys=new Set(terms);
    const saved=lexicons.get(edges);
    if (saved && saved.keys.size===keys.size) {
        let same=true;
        for (const name of keys) if (!saved.keys.has(name)) { same=false; break; }
        if (same) return saved;
    }
    // A dictionary can change after learning unrelated facts. Never share
    // a dictionary between two characters or keep the old vocabulary by ID.
    const dictionary=compileDictionary(keys);
    const tokens=new WeakMap();
    const lexicon={keys,dictionary,read(fact,text) {
        const old=tokens.get(fact);
        if (old && old.text===text) return new Set(old.terms);
        const result=words(text,dictionary);
        // Long excerpts are rare and expensive to retain on mobile.
        if (text.length<=1024 && result.size<=128) tokens.set(fact,{text,terms:[...result]});
        return result;
    }};
    lexicons.set(edges,lexicon);
    return lexicon;
}
