/**
 * ProfilePicker - "Quem está ouvindo?"
 *
 * Shown before the main menu when two or more local profiles exist
 * (with a single profile the app opens straight on Home), and from
 * Profile > Adicionar perfil / Trocar de perfil. Each profile shows
 * photo and name; the last tile adds a new profile, which starts
 * empty and signed out (no Google account carries over). Every profile
 * has a three-dots menu in its corner: "Editar nome" for all, plus
 * "Excluir perfil" for non-default ones (deletes only that profile's
 * data). The profile cover is the connected YouTube account's photo
 * when that profile has YouTube connected; a manually edited name is
 * never overwritten by the account name.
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
  BackHandler,
} from 'react-native';

import Focusable from '../components/Focusable';
import FocusManager from '../native/FocusManager';
import {
  loadProfiles,
  onProfileChange,
  setActiveProfile,
  createProfile,
  DEFAULT_PROFILE_ID,
  renameProfile,
} from '../services/profileService';
import { deleteProfile } from '../services/dataManagementService';

export default function ProfilePickerScreen({ onChoose, navigation }) {
  const [snapshot, setSnapshot] = useState(null);
  const [adding, setAdding] = useState(false);
  const [newName, setNewName] = useState('');
  const [busy, setBusy] = useState(false);
  // Three-dots menu / delete confirmation for one non-default profile.
  const [menuFor, setMenuFor] = useState(null);
  const [confirmFor, setConfirmFor] = useState(null);
  const [editingFor, setEditingFor] = useState(null);
  const [editName, setEditName] = useState('');
  const [deleteError, setDeleteError] = useState('');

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

  const remove = useCallback(async (profile) => {
    if (busy) return;
    setBusy(true);
    setDeleteError('');
    try {
      const result = await deleteProfile(profile.id);
      if (!result.success) {
        setDeleteError(result.error || 'Não foi possível excluir o perfil.');
        return;
      }
      setMenuFor(null);
      setConfirmFor(null);
      // Only the default profile left: the picker no longer applies,
      // enter the app as the default profile.
      if ((result.profiles || []).length < 2 && onChoose) {
        onChoose(DEFAULT_PROFILE_ID);
      }
    } finally {
      setBusy(false);
    }
  }, [busy, onChoose]);

  const profiles = snapshot?.profiles || [];
  const displayName = (profile) => (profile.nameEdited || profile.googleName
    ? profile.name : (profile.webName || profile.name));
  const youTubeName = (profile) => profile.accountName || profile.webName || '';

  const saveName = useCallback(async (profile, name, fromYouTube = false) => {
    if (busy) return;
    setBusy(true);
    setDeleteError('');
    try {
      const result = await renameProfile(profile.id, name, { fromYouTube });
      if (!result.success) {
        setDeleteError(result.error || 'Não foi possível salvar o nome.');
        return;
      }
      setEditingFor(null);
      setMenuFor(null);
    } finally {
      setBusy(false);
    }
  }, [busy]);

  // Davi (2026-12-26): while a profile's three-dot menu is open,
  // the background must not scroll; closing it restores scrolling.
  // menuFor stays set through the delete confirmation, so this
  // covers both. Name editing is the one exception: it has a
  // TextInput, and with the keyboard up on a small screen the
  // user may need to scroll to reach Salvar/Cancelar.
  const menuOpen = !!menuFor && !editingFor;

  // Android D-pad: overlay rows own focus while open, Back
  // closes the menu instead of leaving the picker (Windows
  // focus is inert, mouse/touch use the backdrop).
  useEffect(() => {
    if (!menuOpen) return undefined;
    FocusManager.setActiveGroups(['profile-picker-menu'], 'profile-picker-menu');
    const close = () => { setConfirmFor(null); setMenuFor(null); return true; };
    const removeBack = FocusManager.pushBackHandler?.(close);
    const hardwareBack = BackHandler.addEventListener('hardwareBackPress', close);
    return () => {
      removeBack?.();
      hardwareBack.remove();
      FocusManager.setActiveGroups(['profile-picker', 'default'], 'profile-picker');
    };
  }, [menuOpen]);

  return (
    <>
    <ScrollView style={styles.container} contentContainerStyle={styles.content}
      scrollEnabled={!menuOpen}>
      <Text style={styles.title}>Quem está ouvindo?</Text>
      <View style={styles.grid}>
        {profiles.map((profile, index) => (
          <View key={profile.id} style={styles.tileWrap}>
            <Focusable
              id={`profile-picker-${profile.id}`}
              group="profile-picker"
              order={index * 2}
              onPress={() => choose(profile.id)}
            >
              <TouchableOpacity
                focusable={false}
                style={styles.tile}
                onPress={() => choose(profile.id)}
                accessibilityRole="button"
                accessibilityLabel={`Entrar como ${displayName(profile)}`}
              >
                {(profile.avatarUrl || profile.webAvatar) ? (
                  <Image source={{ uri: profile.avatarUrl || profile.webAvatar }} style={styles.avatar} />
                ) : (
                  <View style={styles.avatarPlaceholder}>
                    <Text style={styles.avatarText}>
                      {(displayName(profile) || '?').charAt(0).toUpperCase()}
                    </Text>
                  </View>
                )}
                <Text style={styles.name} numberOfLines={1}>{displayName(profile)}</Text>
              </TouchableOpacity>
            </Focusable>
            <Focusable
                id={`profile-picker-options-${profile.id}`}
                group="profile-picker"
                order={index * 2 + 1}
                style={styles.dotsWrap}
                onPress={() => { setConfirmFor(null); setEditingFor(null); setDeleteError(''); setMenuFor(profile); }}
              >
                <TouchableOpacity
                  focusable={false}
                  style={styles.dotsButton}
                  onPress={() => { setConfirmFor(null); setEditingFor(null); setDeleteError(''); setMenuFor(profile); }}
                  accessibilityRole="button"
                  accessibilityLabel={`Opções do perfil ${displayName(profile)}`}
                >
                  <Text style={styles.dotsText}>⋮</Text>
                </TouchableOpacity>
            </Focusable>
          </View>
        ))}

        <Focusable
          id="profile-picker-add"
          group="profile-picker"
          order={profiles.length * 2}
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

      {editingFor && (
        <View style={[styles.menuPanel, styles.menuPanelInline]}>
          <Text style={styles.addTitle}>Editar nome</Text>
          <TextInput
            style={styles.input}
            value={editName}
            onChangeText={setEditName}
            placeholder="Nome do perfil"
            placeholderTextColor="#727272"
            autoFocus
            onSubmitEditing={() => saveName(editingFor, editName)}
          />
          {!!deleteError && <Text style={styles.errorText}>{deleteError}</Text>}
          <Focusable id="profile-picker-save-name" group="profile-picker" order={profiles.length * 2 + 2}
            onPress={() => saveName(editingFor, editName)}>
            <TouchableOpacity focusable={false} style={styles.createButton}
              onPress={() => saveName(editingFor, editName)} disabled={busy}
              accessibilityRole="button" accessibilityLabel="Salvar nome">
              <Text style={styles.createButtonText}>{busy ? 'Salvando…' : 'Salvar'}</Text>
            </TouchableOpacity>
          </Focusable>
          {!!youTubeName(editingFor) && youTubeName(editingFor) !== displayName(editingFor) && (
          <Focusable id="profile-picker-youtube-name" group="profile-picker" order={profiles.length * 2 + 3}
            onPress={() => saveName(editingFor, youTubeName(editingFor), true)}>
            <TouchableOpacity focusable={false} style={[styles.cancelButton, styles.menuButtonGap]}
              onPress={() => saveName(editingFor, youTubeName(editingFor), true)} disabled={busy}
              accessibilityRole="button"
              accessibilityLabel={`Usar nome do YouTube: ${youTubeName(editingFor)}`}>
              <Text style={styles.cancelButtonText}>Usar nome do YouTube: {youTubeName(editingFor)}</Text>
            </TouchableOpacity>
          </Focusable>
          )}
          <Focusable id="profile-picker-edit-cancel" group="profile-picker" order={profiles.length * 2 + 4}
            onPress={() => { setEditingFor(null); setMenuFor(null); setDeleteError(''); }}>
            <TouchableOpacity focusable={false} style={[styles.cancelButton, styles.menuButtonGap]}
              onPress={() => { setEditingFor(null); setMenuFor(null); setDeleteError(''); }} disabled={busy}
              accessibilityRole="button" accessibilityLabel="Cancelar">
              <Text style={styles.cancelButtonText}>Cancelar</Text>
            </TouchableOpacity>
          </Focusable>
        </View>
      )}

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
          <Focusable id="profile-picker-create" group="profile-picker" order={profiles.length * 2 + 1} onPress={add}>
            <TouchableOpacity focusable={false} style={styles.createButton} onPress={add} disabled={busy}>
              <Text style={styles.createButtonText}>Criar perfil</Text>
            </TouchableOpacity>
          </Focusable>
        </View>
      )}
    </ScrollView>
    {(menuFor && !editingFor) && (
      <View style={styles.menuOverlay}>
        <TouchableOpacity focusable={false} style={styles.menuBackdrop}
          onPress={() => { setConfirmFor(null); setMenuFor(null); }}
          accessibilityLabel="Fechar menu" />
      {!confirmFor && (
        <View style={styles.menuPanel}>
          <Text style={styles.addTitle}>{displayName(menuFor)}</Text>
          <Focusable id="profile-picker-edit-name" group="profile-picker-menu" order={profiles.length * 2 + 2}
            onPress={() => { setEditName(displayName(menuFor)); setDeleteError(''); setEditingFor(menuFor); }}>
            <TouchableOpacity focusable={false} style={styles.createButton}
              onPress={() => { setEditName(displayName(menuFor)); setDeleteError(''); setEditingFor(menuFor); }}
              disabled={busy}
              accessibilityRole="button" accessibilityLabel="Editar nome">
              <Text style={styles.createButtonText}>Editar nome</Text>
            </TouchableOpacity>
          </Focusable>
          {menuFor.id !== DEFAULT_PROFILE_ID && (
          <Focusable id="profile-picker-delete" group="profile-picker-menu" order={profiles.length * 2 + 3}
            onPress={() => setConfirmFor(menuFor)}>
            <TouchableOpacity focusable={false} style={[styles.deleteButton, styles.menuButtonGap]}
              onPress={() => setConfirmFor(menuFor)} disabled={busy}
              accessibilityRole="button" accessibilityLabel="Excluir perfil">
              <Text style={styles.deleteButtonText}>Excluir perfil</Text>
            </TouchableOpacity>
          </Focusable>
          )}
          <Focusable id="profile-picker-menu-cancel" group="profile-picker-menu" order={profiles.length * 2 + 4}
            onPress={() => setMenuFor(null)}>
            <TouchableOpacity focusable={false} style={[styles.cancelButton, styles.menuButtonGap]}
              onPress={() => setMenuFor(null)} disabled={busy}
              accessibilityRole="button" accessibilityLabel="Cancelar">
              <Text style={styles.cancelButtonText}>Cancelar</Text>
            </TouchableOpacity>
          </Focusable>
        </View>
      )}

      {confirmFor && (
        <View style={styles.menuPanel}>
          <Text style={styles.addTitle}>Excluir o perfil {displayName(confirmFor)}?</Text>
          <Text style={styles.addHint}>
            Todos os dados deste perfil serão apagados: playlists, favoritos,
            histórico, recomendações, preferências, downloads e as contas do
            Google/YouTube conectadas nele. Só os dados deste perfil — o perfil
            principal e os outros perfis não são afetados. Não dá para desfazer.
          </Text>
          {!!deleteError && <Text style={styles.errorText}>{deleteError}</Text>}
          <Focusable id="profile-picker-delete-confirm" group="profile-picker-menu" order={profiles.length * 2 + 2}
            onPress={() => remove(confirmFor)}>
            <TouchableOpacity focusable={false} style={styles.deleteButton}
              onPress={() => remove(confirmFor)} disabled={busy}
              accessibilityRole="button" accessibilityLabel="Excluir perfil">
              <Text style={styles.deleteButtonText}>{busy ? 'Excluindo…' : 'Excluir perfil'}</Text>
            </TouchableOpacity>
          </Focusable>
          <Focusable id="profile-picker-delete-cancel" group="profile-picker-menu" order={profiles.length * 2 + 3}
            onPress={() => { setConfirmFor(null); setMenuFor(null); setDeleteError(''); }}>
            <TouchableOpacity focusable={false} style={styles.cancelButton}
              onPress={() => { setConfirmFor(null); setMenuFor(null); setDeleteError(''); }} disabled={busy}
              accessibilityRole="button" accessibilityLabel="Cancelar">
              <Text style={styles.cancelButtonText}>Cancelar</Text>
            </TouchableOpacity>
          </Focusable>
        </View>
      )}
      </View>
    )}
    </>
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
  tileWrap: { position: 'relative' },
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
  // Rounded panel for the three-dot menu and the edit/confirm
  // steps it opens, matching the playlist menu -- the one that
  // rendered rounded for Davi (2026-12-27) while this one and
  // the player's stayed square. Same recipe as that panel and
  // nothing else: one self-contained style on a plain View that
  // is a direct child of the overlay, #212121 surface, radius
  // 12, contents clipped to the corners, elevation 8. It used
  // to be merged over addBox (width/margin from there) inside
  // an extra width wrapper; the panel now carries its own
  // width so no ancestor or merged style can square it off.
  // "Adicionar perfil" keeps the plain addBox.
  menuPanel: {
    width: '100%',
    maxWidth: 420,
    backgroundColor: '#212121',
    borderRadius: 12,
    overflow: 'hidden',
    padding: 20,
    elevation: 8,
  },
  // Edit-name panel sits inline in the page scroll, below the
  // grid, so it keeps the top spacing the overlay panels (which
  // are centered) must not have.
  menuPanelInline: { marginTop: 24 },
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
  dotsWrap: { position: 'absolute', top: 14, right: 14, zIndex: 2 },
  dotsButton: {
    width: 32,
    height: 32,
    borderRadius: 16,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: '#282828',
  },
  dotsText: { color: '#ffffff', fontSize: 20, fontWeight: '700', lineHeight: 22 },
  deleteButton: {
    backgroundColor: '#e22134',
    borderRadius: 24,
    paddingVertical: 14,
    alignItems: 'center',
    marginBottom: 12,
  },
  deleteButtonText: { color: '#ffffff', fontSize: 16, fontWeight: '700' },
  cancelButton: {
    backgroundColor: '#282828',
    borderRadius: 24,
    paddingVertical: 14,
    alignItems: 'center',
  },
  cancelButtonText: { color: '#ffffff', fontSize: 16, fontWeight: '700' },
  errorText: { color: '#ff6b81', fontSize: 14, marginBottom: 16 },
  menuButtonGap: { marginTop: 12 },
  // Menu/confirmation float centered like the playlist menu:
  // inline below the grid they could be born below the fold
  // with the background scroll locked, unreachable.
  menuOverlay: {
    position: 'absolute', top: 0, left: 0, right: 0, bottom: 0,
    zIndex: 1000, alignItems: 'center', justifyContent: 'center', padding: 20,
  },
  menuBackdrop: {
    position: 'absolute', top: 0, left: 0, right: 0, bottom: 0,
    backgroundColor: 'rgba(0,0,0,0.55)',
  },
});
