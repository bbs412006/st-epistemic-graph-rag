// Only reuse tokenization. Re-evaluate grants, dates, variants, revocations,
// query boosts and budgets on every request. No cache entry confers access.
import { compileDictionary, words } from './graph_primitives.js';

const lexicons = new WeakMap();
export function visibleLexicon(edges, terms) {
    const keys = new Set(terms);
    const saved = lexicons.get(edges);
    if (saved && saved.keys.size === keys.size) {
        let same = true;
        for (const name of keys) if (!saved.keys.has(name)) { same = false; break; }
        if (same) return saved;
    }

    // Incremental fast-path: if vocabulary only grew (the 99% normal-turn case),
    // preserve the existing per-fact tokenization cache and only re-tokenize facts
    // whose text actually contains one of the newly added terms.
    let addedTerms = null;
    if (saved && keys.size > saved.keys.size) {
        let isSuperset = true;
        for (const prev of saved.keys) {
            if (!keys.has(prev)) { isSuperset = false; break; }
        }
        if (isSuperset) {
            addedTerms = [];
            for (const term of keys) {
                if (!saved.keys.has(term)) addedTerms.push(String(term).toLowerCase());
            }
        }
    }

    // A dictionary can change after learning unrelated facts. Never share
    // a dictionary between two characters or keep the old vocabulary by ID.
    const dictionary = compileDictionary(keys);
    const tokens = addedTerms ? saved.tokens : new WeakMap();
    const version = addedTerms ? ((saved.version || 0) + 1) : 1;
    const history = addedTerms ? [...(saved.history || []), { version, added: addedTerms }] : [];
    const lexicon = {
        keys,
        dictionary,
        tokens,
        version,
        history,
        read(fact, text) {
            const old = tokens.get(fact);
            if (old && old.text === text) {
                if (old.version === version) return new Set(old.terms);
                if (addedTerms && old.version != null) {
                    const lower = text.toLowerCase();
                    let affected = false;
                    for (const step of history) {
                        if (step.version <= old.version) continue;
                        if (step.added.some(t => t && lower.includes(t))) {
                            affected = true;
                            break;
                        }
                    }
                    if (!affected) {
                        old.version = version;
                        return new Set(old.terms);
                    }
                }
            }
            const result = words(text, dictionary);
            // Long excerpts are rare and expensive to retain on mobile.
            if (text.length <= 1024 && result.size <= 128) tokens.set(fact, { text, terms: [...result], version });
            return result;
        }
    };
    lexicons.set(edges, lexicon);
    return lexicon;
}
