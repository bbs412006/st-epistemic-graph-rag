// Hierarchical cancellation & staleness leases:
// ChatSession -> TurnLease -> FloorSourceLease.
// Pure leaf module with zero runtime or host dependencies.

export function createLeaseExpiredError(reason = 'Lease expired') {
    const err = new Error(reason);
    err.name = 'AbortError';
    err.code = 'LEASE_EXPIRED';
    return err;
}

function makeController() {
    return typeof AbortController === 'function' ? new AbortController() : null;
}

export function createChatSession(chatId, { epoch = 0, isCurrentChat = null, onDispose = null } = {}) {
    const controller = makeController();
    const children = new Set();
    const bag = new Map();
    let disposed = false;

    const session = {
        chatId: String(chatId || ''),
        epoch,
        signal: controller?.signal || null,
        state: bag,
        get disposed() { return disposed; },
        isValid() {
            if (disposed || controller?.signal?.aborted) return false;
            if (typeof isCurrentChat === 'function' && !isCurrentChat(session.chatId, session.epoch)) return false;
            return true;
        },
        assert(reason = 'Chat session expired') {
            if (!session.isValid()) throw createLeaseExpiredError(reason);
        },
        issueTurn({ generation = 0, floor = null, swipe = null, stamp = '', userStamp = '', persona = '', filterHash = '' } = {}) {
            const turnCtrl = makeController();
            let turnDisposed = false;
            const cancelTurn = () => {
                if (turnDisposed) return;
                turnDisposed = true;
                children.delete(turnLease);
                try { turnCtrl?.abort(); } catch { /* ignore */ }
            };
            const turnLease = {
                kind: 'turn',
                chatId: session.chatId,
                epoch: session.epoch,
                generation,
                floor,
                swipe,
                stamp,
                userStamp,
                persona,
                filterHash,
                signal: turnCtrl?.signal || session.signal,
                dispose: cancelTurn,
                isValid(extraCheck = null) {
                    if (turnDisposed || turnCtrl?.signal?.aborted || !session.isValid()) return false;
                    if (typeof extraCheck === 'function' && !extraCheck(turnLease)) return false;
                    return true;
                },
                assert(reason = 'Turn lease expired', extraCheck = null) {
                    if (!turnLease.isValid(extraCheck)) throw createLeaseExpiredError(reason);
                },
                deriveFloor(override = {}) {
                    const spec = {
                        floor: override.floor ?? floor,
                        swipe: override.swipe ?? swipe,
                        stamp: override.stamp ?? stamp,
                        userStamp: override.userStamp ?? userStamp,
                        persona: override.persona ?? persona,
                        filterHash: override.filterHash ?? filterHash,
                    };
                    return {
                        kind: 'floor',
                        ...spec,
                        chatId: session.chatId,
                        epoch: session.epoch,
                        generation,
                        signal: turnLease.signal,
                        isValid(liveSpec = null) {
                            if (!turnLease.isValid()) return false;
                            if (!liveSpec || typeof liveSpec !== 'object') return true;
                            if (spec.floor != null && liveSpec.floor != null && liveSpec.floor !== spec.floor) return false;
                            if (spec.swipe != null && liveSpec.swipe != null && liveSpec.swipe !== spec.swipe) return false;
                            if (spec.stamp && liveSpec.stamp && liveSpec.stamp !== spec.stamp) return false;
                            if (spec.userStamp && liveSpec.userStamp && liveSpec.userStamp !== spec.userStamp) return false;
                            if (spec.persona && liveSpec.persona && liveSpec.persona !== spec.persona) return false;
                            if (spec.filterHash && liveSpec.filterHash && liveSpec.filterHash !== spec.filterHash) return false;
                            return true;
                        },
                        assert(liveSpec = null, reason = 'Floor source lease expired') {
                            if (!this.isValid(liveSpec)) throw createLeaseExpiredError(reason);
                        },
                    };
                },
            };
            if (disposed) {
                cancelTurn();
            } else {
                children.add(turnLease);
            }
            return turnLease;
        },
        dispose() {
            if (disposed) return;
            disposed = true;
            for (const child of [...children]) child.dispose();
            children.clear();
            try { controller?.abort(); } catch { /* ignore */ }
            bag.clear();
            if (typeof onDispose === 'function') {
                try { onDispose(session); } catch { /* ignore */ }
            }
        },
    };
    return session;
}
