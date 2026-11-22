import AsyncStorage from '@react-native-async-storage/async-storage';
import { cleanupCacheFiles, isAvailable } from '../native/YtDlpBridge';

const REGISTRY_KEY = '@loma_cache_registry_v1';
const ONE_DAY_MS = 24 * 60 * 60 * 1000;

/** Limpa arquivos legados. O streaming atual mantém apenas URLs em memória. */
export async function startupCacheCheck() {
  if (!isAvailable()) return;
  try {
    const raw = await AsyncStorage.getItem(REGISTRY_KEY);
    if (!raw) return;
    const registry = JSON.parse(raw);
    if (!registry || typeof registry !== 'object' || Array.isArray(registry)) return;

    const now = Date.now();
    const eligible = Object.entries(registry).filter(([, entry]) => {
      if (typeof entry?.filePath !== 'string') return false;
      const lastUse = Number((entry.usado && entry.ultimoUso) || entry.dateDownload);
      return lastUse > 0 && now - lastUse > ONE_DAY_MS * (entry.usado ? 3 : 1);
    });
    if (!eligible.length) return;

    const result = await cleanupCacheFiles(eligible.map(([, entry]) => entry.filePath));
    if (!result?.success) return;
    const completed = new Set([...(result.removed || []), ...(result.missing || [])]);
    const remaining = Object.fromEntries(Object.entries(registry).filter(([, entry]) =>
      !completed.has(entry?.filePath)));
    await AsyncStorage.setItem(REGISTRY_KEY, JSON.stringify(remaining));
  } catch (error) {
    console.warn('[CACHE] Limpeza de arquivos antigos falhou:', error?.message);
  }
}
