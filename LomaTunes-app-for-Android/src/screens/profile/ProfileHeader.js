import React, { useCallback, useEffect, useState } from 'react';
import { useFocusEffect } from '@react-navigation/native';
import {
  View,
  Text,
  Image,
} from 'react-native';

import styles from './Profile.styles';
import { onYouTubeAccountChange, getYouTubeAccountStatus } from '../../services/youtubeAccountService';
import { updateActiveProfileIdentity, updateActiveProfileWebIdentity, getActiveProfileId } from '../../services/profileService';

/**
 * Profile avatar, name, email and usage statistics.
 */
export default function ProfileHeader({ user, stats }) {
  const [ytAccount, setYtAccount] = useState(null);
  const refreshYtAccount = useCallback(() => {
    const profileId = getActiveProfileId();
    getYouTubeAccountStatus().then((account) => {
      if (getActiveProfileId() !== profileId) return;
      setYtAccount(account);
      // Snapshot name/photo into the local profile so the
      // "Quem está ouvindo?" picker shows them for every profile.
      // Separate provenance: OAuth identity and web-session
      // identity are snapshotted apart, never merged.
      if (account?.oauth?.signedIn) {
        updateActiveProfileIdentity({
          name: account.oauth.accountName,
          avatarUrl: account.oauth.avatarUrl,
        }, { profileId }).catch(() => {});
      }
      if (account?.web?.signedIn) {
        updateActiveProfileWebIdentity({
          name: account.web.accountName,
          avatarUrl: account.web.avatarUrl,
        }, { profileId }).catch(() => {});
      }
    }).catch(() => {});
  }, []);
  useEffect(() => {
    refreshYtAccount();
    // Login/logout happen on a screen above this one while it stays
    // mounted; update the avatar/name as soon as they change.
    return onYouTubeAccountChange((account) => {
      // A signed-in account with no name/photo yet is still the
      // connected identity: keep it, so the header shows the neutral
      // connected label instead of falling back to another login.
      if (account && typeof account.signedIn === 'boolean') setYtAccount(account);
      else refreshYtAccount();
    });
  }, [refreshYtAccount]);
  useFocusEffect(useCallback(() => { refreshYtAccount(); }, [refreshYtAccount]));
  // Connected Google/YouTube identity wins outright. When the
  // account is connected but its real name/photo have not arrived,
  // show a neutral connected label -- never the LomaTunes (Firebase)
  // login's name/photo, which presented a different login's identity
  // (e.g. "Davi") as if it were the Google account's.
  const ytConnected = ytAccount?.signedIn === true;
  const photoURL = ytConnected ? (ytAccount?.avatarUrl || '') : (user?.photoURL || '');
  const displayName = ytConnected
    ? (ytAccount?.accountName || 'Conta do YouTube')
    : (user?.displayName || 'Usuário');
  return (
    <>
      {/* Avatar and Name */}
      <View style={styles.header}>
        {photoURL ? (
          <Image source={{ uri: photoURL }} style={styles.avatar} />
        ) : (
          <View style={styles.avatarPlaceholder}>
            <Text style={styles.avatarText}>
              {displayName.charAt(0).toUpperCase()}
            </Text>
          </View>
        )}
        <Text style={styles.name}>{displayName}</Text>
        <Text style={styles.email}>
          {ytConnected ? 'Conta do YouTube conectada' : (user?.email || 'Anônimo')}
        </Text>
      </View>

      {/* Statistics */}
      <View style={styles.statsContainer}>
        <View style={styles.statItem}>
          <Text style={styles.statNumber}>{stats.totalPlays}</Text>
          <Text style={styles.statLabel}>Reproduções</Text>
        </View>
        <View style={styles.statItem}>
          <Text style={styles.statNumber}>{stats.mostPlayedCount}</Text>
          <Text style={styles.statLabel}>Mais Tocadas</Text>
        </View>
        <View style={styles.statItem}>
          <Text style={styles.statNumber}>{stats.historyCount}</Text>
          <Text style={styles.statLabel}>No Histórico</Text>
        </View>
      </View>
    </>
  );
}
