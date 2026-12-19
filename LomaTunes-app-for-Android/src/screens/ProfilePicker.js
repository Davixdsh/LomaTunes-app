/**
 * ProfilePicker - "Quem está ouvindo?"
 *
 * Shown before the main menu when two or more local profiles exist
 * (with a single profile the app opens straight on Home), and from
 * Profile > Adicionar perfil / Trocar de perfil. Each profile shows
 * photo and name; the last tile adds a new profile, which starts
 * empty and signed out (no Google account carries over).
 */
import React, { useCallback, useEffect, useState } from 'react';
import {
  View,
  Text,
  Image,
  TextInput,
  TouchableOpacity,
  StyleSheet,
  ScrollView,
} from 'react-native';

import Focusable from '../components/Focusable';
import {
  loadProfiles,
  onProfileChange,
  setActiveProfile,
  createProfile,
} from '../services/profileService';

export default function ProfilePickerScreen({ onChoose, navigation }) {
  const [snapshot, setSnapshot] = useState(null);
  const [adding, setAdding] = useState(false);
  const [newName, setNewName] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let alive = true;
    loadProfiles().then(s => { if (alive) setSnapshot(s); }).catch(() => {});
    const off = onProfileChange(s => { if (alive) setSnapshot(s); });
    return () => { alive = false; off(); };
  }, []);

  const choose = useCallback(async (id) => {
    if (busy) return;
    setBusy(true);
    try {
      await setActiveProfile(id);
      if (onChoose) onChoose(id);
      else navigation?.goBack();
    } finally {
      setBusy(false);
    }
  }, [busy, navigation, onChoose]);

  const add = useCallback(async () => {
    if (busy) return;
    setBusy(true);
    try {
      const profile = await createProfile(newName);
      if (onChoose) onChoose(profile.id);
      else navigation?.goBack();
    } finally {
      setBusy(false);
    }
  }, [busy, navigation, newName, onChoose]);

  const profiles = snapshot?.profiles || [];

  return (
    <ScrollView style={styles.container} contentContainerStyle={styles.content}>
      <Text style={styles.title}>Quem está ouvindo?</Text>
      <View style={styles.grid}>
        {profiles.map((profile, index) => (
          <Focusable
            key={profile.id}
            id={`profile-picker-${profile.id}`}
            group="profile-picker"
            order={index}
            onPress={() => choose(profile.id)}
          >
            <TouchableOpacity
              focusable={false}
              style={styles.tile}
              onPress={() => choose(profile.id)}
              accessibilityRole="button"
              accessibilityLabel={`Entrar como ${profile.googleName ? profile.name : (profile.webName || profile.name)}`}
            >
              {(profile.avatarUrl || profile.webAvatar) ? (
                <Image source={{ uri: profile.avatarUrl || profile.webAvatar }} style={styles.avatar} />
              ) : (
                <View style={styles.avatarPlaceholder}>
                  <Text style={styles.avatarText}>
                    {((profile.googleName ? profile.name : (profile.webName || profile.name)) || '?').charAt(0).toUpperCase()}
                  </Text>
                </View>
              )}
              <Text style={styles.name} numberOfLines={1}>{profile.googleName ? profile.name : (profile.webName || profile.name)}</Text>
            </TouchableOpacity>
          </Focusable>
        ))}

        <Focusable
          id="profile-picker-add"
          group="profile-picker"
          order={profiles.length}
          onPress={() => setAdding(true)}
        >
          <TouchableOpacity
            focusable={false}
            style={styles.tile}
            onPress={() => setAdding(true)}
            accessibilityRole="button"
            accessibilityLabel="Adicionar perfil"
          >
            <View style={[styles.avatarPlaceholder, styles.addAvatar]}>
              <Text style={styles.addText}>+</Text>
            </View>
            <Text style={styles.name}>Adicionar perfil</Text>
          </TouchableOpacity>
        </Focusable>
      </View>

      {adding && (
        <View style={styles.addBox}>
          <Text style={styles.addTitle}>Novo perfil</Text>
          <Text style={styles.addHint}>
            Começa vazio e sem contas: playlists, histórico e o login do
            Google ficam separados dos outros perfis.
          </Text>
          <TextInput
            style={styles.input}
            value={newName}
            onChangeText={setNewName}
            placeholder="Nome do perfil"
            placeholderTextColor="#727272"
            autoFocus
            onSubmitEditing={add}
          />
          <Focusable id="profile-picker-create" group="profile-picker" order={profiles.length + 1} onPress={add}>
            <TouchableOpacity focusable={false} style={styles.createButton} onPress={add} disabled={busy}>
              <Text style={styles.createButtonText}>Criar perfil</Text>
            </TouchableOpacity>
          </Focusable>
        </View>
      )}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: '#121212' },
  content: {
    flexGrow: 1,
    alignItems: 'center',
    justifyContent: 'center',
    padding: 32,
  },
  title: {
    color: '#ffffff',
    fontSize: 32,
    fontWeight: '700',
    marginBottom: 32,
    textAlign: 'center',
  },
  grid: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    justifyContent: 'center',
    maxWidth: 720,
  },
  tile: {
    alignItems: 'center',
    width: 140,
    margin: 12,
    paddingVertical: 16,
    borderRadius: 12,
    backgroundColor: '#1a1a1a',
  },
  avatar: { width: 88, height: 88, borderRadius: 44 },
  avatarPlaceholder: {
    width: 88,
    height: 88,
    borderRadius: 44,
    backgroundColor: '#1DB954',
    alignItems: 'center',
    justifyContent: 'center',
  },
  avatarText: { color: '#000000', fontSize: 36, fontWeight: '700' },
  addAvatar: { backgroundColor: '#282828' },
  addText: { color: '#ffffff', fontSize: 44, fontWeight: '300' },
  name: {
    color: '#ffffff',
    fontSize: 16,
    fontWeight: '600',
    marginTop: 12,
    maxWidth: 124,
    textAlign: 'center',
  },
  addBox: { width: '100%', maxWidth: 420, marginTop: 24 },
  addTitle: { color: '#ffffff', fontSize: 20, fontWeight: '700', marginBottom: 8 },
  addHint: { color: '#b3b3b3', fontSize: 14, marginBottom: 16 },
  input: {
    backgroundColor: '#282828',
    color: '#ffffff',
    borderRadius: 8,
    paddingHorizontal: 16,
    paddingVertical: 12,
    fontSize: 16,
    marginBottom: 16,
  },
  createButton: {
    backgroundColor: '#1DB954',
    borderRadius: 24,
    paddingVertical: 14,
    alignItems: 'center',
  },
  createButtonText: { color: '#000000', fontSize: 16, fontWeight: '700' },
});
