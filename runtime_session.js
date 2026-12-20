// Haro runtime · The current graph, provider services and local storage.
import { GraphStorage } from './db_store.js';
import { EmbeddingService } from './embedding_service.js';
import { EXTENSION_NAME, getSettings, providerSettingsVerifier } from './runtime_config.js';
import { LongTermEpistemicGraph } from './long_term_graph_rag.js';
import { extension_settings } from '../../../extensions.js';
import { panelState } from './runtime_state.js';
import { confirmProviderSettingsSave } from './provider_settings_save.js';
import { eventSource, event_types, saveSettings } from '../../../../script.js';

export const storage = new GraphStorage();
export const embedder = new EmbeddingService({ getConfig: () => getSettings().vectorApi });
export const graph = new LongTermEpistemicGraph(embedder);

// Called inside enqueueProviderSave. The host serializes extension_settings
// directly. Only stage provider fields and keep unrelated preferences live.
export async function saveProviderChanges(settings, updates, applyKeys) {
    const draft = { ...updates };
    for (const key of Object.keys(settings)) {
        if (Object.hasOwn(updates, key)) continue;
        Object.defineProperty(draft, key, {
            enumerable: true,
            get: () => settings[key],
            set: value => { settings[key] = value; }
        });
    }
    if (extension_settings[EXTENSION_NAME] !== settings) throw Error('酒馆设置已变化，请重新保存接口配置。');
    panelState.activeDuringProviderSave = settings;
    try {
        extension_settings[EXTENSION_NAME] = draft;
        await confirmProviderSettingsSave({
            save: () => saveSettings(),
            verify: providerSettingsVerifier(updates),
            subscribe: handler => {
                eventSource.on(event_types.SETTINGS_UPDATED, handler);
                return () => eventSource.removeListener(event_types.SETTINGS_UPDATED, handler);
            }
        });
        if (extension_settings[EXTENSION_NAME] !== draft) throw Error('酒馆设置已变化，请重新核对接口配置。');
        Object.assign(settings, updates);
        applyKeys?.();
        if (updates.vectorApi) embedder.invalidateConfig?.();
    } finally {
        panelState.activeDuringProviderSave = null;
        if (extension_settings[EXTENSION_NAME] === draft) extension_settings[EXTENSION_NAME] = settings;
    }
}
