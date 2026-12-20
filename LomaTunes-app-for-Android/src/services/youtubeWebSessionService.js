/**
 * Optional YouTube Music web session: consent + transparency copy.
 *
 * Off by default. Nothing opens until the person reads this and
 * confirms. The session itself is captured and kept by native code;
 * JavaScript only stores that consent was given (versioned, per
 * local profile) and never sees cookie values.
 */
import AsyncStorage from '@react-native-async-storage/async-storage';
import {profileScopedKey} from './profileService';

// v2: scope now also covers the music search ranking (Home and
// queue were v1). The version recorded at connect time says which
// notice the person read.
export const WEB_SESSION_CONSENT_VERSION = 2;
const CONSENT_KEY = '@loma_youtube_web_consent_v1';

export const WEB_SESSION_TITLE = 'Sessão web do YouTube Music';

export const WEB_SESSION_TRANSPARENCY = [
  'Recurso opcional e desligado por padrão. Só liga se você confirmar aqui.',
  'Você entra na página oficial do Google/YouTube Music dentro do aplicativo. Sua senha e a verificação em duas etapas são digitadas só nessa página do Google — o LomaTunes não lê nem guarda sua senha.',
  'Depois do login, o aplicativo guarda a sessão web completa da sua conta (não é um código limitado). É essa sessão que permite mostrar a tela inicial, a fila de próximas músicas e os resultados da busca de músicas do seu YouTube Music.',
  'Todos os dados da sessão ficam no próprio dispositivo e não vão para nenhum outro lugar: sem servidor do LomaTunes, sem nuvem e sem envio para terceiros. A sessão só é usada nas requisições diretas deste aparelho ao YouTube/Google.',
  'A sessão fica cifrada e protegida neste aparelho, separada por perfil: no Windows com a proteção da sua conta do Windows (DPAPI) e no Android com chave guardada no aparelho (Keystore). Ela não fica em arquivo legível na pasta do aplicativo.',
  'Proteção honesta: isso impede outro usuário, disco roubado e leitura casual do arquivo. Um programa malicioso já rodando como você no Windows ainda poderia pedir ao Windows para descriptografar, porque o Windows não isola cada aplicativo. Não prometemos proteção absoluta.',
  'A sessão serve só para a tela inicial personalizada, para a fila de próximas músicas e para personalizar a busca de músicas (a mesma busca do YouTube Music, ordenada pela sua conta). Ela não é usada para baixar, extrair nem tocar músicas ou clipes. Salvar no histórico do YouTube continua sendo uma escolha separada, pelo login oficial por código.',
  'Você pode apagar a sessão deste aparelho a qualquer momento aqui. Apagar no aplicativo não revoga a sessão no Google; para revogar de verdade, encerre a sessão na sua conta do Google.',
  'O login oficial por código continua existindo para quem não quiser usar a sessão web. Sem sessão web, a tela inicial e a fila usam seu perfil local neste aparelho e a busca de músicas funciona sem conta, igual para todo mundo.',
  'O Google pode bloquear o login dentro do aplicativo em algumas contas. Se isso acontecer, o LomaTunes mostra o erro e o resto do aplicativo continua funcionando.',
];

export async function getWebSessionConsent() {
  try {
    const raw = await AsyncStorage.getItem(profileScopedKey(CONSENT_KEY));
    const parsed = JSON.parse(raw || 'null');
    return parsed?.version === WEB_SESSION_CONSENT_VERSION;
  } catch (_) {
    return false;
  }
}

export async function setWebSessionConsent() {
  try {
    await AsyncStorage.setItem(
      profileScopedKey(CONSENT_KEY),
      JSON.stringify({version: WEB_SESSION_CONSENT_VERSION, at: Date.now()}),
    );
  } catch (_) { /* consent is re-asked next time if storage failed */ }
}

export async function clearWebSessionConsent() {
  try {
    await AsyncStorage.removeItem(profileScopedKey(CONSENT_KEY));
  } catch (_) {}
}
