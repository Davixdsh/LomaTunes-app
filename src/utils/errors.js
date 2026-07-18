/**
 * Errors Utility - LomaTunes Mobile
 * 
 * Funções utilitárias para tratamento e tradução de erros.
 * Centraliza a lógica de tradução de erros do Firebase para mensagens amigáveis.
 */

/**
 * Traduz erros do Firebase para mensagens amigáveis em português.
 * 
 * @param {string} firebaseError - Mensagem de erro do Firebase
 * @returns {string} Mensagem traduzida para o usuário
 */
export function translateFirebaseError(firebaseError) {
  if (!firebaseError) return 'Erro desconhecido';
  
  const errorLower = firebaseError.toLowerCase();
  
  // Erros de autenticação
  if (errorLower.includes('user-not-found')) {
    return 'Usuário não encontrado. Verifique seu email.';
  }
  if (errorLower.includes('wrong-password')) {
    return 'Senha incorreta. Tente novamente.';
  }
  if (errorLower.includes('invalid-email')) {
    return 'Email inválido. Verifique o formato.';
  }
  if (errorLower.includes('email-already-in-use')) {
    return 'Este email já está em uso. Tente fazer login.';
  }
  if (errorLower.includes('weak-password')) {
    return 'A senha é muito fraca. Use pelo menos 6 caracteres.';
  }
  if (errorLower.includes('invalid-credential')) {
    return 'Credenciais inválidas. Verifique email e senha.';
  }
  if (errorLower.includes('too-many-requests')) {
    return 'Muitas tentativas. Aguarde alguns minutos.';
  }
  if (errorLower.includes('network-request-failed')) {
    return 'Erro de conexão. Verifique sua internet.';
  }
  if (errorLower.includes('operation-not-allowed')) {
    return 'Este método de login não está habilitado.';
  }
  
  // Erros de Firestore
  if (errorLower.includes('permission-denied')) {
    return 'Sem permissão para acessar os dados.';
  }
  if (errorLower.includes('not-found')) {
    return 'Documento não encontrado.';
  }
  if (errorLower.includes('unavailable')) {
    return 'Serviço indisponível. Tente novamente.';
  }
  
  // Erros de rede
  if (errorLower.includes('fetch') || errorLower.includes('network')) {
    return 'Erro de conexão. Verifique sua internet.';
  }
  
  // Erro genérico
  return 'Ocorreu um erro. Tente novamente.';
}

/**
 * Formata erros de validação para exibição.
 * 
 * @param {object} errors - Objeto com erros de validação
 * @returns {string} Primeiro erro encontrado formatado
 */
export function formatValidationErrors(errors) {
  if (!errors || typeof errors !== 'object') return '';
  
  const firstError = Object.values(errors).find(e => e);
  return firstError || '';
}

export default {
  translateFirebaseError,
  formatValidationErrors,
};
