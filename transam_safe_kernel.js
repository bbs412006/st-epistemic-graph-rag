import { fingerprint, patchStockFunctions } from './transam_patch_utils.js';

// A quoted tag in a player line, history, or system prose cannot claim the
// request. Older presets also send the entire system block as a context tag.
const summaryHead = /^(?:\[TRANS-AM BIG SUMMARY REQUEST\][ \t]*(?:\r?\n|$)|<ta_big_summary_context(?:\s[^>]*)?>[\s\S]*<\/ta_big_summary_context>\s*$)/i;

export function patchSafeConsoleRouting(source) {
    return patchStockFunctions(source, {
        isBigSummaryRequest: [['200:ebc618b7'], () => `/* P33-haro-console-routing */
function isBigSummaryRequest(data) {
  return Array.isArray(data?.messages) && data.messages.some(m => {
    if (m?.role !== 'system') return false;
    const text = Array.isArray(m.content) ? m.content.map(p => p?.text || '').join('\\n') : m.content;
    return typeof text === 'string' && ${summaryHead}.test(text.trimStart());
  });
}`],
    });
}

function patchRouting(fn) {
    return fn.replace(/        return body\.messages\.some\(m => \{[\s\S]*?\n        \}\);/, () =>
        '        /* P33-haro-safe-kernel */\n' +
        "        return body.messages.some(m => normalizedMessageRole(m) === 'system' &&\n" +
        '            ' + summaryHead + '.test(getMsgText(m).trimStart()));');
}

// Keep the P10 marker and legacy SOURCE 0 protocol, but require a system
// instruction for the latter as well. The source may quote any test token.
// X006 now accepts Google native contents as well as messages. A story
// quoting SOURCE 0, a test token or an example schema is not a memory job.
function nativeGraphRequest(body) {
    if (!body || typeof body !== 'object') return false;
    /* haro-bridge v1 P10-marker */
    const header = /^\[TRANS-AM (?:GRAPH RAG|HARO) MEMORY REQUEST\][ \t]*(?:\r?\n|$)/;
    const schema = /STRUCTURED CONTINUITY ARCHIVE TASK|Extract retrospective memories|"items"\s*:\s*\[[\s\S]*?"source"\s*:\s*0[\s\S]*?"facts"/;
    const nativeText = obj => typeof obj === 'string' ? obj : Array.isArray(obj?.parts)
        ? obj.parts.map(part => typeof part === 'string' ? part : part?.text || '').join('\n') : obj?.text || '';
    let task = false, source = false;
    function inspect(role, text) {
        if (typeof text !== 'string') return false;
        if (role === 'user') source ||= /^SOURCE 0\r?\n/m.test(text);
        if (role !== 'system' && role !== 'developer') return false;
        task ||= schema.test(text);
        return header.test(text.trimStart());
    }
    if (Array.isArray(body.messages)) {
        for (const m of body.messages) {
            if (m && inspect(normalizedMessageRole(m), getMsgText(m))) return true;
        }
    }
    if (Array.isArray(body.contents) && body.contents.length) {
        if (inspect('system', nativeText(body.systemInstruction || body.system_instruction))) return true;
        for (const c of body.contents) {
            if (c && inspect(String(c.role || 'user').toLowerCase(), nativeText(c))) return true;
        }
    }
    return task && source && !isTransAmBigSummaryRequest(body);
}

function patchGraphRequest(fn) {
    return fn.replace(/        if \(isTinyProbeRequest\(body\)\)[\s\S]*?        let hasSource0User/, () => String.raw`        /* haro-bridge v1 P10-marker */
        if (body.messages.some(m => normalizedMessageRole(m) === 'system' &&
            /^\[TRANS-AM GRAPH RAG MEMORY REQUEST\][ \t]*(?:\r?\n|$)/.test(getMsgText(m).trimStart()))) return true;
        if (isTinyProbeRequest(body) || isTransAmBigSummaryRequest(body)) return false;
        let hasSource0User`)
        .replace('        const allTexts = [];\n', '')
        .replace(/            if \(txt\.includes\('SYNTHETIC_LOCAL_TEST'\)\) return false;\n            allTexts\.push\(txt\);\n/, '')
        .replace(/        if \(!hasSource0User\)[\s\S]*?        return hasSource0User/, '        return hasSource0User');
}

function patchUtility(fn) {
    return fn.replace(/        return body\.messages\.some\([^\n]+/, `        let last;
        for (let i = body.messages.length - 1; i >= 0; i--) {
            if (normalizedMessageRole(body.messages[i]) === 'user') { last = body.messages[i]; break; }
        }
        if (!last) return false;
        const cmd = getMsgText(last).trim();
        if (cmd === '[[TA-COT-SLOT-CHECK]]') return true;
        return cmd === 'SYNTHETIC_LOCAL_TEST' && isTinyProbeRequest(body) &&
            body.messages.some(m => normalizedMessageRole(m) === 'system' &&
                getMsgText(m).trim() === 'Return only the supplied token.');`);
}

// Drain only the decoder's buffered text. pending() and payload('[DONE]')
// would invent a successful stop even when no terminal frame arrived.
const failedStream = String.raw`            } catch (err) {
                if (aborted || run.signal.aborted) {
                    finishRun({ endedCleanly: false, cancelled: true, ...failureDetails(err) });
                    throw err;
                }
                const failure = failureDetails(err);
                let tail = '';
                try {
                    tail = decoder.flushUnmaskers().content || '';
                    if (!tail && !decoder.chars && frameMeta.tailRaw) {
                        tail = salvageIncompletePayload(frameMeta.tailRaw, toolName)?.text || '';
                        if (tail) {
                            decoder.chars += tail.length;
                            run.content(tail.length, estimateTextTokenCount(tail));
                        }
                    }
                } catch (_) {}
                const frames = [];
                if (tail) {
                    if (decoder.protocol === 'google') {
                        frames.push({ candidates: [{ index: 0, content: { role: 'model', parts: [{ text: tail }] } }] });
                    } else if (decoder.protocol === 'anthropic') {
                        frames.push({ type: 'content_block_delta', index: decoder.anthropicSlot.lastTextIndex || 0, delta: { type: 'text_delta', text: tail } });
                    } else {
                        frames.push({ object: 'chat.completion.chunk', choices: [{ index: 0, delta: { content: tail }, finish_reason: null }] });
                    }
                }
                frames.push({ error: { code: failure.error, message: '上游响应中断，未收到完整回复' } });
                finishRun({ endedCleanly: false, salvaged: decoder.chars > 0, ...failure });
                yield serializeFrames(frames.map(frame => JSON.stringify(frame)));
                return;
            }

            if (aborted) return;
            if (frameMeta.endedByGrace) {
                try { run.markTerminalEnd?.(); } catch (_) {}
            }
            if (decoder.protocol === 'openai' && !decoder.done) {
                const doneBytes = serializeFrames(decoder.payload('[DONE]'));
                if (doneBytes) yield doneBytes;
            } else if (frameMeta.terminalAt) {
                decoder.done = true;
            }
`;

function patchToolStream(fn) {
    // A real finish_reason without [DONE] is valid. A socket close, idle
    // timeout or unfinished record alone cannot substitute for one.
    const start = fn.indexOf('            } catch (err) {\n                if (!aborted && !decoder.done)');
    const end = fn.indexOf('            finishRun({ connectionCompleted: true });\n            setTimeout', start);
    if (start < 0 || end <= start) return fn;
    return (fn.slice(0, start) + `                if (frameMeta.endedByIdleTimeout) throw makeTransportError('sse_idle_timeout');
                if (frameMeta.incompleteRecord) throw makeTransportError('invalid_event_json');
                if (!decoder.done && !frameMeta.terminalAt) {
                    throw makeTransportError(decoder.chars || decoder.outputTokens ? 'upstream_stream_incomplete' : 'upstream_closed_empty');
                }
` + failedStream + fn.slice(end))
        .replace('if (decoder.done || decoder.chars > 0)', 'if (decoder.done && decoder.integrity)');
}

// Plain streams are also used after a provider rejects the tool-shaped
// request. Keep already displayed fragments but propagate the same error.
function patchPlainStream(fn) {
    return fn.replace('let sawUpstreamError = false;', "let sawUpstreamError = false;\n            let badFrame = false;")
        .replace("const rawPayload = line.slice(5).trimStart();", "const rawPayload = line.slice(5).trim();")
        .replace("if (!trimmedLine) return '';", "if (badFrame || !trimmedLine) return '';")
        .replace(/                        const evPrefix = pendingEventLine;\n                        pendingEventLine = '';\n                        const rescued = salvageIncompletePayload\(line, ''\);/, "                        pendingEventLine = '';\n                        badFrame = true;\n                        const rescued = salvageIncompletePayload(line, '');")
        .replace("return evPrefix + line + '\\n\\n';", "return '';")
        .replace('out += processPayloadObject(elemObj);\n                                } catch (_) {}', 'out += processPayloadObject(elemObj);\n                                } catch (_) { badFrame = true; }')
        .replace('if (sawDone || sawAnthropicStop || sawUpstreamError)', 'if (badFrame || sawDone || sawAnthropicStop || sawUpstreamError)')
        .replace("const rescued = salvageIncompletePayload(lineBuf, '');", "badFrame = true;\n                            const rescued = salvageIncompletePayload(lineBuf, '');")
        .replace(/                const prematureEmptyClose = [\s\S]*?                let flushTail = '';/, () => `                const missingEnd = !sawDone && !sawAnthropicStop && !hasRealFinishReason();
                if (!sawUpstreamError && !run?.signal?.aborted && (badFrame || endedByIdleTimeout || missingEnd)) {
                    const code = badFrame ? 'invalid_event_json' : endedByIdleTimeout ? 'sse_idle_timeout'
                        : totalEmittedChars || hadAnyReasoning || sawToolCallPayload ? 'upstream_stream_incomplete' : 'upstream_closed_empty';
                    const message = '上游响应中断，未收到完整回复';
                    run?.update?.({ error: code, errorMessage: message, endedCleanly: false, salvaged: totalEmittedChars > 0 });
                    await writer.write(encoder.encode('data: ' + JSON.stringify({ error: { code, message } }) + '\\n\\n'));
                    await writer.close();
                    return;
                }
                let flushTail = '';`)
        .replace("patch.endedCleanly = true;", "patch.endedCleanly = !sawUpstreamError && !recordedFinishReasons.some(isTruncationReason);")
        .replace(", finishReason: 'STOP' }] }) + '\\n\\n'\n                            : isAnthropicOutErr", " }] }) + '\\n\\n'\n                            : isAnthropicOutErr")
        .replace(/                    if \(totalEmittedChars > 0 \|\| salvagedTail\) \{[\s\S]*?                        await writer\.close\(\);/, () => `                    if (!run?.signal?.aborted) {
                        const failure = failureDetails(err);
                        run?.update?.({ ...failure, endedCleanly: false, salvaged: totalEmittedChars > 0, recoveredChars: totalEmittedChars });
                        const error = { message: '上游响应中断，未收到完整回复', code: failure.error };
                        await writer.write(encoder.encode(salvagedTail + 'data: ' + JSON.stringify({ error }) + '\\n\\n'));
                        await writer.close();`);
}

function patchPlainJson(fn) {
    // Validate the original JSON once, outside the optional unmasking
    // fallback. Other plugins' non-JSON responses keep their passthrough.
    return fn.replace('        if (!rawText || !rawText.trim()) return firstResponse;', `        const expectJson = run?.stats?.requestTier === 'story' || /json/i.test(firstResponse.headers.get('content-type') || '');
        if (!rawText || !rawText.trim()) {
            if (expectJson) throw makeTransportError('invalid_json_response');
            return firstResponse;
        }`)
        .replace('        try {\n            const parsed = JSON.parse(rawText);', `        let parsed;
        try { parsed = JSON.parse(rawText); } catch (_) {
            if (expectJson) throw makeTransportError('invalid_json_response');
            return firstResponse;
        }
        if (expectJson && (!parsed || typeof parsed !== 'object')) throw makeTransportError('invalid_json_response');
        try {`);
}

// The watchdog previously cleared the error when a partial reply could
// be preserved, then let a stalled reader close as if the generation ended.
function patchObservedStream(fn) {
    return fn.replace(/            \/\/ v4\.6\.2[^\n]*断流保护触发且已有正文[^\n]*\n[^\n]*\n            if \(run\.stats\.idleGraceful && !outSettled\) return;\n/, '')
        .replace('settleOut(run.stats.idleGraceful ? null : abortErr());', 'settleOut(abortErr());')
        .replace(/                    if \(run\.stats\.idleGraceful\) \{[\s\S]*?\n                    \}\n/, '')
        .replace('if (run.stats.recoveredChars > 0) {', 'if (run.terminalEnded && !run.stats.error) {');
}

// 2.1.1.0 adds self-owned plugin takeover helpers. Keep /embeddings and GET /models
// bypassed, but never allow quoted tokens in story dialogue or memory jobs to trigger
// a hard bypass or hijack Haro request routing.
function patchHardBypass(fn) {
    return fn.replace(
        "        if (rawText && (rawText.includes('SYNTHETIC_LOCAL_TEST') || rawText.includes('[[TA-COT-SLOT-CHECK]]') || rawText.includes(SELF_HEAL_SCANNER_MARKER))) {\n            return true;\n        }",
        `        if (rawText && (rawText.includes('SYNTHETIC_LOCAL_TEST') || rawText.includes('[[TA-COT-SLOT-CHECK]]') || rawText.includes(SELF_HEAL_SCANNER_MARKER))) {
            try {
                const parsed = JSON.parse(rawText);
                if (parsed && typeof parsed === 'object') {
                    if (isTransAmUtilityRequest(parsed)) return true;
                    if (Array.isArray(parsed.messages) && parsed.messages.some(m => normalizedMessageRole(m) === 'system' && getMsgText(m).trimStart().startsWith(SELF_HEAL_SCANNER_MARKER))) return true;
                }
            } catch (_) {}
        }`
    );
}

function patchMarkerCheck() {
    return `    function bodyContainsMarkerText(body, marker) {
        if (!body || !marker) return false;
        const escaped = marker.replace(/[.*+?^$\{}()|[\\]\\\\]/g, '\\\\$&');
        const headRx = new RegExp('^' + escaped + '[ \\t]*(?:\\r?\\n|$)');
        const hasHead = txt => typeof txt === 'string' && headRx.test(txt.trimStart());
        if (Array.isArray(body.messages)) {
            for (const m of body.messages) {
                const role = normalizedMessageRole(m);
                if ((role === 'system' || role === 'developer') && hasHead(getMsgText(m))) return true;
            }
        }
        const sysObj = body.systemInstruction || body.system_instruction;
        if (sysObj) {
            if (typeof sysObj === 'string' && hasHead(sysObj)) return true;
            if (Array.isArray(sysObj.parts) && sysObj.parts.some(p => hasHead(typeof p === 'string' ? p : (p?.text || '')))) return true;
            if (typeof sysObj.text === 'string' && hasHead(sysObj.text)) return true;
        }
        return false;
    }`;
}

function patchStripHaroMarker(fn) {
    return fn.replace(
        '            for (const m of body.messages) {\n                if (!m) continue;',
        "            for (const m of body.messages) {\n                if (!m) continue;\n                const role = normalizedMessageRole(m);\n                if (role !== 'system' && role !== 'developer') continue;"
    ).replace(
        /\n        if \(Array\.isArray\(body\.contents\)\) \{[\s\S]*?\n        \}/,
        ''
    );
}

const v2110Changes = {
    isHardBypassEndpointOrBody: ['663:585f4096', patchHardBypass],
    bodyContainsMarkerText: ['1088:c8fd8515', patchMarkerCheck],
    stripHaroMemoryMarkerInPlace: ['2468:6844e400', patchStripHaroMarker],
};

// All routing and transport edits target the same P32 kernel. Verify each
// affected function with its original indentation, leaving unrelated edits
// and line endings untouched. A partial update should not signal readiness.
const changes = {
    isTransAmBigSummaryRequest: [['317:e7642d29', '306:2c3b4a13'], patchRouting],
    isTransAmGraphRagMemoryRequest: ['1650:8d060239', patchGraphRequest],
    classifyBaiBaiBookRequest: ['2789:143e16fd', fn => fn.replace(/        \/\/ v4\.6\.6[^\n]*大总结请求[^\n]*\n        if \(headText\.includes\([^\n]*\n            return 'baibai_memory';\n        \}\n/, '')],
    isTransAmUtilityRequest: ['205:4051565e', patchUtility],
    isBaiBaiBookOrExplicitBypassPluginRequest: ['1660:e129d21e', fn => fn.replace(/        if \(Array\.isArray\(body\.messages\)[^\n]*SYNTHETIC_LOCAL_TEST[^\n]*/, '        if (isTransAmUtilityRequest(body)) return true;')],
    buildStreamTypesettingSpec: [['14643:8197a5bc', '16126:e9989661'], fn => fn.replace(' && !/\\[\\[TA-COT-SLOT-CHECK\\]\\]/.test(sanitizedControlText)', '')],
    handleYieldSettingsReady: ['6773:b80ab5b7', fn => fn.replace(" || t.includes('SYNTHETIC_LOCAL_TEST')", '')],
    transformStreamResponse: ['13779:5d3e4e4c', patchToolStream],
    createResilientPlainSseResponse: ['52843:3c56dce3', patchPlainStream],
    handleResilientPlainJsonResponse: ['11813:4f91edc8', patchPlainJson],
    // Invalid JSON is still available in the kernel's last-raw-response cache
    // for manual recovery. Do not turn a fragment into a successful message.
    transformJsonResponse: ['3728:ee019c0', fn => fn.replace(/            const salvaged = salvageIncompletePayload[\s\S]+?(?=            throw makeTransportError\('invalid_json_response'\);)/, '')],
    observeStream: ['9947:389937d0', patchObservedStream],
    createRun: ['17376:9d202822', fn => fn
        .replace('finalPatch.error = undefined;', "finalPatch.error = 'idle_timeout';")
        .replace('finalPatch.errorMessage = undefined;', "finalPatch.errorMessage = stats.warning || '上游响应超时';")
        .replace('已自动收尾并保留已接收的', '回复中断，已接收')],
};

export function patchSafeKernel(source) {
    if (!source || source.includes('/* P33-haro-safe-kernel */')) return source;
    const allSpecs = { ...changes, ...v2110Changes };
    const pattern = new RegExp('^    (?:async )?function (' + Object.keys(changes).join('|') + ')\\([^\\n]*\\) \\{[\\s\\S]*?^    \\}', 'gm');
    const matches = [...source.matchAll(pattern)];
    if (matches.length !== Object.keys(changes).length) return source;
    const optPattern = new RegExp('^    (?:async )?function (' + Object.keys(v2110Changes).join('|') + ')\\([^\\n]*\\) \\{[\\s\\S]*?^    \\}', 'gm');
    const optMatches = [...source.matchAll(optPattern)];
    if (optMatches.length !== 0 && optMatches.length !== Object.keys(v2110Changes).length) return source;
    const edits = new Map();
    for (const [fn, name] of [...matches, ...optMatches]) {
        const [expected, apply] = allSpecs[name];
        const allowed = Array.isArray(expected) ? expected : [expected];
        const lf = fn.replaceAll('\r\n', '\n');
        const sig = fingerprint(lf);
        const native = name === 'isTransAmGraphRagMemoryRequest' && sig === '3567:6f391508';
        if (edits.has(name) || (!native && !allowed.includes(sig))) return source;
        const replacement = native ? nativeGraphRequest.toString()
            .replace('function nativeGraphRequest(', 'function isTransAmGraphRagMemoryRequest(').replace(/^/gm, '    ') : apply(lf);
        if (replacement === lf) return source;
        edits.set(name, fn.includes('\r\n') ? replacement.replaceAll('\n', '\r\n') : replacement);
    }
    const combinedPattern = new RegExp('^    (?:async )?function (' + [...edits.keys()].join('|') + ')\\([^\\n]*\\) \\{[\\s\\S]*?^    \\}', 'gm');
    return source.replace(combinedPattern, (_, name) => edits.get(name));
}
