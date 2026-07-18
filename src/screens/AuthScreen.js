/**
 * AuthScreen - LomaTunes Mobile
 * 
 * Tela de autenticação completa com Login e Registro.
 * 
 * Funcionalidades:
 * - Formulário de Login (email + senha)
 * - Formulário de Registro (nome + email + senha + confirmação)
 * - Validação de campos
 * - Mensagens de erro vermelhas discretas
 * - Alternância entre Login e Registro
 * - Modo anônimo (pular login)
 */

import React, { useState } from 'react';
import {
  View,
  Text,
  TextInput,
  TouchableOpacity,
  StyleSheet,
  KeyboardAvoidingView,
  Platform,
  ScrollView,
  ActivityIndicator,
  StatusBar,
} from 'react-native';

import { loginUser, registerUser } from '../services/userService';
import { translateFirebaseError } from '../utils/errors';

export default function AuthScreen({ navigation }) {
  // Modo: 'login' ou 'register'
  const [mode, setMode] = useState('login');
  
  // Dados do formulário
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  
  // Estado
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  
  // Limpar formulário
  const clearForm = () => {
    setName('');
    setEmail('');
    setPassword('');
    setConfirmPassword('');
    setError('');
  };
  
  // Alternar modo
  const toggleMode = () => {
    clearForm();
    setMode(mode === 'login' ? 'register' : 'login');
  };
  
  // Validar email
  const isValidEmail = (email) => {
    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    return emailRegex.test(email);
  };
  
  // Validar formulário de login
  const validateLoginForm = () => {
    if (!email.trim()) {
      setError('Digite seu email');
      return false;
    }
    if (!isValidEmail(email)) {
      setError('Email inválido');
      return false;
    }
    if (!password) {
      setError('Digite sua senha');
      return false;
    }
    if (password.length < 6) {
      setError('A senha deve ter pelo menos 6 caracteres');
      return false;
    }
    return true;
  };
  
  // Validar formulário de registro
  const validateRegisterForm = () => {
    if (!name.trim()) {
      setError('Digite seu nome');
      return false;
    }
    if (!email.trim()) {
      setError('Digite seu email');
      return false;
    }
    if (!isValidEmail(email)) {
      setError('Email inválido');
      return false;
    }
    if (!password) {
      setError('Digite uma senha');
      return false;
    }
    if (password.length < 6) {
      setError('A senha deve ter pelo menos 6 caracteres');
      return false;
    }
    if (password !== confirmPassword) {
      setError('As senhas não coincidem');
      return false;
    }
    return true;
  };
  
  // Fazer login
  const handleLogin = async () => {
    setError('');
    
    if (!validateLoginForm()) return;
    
    setLoading(true);
    try {
      const result = await loginUser(email.trim(), password);
      
      if (result.success) {
        // Login bem-sucedido, navegar para o app
        navigation.reset({
          index: 0,
          routes: [{ name: 'Main' }],
        });
      } else {
        // Traduzir erros comuns do Firebase para mensagens amigáveis
        const errorMessage = translateFirebaseError(result.error);
        setError(errorMessage);
      }
    } catch (err) {
      setError('Erro ao fazer login. Tente novamente.');
    } finally {
      setLoading(false);
    }
  };
  
  // Registrar novo usuário
  const handleRegister = async () => {
    setError('');
    
    if (!validateRegisterForm()) return;
    
    setLoading(true);
    try {
      const result = await registerUser(email.trim(), password, name.trim());
      
      if (result.success) {
        // Registro bem-sucedido, navegar para o app
        navigation.reset({
          index: 0,
          routes: [{ name: 'Main' }],
        });
      } else {
        // Traduzir erros comuns do Firebase
        const errorMessage = translateFirebaseError(result.error);
        setError(errorMessage);
      }
    } catch (err) {
      setError('Erro ao criar conta. Tente novamente.');
    } finally {
      setLoading(false);
    }
  };
  
  // Pular login (modo anônimo)
  const handleSkip = () => {
    navigation.reset({
      index: 0,
      routes: [{ name: 'Main' }],
    });
  };
  

  
  return (
    <KeyboardAvoidingView
      style={styles.container}
      behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
    >
      <StatusBar barStyle="light-content" backgroundColor="#121212" />
      
      <ScrollView
        contentContainerStyle={styles.scrollContent}
        keyboardShouldPersistTaps="handled"
      >
        {/* Logo e Título */}
        <View style={styles.header}>
          <View style={styles.logo}>
            <Text style={styles.logoText}>♪</Text>
          </View>
          <Text style={styles.appName}>LomaTunes</Text>
          <Text style={styles.tagline}>Descubra sua música.</Text>
        </View>
        
        {/* Mensagem de Erro */}
        {error ? (
          <View style={styles.errorContainer}>
            <Text style={styles.errorText}>{error}</Text>
          </View>
        ) : null}
        
        {/* Formulário */}
        <View style={styles.form}>
          {/* Campo Nome (apenas no registro) */}
          {mode === 'register' && (
            <View style={styles.inputGroup}>
              <Text style={styles.label}>Nome</Text>
              <TextInput
                style={styles.input}
                placeholder="Seu nome"
                placeholderTextColor="#727272"
                value={name}
                onChangeText={setName}
                autoCapitalize="words"
                autoCorrect={false}
              />
            </View>
          )}
          
          {/* Campo Email */}
          <View style={styles.inputGroup}>
            <Text style={styles.label}>Email</Text>
            <TextInput
              style={styles.input}
              placeholder="seu@email.com"
              placeholderTextColor="#727272"
              value={email}
              onChangeText={setEmail}
              keyboardType="email-address"
              autoCapitalize="none"
              autoCorrect={false}
            />
          </View>
          
          {/* Campo Senha */}
          <View style={styles.inputGroup}>
            <Text style={styles.label}>Senha</Text>
            <TextInput
              style={styles.input}
              placeholder="Mínimo 6 caracteres"
              placeholderTextColor="#727272"
              value={password}
              onChangeText={setPassword}
              secureTextEntry
            />
          </View>
          
          {/* Campo Confirmar Senha (apenas no registro) */}
          {mode === 'register' && (
            <View style={styles.inputGroup}>
              <Text style={styles.label}>Confirmar Senha</Text>
              <TextInput
                style={styles.input}
                placeholder="Digite a senha novamente"
                placeholderTextColor="#727272"
                value={confirmPassword}
                onChangeText={setConfirmPassword}
                secureTextEntry
              />
            </View>
          )}
          
          {/* Botão Principal */}
          <TouchableOpacity
            style={[styles.primaryButton, loading && styles.primaryButtonDisabled]}
            onPress={mode === 'login' ? handleLogin : handleRegister}
            disabled={loading}
            activeOpacity={0.8}
          >
            {loading ? (
              <ActivityIndicator size="small" color="#fff" />
            ) : (
              <Text style={styles.primaryButtonText}>
                {mode === 'login' ? 'Entrar' : 'Criar Conta'}
              </Text>
            )}
          </TouchableOpacity>
          
          {/* Link alternar modo */}
          <TouchableOpacity onPress={toggleMode} style={styles.toggleLink}>
            <Text style={styles.toggleText}>
              {mode === 'login' 
                ? 'Não tem conta? Criar conta' 
                : 'Já tem conta? Fazer login'}
            </Text>
          </TouchableOpacity>
          
          {/* Divisor */}
          <View style={styles.divider}>
            <View style={styles.dividerLine} />
            <Text style={styles.dividerText}>ou</Text>
            <View style={styles.dividerLine} />
          </View>
          
          {/* Botão Pular */}
          <TouchableOpacity
            style={styles.skipButton}
            onPress={handleSkip}
            activeOpacity={0.8}
          >
            <Text style={styles.skipButtonText}>Continuar como visitante</Text>
          </TouchableOpacity>
        </View>
      </ScrollView>
    </KeyboardAvoidingView>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: '#121212',
  },
  scrollContent: {
    flexGrow: 1,
    justifyContent: 'center',
    paddingHorizontal: 30,
    paddingVertical: 40,
  },
  header: {
    alignItems: 'center',
    marginBottom: 40,
  },
  logo: {
    width: 80,
    height: 80,
    borderRadius: 40,
    backgroundColor: '#1DB954',
    justifyContent: 'center',
    alignItems: 'center',
    marginBottom: 16,
  },
  logoText: {
    fontSize: 40,
    color: '#fff',
  },
  appName: {
    fontSize: 32,
    fontWeight: 'bold',
    color: '#fff',
    marginBottom: 8,
  },
  tagline: {
    fontSize: 16,
    color: '#b3b3b3',
  },
  errorContainer: {
    backgroundColor: 'rgba(255, 107, 107, 0.15)',
    borderWidth: 1,
    borderColor: 'rgba(255, 107, 107, 0.3)',
    borderRadius: 8,
    padding: 12,
    marginBottom: 20,
  },
  errorText: {
    color: '#ff6b6b',
    fontSize: 14,
    textAlign: 'center',
  },
  form: {
    width: '100%',
  },
  inputGroup: {
    marginBottom: 16,
  },
  label: {
    color: '#b3b3b3',
    fontSize: 14,
    marginBottom: 8,
    fontWeight: '500',
  },
  input: {
    backgroundColor: '#282828',
    borderRadius: 10,
    padding: 16,
    color: '#fff',
    fontSize: 16,
    borderWidth: 1,
    borderColor: '#3d3d3d',
  },
  primaryButton: {
    backgroundColor: '#1DB954',
    borderRadius: 25,
    padding: 16,
    alignItems: 'center',
    marginTop: 10,
  },
  primaryButtonDisabled: {
    backgroundColor: '#1a7a3a',
  },
  primaryButtonText: {
    color: '#fff',
    fontSize: 18,
    fontWeight: '600',
  },
  toggleLink: {
    alignItems: 'center',
    marginTop: 20,
    padding: 10,
  },
  toggleText: {
    color: '#1DB954',
    fontSize: 14,
  },
  divider: {
    flexDirection: 'row',
    alignItems: 'center',
    marginVertical: 24,
  },
  dividerLine: {
    flex: 1,
    height: 1,
    backgroundColor: '#3d3d3d',
  },
  dividerText: {
    color: '#727272',
    marginHorizontal: 16,
    fontSize: 14,
  },
  skipButton: {
    borderWidth: 1,
    borderColor: '#3d3d3d',
    borderRadius: 25,
    padding: 16,
    alignItems: 'center',
  },
  skipButtonText: {
    color: '#b3b3b3',
    fontSize: 16,
  },
});
